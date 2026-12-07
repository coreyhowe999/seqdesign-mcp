/**
 * Verifies the two view paths get what they each need.
 *
 * An MCP App widget receives the whole CallToolResult including `_meta`.
 * A published artifact calling the connector sees `structuredContent` only and
 * never `_meta`. So the same tool has to serve both without putting every row
 * into the conversation by default.
 *
 *   node --experimental-strip-types scripts/check-views.ts [job_id]
 */
import { readFileSync, existsSync } from 'node:fs';
import worker from '../server/src/index.ts';

const JOB = process.argv[2] ?? 'c870f9cd-d9d5-4bff-85cd-b4653f0ff112';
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
  throw new Error(`No ${KEY_VAR}.`);
}
const KEY = key();

let failures = 0;
const check = (label: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
  if (!cond) failures++;
};

async function call(name: string, args: Record<string, unknown>) {
  const res = await worker.fetch(
    new Request('https://mcp.seq.design/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return body.result;
}

console.log('\nview paths\n');

const lean = await call('get_results', { job_id: JOB, limit: 50 });
const full = await call('get_results', { job_id: JOB, limit: 50, full: true });

console.log('model path (default)');
check('rows stay OUT of structuredContent', !lean.structuredContent?.payload);
check('rows are in _meta for an MCP App widget', (lean._meta?.['seqdesign/payload']?.rows ?? []).length === 50);
check('summary is small', JSON.stringify(lean.structuredContent).length < 20_000, `${(JSON.stringify(lean.structuredContent).length / 1024).toFixed(1)} KB`);

console.log('\nartifact path (full: true)');
check('rows ARE in structuredContent', (full.structuredContent?.payload?.rows ?? []).length === 50);
check('the summary comes too', !!full.structuredContent?.distributions);
check('still under the host inline limit', JSON.stringify(full.structuredContent).length < 150_000, `${(JSON.stringify(full.structuredContent).length / 1024).toFixed(0)} KB`);

const { payload: _drop, ...summaryHalf } = full.structuredContent ?? {};
check('no sequence in the summary half', !/"sequence"/.test(JSON.stringify(summaryHalf)));
check('no design_key anywhere in the summary half', !/design_key/.test(JSON.stringify(summaryHalf)));

console.log('\nstructure');
const st = await call('get_structure', { job_id: JOB, index: 0, full: true });
const coords: string = st.structuredContent?.payload?.content ?? '';
check('coordinates returned to a viewer', coords.length > 1000, `${coords.length} chars ${st.structuredContent?.format}`);
check('gunzipped', !/^\x1f\x8b/.test(coords));
check('parses as coordinates', /^(ATOM|HETATM|data_|_atom_site)/m.test(coords));
const stLean = await call('get_structure', { job_id: JOB, index: 0 });
check('default keeps coordinates out of structuredContent', !stLean.structuredContent?.payload);

console.log('\nscatter feasibility');
const rows: Record<string, unknown>[] = full.structuredContent?.payload?.rows ?? [];
const live: string[] = full.structuredContent?.metrics_produced ?? [];
const plottable = live.filter((m) => {
  const vals = rows.map((r) => r[m]).filter((v) => typeof v === 'number');
  return vals.length > 2 && new Set(vals).size > 1;
});
check('at least two plottable metrics', plottable.length >= 2, plottable.join(', '));
check('rows carry design_id for the join', rows.every((r) => typeof r.design_id === 'string'));

console.log(failures === 0 ? '\nAll checks passed.\n' : `\n${failures} check(s) FAILED.\n`);
process.exit(failures === 0 ? 0 : 1);
