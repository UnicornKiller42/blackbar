// A Type3 glyph procedure that starts with d0 may set its own fill colour
// (coloured glyph fonts do): its letters show in that colour, whatever the
// text colour is. White text colour with glyphs that paint themselves black
// is ordinary visible text, not white text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);
const LETTERS = 'abcdefghijklmnopqrstuvwxyzADW ';

// proc(ch): the glyph procedure for one letter.
function build(proc, colour = '1 g') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const procs = [...LETTERS].map((ch) => `/g${ch.charCodeAt(0)} ${pdf.add(stream('', ch === ' ' ? '500 0 d0' : proc))} 0 R`);
  const diffs = [...LETTERS].map((ch) => `${ch.charCodeAt(0)} /g${ch.charCodeAt(0)}`).join(' ');
  const widths = Array.from({ length: 256 }, () => 500).join(' ');
  const t3 = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 500 700] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << ${procs.join(' ')} >> /Encoding << /Type /Encoding /Differences [${diffs}] >> /FirstChar 0 /LastChar 255 /Widths [${widths}] >>`);
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const content = text(72, 600, 12, 'The witness arrived at noon.') + `BT /F3 12 Tf ${colour} 72 700 Td (Witness Dana Whitlock) Tj ET\n`;
  const c = pdf.add(stream('', content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R /F3 ${t3} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('white text in Type3 glyphs that paint themselves black is not hidden', async () => {
  const r = await run(build('500 0 d0 0 g 0 0 450 700 re f'));
  assert.deepEqual(of(r, 'hidden'), []);
  const rgb = await run(build('500 0 d0 0.1 0.1 0.4 rg 0 0 450 700 re f'));
  assert.deepEqual(of(rgb, 'hidden'), []);
});

test('control: Type3 glyphs that paint in the text colour, or set white themselves, stay white text', async () => {
  for (const proc of ['500 0 d0 0 0 450 700 re f', '500 0 0 0 450 700 d1 0 0 450 700 re f', '500 0 d0 1 g 0 0 450 700 re f']) {
    const r = await run(build(proc));
    assert.deepEqual(of(r, 'hidden').map((f) => [f.severity, f.title, f.recovered]), [['leak', 'White text on page 1', 'Witness Dana Whitlock']], proc);
  }
});

test('control: d1 glyphs ignore a colour they set, so white text stays white', async () => {
  const r = await run(build('500 0 0 0 450 700 d1 0 g 0 0 450 700 re f'));
  assert.deepEqual(of(r, 'hidden').map((f) => f.title), ['White text on page 1']);
});

test('self-coloured Type3 text off the page or too small to read is still hidden', async () => {
  const proc = '500 0 d0 0 g 0 0 450 700 re f';
  const off = await run(build(proc, '0 g 1 0 0 1 700 0 Tm'));
  assert.deepEqual(of(off, 'hidden').map((f) => [f.title, f.recovered]), [['Text outside the visible page on page 1', 'Witness Dana Whitlock']]);
  const tiny = await run(build(proc, '0 g /F3 1 Tf'));
  assert.deepEqual(of(tiny, 'hidden').map((f) => [f.title, f.recovered]), [['Text too small to read on page 1', 'Witness Dana Whitlock']]);
});

test('control: invisible text in self-coloured Type3 glyphs is still hidden', async () => {
  const r = await run(build('500 0 d0 0 g 0 0 450 700 re f', '3 Tr'));
  assert.deepEqual(of(r, 'hidden').map((f) => f.title), ['Invisible text on page 1']);
});
