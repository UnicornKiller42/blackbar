// Text drawn at a font size of 0 (0 Tf) or with a horizontal scaling of 0
// (0 Tz) puts nothing on the page, but its characters are still in the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => f.title).join('; ');

function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const SECRET = 'Settlement paid to Marta Kovac: 85k.';
const shown = text(72, 600, 12, 'The parties settled the claim.');

test('text at font size 0 (0 Tf) is reported as too small to read', async () => {
  const r = await run(onePage(shown + `BT /F1 0 Tf 72 700 Td (${SECRET}) Tj ET\n`));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text too small to read on page 1');
  assert.equal(f[0].recovered, SECRET);
});

test('text at font size 0 set through Tf with a scaled text matrix is reported too', async () => {
  const r = await run(onePage(shown + `BT /F1 0 Tf 12 0 0 12 72 700 Tm (${SECRET}) Tj ET\n`));
  assert.equal(hidden(r).length, 1, titles(r));
  assert.equal(hidden(r)[0].recovered, SECRET);
});

test('text with horizontal scaling 0 (0 Tz) is reported as squeezed', async () => {
  const r = await run(onePage(shown + `BT /F1 12 Tf 0 Tz 72 700 Td (${SECRET}) Tj ET\n`));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text squeezed too narrow to read on page 1');
  assert.equal(f[0].recovered, SECRET);
});

test('only spaces at font size 0 raise nothing', async () => {
  const r = await run(onePage(shown + 'BT /F1 0 Tf 72 700 Td (   ) Tj ET\n'));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a single letter with 0 Tz raises nothing', async () => {
  const r = await run(onePage(shown + 'BT /F1 12 Tf 0 Tz 72 700 Td (x) Tj ET\n'));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('Tz 0 reset to 100 before the visible line leaves it alone', async () => {
  const r = await run(onePage(`BT /F1 12 Tf 0 Tz 100 Tz 72 700 Td (${SECRET}) Tj ET\n`));
  assert.deepEqual(hidden(r), [], titles(r));
});
