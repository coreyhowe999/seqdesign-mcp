/**
 * Job lifecycle: list, inspect, submit, cancel.
 *
 * Two things here are load-bearing.
 *
 * `finished`. The API's `terminal` flag is wrong for cancelled jobs: a
 * cancelled job reports status "cancelled", progress 100, outcome "pending",
 * terminal false, forever. A poll loop built on `terminal` alone never exits.
 * get_job therefore computes `finished` and callers are told to use it.
 *
 * submit_design estimates first, always. There is no dry-run on POST /v1/jobs,
 * so the price is reported from the same pricing function the submit will use,
 * before anything is queued.
 */
import { call } from '../lib/upstream.ts';
import { ToolError } from '../lib/errors.ts';
import { type ToolDef, obj, str, int, num, bool, optInt } from '../lib/tool.ts';
import { engineSchema } from './catalog.ts';
import { estimate } from './pricing.ts';

/** Statuses that mean the job will not progress further, whatever `terminal` says. */
const DONE = new Set(['completed', 'succeeded', 'failed', 'cancelled', 'canceled', 'error']);

export function isFinished(job: Record<string, unknown>): boolean {
  if (job.terminal === true) return true;
  return DONE.has(String(job.status ?? '').toLowerCase());
}

const TARGET_FORMS = ['pdb_id', 'sequence', 'fasta', 'r2_path'] as const;

export const jobTools: ToolDef[] = [
  {
    name: 'list_jobs',
    title: 'List jobs',
    description: 'Recent jobs on this account, newest first, with status and cost. Filter by status or engine.',
    inputSchema: obj({
      limit: int('How many to return. Default 25, max 200.', { minimum: 1, maximum: 200 }),
      offset: int('Offset for paging.', { minimum: 0 }),
      status: str('Filter by status, e.g. "running", "completed", "failed", "cancelled".'),
      tool: str('Filter by engine slug.'),
    }),
    readOnly: true,
    idempotent: true,
    handler: async (args, auth) => {
      const data = await call('/jobs', auth, {
        params: {
          limit: optInt(args, 'limit', 25),
          offset: optInt(args, 'offset', 0),
          status: args.status,
          tool: args.tool,
        },
      });
      const jobs = (data.jobs ?? []) as Record<string, unknown>[];
      return {
        summary: {
          count: data.count ?? jobs.length,
          limit: data.limit,
          offset: data.offset,
          jobs: jobs.map((j) => ({
            job_id: j.experiment_id,
            name: j.name,
            tool: j.tool,
            status: j.status,
            finished: isFinished(j),
            progress: `${j.completed_jobs ?? 0}/${j.total_jobs ?? 0}`,
            failed: j.failed_jobs ?? 0,
            cost_usd: j.total_cost_usd,
            created_at: j.created_at,
          })),
          note: 'Filters apply to the returned page, not to the whole history.',
        },
      };
    },
  },
  {
    name: 'get_job',
    title: 'Job status',
    description:
      'Status and outcome for one job. Poll `finished`, not `terminal`: the API leaves `terminal` false on cancelled jobs forever, so a loop on `terminal` never exits.',
    inputSchema: obj({ job_id: str('Experiment / job id.') }, ['job_id']),
    readOnly: true,
    idempotent: true,
    handler: async (args, auth) => {
      const d = await call(`/jobs/${encodeURIComponent(String(args.job_id))}`, auth);
      return {
        summary: {
          job_id: d.experiment_id,
          tool: d.tool,
          status: d.status,
          finished: isFinished(d),
          terminal_flag: d.terminal,
          progress: d.progress,
          total: d.total,
          completed: d.completed,
          failed: d.failed,
          running: d.running,
          pending: d.pending,
          accepted_designs: d.accepted_designs,
          outcome: d.outcome,
          outcome_reason: d.outcome_reason,
          cost_usd: d.total_cost_usd ?? null,
          errors: d.errors,
          ...(d.terminal !== true && isFinished(d)
            ? { terminal_flag_note: 'The API reports terminal:false on a cancelled job. `finished` is computed and correct.' }
            : {}),
        },
      };
    },
  },
  {
    name: 'submit_design',
    title: 'Submit a design run',
    description:
      'Queue a design or structure-prediction run. THIS SPENDS MONEY. The estimated cost is computed and returned before anything is queued, and the job id comes back immediately — poll get_job for progress. Read get_engine first: hotspot numbering and chain convention differ per engine and getting them wrong produces a plausible, wrong result.',
    inputSchema: obj(
      {
        tool: str('Engine slug. Must be enabled. See list_engines.'),
        target_pdb_id: str('Target as an RCSB id, e.g. "5O45". Give exactly one target form.'),
        target_sequence: str('Target as a bare amino-acid sequence. Exactly one target form.'),
        target_fasta: str('Target as FASTA. Exactly one target form.'),
        target_r2_path: str('Target as an already-uploaded .pdb/.cif path. Exactly one target form.'),
        num_designs: int('How many designs. Give this or budget_usd, never both.', { minimum: 1 }),
        budget_usd: num('A dollar ceiling, converted server-side into a design count.', { minimum: 0 }),
        name: str('Human-readable run name.'),
        hotspots: str('Epitope residues in the ENGINE\'S OWN numbering, e.g. "A58,A63". Check get_engine.hotspot_numbering first: auth_seq_id and ordinal_1_based are both in use and the API does not renumber.'),
        hotspot_residues: {
          type: 'array',
          description:
            'Optional checksum on the hotspots. Each entry is {chain, seq, residue} naming the one-letter residue you expect at that position. The server verifies each against the target before submitting and refuses a mismatch, which is what catches a wrong numbering dialect before it costs money.',
          items: obj({ chain: str('Chain id.'), seq: int('Residue number, in the same dialect as `hotspots`.'), residue: str('Expected one-letter residue code.') }, ['chain', 'seq', 'residue']),
        },
        binder_length_min: int('Minimum binder length.', { minimum: 1 }),
        binder_length_max: int('Maximum binder length.', { minimum: 1 }),
        peptide: bool('Peptide mode, where the engine supports it.'),
        filters: str('Output filter preset.', { enum: ['none', 'default', 'relaxed'] }),
        max_cost_usd: num('Refuse to submit if the estimate exceeds this. A guard you set, checked before queueing.', { minimum: 0 }),
        params: obj({}, []),
      },
      ['tool'],
    ),
    readOnly: false,
    destructive: false,
    idempotent: false,
    handler: async (args, auth) => {
      const tool = String(args.tool ?? '').trim();
      if (!tool) throw new ToolError('invalid_params', '"tool" is required. See list_engines.');

      const engine = await engineSchema(tool, auth);
      if (!engine.enabled) {
        throw new ToolError('forbidden', `Engine "${tool}" is not currently accepting jobs.`, { slug: tool });
      }

      // Capability checks first: they do not depend on the target, so they give
      // the most specific message when several things are wrong at once.
      if (args.hotspots && !engine.hotspotsSupported) {
        throw new ToolError('invalid_params', `Engine "${tool}" does not take hotspots of any kind. Remove them, or pick a binder-design engine.`, { slug: tool, family: engine.family });
      }

      // Exactly one target form, named the way the API wants it.
      const forms: Record<string, unknown> = {
        pdb_id: args.target_pdb_id,
        sequence: args.target_sequence,
        fasta: args.target_fasta,
        r2_path: args.target_r2_path,
      };
      const given = TARGET_FORMS.filter((f) => forms[f] !== undefined && forms[f] !== null && forms[f] !== '');
      if (given.length !== 1) {
        throw new ToolError(
          'invalid_params',
          given.length === 0
            ? `A target is required. Give exactly one of ${TARGET_FORMS.map((f) => `target_${f}`).join(', ')}.`
            : `Give exactly one target form; got ${given.map((f) => `target_${f}`).join(', ')}.`,
          { given, accepted: engine.targetForms },
        );
      }
      const form = given[0];
      if (engine.targetForms.length && !engine.targetForms.includes(form)) {
        throw new ToolError('invalid_params', `Engine "${tool}" does not accept a ${form} target. It accepts: ${engine.targetForms.join(', ')}.`, {
          given: form,
          accepted: engine.targetForms,
        });
      }

      if (args.num_designs !== undefined && args.budget_usd !== undefined) {
        throw new ToolError('invalid_params', 'Give num_designs or budget_usd, never both. The API ignores budget_usd when a count is set.');
      }

      const body: Record<string, unknown> = {
        tool,
        target: { [form]: forms[form] },
        ...(args.name ? { name: args.name } : {}),
        ...(args.num_designs !== undefined ? { num_designs: Number(args.num_designs) } : {}),
        ...(args.budget_usd !== undefined ? { budget_usd: Number(args.budget_usd) } : {}),
        ...(args.hotspots ? { hotspots: args.hotspots } : {}),
        ...(args.binder_length_min !== undefined ? { binder_length_min: Number(args.binder_length_min) } : {}),
        ...(args.binder_length_max !== undefined ? { binder_length_max: Number(args.binder_length_max) } : {}),
        ...(args.peptide !== undefined ? { peptide: Boolean(args.peptide) } : {}),
        ...(args.filters ? { filters: args.filters } : {}),
        ...(args.params && Object.keys(args.params as object).length ? { params: args.params } : {}),
      };

      // Price it before queueing it. There is no estimate_only on submit, so
      // this is the only way the caller learns the cost in advance.
      let priced: Awaited<ReturnType<typeof estimate>> | null = null;
      let estimateError: string | null = null;
      const residues = optInt(args, 'total_residues') ?? 300;
      try {
        priced = await estimate(auth, tool, residues, {
          num_designs: args.num_designs === undefined ? undefined : Number(args.num_designs),
          budget_usd: args.budget_usd === undefined ? undefined : Number(args.budget_usd),
        });
      } catch (e) {
        estimateError = (e as Error).message;
      }

      const guard = args.max_cost_usd === undefined ? undefined : Number(args.max_cost_usd);
      if (guard !== undefined && priced && priced.cost_usd > guard) {
        throw new ToolError(
          'budget_exceeded',
          `Estimated $${priced.cost_usd.toFixed(2)} exceeds the max_cost_usd of $${guard.toFixed(2)}. Nothing was submitted.`,
          { estimated_usd: priced.cost_usd, max_cost_usd: guard, num_designs: priced.num_designs },
        );
      }

      const d = await call('/jobs', auth, { method: 'POST', body, mutating: true });

      return {
        summary: {
          job_id: d.experiment_id ?? d.id,
          tool,
          status: d.status,
          total_jobs: d.total ?? d.total_jobs,
          estimated_cost_usd: priced?.cost_usd ?? null,
          per_design_usd: priced?.per_design_usd ?? null,
          ...(estimateError ? { estimate_unavailable: estimateError } : {}),
          hotspot_numbering: engine.hotspotsSupported ? engine.hotspotNumbering : null,
          target_chain: engine.targetChain,
          binder_chain: engine.binderChain,
          next: 'Poll get_job and read `finished`. Actual cost appears on the job once it settles.',
          links: d.links,
        },
      };
    },
  },
  {
    name: 'cancel_job',
    title: 'Cancel a job',
    description: 'Stop a queued or running job. Work already completed is still billed. A cancelled job keeps terminal:false forever, so read `finished` from get_job rather than `terminal`.',
    inputSchema: obj({ job_id: str('Experiment / job id.') }, ['job_id']),
    readOnly: false,
    destructive: true,
    idempotent: true,
    handler: async (args, auth) => {
      const d = await call(`/jobs/${encodeURIComponent(String(args.job_id))}/cancel`, auth, { method: 'POST', mutating: true });
      return {
        summary: {
          job_id: args.job_id,
          cancelled: d.cancelled,
          already_terminal: d.already_terminal,
          failed: d.failed,
          failures: d.failures,
          note: 'Anything already computed is still billed.',
        },
      };
    },
  },
];
