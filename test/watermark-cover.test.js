// A Watermark annotation is drawn from its own appearance like a stamp, so a
// black one laid over a name hides it on screen while the text stays in the
// file. Only the dark fill its appearance draws counts: a grey "DRAFT"
// watermark over text, or one whose colour is black but that draws light
// lettering, is not a cover.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Quinn Arbor';
const w = textWidth(NAME, 12);
const RECT = `[70 696 ${74 + w} 711]`;

// One page with NAME on it and one Watermark annotation whose appearance
// draws body; extra goes into the annotation dict.
function onePage(body, { extra = '', flags = 4 } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const form = pdf.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 ${w + 4} 15] /Resources << /Font << /F1 ${font} 0 R >> >> /Length ${body.length} >>\nstream\n${body}\nendstream`);
  const content = text(72, 700, 12, NAME);
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const annot = `<< /Type /Annot /Subtype /Watermark /Rect ${RECT} /F ${flags} ${extra} /AP << /N ${form} 0 R >> >>`;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${annot}] >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const BLACK = `0 g 0 0 ${w + 4} 15 re f`;

test('a black watermark annotation over a name is a leak', async () => {
  const r = await run(onePage(BLACK));
  const f = of(r, 'unapplied');
  assert.equal(statuses(r).unapplied, 'leak');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Black watermark annotation over text on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a grey DRAFT watermark over text is not a cover', async () => {
  const r = await run(onePage('0.8 g BT /F1 10 Tf 2 4 Td (DRAFT) Tj ET'));
  assert.equal(statuses(r).unapplied, 'pass');
});

test('a watermark coloured black that draws only light lettering is not a cover', async () => {
  const r = await run(onePage('0.85 g BT /F1 10 Tf 2 4 Td (COPY) Tj ET', { extra: '/C [0 0 0]' }));
  assert.equal(statuses(r).unapplied, 'pass');
});

test('a black watermark flagged hidden covers nothing', async () => {
  const r = await run(onePage(BLACK, { flags: 6 }));
  assert.equal(statuses(r).unapplied, 'pass');
});
