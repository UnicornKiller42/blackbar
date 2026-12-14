// Text under boxes: form field values and comment text under a box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

// One page with the given content stream and annotation dicts.
function page(content, annots = [], fields = false) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ids = annots.map((a) => pdf.add(a));
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const annotsKey = ids.length ? ` /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}]` : '';
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R${annotsKey} >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const form = fields ? ` /AcroForm << /Fields [${ids.map((n) => `${n} 0 R`).join(' ')}] >>` : '';
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R${form} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const field = (rect, value, flags = 4) =>
  `<< /Type /Annot /Subtype /Widget /FT /Tx /T (f) /V (${value}) /Rect [${rect.join(' ')}] /F ${flags} >>`;
const BLACK = text(72, 400, 12, 'Body text on the page.') + box(70, 688, 140, 26);

test('a text field value under a black box is a leak', async () => {
  const r = await run(page(BLACK, [field([72, 690, 200, 712], 'Dana Whitlock')], true));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Form field text under a box on page 1');
  assert.equal(f[0].recovered, 'Dana Whitlock');
  assert.equal(statuses(r)['under-box'], 'leak');
});

test('a hidden field with a value under a box still counts', async () => {
  const r = await run(page(BLACK, [field([72, 690, 200, 712], 'SSN 078-05-1120', 2)], true));
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['SSN 078-05-1120']);
});

test('a sticky note and a FreeText comment under a box are leaks', async () => {
  const r = await run(
    page(BLACK, [
      '<< /Type /Annot /Subtype /Text /Contents (Real name is Ola Brandt) /Rect [80 692 100 712] >>',
      '<< /Type /Annot /Subtype /FreeText /Contents (Account 5521) /DA (/Helv 12 Tf 0 g) /Rect [72 690 200 712] >>',
    ]),
  );
  const f = of(r, 'under-box');
  assert.equal(f.length, 2);
  for (const x of f) assert.equal(x.title, 'Comment text under a box on page 1');
  assert.deepEqual(f.map((x) => x.recovered).sort(), ['Account 5521', 'Real name is Ola Brandt']);
});

test('a field under an unapplied redaction mark is a leak', async () => {
  const r = await run(
    page(text(72, 400, 12, 'Body.'), [
      field([72, 690, 200, 712], 'Case 7731'),
      '<< /Type /Annot /Subtype /Redact /Rect [70 688 210 714] >>',
    ], false),
  );
  assert.deepEqual(of(r, 'under-box').map((x) => x.recovered), ['Case 7731']);
});

test('a field beside the box is not reported', async () => {
  const r = await run(page(BLACK, [field([300, 690, 450, 712], 'Dana Whitlock')], true));
  assert.equal(of(r, 'under-box').length, 0);
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('an empty field under a box is not reported', async () => {
  const r = await run(page(BLACK, [field([72, 690, 200, 712], '')], true));
  assert.equal(of(r, 'under-box').length, 0);
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('a field on a light form background is not reported', async () => {
  const r = await run(page(text(72, 400, 12, 'Body.') + box(70, 688, 140, 26, 0.9), [field([72, 690, 200, 712], 'Dana Whitlock')], true));
  assert.equal(of(r, 'under-box').length, 0);
});
