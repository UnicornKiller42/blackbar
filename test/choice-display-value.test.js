// A choice field with /Opt [[export display] ...] keeps the export value in
// /V, but the reader shows the display text: that is what a box over the
// field hides, and an export code alone is not text the page leaves out.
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
  const ids = annots.map((a) => pdf.add(typeof a === 'function' ? a(pdf) : a));
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /AcroForm << /Fields [${ids.map((n) => `${n} 0 R`).join(' ')}] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// A combo box at [72 690 200 712] whose appearance, if given, draws `shown`.
const combo = (value, opt, shown = null) => (pdf) => {
  let ap = '';
  if (shown) {
    const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const s = `/Tx BMC BT /F1 10 Tf 0 g 3 6 Td (${shown}) Tj ET EMC`;
    const n = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 128 22] /Resources << /Font << /F1 ${font} 0 R >> >> /Length ${s.length} >>\nstream\n${s}\nendstream`);
    ap = ` /AP << /N ${n} 0 R >>`;
  }
  return `<< /Type /Annot /Subtype /Widget /FT /Ch /Ff 131072 /T (c) /Opt ${opt} /V ${value} /Rect [72 690 200 712] /F 4${ap} >>`;
};
const BODY = text(72, 400, 12, 'Body text on the page.');

test('a choice field under a box gives the name it shows, not its export value', async () => {
  const r = await run(page(BODY + box(70, 688, 140, 26), [combo('(7)', '[[(7) (Wojciech Kowalski)] [(8) (Ola Brandt)]]')]));
  assert.deepEqual(of(r, 'under-box').map((f) => f.recovered), ['Wojciech Kowalski']);
});

test('a filled choice field with export codes raises nothing outside the page', async () => {
  const r = await run(page(BODY, [combo('(state_tx_01)', '[[(state_tx_01) (Texas)] [(state_ca_02) (California)]]', 'Texas')]));
  assert.deepEqual(of(r, 'outside'), []);
});

test('a choice field with plain options is read as before', async () => {
  const r = await run(page(BODY + box(70, 688, 140, 26), [combo('(Ola Brandt)', '[(Ola Brandt) (Kim Doe)]')]));
  assert.deepEqual(of(r, 'under-box').map((f) => f.recovered), ['Ola Brandt']);
});

test('a hidden choice field keeps its display text outside the page', async () => {
  const opt = '[[(c1) (Wojciech Kowalski)] [(c2) (Ola Brandt)]]';
  const r = await run(page(BODY, [(pdf) => combo('(c1)', opt)(pdf).replace('/F 4', '/F 2')]));
  assert.deepEqual(of(r, 'outside').map((f) => f.recovered), ['Wojciech Kowalski']);
});
