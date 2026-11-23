/**
 * Cost estimation.
 *
 * `POST /v1/jobs` has no dry-run and rejects `estimate_only` as an unknown
 * field, so `GET /v1/pricing/estimate` is the only way to know a price before
 * committing to it. It needs no credential, which means a caller can plan a
 * campaign before they have a key.
 *
 * submit_design calls this first, every time.
 */
import { call } from '../lib/upstream.ts';
import { ToolError } from '../lib/errors.ts';
import { type ToolDef, obj, str, int, num } from '../lib/tool.ts';

export interface Estimate {
  tool: string;
  total_residues: number;
  num_designs: number;
  cost_usd: number;
  per_design_usd: number;
  raw: Record<string, unknown>;
}

export async function estimate(
  auth: Record<string, string>,
  tool: string,
  totalResidues: number,
  opts: { num_designs?: number; budget_usd?: number },
): Promise<Estimate> {
  if (opts.num_designs !== undefined && opts.budget_usd !== undefined) {
    throw new ToolError('invalid_params', 'Give num_designs or budget_usd, never both. The API ignores budget_usd when a count is set.');
  }
  const data = await call('/pricing/estimate', auth, {
    params: {
      tool,
      total_residues: totalResidues,
      num_designs: opts.num_designs,
      budget_usd: opts.budget_usd,
    },
  });
  // Verified live: the estimate endpoint answers flat, not under `data`, with
  // `estimated_total_usd` and `per_design_usd`.
  const cost = Number(data.estimated_total_usd ?? 0);
  const n = Number(data.num_designs ?? opts.num_designs ?? 1);
  return {
    tool,
    total_residues: totalResidues,
    num_designs: n,
    cost_usd: cost,
    per_design_usd: Number(data.per_design_usd ?? (n > 0 ? cost / n : cost)),
    raw: data,
  };
}

export const pricingTools: ToolDef[] = [
  {
    name: 'estimate_cost',
    title: 'Estimate cost',
    description:
      'What a run would cost, before running it. Takes an engine, the target size in residues, and either a design count or a dollar budget. Spends nothing and needs no API key. This is the only dry run seq.design offers: submit_design has no estimate-only mode.',
    inputSchema: obj(
      {
        tool: str('Engine slug. See list_engines.'),
        total_residues: int('Total residues in the complex: target plus binder. Drives the price.', { minimum: 1 }),
        num_designs: int('How many designs to price. Give this or budget_usd, not both.', { minimum: 1 }),
        budget_usd: num('A dollar ceiling to convert into a design count instead.', { minimum: 0 }),
      },
      ['tool', 'total_residues'],
    ),
    readOnly: true,
    idempotent: true,
    handler: async (args, auth) => {
      const e = await estimate(auth, String(args.tool), Number(args.total_residues), {
        num_designs: args.num_designs === undefined ? undefined : Number(args.num_designs),
        budget_usd: args.budget_usd === undefined ? undefined : Number(args.budget_usd),
      });
      return {
        summary: {
          tool: e.tool,
          total_residues: e.total_residues,
          num_designs: e.num_designs,
          estimated_cost_usd: e.cost_usd,
          per_design_usd: e.per_design_usd,
          note: 'An estimate from the same pricing function a real submit uses. Actual cost is reported on the job.',
        },
      };
    },
  },
  {
    name: 'get_pricing',
    title: 'Price list',
    description: 'The whole rate card: per-design price for every engine, sampled at 150, 300, 600 and 1000 residues, with each engine\'s maximum complex size. Needs no API key.',
    inputSchema: obj({}),
    readOnly: true,
    idempotent: true,
    handler: async (_args, auth) => ({ summary: await call('/pricing', auth) }),
  },
];
