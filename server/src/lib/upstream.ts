/**
 * The seq.design REST client.
 *
 * Auth is pass-through: whichever credential header arrived is forwarded
 * verbatim and never stored. Some endpoints (`/v1/pricing*`) need no key at
 * all, which is what makes cost estimation available before a caller has
 * authenticated.
 */
import { ToolError, codeForStatus } from './errors.ts';

export const UPSTREAM = 'https://public.seq.design/v1';
export const UA = 'seqdesign-mcp/0.2';

/** Headers forwarded upstream. `X-API-Key` is preferred: see readAuth. */
export type Auth = Record<string, string>;

export const AUTH_HEADERS = ['x-api-key', 'authorization'];

/**
 * `/k/<key>/mcp` behaves exactly like `/mcp` with an `X-API-Key` header. Some
 * hosts drop or rewrite custom headers on an MCP connector and give no way to
 * see that they did; a path segment always survives. Paths are logged where
 * headers are not, so a key used this way should be read-scoped and rotated.
 */
export function splitKeyPath(pathname: string): { key?: string; rest: string } {
  const m = /^\/k\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) return { rest: pathname };
  return { key: decodeURIComponent(m[1]), rest: m[2] || '/mcp' };
}

export function readAuth(req: Request, pathKey?: string): Auth {
  const out: Auth = {};
  for (const name of AUTH_HEADERS) {
    const v = req.headers.get(name);
    if (v && v.trim()) out[name] = v.trim();
  }
  // A header, where one arrives, wins over the path.
  if (pathKey && !out['x-api-key'] && !out['authorization']) out['x-api-key'] = pathKey;
  return out;
}

export const hasCredential = (auth: Auth) => Object.keys(auth).length > 0;

/**
 * Repair UTF-8-read-as-latin1 in upstream prose. `/v1/openapi.yaml` and several
 * tool descriptions carry it, and without this it lands verbatim in the tool
 * descriptions a model reads.
 */
const MOJIBAKE: Array<[RegExp, string]> = [
  [/â€”/g, '—'], [/â€™/g, '’'],
  [/â€œ/g, '“'], [/â€/g, '”'],
  [/â€‘/g, '‘'], [/â€¦/g, '…'],
  [/Ã¥/g, 'å'], [/â€–/g, '–'],
];
export function clean<T>(value: T): T {
  if (typeof value === 'string') {
    let out: string = value;
    for (const [re, to] of MOJIBAKE) out = out.replace(re, to);
    return out as unknown as T;
  }
  if (Array.isArray(value)) return value.map(clean) as unknown as T;
  if (value && typeof value === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) o[k] = clean(v);
    return o as unknown as T;
  }
  return value;
}

function query(params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

interface CallOptions {
  method?: 'GET' | 'POST';
  params?: Record<string, unknown>;
  body?: unknown;
  /**
   * True when a failed call may still have taken effect upstream — a submit,
   * for instance. Network-level failures on these become `indeterminate` so a
   * caller never retries something that might already have billed.
   */
  mutating?: boolean;
}

/** Call the REST API and return its `data` envelope. */
export async function call<T = Record<string, unknown>>(path: string, auth: Auth, opts: CallOptions = {}): Promise<T> {
  const url = `${UPSTREAM}${path}${query(opts.params)}`;
  const init: RequestInit = {
    method: opts.method ?? 'GET',
    headers: {
      ...auth,
      'User-Agent': UA,
      Accept: 'application/json',
      ...(opts.body !== undefined && { 'Content-Type': 'application/json' }),
    },
    ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
  };

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new ToolError(
      opts.mutating ? 'indeterminate' : 'unavailable',
      opts.mutating
        ? `seq.design could not be reached and the request may still have been accepted. Check with list_jobs before retrying. (${(e as Error).message})`
        : `seq.design could not be reached: ${(e as Error).message}`,
    );
  }

  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ToolError(
      res.ok ? 'internal' : codeForStatus(res.status),
      `seq.design returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`,
      undefined,
      res.status,
    );
  }

  if (!res.ok) {
    const err = (body.error ?? {}) as Record<string, unknown>;
    const code = (err.code as string) || codeForStatus(res.status);
    // The API attaches useful specifics to some failures (budget_exceeded
    // carries estimated_cents and the cap; invalid_params carries per-field
    // problems). Pass them through rather than flattening to a string.
    const { code: _c, message: _m, ...details } = err as Record<string, unknown>;
    throw new ToolError(
      code as never,
      (err.message as string) || `seq.design returned HTTP ${res.status}.`,
      Object.keys(details).length ? details : undefined,
      res.status,
    );
  }

  return clean((body.data ?? body)) as T;
}

/** Call an endpoint that returns text rather than a JSON envelope. */
export async function callText(path: string, auth: Auth, params?: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${UPSTREAM}${path}${query(params)}`, {
    headers: { ...auth, 'User-Agent': UA },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new ToolError(codeForStatus(res.status), `seq.design returned HTTP ${res.status}: ${text.slice(0, 200)}`, undefined, res.status);
  }
  return text;
}

/**
 * Download an R2 object. Structure files are stored gzipped and served as
 * `application/octet-stream` with no `Content-Encoding`, so fetch() will not
 * decompress them and we have to do it explicitly.
 */
export async function downloadText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new ToolError(codeForStatus(res.status), `Could not download coordinates (HTTP ${res.status}).`, undefined, res.status);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }
  return new TextDecoder().decode(bytes);
}
