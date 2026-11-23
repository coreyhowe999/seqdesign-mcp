/**
 * End-to-end smoke test: drives the Worker's fetch handler over real JSON-RPC
 * against the live seq.design API. Node 22 supplies every global the Workers
 * runtime does (fetch, Blob, DecompressionStream, Response.json).
 *
 *   node --experimental-strip-types scripts/smoke.ts [job_id]
 *
 * Reads SEQDESIGN_API_KEY from the environment, or from the file named by
 * SEQDESIGN_ENV_FILE. Override the variable name with SEQDESIGN_KEY_VAR.
 *
 * Submits nothing. The only write path exercised is submit_design's VALIDATION,
 * which rejects before anything reaches the API.
 *
 * Prints shapes and counts only: never a sequence, never coordinates.
 */
import { readFileSync, existsSync } from 'node:fs';
import worker from '../server/src/index.ts';

const JOB = process.argv[2] ?? 'c870f9cd-d9d5-4bff-85cd-b4653f0ff112';

// An env file can hold keys for more than one seq.design account, so take the
// NAMED variable rather than the first thing that looks like a key: a key from
// the wrong account authenticates fine and then 404s on every job.
const KEY_VAR = process.env.SEQDESIGN_KEY_VAR ?? 'SEQDESIGN_API_KEY';
const ENV_FILE = process.env.SEQDESIGN_ENV_FILE;

function key(): string {
  if (process.env[KEY_VAR]) return process.env[KEY_VAR] as string;
  if (ENV_FILE && existsSync(ENV_FILE)) {
    for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = new RegExp(`^${KEY_VAR}=(.*)$`).exec(line.trim());
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    }
  }
  throw new Error(`No ${KEY_VAR}. Set it, or point SEQDESIGN_ENV_FILE at a file that defines it.`);
}

const KEY = key();
let id = 0;
let failures = 0;
let section = '';

function head(s: string) { section = s; console.log(`\n${s}`); }
function check(label: string, cond: boolean, detail = '') {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
  if (!cond) failures++;
}

async function rpc(method: string, params?: unknown, auth: Record<string, string> = { 'X-API-Key': KEY }) {
  const res = await worker.fetch(
    new Request('https://mcp.seq.design/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }),
  );
  return (await res.json()) as any;
}

async function call(tool: string, args: Record<string, unknown> = {}, auth?: Record<string, string>) {
  const r = await rpc('tools/call', { name: tool, arguments: args }, auth);
  if (r.error) throw new Error(`rpc error: ${r.error.message}`);
  return {
    ok: !r.result?.isError,
    summary: r.result?.structuredContent,
    meta: r.result?._meta,
    text: r.result?.content?.[0]?.text ?? '',
  };
}

console.log(`\nseq.design MCP smoke test — job ${JOB}`);

head('initialize');
const init = await rpc('initialize', { protocolVersion: '2026-07-28' });
check('protocolVersion', !!init.result?.protocolVersion, init.result?.protocolVersion);
check('declares tools + resources', !!init.result?.capabilities?.tools && !!init.result?.capabilities?.resources);
check('instructions mention the `finished` trap', /finished/.test(init.result?.instructions ?? ''));

head('tools/list');
const list = await rpc('tools/list');
const tools = list.result?.tools ?? [];
check('tool count', tools.length === 12, String(tools.length));
check('all have an inputSchema', tools.every((t: any) => t.inputSchema?.type === 'object'));
check('all carry annotations', tools.every((t: any) => typeof t.annotations?.readOnlyHint === 'boolean'));
const writes = tools.filter((t: any) => t.annotations.readOnlyHint === false).map((t: any) => t.name).sort();
check('exactly the billing/mutating tools are readOnly:false', JSON.stringify(writes) === JSON.stringify(['cancel_job', 'submit_design']), writes.join(','));
check('no key-management tool is exposed', !tools.some((t: any) => /key/i.test(t.name)));

const uiTools = tools.filter((t: any) => t._meta?.ui);
check('UI tools present', uiTools.length === 2, uiTools.map((t: any) => t.name).join(','));
check('every UI tool emits the NESTED meta key', uiTools.every((t: any) => typeof t._meta.ui.resourceUri === 'string'));
check('every UI tool ALSO emits the deprecated FLAT key', uiTools.every((t: any) => typeof t._meta['ui/resourceUri'] === 'string'));
check('nested and flat agree', uiTools.every((t: any) => t._meta.ui.resourceUri === t._meta['ui/resourceUri']));
check('UI tools allow widget callbacks', uiTools.every((t: any) => (t._meta.ui.visibility ?? []).includes('app')));

head('resources');
const res = await rpc('resources/list');
const resources = res.result?.resources ?? [];
check('two widget resources', resources.length === 2, resources.map((r: any) => r.uri).join(' '));
check('ui:// scheme', resources.every((r: any) => r.uri.startsWith('ui://seqdesign/')));
check('mcp-app MIME', resources.every((r: any) => r.mimeType === 'text/html;profile=mcp-app'));
check('every tool resourceUri resolves', uiTools.every((t: any) => resources.some((r: any) => r.uri === t._meta.ui.resourceUri)));

for (const r of resources) {
  const read = await rpc('resources/read', { uri: r.uri });
  const html = read.result?.contents?.[0]?.text ?? '';
  check(`${r.name}: served`, html.length > 2000, `${(html.length / 1024).toFixed(0)} KB`);
  check(`${r.name}: is a full document`, /^<!doctype html>/i.test(html));
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  check(`${r.name}: scripts on an allowed CDN`, srcs.every((u) => u.startsWith('https://cdn.jsdelivr.net/npm/')), `${srcs.length} script(s)`);
  check(`${r.name}: registers its listener before announcing ready`,
    html.indexOf('addEventListener("message"') < html.indexOf('ui/notifications/initialized'));
  check(`${r.name}: has a no-data state`, html.includes('__noData'));
}

head('auth handling');
const noAuth = await call('get_job', { job_id: JOB }, {});
check('authed tool refuses with no credential', !noAuth.ok && noAuth.summary?.code === 'unauthorized');
check('the refusal names X-API-Key', /X-API-Key/.test(noAuth.summary?.message ?? ''));
const keyless = await call('get_pricing', {}, {});
check('keyless tool works with no credential', keyless.ok, 'get_pricing');
const badAuth = await call('get_job', { job_id: JOB }, { 'X-API-Key': 'not-a-real-key' });
check('bad credential is a clean failure', !badAuth.ok && typeof badAuth.summary?.code === 'string', badAuth.summary?.code);
check('failures carry a retry flag', typeof badAuth.summary?.retry === 'boolean');

head('catalog + pricing');
const engines = await call('list_engines');
check('engines listed', (engines.summary?.engines ?? []).length > 15, String(engines.summary?.count));
const bc = await call('get_engine', { slug: 'bindcraft' });
check('hotspot dialect hoisted', bc.summary?.hotspot_numbering === 'auth_seq_id', String(bc.summary?.hotspot_numbering));
check('chain convention hoisted', bc.summary?.target_chain === 'A' && bc.summary?.binder_chain === 'B');
const ph = await call('get_engine', { slug: 'proteinhunter' });
check('proteinhunter reversal is visible', ph.summary?.target_chain === 'B' && ph.summary?.binder_chain === 'A',
  `target=${ph.summary?.target_chain} binder=${ph.summary?.binder_chain}`);
const est = await call('estimate_cost', { tool: 'rfpeptides', total_residues: 200, num_designs: 10 }, {});
check('estimate priced without a key', est.ok && est.summary?.estimated_cost_usd > 0, `$${est.summary?.estimated_cost_usd}`);
check('per-design price returned', est.summary?.per_design_usd > 0, `$${est.summary?.per_design_usd}`);

head('account');
const credits = await call('get_credits');
check('credits read', credits.ok);
check('key caps surfaced', typeof credits.summary?.key_limits?.max_run_usd === 'number', `$${credits.summary?.key_limits?.max_run_usd}/run`);

head('jobs');
const jobs = await call('list_jobs', { limit: 5 });
check('jobs listed', (jobs.summary?.jobs ?? []).length > 0, String(jobs.summary?.count));
check('each job reports computed `finished`', (jobs.summary?.jobs ?? []).every((j: any) => typeof j.finished === 'boolean'));
const job = await call('get_job', { job_id: JOB });
check('status present', !!job.summary?.status, job.summary?.status);
check('`finished` computed', job.summary?.finished === true);

head('submit validation (nothing is submitted)');
const noTarget = await call('submit_design', { tool: 'rfpeptides' });
check('missing target refused', !noTarget.ok && noTarget.summary?.code === 'invalid_params');
const twoTargets = await call('submit_design', { tool: 'bindcraft', target_pdb_id: '5O45', target_sequence: 'ACDE' });
check('two target forms refused', !twoTargets.ok && /exactly one/i.test(twoTargets.summary?.message ?? ''));
const bothCounts = await call('submit_design', { tool: 'bindcraft', target_pdb_id: '5O45', num_designs: 4, budget_usd: 5 });
check('count + budget refused', !bothCounts.ok && /never both/i.test(bothCounts.summary?.message ?? ''));
const wrongForm = await call('submit_design', { tool: 'bindcraft', target_sequence: 'ACDEFGHIK' });
check('wrong target form for the engine refused', !wrongForm.ok, wrongForm.summary?.code);
const noHotspots = await call('submit_design', { tool: 'boltz', target_pdb_id: '5O45', hotspots: 'A58' });
check('hotspots on an engine that takes none refused', !noHotspots.ok && /does not take hotspots/i.test(noHotspots.summary?.message ?? ''));

head('results');
const r = await call('get_results', { job_id: JOB, limit: 200 });
check('summary returned', r.ok && r.summary?.rows_returned > 0, `${r.summary?.rows_returned} of ${r.summary?.total}`);
check('distributions computed', Object.keys(r.summary?.distributions ?? {}).length > 0, Object.keys(r.summary?.distributions ?? {}).join(','));
check('not-produced metrics named', (r.summary?.metrics_not_produced ?? []).length > 0, (r.summary?.metrics_not_produced ?? []).join(','));
check('consensus passed through', !!r.summary?.consensus);
check('suggested plots passed through', (r.summary?.suggested_plots ?? []).length > 0, `${(r.summary?.suggested_plots ?? []).length} plots`);
check('rows went to _meta, not the summary', !!r.meta?.['seqdesign/payload']?.rows && !(r.summary as any).rows);
check('payload carries every row', (r.meta?.['seqdesign/payload']?.rows ?? []).length === r.summary?.rows_returned);

// The whole point of the summary/payload split.
const summaryText = JSON.stringify(r.summary);
check('NO sequence in the model-visible summary', !/"sequence"/.test(summaryText));
check('NO design_key (which IS a sequence) in the summary', !/design_key/.test(summaryText));
const top = r.summary?.consensus?.top ?? [];
check('consensus is keyed by design_id', top.length === 0 || top.every((d: any) => 'design_id' in d && !('design_key' in d)));
check('model-visible summary stays small', summaryText.length < 150_000, `${(summaryText.length / 1024).toFixed(0)} KB`);

head('structures');
const structs = await call('list_structures', { job_id: JOB, limit: 5 });
check('structures listed', (structs.summary?.structures ?? []).length > 0, String(structs.summary?.total));
check('no sequence in the structure list', !/"sequence"/.test(JSON.stringify(structs.summary)));
const did = structs.summary?.structures?.[0]?.design_id;
const st = await call('get_structure', { job_id: JOB, design_id: did });
check('coordinates fetched', st.ok && st.summary?.bytes > 0, `${st.summary?.bytes} chars ${st.summary?.format}`);
check('coordinates are in _meta, not the summary', !!st.meta?.['seqdesign/payload']?.content && !(st.summary as any).content);
const coords = st.meta?.['seqdesign/payload']?.content ?? '';
check('gzip was decompressed', !/^\x1f\x8b/.test(coords));
check('parses as coordinates', /^(ATOM|HETATM|data_|_atom_site)/m.test(coords));
const badDesign = await call('get_structure', { job_id: JOB, design_id: 'nope' });
check('unknown design_id is a clean not_found', !badDesign.ok && badDesign.summary?.code === 'not_found');
check('the failure says how many exist', typeof badDesign.summary?.details?.structures_available === 'number');

head('http surface');
const health = await worker.fetch(new Request('https://mcp.seq.design/health', { headers: { 'X-API-Key': KEY } }));
const h = (await health.json()) as any;
check('/health ok', health.status === 200 && h.ok);
check('/health reports the tool count', h.tools === 12, String(h.tools));
check('/health echoes which credential header arrived', !!h.auth_headers_seen?.['x-api-key']);
check('/health never echoes the value', !JSON.stringify(h).includes(KEY));
const pathKey = await worker.fetch(
  new Request(`https://mcp.seq.design/k/${KEY}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_credits', arguments: {} } }),
  }),
);
check('key-in-path route still works', !((await pathKey.json()) as any).result?.isError);
const notFound = await worker.fetch(new Request('https://mcp.seq.design/', { method: 'POST' }));
check('/ is 404', notFound.status === 404);

console.log(failures === 0 ? '\nAll checks passed.\n' : `\n${failures} check(s) FAILED.\n`);
process.exit(failures === 0 ? 0 : 1);
