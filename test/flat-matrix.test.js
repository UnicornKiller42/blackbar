// Text whose matrix flattens it (a Tm or cm with no height across the line,
// or no width along it) puts nothing on the page, but its characters are
// still in the file. The font size alone (Tf) does not show it.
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

test('text slanted flat onto its baseline (12 0 12 0 Tm) is reported as too small to read', async () => {
  const r = await run(onePage(shown + `BT /F1 1 Tf 12 0 12 0 72 700 Tm (${SECRET}) Tj ET\n`));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text too small to read on page 1');
  assert.equal(f[0].recovered, SECRET);
});

test('text flattened by a cm that slants it onto a line is reported', async () => {
  const r = await run(onePage(shown + `q 1 0 1 0 0 700 cm BT /F1 12 Tf 72 0 Td (${SECRET}) Tj ET Q\n`));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text too small to read on page 1');
  assert.equal(f[0].recovered, SECRET);
});

test('text with no width along the line (0 0 0 12 Tm) is reported as squeezed', async () => {
  const r = await run(onePage(shown + `BT /F1 1 Tf 0 0 0 12 72 700 Tm (${SECRET}) Tj ET\n`));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text squeezed too narrow to read on page 1');
  assert.equal(f[0].recovered, SECRET);
});

test('text scaled to no width by cm is reported as squeezed', async () => {
  const r = await run(onePage(shown + `q 0 0 0 1 72 700 cm BT /F1 12 Tf (${SECRET}) Tj ET Q\n`));
  assert.equal(hidden(r).length, 1, titles(r));
  assert.equal(hidden(r)[0].title, 'Text squeezed too narrow to read on page 1');
});

test('slanted (oblique) and rotated text raises nothing', async () => {
  const r = await run(onePage(
    shown +
      `BT /F1 1 Tf 12 0 3 12 72 700 Tm (Oblique heading set with a slant) Tj ET\n` +
      `BT /F1 1 Tf 0 12 -12 0 300 300 Tm (Rotated margin note) Tj ET\n` +
      `BT /F1 1 Tf 8.5 8.5 -8.5 8.5 300 500 Tm (Diagonal draft stamp) Tj ET\n` +
      `BT /F1 1 Tf -12 0 0 12 500 650 Tm (Mirrored label) Tj ET\n`,
  ));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a single letter with no width raises nothing', async () => {
  const r = await run(onePage(shown + 'BT /F1 1 Tf 0 0 0 12 72 700 Tm (x) Tj ET\n'));
  assert.deepEqual(hidden(r), [], titles(r));
});
