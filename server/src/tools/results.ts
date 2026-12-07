/**
 * Reading a finished job.
 *
 * `/dataframe` rather than `/results`. The older endpoint returns ~60 flat
 * columns where `null` is four-ways ambiguous; the dataframe answers that
 * directly in `summary` (not_produced / broken / unreliable / not_applicable),
 * ships the consensus ranking, a per-metric `metric_contract` saying which
 * numbers are comparable across engines, and a `handoff` block that names the
 * plots worth drawing. All of that is passed through rather than re-derived.
 *
 * One hazard: `consensus.designs[].design_key` IS the raw peptide sequence, and
 * `rows[].sequence` obviously is. Both are scrubbed out of anything the model
 * sees. Sequences reach the widget, which is not model context, and never the
 * transcript.
 */
import { call, downloadText } from '../lib/upstream.ts';
import { ToolError, capExceeded } from '../lib/errors.ts';
import { type ToolDef, obj, str, int, optInt, scrub, describe, FULL_PARAM } from '../lib/tool.ts';

/** `/dataframe` caps at 500 rows per page. */
export const PAGE_MAX = 500;
/** Decompressed coordinate ceiling, so one bad design cannot blow a response. */
const MAX_STRUCTURE_BYTES = 4 * 1024 * 1024;

export interface Frame {
  experiment_id: string;
  tool: string;
  total: number;
  rows: Record<string, unknown>[];
  summary: Record<string, unknown>;
  consensus: Record<string, unknown>;
  metric_contract: Record<string, unknown>[];
  sort: Record<string, unknown>;
  handoff: Record<string, unknown>;
}

export async function fetchFrame(
  auth: Record<string, string>,
  jobId: string,
  limit: number,
  offset: number,
): Promise<Frame> {
  const d = await call(`/jobs/${encodeURIComponent(jobId)}/dataframe`, auth, {
    params: { format: 'json', limit: Math.min(limit, PAGE_MAX), offset },
  });
  return {
    experiment_id: String(d.experiment_id ?? jobId),
    tool: String(d.tool ?? ''),
    total: Number(d.total ?? 0),
    rows: (d.rows ?? []) as Record<string, unknown>[],
    summary: (d.summary ?? {}) as Record<string, unknown>,
    consensus: (d.consensus ?? {}) as Record<string, unknown>,
    metric_contract: (d.metric_contract ?? []) as Record<string, unknown>[],
    sort: (d.sort ?? {}) as Record<string, unknown>,
    handoff: (d.handoff ?? {}) as Record<string, unknown>,
  };
}

/** Flatten a dataframe row's nested `metrics` up to the top level for charting. */
export function flattenRow(row: Record<string, unknown>): Record<string, unknown> {
  const metrics = (row.metrics ?? {}) as Record<string, unknown>;
  const flat: Record<string, unknown> = { design_id: row.design_id, tool: row.tool, cycle: row.cycle, sequence_length: row.sequence_length };
  for (const [k, v] of Object.entries(metrics)) {
    // A metric can arrive as a bare number or as {value, status, ...}.
    flat[k] = v !== null && typeof v === 'object' && 'value' in (v as object) ? (v as Record<string, unknown>).value : v;
  }
  return flat;
}

/**
 * Consensus entries key on the sequence. Re-key them on design_id so a ranking
 * can be reported without putting sequences in the transcript.
 */
function safeConsensus(consensus: Record<string, unknown>, topN: number) {
  const designs = (consensus.designs ?? []) as Record<string, unknown>[];
  const ranked = designs
    .filter((d) => d.rank !== null && d.rank !== undefined)
    .sort((a, b) => Number(a.rank) - Number(b.rank))
    .slice(0, topN);
  const pick = ranked.length ? ranked : designs.slice(0, topN);
  return {
    scope: consensus.scope,
    partial: consensus.partial,
    engines: consensus.engines,
    sc_dockq_floor: consensus.sc_dockq_floor,
    notes: consensus.notes,
    designs_on_page: consensus.designs_on_page,
    top: pick.map((d) => ({
      // design_key is the sequence. Never surface it.
      design_id: ((d.members ?? []) as Record<string, unknown>[])[0]?.design_id ?? null,
      rank: d.rank,
      consensus_ipsae_z: d.consensus_ipsae_z,
      basis: d.basis,
      engines_scored: d.engines_scored,
      sc_dockq_min: d.sc_dockq_min,
      rank_eligible: d.rank_eligible,
      length_class: d.length_class,
      modality: d.modality,
      cohort_n: d.cohort_n,
    })),
  };
}

export const resultTools: ToolDef[] = [
  {
    name: 'get_results',
    title: 'Design results',
    description:
      'Per-design metrics for a job, with the platform\'s own read on them: which metrics this engine did not produce, which are unreliable, which are comparable across engines, and the consensus ranking. Returns distributions and the top designs; the full rows go to the viewer, not into the conversation. Use show_designs to look at them.',
    inputSchema: obj(
      {
        job_id: str('Experiment / job id.'),
        limit: int(`Rows to read. Default 500, which is the API maximum per page.`, { minimum: 1, maximum: PAGE_MAX }),
        offset: int('Offset for paging through a job with more rows than one page.', { minimum: 0 }),
        top: int('How many ranked designs to name in the summary. Default 10.', { minimum: 1, maximum: 50 }),
        ...FULL_PARAM,
      },
      ['job_id'],
    ),
    readOnly: true,
    idempotent: true,
    ui: { resourceUri: 'ui://seqdesign/designs/v1', visibility: ['model', 'app'] },
    handler: async (args, auth) => {
      const jobId = String(args.job_id);
      const limit = optInt(args, 'limit', PAGE_MAX)!;
      const offset = optInt(args, 'offset', 0)!;
      const topN = optInt(args, 'top', 10)!;

      const frame = await fetchFrame(auth, jobId, limit, offset);
      if (!frame.rows.length) {
        return {
          summary: {
            job_id: jobId,
            tool: frame.tool,
            total: frame.total,
            rows_returned: 0,
            note: 'No result rows. The job may still be running, or it finished with zero accepted designs. Check get_job outcome.',
          },
        };
      }

      const flat = frame.rows.map(flattenRow);
      const produced = (frame.summary.not_produced ?? []) as string[];
      const unreliable = (frame.summary.unreliable ?? []) as string[];
      const na = (frame.summary.not_applicable ?? []) as string[];
      const dead = new Set([...produced, ...na]);

      // The platform already says which metrics are real for this engine, so
      // use that rather than guessing from the data.
      const metricNames = frame.metric_contract
        .map((m) => String(m.field))
        .filter((f) => !dead.has(f));
      const distributions: Record<string, unknown> = {};
      for (const name of metricNames) {
        const d = describe(flat.map((r) => r[name]));
        if (d) distributions[name] = d;
      }

      const comparable = (frame.sort.cross_tool_comparable ?? []) as string[];

      return {
        summary: {
          job_id: frame.experiment_id,
          tool: frame.tool,
          total: frame.total,
          rows_returned: frame.rows.length,
          partial: frame.total > frame.rows.length,
          ...(frame.total > frame.rows.length
            ? { paging_note: `Showing ${frame.rows.length} of ${frame.total}. The consensus ranking is standardised against this page only — read the whole frame to rank the pool.` }
            : {}),
          metrics_produced: metricNames,
          metrics_not_produced: produced,
          metrics_unreliable: unreliable,
          metrics_not_applicable: na,
          cross_tool_comparable: comparable,
          distributions,
          consensus: safeConsensus(frame.consensus, topN),
          sort: frame.sort,
          suggested_plots: (frame.handoff.plots ?? []) as unknown[],
          results_url: frame.handoff.results_url ?? null,
          note: 'Sequences are deliberately absent from this summary. The viewer receives them.',
        },
        payload: {
          kind: 'designs',
          job_id: frame.experiment_id,
          tool: frame.tool,
          total: frame.total,
          rows: flat,
          metric_contract: frame.metric_contract,
          frame_summary: frame.summary,
          suggested_plots: frame.handoff.plots ?? [],
        },
      };
    },
  },
  {
    name: 'list_structures',
    title: 'List structures',
    description: 'Structure records for a job: design ids and download links, no coordinates. Note that result rows and structures are not one-to-one — a job can have 984 rows and far fewer structures. Join on design_id.',
    inputSchema: obj({ job_id: str('Experiment / job id.'), limit: int('Max records.', { minimum: 1 }) }, ['job_id']),
    readOnly: true,
    idempotent: true,
    handler: async (args, auth) => {
      const d = await call(`/jobs/${encodeURIComponent(String(args.job_id))}/structures`, auth, {
        params: { limit: optInt(args, 'limit', 100) },
      });
      const structures = (d.structures ?? []) as Record<string, unknown>[];
      return {
        summary: {
          job_id: d.experiment_id,
          tool: d.tool,
          total: d.total,
          returned: structures.length,
          // Everything except the sequence, which belongs to the viewer.
          structures: structures.map((s) => ({
            design_id: s.design_id,
            has_coordinates: Boolean(s.structure_url || s.structure_fetch_url),
            link_status: s.link_status,
            key_status: s.key_status,
            hotspots: s.hotspots,
            viewer_url: s.viewer_url,
          })),
        },
      };
    },
  },
  {
    name: 'get_structure',
    title: 'Load coordinates',
    description:
      'Coordinate text for one design, gunzipped and ready for a viewer. Select by design_id, which is the only reliable join between result rows and structures.',
    inputSchema: obj(
      {
        job_id: str('Experiment / job id.'),
        design_id: str('The design_id from a results row or a list_structures record.'),
        index: int('Fallback: 0-based index into the job\'s structure list.', { minimum: 0 }),
      },
      ['job_id'],
    ),
    readOnly: true,
    idempotent: true,
    ui: { resourceUri: 'ui://seqdesign/structure/v1', visibility: ['model', 'app'] },
    handler: async (args, auth) => {
      const jobId = String(args.job_id);
      const d = await call(`/jobs/${encodeURIComponent(jobId)}/structures`, auth, { params: { limit: 500 } });
      const structures = (d.structures ?? []) as Record<string, unknown>[];
      if (!structures.length) {
        throw new ToolError('not_found', 'This job has no structures. It may still be running, or it finished with zero accepted designs.', { job_id: jobId });
      }

      let pick: Record<string, unknown> | undefined;
      if (args.design_id) {
        pick = structures.find((s) => s.design_id === args.design_id);
        if (!pick) {
          throw new ToolError('not_found', `No structure for design_id "${args.design_id}".`, {
            job_id: jobId,
            structures_available: structures.length,
          });
        }
      } else {
        const i = optInt(args, 'index', 0)!;
        if (i < 0 || i >= structures.length) {
          throw capExceeded('index', i, structures.length - 1, { job_id: jobId });
        }
        pick = structures[i];
      }

      // structure_fetch_url is frequently empty; structure_url is the direct
      // R2 object and is what actually resolves.
      const url = (pick.structure_url || pick.structure_fetch_url) as string | undefined;
      if (!url) {
        throw new ToolError('not_found', 'That structure record carries no download URL.', { keys: Object.keys(pick) });
      }

      const text = await downloadText(url);
      if (text.length > MAX_STRUCTURE_BYTES) {
        throw capExceeded('structure', text.length, MAX_STRUCTURE_BYTES, { design_id: pick.design_id });
      }

      const stem = String(pick.structure_key || url).split('?')[0].toLowerCase().replace(/\.gz$/, '');
      const format = stem.endsWith('.cif') || stem.endsWith('.mmcif') ? 'mmcif' : 'pdb';

      return {
        summary: {
          job_id: jobId,
          design_id: pick.design_id,
          format,
          bytes: text.length,
          viewer_url: pick.viewer_url ?? null,
          note: 'Coordinates are in the result metadata, not in this summary.',
        },
        payload: { kind: 'structure', job_id: jobId, design_id: pick.design_id, format, content: text, hotspots: pick.hotspots ?? null },
      };
    },
  },
];
