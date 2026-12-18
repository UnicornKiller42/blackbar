// Unapplied redactions: a thick black line drawn as an annotation (Acrobat's
// line and connected-lines tools, Preview's line shape) through a name hides
// it on screen, but the text underneath is untouched. Thin lines, arrows and
// see-through lines over text are not covers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);
const titles = (r) => r.findings.map((f) => f.title).join('; ');

// One page with the given content stream and annotation dicts (a function
// gets the writer, to add an appearance stream first).
function page(content, annots) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ids = annots.map((a) => pdf.add(typeof a === 'function' ? a(pdf) : a));
  const c = pdf.add(stream('', content));
  const pagesN = pdf.reserve();
  const pg = pdf.add(
    `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}] >>`,
  );
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const NAME_LINE = text(72, 400, 12, 'Witness: Dana Whitlock, 12 Elm Road.');
const X0 = 72 + textWidth('Witness: ', 12);
const X1 = X0 + textWidth('Dana Whitlock', 12);
const MID = (X0 + X1) / 2;

// A Line with no appearance of its own: pdf.js builds one, so /BS /W decides.
const line = (w, { c = '0 0 0', y0 = 404, y1 = 404, x0 = X0, x1 = X1, extra = '' } = {}) =>
  `<< /Type /Annot /Subtype /Line /C [${c}] /BS << /W ${w} >>${extra} /L [${x0} ${y0} ${x1} ${y1}] /Rect [${Math.min(x0, x1) - w} ${Math.min(y0, y1) - w} ${Math.max(x0, x1) + w} ${Math.max(y0, y1) + w}] /F 4 >>`;

// A Line whose own appearance strokes it, as Acrobat saves one.
const apLine = (w, extra = '') => (pdf) => {
  const rect = [X0 - 2, 396, X1 + 2, 412];
  const n = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${rect.join(' ')}]`, `0 G ${w} w ${X0} 404 m ${X1} 404 l S`));
  return `<< /Type /Annot /Subtype /Line /C [0 0 0]${extra} /BS << /W ${w} >> /L [${X0} 404 ${X1} 404] /Rect [${rect.join(' ')}] /F 4 /AP << /N ${n} 0 R >> >>`;
};

test('a thick black Line annotation through a name is a leak', async () => {
  const r = await run(page(NAME_LINE, [line(14)]));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Black line annotation over text on page 1');
  assert.equal(f[0].recovered, 'Dana Whitlock');
  assert.equal(f[0].rects.length, 1);
});

test('a thick black PolyLine annotation through a name is a leak', async () => {
  const a = `<< /Type /Annot /Subtype /PolyLine /C [0 0 0] /BS << /W 14 >> /Vertices [${X0} 404 ${MID} 404 ${X1} 404] /Rect [${X0 - 7} 397 ${X1 + 7} 411] /F 4 >>`;
  const f = of(await run(page(NAME_LINE, [a])), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Black polyline annotation over text on page 1');
  assert.equal(f[0].recovered, 'Dana Whitlock');
});

test("a Line drawn by its own appearance is measured from what it draws", async () => {
  const f = of(await run(page(NAME_LINE, [apLine(14)])), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Black line annotation over text on page 1');
  assert.equal(f[0].recovered, 'Dana Whitlock');
  // The same appearance stroked 1.5 pt wide is a strikethrough, and at 30%
  // opacity a see-through marker: neither hides the name.
  assert.deepEqual(of(await run(page(NAME_LINE, [apLine(1.5)])), 'unapplied'), []);
  assert.deepEqual(of(await run(page(NAME_LINE, [apLine(14, ' /CA 0.3')])), 'unapplied'), []);
});

test('thin lines, arrows and thick lines clear of the text raise nothing', async () => {
  const controls = {
    'black 1 pt strikethrough': line(1),
    'red arrow pointing at the name': line(2, { c: '1 0 0', x1: X0 + 20, y0: 440, y1: 414, extra: ' /LE [/None /OpenArrow]' }),
    'thick black rule above the line': line(14, { y0: 440, y1: 440 }),
    'thick blue line, colour alone (no appearance)': line(14, { c: '0 0 1' }),
    'dashed thick black line': line(14, { extra: '' }).replace('/BS << /W 14 >>', '/BS << /W 14 /S /D /D [3 3] >>'),
  };
  for (const [name, a] of Object.entries(controls)) {
    const r = await run(page(NAME_LINE, [a]));
    assert.deepEqual(of(r, 'unapplied'), [], `${name}: ${titles(r)}`);
  }
});

test('a thick line stops at its ends: only the words it runs through are reported', async () => {
  // From the left margin to just before "Dana": "Witness:" is under it, the name is not.
  const f = of(await run(page(NAME_LINE, [line(14, { x0: 60, x1: X0 - 1 })])), 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Witness:');
});
