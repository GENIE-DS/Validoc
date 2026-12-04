import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FIXTURES_DIR } from './core/fields.js';
import { migrate, pool, waitForDb } from './db/db.js';
import { createDocument } from './services/documents.js';

/**
 * Seeds version 1 of every manifest document through the normal upload path
 * (so it is queued via the outbox exactly like a user upload). Idempotent.
 */
interface ManifestDoc {
  id: string;
  type: string;
  title: string;
  versions: Array<{ version: number; file: string }>;
}

await waitForDb('seed');
await migrate();
const manifest = JSON.parse(readFileSync(path.join(FIXTURES_DIR, 'documents.json'), 'utf8')) as ManifestDoc[];
for (const d of manifest) {
  const v1 = d.versions.find((v) => v.version === 1)!;
  const bytes = readFileSync(path.join(FIXTURES_DIR, v1.file));
  const exists = await pool.query(`SELECT 1 FROM documents WHERE id = $1`, [d.id]);
  if (exists.rowCount) {
    console.log(`= ${d.id} already seeded`);
    continue;
  }
  const out = await createDocument({ bytes, type: d.type, title: d.title, id: d.id });
  console.log(`${out.duplicate ? '=' : '+'} ${out.document_id} v${out.version_no} ${out.status}`);
}
console.log('\nSeeded version 1 of each document. To exercise re-extraction, open the invoice and upload');
console.log(`  ${path.join(FIXTURES_DIR, 'documents/invoice-001.v2.pdf')}`);
await pool.end();
