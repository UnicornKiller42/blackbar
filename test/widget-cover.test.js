// A form field whose own appearance paints a dark fill over text is a cover:
// a black button laid over a name hides it on screen, but the name is still
// in the page. Fields with no dark fill drawn, hidden fields and small
// checkbox marks are not covers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { recoveredLabel } from '../src/app.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const SECRET = 'Quinn Arbor';
const X = 72 + textWidth('Filed by ', 12) - 1;
const Y = 297;
const W = +(textWidth(SECRET, 12) + 2).toFixed(2);
const H = 13;
const LINE = text(72, 300, 12, `Filed by ${SECRET} today.`);

// One page with content and one form field; widget holds the field's
// dictionary entries, ap its appearance stream (null for none).
function withField(content, widget, ap) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'); // 1
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`); // 2
  pdf.add('<< /Type /Pages /Kids [4 0 R] /Count 1 >>'); // 3
  pdf.add(`<< /Type /Page /Parent 3 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [6 0 R] >>`); // 4
  pdf.add('<< /Type /Catalog /Pages 3 0 R /AcroForm << /Fields [6 0 R] >> >>'); // 5
  const apRef = ap === null ? '' : '/AP << /N 7 0 R >>';
  pdf.add(`<< /Type /Annot /Subtype /Widget /P 4 0 R /Rect [${X} ${Y} ${(X + W).toFixed(2)} ${Y + H}] ${apRef} ${widget} >>`); // 6
  if (ap !== null) pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 ${W} ${H}] /Length ${ap.length} >>\nstream\n${ap}\nendstream`); // 7
  return pdf.bytes('/Root 5 0 R');
}

const BUTTON = '/FT /Btn /Ff 65536 /T (cover) /F 4';
const BLACK = `0 g 0 0 ${W} ${H} re f`;
const fieldCovers = (r) => r.findings.filter((f) => f.check === 'unapplied' || f.check === 'under-box');

test('a black push button over a name is a leak', async () => {
  const r = await audit(withField(LINE, BUTTON, BLACK), { pdfjs });
  const f = fieldCovers(r);
  assert.equal(f.length, 1, JSON.stringify(f.map((x) => x.title)));
  assert.equal(f[0].check, 'unapplied');
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].recovered, SECRET);
  assert.equal(f[0].title, 'Black form field over text on page 1');
  assert.match(f[0].detail, /form field/);
  assert.equal(recoveredLabel(f[0]), 'Text found under the form field:');
});

test('a text field with a black background over a name is a leak', async () => {
  const ap = `${BLACK} /Tx BMC EMC`;
  const r = await audit(withField(LINE, '/FT /Tx /T (name) /F 4 /MK << /BG [0] >>', ap), { pdfjs });
  const f = fieldCovers(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, SECRET);
});

test('a black button over an empty part of the page is not reported', async () => {
  const r = await audit(withField(text(72, 500, 12, `Filed by ${SECRET} today.`), BUTTON, BLACK), { pdfjs });
  assert.deepEqual(fieldCovers(r), []);
});

test('a field listing a black background but drawing none is not a cover', async () => {
  const r = await audit(withField(LINE, `${BUTTON} /MK << /BG [0] /BC [0] >>`, `0 G 0.5 w 0.25 0.25 ${W - 0.5} ${H - 0.5} re S`), { pdfjs });
  assert.deepEqual(fieldCovers(r), []);
});

test('a hidden black button is not a cover', async () => {
  const r = await audit(withField(LINE, '/FT /Btn /Ff 65536 /T (cover) /F 2', BLACK), { pdfjs });
  assert.deepEqual(fieldCovers(r), []);
});

test('a checked box drawing a small dark mark is not a cover', async () => {
  const r = await audit(withField(LINE, '/FT /Btn /T (tick) /F 4 /V /Yes /AS /Yes', `0 g ${W / 2 - 2} 4 4 4 re f`), { pdfjs });
  assert.deepEqual(fieldCovers(r), []);
});

test('a white text field with a value over blank paper is not reported', async () => {
  const ap = `1 g 0 0 ${W} ${H} re f /Tx BMC BT /F1 10 Tf 0 g 2 3 Td (Hello) Tj ET EMC`;
  const r = await audit(withField(text(72, 500, 12, 'Elsewhere.'), '/FT /Tx /T (name) /V (Hello) /F 4', ap), { pdfjs });
  assert.deepEqual(fieldCovers(r), []);
});
