// Opening a newer file stops the check of a large file still running, so the
// two don't share the processor until the old one has read every page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function pages(n) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const kids = [];
  for (let i = 1; i <= n; i++) {
    const s = text(72, 700, 12, `Page ${i}`);
    const c = pdf.add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    kids.push(pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${n} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a stopped check ends at the next page, with no report', async () => {
  const stop = new AbortController();
  const seen = [];
  await assert.rejects(
    audit(pages(20), { pdfjs, signal: stop.signal, onProgress: (done) => { seen.push(done); if (done === 3) stop.abort(); } }),
    { name: 'AbortError' });
  assert.deepEqual(seen, [0, 1, 2, 3]);
});

test('a check stopped before it starts reads nothing', async () => {
  const stop = new AbortController();
  stop.abort();
  const seen = [];
  await assert.rejects(audit(pages(2), { pdfjs, signal: stop.signal, onProgress: (d) => seen.push(d) }), { name: 'AbortError' });
  assert.deepEqual(seen, []);
});

test('a check that is not stopped runs as before', async () => {
  const r = await audit(pages(3), { pdfjs, signal: new AbortController().signal });
  assert.equal(r.pageCount, 3);
});

test('the app stops the running check when it starts a newer one', () => {
  const js = readFileSync(`${root}src/app.js`, 'utf8');
  assert.equal(js.match(/\+\+run\b/g).length, 1, 'every new open goes through nextRun()');
  assert.match(js, /function nextRun\(\) \{\s*stopper\?\.abort\(\);/);
  assert.match(js, /audit\(bytes, \{ pdfjs, onProgress, signal \}\)/);
});
