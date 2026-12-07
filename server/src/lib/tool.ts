/**
 * The tool contract.
 *
 * Every handler returns a `ToolOutput` that is explicit about who sees what:
 *
 *   summary  -> the model. Small, stable, enough to reason and answer with.
 *   payload  -> the widget only, via result `_meta`. Unbounded-ish, never read
 *               into the conversation.
 *
 * Why `_meta` and not `structuredContent` for the bulk: the MCP Apps spec
 * forwards the whole CallToolResult to the view, and the draft is explicit that
 * result `_meta` is NOT added to model context while `structuredContent` is.
 * So `_meta` is the only channel that keeps 984 design rows (or a protein's
 * coordinates) out of the transcript. `structuredContent` carries the summary,
 * which the model is meant to read anyway.
 */
import type { Auth } from './upstream.ts';

export interface ToolOutput {
  /** Model-visible. Keep it small and keep its shape stable. */
  summary: Record<string, unknown>;
  /** Widget-only bulk data. Omit when there is no widget. */
  payload?: Record<string, unknown>;
}

/**
 * `full: true` copies the payload into structuredContent as well.
 *
 * Needed because the two view mechanisms read different fields. An MCP App
 * widget receives the whole CallToolResult including `_meta`; a published
 * artifact calling the connector sees only `structuredContent` and never
 * `_meta`. So a page that renders through the artifact path has to ask for the
 * payload explicitly — and an assistant reading the same tool should not, since
 * it puts every row in the conversation.
 */
export const FULL_PARAM = {
  full: {
    type: 'boolean',
    description:
      'Also return the full payload (rows, or coordinates) in structuredContent. Set this when a viewer is calling the tool directly and needs the data to draw. Leave it off when an assistant is reading the result: it puts the entire payload into the conversation.',
  },
};

export interface UiBinding {
  /** `ui://seqdesign/<name>/v<n>` */
  resourceUri: string;
  /**
   * `"model"` lets the agent call it; `"app"` lets the widget call it back.
   * Declare both on anything whose payload might exceed a host's inline limit
   * (~150k chars on claude.ai), because fetch-on-demand from the widget is the
   * documented way out and `["model"]` alone forecloses it.
   */
  visibility: Array<'model' | 'app'>;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** False only for tools that change state or spend money. */
  readOnly: boolean;
  /** True only for tools that destroy or supersede something. */
  destructive?: boolean;
  /** True when calling twice with the same input is the same as calling once. */
  idempotent?: boolean;
  /** Present on tools that mount a view. */
  ui?: UiBinding;
  handler: (args: Record<string, unknown>, auth: Auth) => Promise<ToolOutput>;
}

/* ---------- schema helpers ---------- */

export const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
export const int = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'integer', description, ...extra });
export const num = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'number', description, ...extra });
export const bool = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'boolean', description, ...extra });
export const obj = (properties: Record<string, unknown>, required?: string[]) => ({
  type: 'object',
  properties,
  ...(required?.length ? { required } : {}),
});

/* ---------- argument coercion ---------- */

export function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new Error(`"${key}" is required and must be a non-empty string.`);
  }
  return v.trim();
}

export function optInt(args: Record<string, unknown>, key: string, fallback?: number): number | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/* ---------- summary statistics ---------- */

export interface Distribution {
  n: number;
  min: number;
  p25: number;
  median: number;
  p75: number;
  max: number;
  mean: number;
}

/**
 * Describe one metric column. Returns null when there is nothing to describe,
 * which for these engines is common: a results row carries ~60 columns and most
 * are null or constant for any given tool.
 */
export function describe(values: unknown[]): Distribution | null {
  const xs = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length < 2) return null;
  const at = (q: number) => xs[Math.min(xs.length - 1, Math.max(0, Math.round(q * (xs.length - 1))))];
  const r = (x: number) => Math.round(x * 1e4) / 1e4;
  return {
    n: xs.length,
    min: r(xs[0]),
    p25: r(at(0.25)),
    median: r(at(0.5)),
    p75: r(at(0.75)),
    max: r(xs[xs.length - 1]),
    mean: r(xs.reduce((a, b) => a + b, 0) / xs.length),
  };
}

/** Columns that must never reach a summary, a widget or a screen. */
export const SENSITIVE_COLUMNS = new Set(['sequence']);

/** Row plumbing: numeric and varying, so a naive "interesting column" pass keeps it. */
export const PLUMBING_COLUMNS = new Set([
  'id', 'experiment_id', 'job_id', 'run_id', 'combination_id', 'scoring_stage_version',
  'root_backbone_id', 'parent_design_id', 'structure_path', 'structure_key',
  'chain_map', 'hotspot_map', 'trim_map', 'rmsd_chain_map', 'extra_metrics',
]);

/** Metric columns worth leading with, best first. Anything else sorts after. */
export const PREFERRED_METRICS = [
  'iptm', 'i_ptm', 'ipsae', 'ipsae_mean', 'plddt', 'i_plddt', 'binder_plddt',
  'ptm', 'pae', 'i_pae', 'rmsd', 'binder_rmsd', 'binding_energy', 'pdockq',
  'confidence_score', 'sc_dockq', 'hotspot_coverage', 'sasa', 'final_rank',
  'liability_score', 'liability_num_violations',
];

/**
 * Pick the metric columns actually worth showing for this pool: numeric,
 * populated, and varying. A column that is constant across every design cannot
 * rank anything, and ipSAE in particular is frequently exactly 0.0 for a whole
 * pool.
 */
export function liveMetrics(rows: Record<string, unknown>[], limit = 12): string[] {
  if (!rows.length) return [];
  const keys = Object.keys(rows[0]).filter((k) => !SENSITIVE_COLUMNS.has(k) && !PLUMBING_COLUMNS.has(k) && k !== 'design_id');
  const live = keys.filter((k) => {
    const seen = new Set<number>();
    let any = false;
    for (const r of rows) {
      const v = r[k];
      if (v === null || v === undefined || v === '') continue;
      if (typeof v !== 'number') return false;
      any = true;
      seen.add(v);
      if (seen.size > 1) break;
    }
    return any && seen.size > 1;
  });
  live.sort((a, b) => {
    const ia = PREFERRED_METRICS.indexOf(a);
    const ib = PREFERRED_METRICS.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  return live.slice(0, limit);
}

/** Strip columns that must never leave the server, in place of the caller forgetting. */
export function scrub(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (!SENSITIVE_COLUMNS.has(k)) out[k] = v;
  }
  return out;
}
