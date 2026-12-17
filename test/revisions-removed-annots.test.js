// A comment (or form field value) that a later incremental save removed from
// the page is still in the earlier version of the file, so it is a leak:
// cut the file back and the comment opens again. Four shapes: the annotation
// object left in place, freed in the xref, freed while the page text also
// changes, and a note with a Popup child. A text form field whose value a
// later save cleared or replaced is the same leak.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const stream = (d) => `<< /Length ${d.length} >>\nstream\n${d}\nendstream`;
const content = (s) => stream(`BT /F1 12 Tf 72 700 Td (${s}) Tj ET`);
const page = (c, annots) =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${c} 0 R /Resources << /Font << /F1 3 0 R >> >>${annots ? ` /Annots [${annots}]` : ''} >>`;

// revs: arrays of [num, body] or [num, null] (null = free the object).
function build(revs) {
  let src = '%PDF-1.4\n';
  let prev = null, size = 0;
  for (const objs of revs) {
    const at = [];
    for (const [num, body] of objs) {
      size = Math.max(size, num + 1);
      if (body == null) { at.push([num, null]); continue; }
      at.push([num, src.length]);
      src += `${num} 0 obj\n${body}\nendobj\n`;
    }
    const xref = src.length;
    src += 'xref\n';
    if (prev == null) src += '0 1\n0000000000 65535 f \n';
    for (const [num, off] of at.sort((a, b) => a[0] - b[0]))
      src += off == null ? `${num} 1\n0000000000 00001 f \n` : `${num} 1\n${String(off).padStart(10, '0')} 00000 n \n`;
    src += `trailer\n<< /Size ${size} /Root 1 0 R${prev == null ? '' : ` /Prev ${prev}`} >>\nstartxref\n${xref}\n%%EOF\n`;
    prev = xref;
  }
  return new Uint8Array(Buffer.from(src, 'latin1'));
}

const base = (annot, annots, extra = []) => [
  [1, '<< /Type /Catalog /Pages 2 0 R >>'],
  [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
  [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
  [4, page(5, annots)],
  [5, content('Quarterly summary for the board.')],
  [6, annot],
  ...extra,
];
const FREETEXT = '<< /Type /Annot /Subtype /FreeText /Rect [72 600 300 630] /Contents (SECRET-1234) /DA (/Helv 12 Tf 0 g) /F 4 >>';
const NOTE = '<< /Type /Annot /Subtype /Text /Rect [72 600 92 620] /Contents (SECRET-1234) /Popup 7 0 R /F 4 >>';
const POPUP = '<< /Type /Annot /Subtype /Popup /Parent 6 0 R /Rect [100 560 300 640] /Open false >>';

const variants = {
  orphan: () => build([base(FREETEXT, '6 0 R'), [[4, page(5)]]]),
  freed: () => build([base(FREETEXT, '6 0 R'), [[4, page(5)], [6, null]]]),
  edited: () => build([base(FREETEXT, '6 0 R'), [[4, page(7)], [6, null], [7, content('Quarterly summary for the board, revised.')]]]),
  popup: () => build([base(NOTE, '6 0 R 7 0 R', [[7, POPUP]]), [[4, page(5)]]]),
};

for (const [name, make] of Object.entries(variants)) {
  test(`removed comment (${name}): the earlier version's comment text is a leak`, async () => {
    const r = await audit(make(), { pdfjs });
    assert.equal(r.stats.revisions, 2);
    const status = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    assert.equal(status.revisions, 'leak');
    const f = r.findings.filter((x) => x.check === 'revisions');
    assert.equal(f.length, 1, JSON.stringify(r.findings));
    assert.equal(f[0].page, 1);
    assert.match(f[0].title, /removed comment/);
    assert.equal(f[0].recovered, 'SECRET-1234');
  });
}

const FIELD = (v) => `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (${v}) /Rect [72 600 300 630] /DA (/Helv 12 Tf 0 g) /F 4 >>`;
const FORM_CATALOG = '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>';
const withForm = (revs) => [[[1, FORM_CATALOG], ...revs[0].slice(1)], ...revs.slice(1)];

const fieldVariants = {
  cleared: () => build(withForm([base(FIELD('SECRET-1234'), '6 0 R'), [[6, FIELD('')]]])),
  changed: () => build(withForm([base(FIELD('SECRET-1234'), '6 0 R'), [[6, FIELD('Redacted')]]])),
};

for (const [name, make] of Object.entries(fieldVariants)) {
  test(`form field value ${name} by a later save: the earlier value is a leak`, async () => {
    const r = await audit(make(), { pdfjs });
    assert.equal(r.stats.revisions, 2);
    const status = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    assert.equal(status.revisions, 'leak');
    const f = r.findings.filter((x) => x.check === 'revisions');
    assert.equal(f.length, 1, JSON.stringify(r.findings));
    assert.equal(f[0].page, 1);
    assert.match(f[0].title, /removed comment/);
    assert.equal(f[0].recovered, 'SECRET-1234');
  });
}

test('a comment added (not removed) by a later save is not a revisions leak', async () => {
  const bytes = build([
    [
      [1, '<< /Type /Catalog /Pages 2 0 R >>'],
      [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
      [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
      [4, page(5)],
      [5, content('Quarterly summary for the board.')],
    ],
    [[4, page(5, '6 0 R')], [6, FREETEXT]],
  ]);
  const r = await audit(bytes, { pdfjs });
  assert.equal(r.findings.filter((x) => x.check === 'revisions').length, 0);
});
