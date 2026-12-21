// Text filled with a gradient or a pattern (a heading in a colour gradient,
// as cairo, Skia and design tools write it: /Pattern cs /P0 scn before Tj)
// shows on the page in the pattern's colours. Before this the Hidden text
// check saw a pattern fill as no fill at all and called such a heading
// "Invisible text". Text whose pattern only paints near-white is white text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const titles = (r) => r.findings.map((f) => `${f.check}: ${f.title}`).join('; ');

const NAME = 'Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');

const axial = (c0, c1, cs = '/DeviceGray') =>
  `<< /ShadingType 2 /ColorSpace ${cs} /Coords [0 0 612 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [${c0}] /C1 [${c1}] /N 1 >> /Extend [true true] >>`;
const gradient = (sh) => `<< /PatternType 2 /Shading ${sh} >>`;

function build(content, pattern, res = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  // A tiling pattern is a stream: pattern(pdf) adds it and returns its entry.
  const p0 = typeof pattern === 'function' ? pattern(pdf) : pattern;
  const c = pdf.add(stream('', content + BODY));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /Pattern << /P0 ${p0} >> ${res}>> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// A tiling pattern whose 10 x 10 cell runs the given content.
const tiling = (cell, paintType = 1) => (pdf) => `${pdf.add(stream(`/PatternType 1 /PaintType ${paintType} /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10 /Resources << >>`, cell))} 0 R`;

const filled = (s = NAME, extra = '') => `q /Pattern cs /P0 scn ${text(72, 700, 24, s, extra)}Q\n`;

test('a heading filled with a dark gradient is not hidden text', async () => {
  for (const sh of [axial('0', '0.3'), axial('0.1 0.2 0.6', '0.6 0.1 0.3', '/DeviceRGB')]) {
    const r = await run(build(filled('Quarterly report'), gradient(sh)));
    assert.deepEqual(hidden(r), [], titles(r));
  }
});

test('text filled with a dark tiling pattern is not hidden text', async () => {
  // Coloured: a dark grey cell with black dots. Uncoloured: painted navy.
  const coloured = build(filled('Quarterly report'), tiling('0.3 g 0 0 10 10 re f 0 g 2 2 3 3 re f'));
  const uncoloured = build(`q [/Pattern /DeviceRGB] cs 0.05 0.1 0.4 /P0 scn ${text(72, 700, 24, 'Quarterly report')}Q\n`, tiling('0 0 10 10 re f', 2));
  for (const bytes of [coloured, uncoloured]) {
    const r = await run(bytes);
    assert.deepEqual(hidden(r), [], titles(r));
  }
});

test('text outlined with a dark gradient is not hidden text', async () => {
  const r = await run(build(`q /Pattern CS /P0 SCN 1 w ${text(72, 700, 24, 'Quarterly report', '1 Tr ')}Q\n`, gradient(axial('0', '0.3'))));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('text filled with a pattern whose colours cannot be read is taken to show', async () => {
  // A tile that draws a stroked line: its colours are not read.
  const r = await run(build(filled('Quarterly report'), tiling('0 G 0 0 m 10 10 l S')));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('text filled with a near-white gradient is white text', async () => {
  const r = await run(build(filled(), gradient(axial('0.97', '1'))));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].title, /^White text on page 1/);
  assert.match(JSON.stringify(f[0]), /Dana Whitlock/);
});

test('text filled with an uncoloured pattern painted white is white text', async () => {
  const r = await run(build(`q [/Pattern /DeviceGray] cs 1 /P0 scn ${text(72, 700, 24, NAME)}Q\n`, tiling('0 0 10 10 re f', 2)));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^White text on page 1/);
});

test('pattern-filled text that draws nothing is still invisible text', async () => {
  const sh = gradient(axial('0', '0.3'));
  // Render mode 3 (no fill, no outline), and a fill opacity of 0.
  const noPaint = build(filled(NAME, '3 Tr '), sh);
  const clear = build(`q /G0 gs /Pattern cs /P0 scn ${text(72, 700, 24, NAME)}Q\n`, sh, '/ExtGState << /G0 << /ca 0 >> >> ');
  for (const bytes of [noPaint, clear]) {
    const r = await run(bytes);
    const f = hidden(r);
    assert.equal(f.length, 1, titles(r));
    assert.match(f[0].title, /^Invisible text on page 1/);
  }
});
