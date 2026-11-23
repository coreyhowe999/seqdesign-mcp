/**
 * The engine catalog.
 *
 * `get_engine` deliberately hoists two things out of the schema prose and into
 * named top-level fields, because getting either wrong produces a result that
 * looks fine and is wrong:
 *
 *   hotspot_numbering  — auth_seq_id vs ordinal_1_based, split across tools.
 *                        Sending ordinals to an auth_seq_id tool binds a real
 *                        epitope somewhere else on the protein.
 *   chains             — target A / binder B everywhere EXCEPT proteinhunter,
 *                        which reverses them.
 */
import { call } from '../lib/upstream.ts';
import { type ToolDef, obj, str, bool } from '../lib/tool.ts';

interface EngineRow {
  slug: string;
  name: string;
  description?: string;
  family?: string;
  enabled?: boolean;
  target_forms?: string[];
  hotspots_supported?: boolean;
  hotspot_numbering?: string | null;
}

export const catalogTools: ToolDef[] = [
  {
    name: 'list_engines',
    title: 'List engines',
    description:
      'List the design and structure-prediction engines available on seq.design, with their family and whether they are accepting jobs. Call get_engine for one engine\'s parameters, hotspot numbering and chain convention before submitting against it.',
    inputSchema: obj({
      family: str('Filter to one family: "binder-design" or "structure-prediction".'),
      include_disabled: bool('Include engines not currently accepting jobs. Default false.'),
    }),
    readOnly: true,
    idempotent: true,
    handler: async (args, auth) => {
      // The /tools envelope answers with `data` as a bare ARRAY, not an object.
      const data = await call<EngineRow[] | Record<string, unknown>>('/tools', auth, {
        params: { include_disabled: args.include_disabled ? 'true' : undefined },
      });
      let engines = (Array.isArray(data) ? data : ((data.tools ?? []) as EngineRow[])).slice();
      if (args.family) engines = engines.filter((e) => e.family === args.family);

      const byFamily: Record<string, string[]> = {};
      for (const e of engines) {
        (byFamily[e.family ?? 'other'] ??= []).push(e.slug);
      }
      return {
        summary: {
          count: engines.length,
          by_family: byFamily,
          // The list already carries the dialect, so a caller can see the
          // auth_seq_id / ordinal_1_based split without 23 follow-up calls.
          engines: engines.map((e) => ({
            slug: e.slug,
            name: e.name,
            family: e.family,
            enabled: e.enabled !== false,
            target_forms: e.target_forms,
            hotspots_supported: e.hotspots_supported,
            hotspot_numbering: e.hotspot_numbering ?? null,
            description: e.description,
          })),
        },
      };
    },
  },
  {
    name: 'get_engine',
    title: 'Describe an engine',
    description:
      'Full parameter schema for one engine, plus the two things that silently produce wrong results if assumed: which residue numbering its hotspots use, and which chain is the target. Read this before submit_design.',
    inputSchema: obj({ slug: str('Engine slug, e.g. "bindcraft", "rfpeptides", "boltz".') }, ['slug']),
    readOnly: true,
    idempotent: true,
    handler: async (args, auth) => {
      const slug = String(args.slug ?? '').trim();
      const data = await call(`/tools/${encodeURIComponent(slug)}`, auth);
      const schema = (data.schema ?? {}) as Record<string, unknown>;
      const hotspots = (schema.hotspots ?? {}) as Record<string, unknown>;
      const chains = (schema.chains ?? {}) as Record<string, unknown>;

      return {
        summary: {
          slug: data.slug,
          name: data.name,
          family: data.family,
          enabled: data.enabled,
          description: data.description,
          // Hoisted so a caller cannot miss them.
          hotspots_supported: hotspots.supported === true,
          hotspot_numbering: hotspots.supported === true ? hotspots.numbering ?? 'unknown' : null,
          hotspot_example: hotspots.example ?? null,
          target_chain: chains.target ?? null,
          binder_chain: chains.binder ?? null,
          chain_note: chains.notes ?? null,
          target_forms: schema.target_forms ?? null,
          target_notes: schema.target_notes ?? null,
          params: schema.params ?? [],
          tool_params: schema.tool_params ?? [],
          ignored_params: schema.ignored_params ?? [],
          constraints: schema.constraints ?? [],
        },
      };
    },
  },
];

/** Cached per request: submit_design needs the dialect without a second round trip. */
export async function engineSchema(slug: string, auth: Record<string, string>) {
  const data = await call(`/tools/${encodeURIComponent(slug)}`, auth);
  const schema = (data.schema ?? {}) as Record<string, unknown>;
  const hotspots = (schema.hotspots ?? {}) as Record<string, unknown>;
  const chains = (schema.chains ?? {}) as Record<string, unknown>;
  return {
    slug: String(data.slug ?? slug),
    enabled: data.enabled !== false,
    family: String(data.family ?? ''),
    hotspotsSupported: hotspots.supported === true,
    hotspotNumbering: (hotspots.numbering as string) ?? null,
    targetChain: (chains.target as string) ?? null,
    binderChain: (chains.binder as string) ?? null,
    targetForms: (schema.target_forms as string[]) ?? [],
  };
}
