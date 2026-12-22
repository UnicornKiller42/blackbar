// A Type3 d0 glyph can stroke its outline in a colour of its own: hollow
// letters with a white fill and a black outline, or a stroke only after a
// white fill colour was set. Such letters show in the stroke colour, so they
// are not white text, whatever fill colour the glyph set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden').map((f) => [f.title, f.recovered]);
const LETTERS = 'abcdefghijklmnopqrstuvwxyzADW ';

// The name in a Type3 font whose letters all run proc, after `pre`.
function build(proc, pre = '0 g') {
  const pdf = new Pdf();
  const helv = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const procs = [...LETTERS].map((ch) => `/g${ch.charCodeAt(0)} ${pdf.add(stream('', ch === ' ' ? '500 0 d0' : proc))} 0 R`);
  const diffs = [...LETTERS].map((ch) => `${ch.charCodeAt(0)} /g${ch.charCodeAt(0)}`).join(' ');
  const widths = Array.from({ length: 256 }, () => 500).join(' ');
  const t3 = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 500 700] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << ${procs.join(' ')} >> /Encoding << /Type /Encoding /Differences [${diffs}] >> /FirstChar 0 /LastChar 255 /Widths [${widths}] >>`);
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const content = text(72, 600, 12, 'The witness arrived at noon.') + `q ${pre} BT /F3 12 Tf 72 700 Td (Witness Dana Whitlock) Tj ET Q\n`;
  const c = pdf.add(stream('', content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${helv} 0 R /F3 ${t3} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const WHITE = [['White text on page 1', 'Witness Dana Whitlock']];

test('hollow Type3 glyphs with a white fill and their own black outline are not white text', async () => {
  assert.deepEqual(hidden(await run(build('500 0 d0 1 g 0 G 20 w 50 50 400 600 re B'))), []);
  assert.deepEqual(hidden(await run(build('500 0 d0 1 g 0 G 20 w 50 50 400 600 re b'))), []);
});

test('Type3 glyphs that only stroke, in their own black, after setting a white fill are not white text', async () => {
  assert.deepEqual(hidden(await run(build('500 0 d0 1 g 0 G 20 w 50 50 m 450 650 l S'))), []);
});

test('hollow Type3 glyphs outlined in the text stroke colour are judged by the text colour', async () => {
  // The glyph sets only its fill; its outline takes the text's stroke colour (black).
  assert.deepEqual(hidden(await run(build('500 0 d0 1 g 20 w 50 50 400 600 re B', '0 g 0 G'))), []);
});

test('control: Type3 glyphs that stroke in their own white are white text', async () => {
  assert.deepEqual(hidden(await run(build('500 0 d0 0 g 1 G 20 w 50 50 m 450 650 l S'))), WHITE);
  assert.deepEqual(hidden(await run(build('500 0 d0 1 g 1 G 20 w 50 50 400 600 re B'))), WHITE);
});

test('control: Type3 glyphs that fill in their own white are white text, whatever the text colour', async () => {
  assert.deepEqual(hidden(await run(build('500 0 d0 1 g 0 0 450 700 re f'))), WHITE);
});
