/**
 * seq.design MCP server — remote, stateless, Streamable HTTP.
 *
 * Fronts https://public.seq.design/v1 so a design campaign can be planned, run,
 * read and LOOKED AT from a chat, rather than through a link out.
 *
 * Auth is pass-through: whichever credential arrives (`X-API-Key` preferred,
 * `Authorization` accepted, or `/k/<key>/mcp` for hosts that drop headers) is
 * forwarded upstream verbatim. This server stores no credentials.
 *
 * Result shape: every tool returns a small model-visible summary in `content`
 * and `structuredContent`, and any bulk payload — design rows, coordinates —
 * rides in result `_meta`, which the MCP Apps spec forwards to the view and
 * keeps out of model context.
 */
import { ToolError } from './lib/errors.ts';
import { readAuth, splitKeyPath, hasCredential, AUTH_HEADERS, UPSTREAM, type Auth } from './lib/upstream.ts';
import type { ToolDef } from './lib/tool.ts';
import { catalogTools } from './tools/catalog.ts';
import { pricingTools } from './tools/pricing.ts';
import { jobTools } from './tools/jobs.ts';
import { resultTools } from './tools/results.ts';
import { accountTools } from './tools/account.ts';
import { UI_RESOURCES } from './ui/index.ts';

/**
 * Protocol negotiation: echo back what the client asked for when we can speak
 * it, rather than announcing our own newest. Announcing a version the host does
 * not know gets the whole connector rejected with "protocol version is not
 * supported" and no tools load at all — which is a total outage, not a
 * degradation. Every method this server implements (initialize, tools/*,
 * resources/*) is stable across all of these.
 */
const SUPPORTED = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';
const SERVER_VERSION = '0.2.1';

function negotiate(requested: unknown): string {
  const want = typeof requested === 'string' ? requested : '';
  if (SUPPORTED.includes(want)) return want;
  // Unknown version: answer with the widely-implemented baseline rather than
  // something newer the caller may not accept.
  return DEFAULT_PROTOCOL;
}

const TOOLS: ToolDef[] = [
  ...catalogTools,
  ...pricingTools,
  ...jobTools,
  ...resultTools,
  ...accountTools,
];
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

/** Tools that need no credential, so a caller can plan before they have a key. */
const KEYLESS = new Set(['estimate_cost', 'get_pricing']);

type Json = Record<string, unknown>;

function describeTool(t: ToolDef): Json {
  const meta: Json = {};
  if (t.ui) {
    // Emit BOTH forms. `_meta.ui.resourceUri` is current; the flat
    // `_meta["ui/resourceUri"]` is deprecated but still what some hosts read,
    // and Anthropic's own SDK writes both. Nested-only means no widget on an
    // older host, silently.
    meta.ui = { resourceUri: t.ui.resourceUri, visibility: t.ui.visibility };
    meta['ui/resourceUri'] = t.ui.resourceUri;
  }
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: t.readOnly,
      destructiveHint: t.destructive ?? false,
      idempotentHint: t.idempotent ?? t.readOnly,
      openWorldHint: true,
    },
    ...(Object.keys(meta).length ? { _meta: meta } : {}),
  };
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function handleRpc(msg: Json, auth: Auth): Promise<Json | null> {
  const { method, id, params } = msg as { method: string; id?: unknown; params?: Json };
  if (id === undefined || id === null) return null; // notification

  switch (method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: negotiate(params?.protocolVersion),
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: 'seq.design', title: 'seq.design', version: SERVER_VERSION },
        instructions:
          'Protein design on seq.design. Plan a run with list_engines, get_engine and estimate_cost; submit_design spends money and reports the estimate first. ' +
          'Read a finished job with get_results, which returns distributions and a consensus ranking rather than raw rows, and get_structure for coordinates. ' +
          'Poll get_job and read `finished`, not `terminal`: the API leaves `terminal` false on cancelled jobs. ' +
          'Before using hotspots, read get_engine for that engine\'s numbering dialect and chain convention — they differ per engine and a wrong guess binds the wrong epitope.',
      });

    case 'ping':
      return rpcResult(id, {});

    case 'tools/list':
      return rpcResult(id, { tools: TOOLS.map(describeTool) });

    case 'resources/list':
      return rpcResult(id, {
        resources: UI_RESOURCES.map((r) => ({ uri: r.uri, name: r.name, title: r.title, description: r.description, mimeType: r.mimeType })),
      });

    case 'resources/read': {
      const uri = String(params?.uri ?? '');
      const r = UI_RESOURCES.find((x) => x.uri === uri);
      if (!r) return rpcError(id, -32602, `Unknown resource: ${uri}`);
      return rpcResult(id, { contents: [{ uri: r.uri, mimeType: r.mimeType, text: r.html() }] });
    }

    case 'tools/call': {
      const name = String(params?.name ?? '');
      const tool = TOOL_MAP.get(name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);

      if (!hasCredential(auth) && !KEYLESS.has(name)) {
        return rpcResult(id, toolFailure(new ToolError(
          'unauthorized',
          'No seq.design credential reached this server. Configure the connector with the header "X-API-Key: <your seq.design API key>", or use the URL form https://mcp.seq.design/k/<key>/mcp when the host will not send headers. ' +
          'Use X-API-Key rather than Authorization: some hosts reserve Authorization for their own connector auth.',
        )));
      }

      try {
        const args = (params?.arguments ?? {}) as Json;
        const out = await tool.handler(args, auth);
        const meta: Json = {};
        if (tool.ui) {
          meta.ui = { resourceUri: tool.ui.resourceUri, visibility: tool.ui.visibility };
          meta['ui/resourceUri'] = tool.ui.resourceUri;
        }
        // The bulk payload rides here, not in structuredContent: result _meta
        // is forwarded to the view and is not added to model context.
        if (out.payload) meta['seqdesign/payload'] = out.payload;

        // An artifact calling this connector sees structuredContent only, never
        // _meta, so `full` is how a viewer asks for the data it has to draw.
        const structured = args.full === true && out.payload
          ? { ...out.summary, payload: out.payload }
          : out.summary;

        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(out.summary) }],
          structuredContent: structured,
          ...(Object.keys(meta).length ? { _meta: meta } : {}),
        });
      } catch (e) {
        return rpcResult(id, toolFailure(e));
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/** A tool-level failure: isError plus a machine-readable body to branch on. */
function toolFailure(e: unknown): Json {
  const err =
    e instanceof ToolError
      ? e
      : new ToolError('internal', `Unexpected failure: ${(e as Error)?.message ?? String(e)}`);
  const failure = err.toFailure();
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(failure) }],
    structuredContent: failure,
  };
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { key: pathKey, rest: path } = splitKeyPath(url.pathname);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (path === '/health') {
      // Echo WHICH credential headers arrived, never their values: the only way
      // to tell from outside whether a host stripped or replaced one.
      const seen = Object.fromEntries(
        AUTH_HEADERS.map((h) => [h, request.headers.get(h)?.length ?? 0]).filter(([, n]) => n),
      );
      return Response.json(
        {
          ok: true,
          version: SERVER_VERSION,
          protocols: SUPPORTED,
          tools: TOOLS.length,
          resources: UI_RESOURCES.length,
          upstream: UPSTREAM,
          auth_headers_seen: seen,
          key_in_path: Boolean(pathKey),
          credential: hasCredential(readAuth(request, pathKey)) ? 'present' : 'absent',
        },
        { headers: CORS },
      );
    }

    if (path !== '/mcp') {
      return Response.json(
        { error: 'Not found. The MCP endpoint is /mcp, or /k/<api-key>/mcp when a host will not send headers.' },
        { status: 404, headers: CORS },
      );
    }

    // Stateless: no session to resume, so an SSE GET has nothing to stream.
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: CORS });

    const auth = readAuth(request, pathKey);

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json(rpcError(null, -32700, 'Parse error'), { status: 400, headers: CORS });
    }

    if (Array.isArray(payload)) {
      const out = (await Promise.all(payload.map((m) => handleRpc(m as Json, auth)))).filter(Boolean);
      if (!out.length) return new Response(null, { status: 202, headers: CORS });
      return Response.json(out, { headers: CORS });
    }

    const out = await handleRpc(payload as Json, auth);
    if (!out) return new Response(null, { status: 202, headers: CORS });
    return Response.json(out, { headers: CORS });
  },
};
