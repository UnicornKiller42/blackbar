// A comb field (/Ff bit 25 with /MaxLen) draws its value one character per
// cell, so the page shows "1 2 3 4" for the value 1234. That value is on
// the page, not text the file keeps out of sight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

// One page with the given content stream and form fields.
function page(content, annots) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ids = annots.map((a) => pdf.add(a(pdf)));
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /AcroForm << /Fields [${ids.map((n) => `${n} 0 R`).join(' ')}] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// A comb field at x, 690 whose appearance draws `drawn` one character per
// 16 pt cell, as Acrobat and pdf.js write it, and whose /V is `value`.
const comb = (x, value, drawn = value, flags = 4) => (pdf) => {
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const cells = [...drawn].map((ch, i) => `${i ? '16 0' : '5 6'} Td (${ch}) Tj`).join(' ');
  const s = `/Tx BMC BT /F1 10 Tf 0 g ${cells} ET EMC`;
  const w = 16 * drawn.length;
  const n = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} 22] /Resources << /Font << /F1 ${font} 0 R >> >> /Length ${s.length} >>\nstream\n${s}\nendstream`);
  return `<< /Type /Annot /Subtype /Widget /FT /Tx /Ff 16777216 /MaxLen ${drawn.length} /T (c${x}) /V (${value}) /Rect [${x} 690 ${x + w} 712] /F ${flags} /AP << /N ${n} 0 R >> >>`;
};
const BODY = text(72, 400, 12, 'Body text on the page.');

test('filled short comb fields (a postcode, a year, a name) raise nothing outside the page', async () => {
  const r = await run(page(BODY, [comb(72, '10115'), comb(250, '1984'), comb(400, 'ANNA')]));
  assert.deepEqual(of(r, 'outside'), []);
});

test('a comb field whose value differs from what it draws is still read', async () => {
  const r = await run(page(BODY, [comb(72, 'KOWALSKI', 'BRANDTXY')]));
  assert.deepEqual(of(r, 'outside').map((f) => f.recovered), ['KOWALSKI']);
});

test('a hidden comb field keeps its value outside the page', async () => {
  const r = await run(page(BODY, [comb(72, 'KOWALSKI', 'KOWALSKI', 2)]));
  assert.deepEqual(of(r, 'outside').map((f) => f.recovered), ['KOWALSKI']);
});
