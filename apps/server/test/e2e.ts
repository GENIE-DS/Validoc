/**
 * End-to-end checks against a RUNNING stack (api on :3001 + worker, fake or real LLM).
 *   npm -w @validoc/server run e2e
 * Uses a fresh document id per run so it can be re-run on a seeded database.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FIXTURES_DIR } from '../src/core/fields.js';

const BASE = process.env.API_URL ?? 'http://localhost:3001';
const pdf = (f: string) => readFileSync(path.join(FIXTURES_DIR, 'documents', f));
let failures = 0;
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? '✓' : '✗'} ${msg}`);
  if (!ok) failures++;
};

async function req(method: string, url: string, body?: unknown) {
  const init: RequestInit = { method };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'content-type': 'application/json' };
  }
  const res = await fetch(BASE + url, init);
  return { status: res.status, body: await res.json().catch(() => null) };
}
const form = (file: Buffer, fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', new Blob([new Uint8Array(file)], { type: 'application/pdf' }), 'doc.pdf');
  return fd;
};
async function waitFor(id: string, status: string, timeoutMs = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const d = (await req('GET', `/documents/${id}`)).body;
    if (d.status === status) return d;
    if (d.status === 'failed' && status !== 'failed') throw new Error(`failed: ${JSON.stringify(d.versions.at(-1))}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${id} -> ${status}`);
}

const id = `e2e-invoice-${Date.now()}`;
// A unique byte-variant of v1 (appended comment after %%EOF) so global sha-dedup doesn't point at the seeded doc.
const v1 = Buffer.concat([pdf('invoice-001.pdf'), Buffer.from(`\n%${id}\n`)]);
const v2 = Buffer.concat([pdf('invoice-001.v2.pdf'), Buffer.from(`\n%${id}\n`)]);

// 1. Upload is instant and never waits for the LLM
let t0 = Date.now();
const up = await req('POST', '/documents', form(v1, { type: 'invoice', id, title: 'E2E invoice' }));
const ms = Date.now() - t0;
check(up.status === 202 && up.body.status === 'queued', `upload -> 202 queued (${ms} ms)`);
check(ms < 1000, 'upload responded in < 1s');

// 2. Same bytes again -> duplicate, no new document
const dup = await req('POST', '/documents', form(v1, { type: 'invoice' }));
check(dup.status === 200 && dup.body.duplicate && dup.body.document_id === id, 'identical re-upload is detected (sha256) and points at the existing doc');

let d = await waitFor(id, 'extracted');
const vals = d.selected.values as Array<{ id: number; field: string; state: string; current_review_id: number | null; evidence: string }>;
check(vals.length === 5 && vals.every((v) => v.state === 'pending' && v.evidence), 'v1 extracted: 5 pending values, each with evidence');

// 3. Review v1: approve 4, correct vendor_name
for (const v of vals) {
  const body = v.field === 'vendor_name'
    ? { action: 'correct', value: 'Meridian Office Supplies LLC', note: 'proper casing', expected_review_id: null }
    : { action: 'approve', expected_review_id: null };
  const r = await req('POST', `/values/${v.id}/review`, body);
  check(r.status === 200, `review ${v.field} -> ${r.body.state}`);
}
// stale review (double click with outdated expected_review_id but different action) -> 409
const stale = await req('POST', `/values/${vals[0].id}/review`, { action: 'correct', value: 'X', expected_review_id: null });
check(stale.status === 409, 'stale review is rejected with 409');
// identical double-click -> idempotent
const again = await req('POST', `/values/${vals[1].id}/review`, { action: 'approve', expected_review_id: null });
check(again.status === 200 && again.body.idempotent, 'identical double-click approve is idempotent');

const prog1 = (await req('GET', `/documents/${id}/progress`)).body;
check(prog1.approved === 4 && prog1.corrected === 1 && prog1.pending === 0, `progress v1 ${JSON.stringify(prog1)}`);

// 4. Upload v2 -> exactly the 2 changed fields need review; corrections carry too
const upv2 = await req('POST', `/documents/${id}/versions`, form(v2, {}));
check(upv2.status === 202 && upv2.body.version_no === 2, 'v2 upload accepted');
const sameV2 = await req('POST', `/documents/${id}/versions`, form(v2, {}));
check(sameV2.status === 200 && sameV2.body.duplicate, 'uploading the same v2 again creates no new version');

d = await waitFor(id, 'extracted');
check(d.current_version === 2 && d.selected.version_no === 2, 'v2 is now current');
const v2vals = d.selected.values as Array<{ field: string; state: string; change_kind: string; previous: { value: string; review_action: string } | null; review: { carried_from_version: number } | null; effective_value: string }>;
const pending = v2vals.filter((v) => v.state === 'pending').map((v) => v.field).sort();
check(JSON.stringify(pending) === '["due_date","total_amount"]', `only changed fields pending: ${pending}`);
const carried = v2vals.filter((v) => v.state === 'carried_over');
check(carried.length === 3 && carried.every((v) => v.review?.carried_from_version === 1), '3 values carried over from v1');
check(v2vals.find((v) => v.field === 'vendor_name')!.effective_value === 'Meridian Office Supplies LLC', 'the v1 correction carried over');
const total = v2vals.find((v) => v.field === 'total_amount')!;
check(total.change_kind === 'changed' && total.previous?.value === '5230.29' && total.previous.review_action === 'approve', 'changed value shows previous value + review');
const prog2 = (await req('GET', `/documents/${id}/progress`)).body;
check(prog2.pending === 2 && prog2.carried_over === 3, `progress v2 ${JSON.stringify(prog2)}`);

// 5. History is intact and read-only
const hist = (await req('GET', `/documents/${id}?version=1`)).body;
check(hist.selected.read_only && hist.selected.values.filter((v: { state: string }) => v.state !== 'pending').length === 5, 'v1 still queryable with its reviews (read-only)');
const roReview = await req('POST', `/values/${vals[2].id}/review`, { action: 'approve' });
check(roReview.status === 409, 'reviewing a superseded version returns 409');

// 6. Approve all: only what the client saw
const cur = (await req('GET', `/documents/${id}`)).body;
const toApprove = cur.selected.values.filter((v: { state: string }) => v.state === 'pending').map((v: { id: number; current_review_id: number | null }) => ({ id: v.id, expected_review_id: v.current_review_id }));
const bad = await req('POST', `/versions/${cur.selected.version_id}/approve-all`, { values: toApprove.map((v: { id: number }) => ({ id: v.id, expected_review_id: 999999 })) });
check(bad.status === 409, 'approve-all with stale state -> 409, nothing approved');
const all = await req('POST', `/versions/${cur.selected.version_id}/approve-all`, { values: toApprove });
check(all.status === 200 && all.body.approved === 2, `approve-all approved ${all.body?.approved}`);

// 7. New version while one is still extracting -> supersede (fake LLM delay makes this window wide)
const v3 = Buffer.concat([pdf('invoice-001.pdf'), Buffer.from(`\n%${id}-v3\n`)]);
const v4 = Buffer.concat([pdf('invoice-001.v2.pdf'), Buffer.from(`\n%${id}-v4\n`)]);
await req('POST', `/documents/${id}/versions`, form(v3, {}));
const up4 = await req('POST', `/documents/${id}/versions`, form(v4, {}));
check(up4.body.superseded_version_no === 3, 'v4 uploaded while v3 queued/extracting -> v3 superseded');
d = await waitFor(id, 'extracted');
const v3info = d.versions.find((v: { version_no: number }) => v.version_no === 3);
check(v3info.status === 'superseded' && d.current_version === 4, 'v3 stays superseded, v4 extracted');
const v4pending = d.selected.values.filter((v: { state: string }) => v.state === 'pending').length;
check(v4pending === 0, `v4 text-identical to v2 => reused, everything carried (${d.versions.at(-1).source})`);

// 8. Upload validation
const notPdf = await req('POST', '/documents', form(Buffer.from('hello'), { type: 'invoice' }));
check(notPdf.status === 415, 'non-PDF rejected with 415');

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
