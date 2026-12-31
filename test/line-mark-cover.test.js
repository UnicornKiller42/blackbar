// Strikethrough, underline and squiggly annotations are lines on words, and
// a highlight is a colour the words show through. One whose own appearance
// paints solid black over the words hides them like a black box, while the
// words stay in the file. Ordinary marks of all four kinds raise nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const TEXT = text(72, 700, 12, 'Statement of the witness follows here.') + text(72, 600, 12, NAME) + text(72, 580, 12, 'Filed in Leeds');

// The page with one annotation on it; ap is drawn in page coordinates.
function onePage(subtype, ap, { rect = [70, 596, 160, 612], extra = '', gs = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const form = ap == null ? null : pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${rect.join(' ')}] /Resources << /ExtGState << /G << ${gs} >> >> >>`, ap));
  const [x0, y0, x1, y1] = rect;
  const a = pdf.add(
    `<< /Type /Annot /Subtype /${subtype} /F 4 /Rect [${rect.join(' ')}] /QuadPoints [${x0} ${y1} ${x1} ${y1} ${x0} ${y0} ${x1} ${y0}] ${/\/C /.test(extra) ? '' : '/C [0 0 0]'} ${extra} ${form ? `/AP << /N ${form} 0 R >>` : ''} >>`,
  );
  const c = pdf.add(stream('', TEXT));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${a} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const run = (...args) => audit(onePage(...args), { pdfjs });
const said = (r) => r.findings.map((f) => `${f.check}: ${f.severity}: ${f.title}: ${f.recovered}`);

const FULL = '0 g 70 596 90 16 re f';
const TWO = '0 g 70 596 90 16 re f 0 g 70 576 90 16 re f';
const TALL = { rect: [70, 556, 160, 612] };

for (const [subtype, name] of [['StrikeOut', 'strikethrough'], ['Underline', 'underline'], ['Squiggly', 'squiggly underline']]) {
  test(`a ${subtype} annotation that paints a black box over a name is a leak`, async () => {
    const r = await run(subtype, FULL);
    assert.deepEqual(said(r), [`unapplied: leak: Black ${name} annotation over text on page 1: ${NAME}`]);
  });

  test(`a ${subtype} annotation with its usual thin line raises nothing`, async () => {
    for (const ap of [
      '0 G 1 w 72 604 m 158 604 l S',
      '0 G 2 w 72 597.5 m 158 597.5 l S',
      '0 g 72 603 86 1.5 re f',
      '0 g 72 597 86 2 re f',
      '0 G 1 w 72 602 m 158 602 l 72 606 m 158 606 l S', // a double line
      '0 G 1 w 72 597 m 74 599 l 76 597 l 78 599 l 80 597 l 82 599 l 84 597 l S', // a squiggle
      '0 g 72 597 m 74 599 l 76 597 l 78 599 l 80 597 l 80 598 l 78 600 l 76 598 l 74 600 l 72 598 l f',
    ]) assert.deepEqual(said(await run(subtype, ap)), [], ap);
    assert.deepEqual(said(await run(subtype, null)), []);
  });
}

test('a thick black stroke counts like a fill', async () => {
  assert.match(said(await run('StrikeOut', '0 G 16 w 70 604 m 160 604 l S')).join(), /Black strikethrough annotation over text on page 1: Quinn Arbor$/);
});

test('one box per line of words is followed line by line', async () => {
  for (const [subtype, extra] of [['StrikeOut', ''], ['Highlight', '/C [1 1 0]']]) {
    const r = await run(subtype, TWO, { ...TALL, extra });
    assert.equal(r.findings.length, 1);
    assert.match(r.findings[0].recovered, /Quinn Arbor.*Filed in Leeds/s);
    assert.equal(r.findings[0].rects.length, 2);
  }
});

const clean = {
  'a tight /Rect around a thin line': ['StrikeOut', '0 g 70 603 90 1.5 re f', { rect: [70, 603, 160, 604.5] }],
  'a black box made see-through by its opacity': ['StrikeOut', FULL, { extra: '/CA 0.3 /ca 0.3' }],
  'a black box drawn at 30%': ['Underline', `/G gs ${FULL}`, { gs: '/ca 0.3' }],
  'a yellow box': ['Underline', '1 1 0 rg 70 596 90 16 re f'],
  'a yellow Multiply highlight': ['Highlight', '/G gs 1 1 0 rg 70 596 90 16 re f', { gs: '/BM /Multiply', extra: '/C [1 1 0]' }],
  'a blue Multiply highlight': ['Highlight', '/G gs 0 0 1 rg 70 596 90 16 re f', { gs: '/BM /Multiply', rect: [70, 560, 160, 612], extra: '/C [0 0 1]' }],
  'a black box in Screen, which paints nothing': ['StrikeOut', `/G gs ${FULL}`, { gs: '/BM /Screen' }],
  'a black box beside the words': ['StrikeOut', '0 g 140 596 20 16 re f'],
  'a black frame round the words': ['StrikeOut', '0 g 70 596 m 160 596 l 160 612 l 70 612 l h 71 597 m 71 611 l 159 611 l 159 597 l h f'],
  'a black strip over half their height': ['StrikeOut', '0 g 70 596 90 7 re f'],
};
for (const [name, args] of Object.entries(clean)) {
  test(`${name} raises nothing`, async () => {
    assert.deepEqual(said(await run(...args)), []);
  });
}
