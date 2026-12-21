// Edge cases of five recent changes to the Hidden text check: text flattened
// by its matrix, text filled with a pattern, text set as a clip and painted
// through, white text on a thick line, and fully transparent text over a
// picture. Hidden words must still be reported; ordinary pages stay silent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text } from '../scripts/make-samples.mjs';

// One page with Helvetica as /F1. `res(pdf)` may add objects and returns
// extra resource entries.
function onePage(content, res = () => '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const extra = res(pdf);
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${extra} >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content, res) => audit(onePage(content, res), { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden');
const leaks = (r) => r.findings.filter((f) => f.severity === 'leak');
const titles = (r) => r.findings.map((f) => `${f.check}: ${f.title}`).join('; ');

const BODY = text(72, 600, 12, 'The parties settled the claim.');
const SECRET = 'Settlement paid to Marta Kovac: 85k.';

const axial = (c0, c1) =>
  `<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 612 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [${c0}] /C1 [${c1}] /N 1 >> /Extend [true true] >>`;

// ---- text flattened by its matrix

test('text slanted almost flat (a tenth of a point tall) is reported as too small', async () => {
  const r = await run(BODY + `BT /F1 1 Tf 12 0 12 0.1 72 700 Tm (${SECRET}) Tj ET\n`);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text too small to read on page 1');
  assert.equal(f[0].recovered, SECRET);
});

test('text slanted hard but still 4 points tall raises nothing', async () => {
  const r = await run(BODY + 'BT /F1 1 Tf 12 0 9 4 72 700 Tm (Italic display heading) Tj ET\n');
  assert.deepEqual(hidden(r), [], titles(r));
});

test('rotated text flattened onto its baseline is reported', async () => {
  // A vertical margin line (rotated 90 degrees) squashed to no height.
  const r = await run(BODY + `BT /F1 1 Tf 0 12 0 12 300 300 Tm (${SECRET}) Tj ET\n`);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text too small to read on page 1');
  assert.equal(f[0].recovered, SECRET);
});

test('rotated text with no width along its line is reported as squeezed', async () => {
  const r = await run(BODY + `BT /F1 1 Tf 0 0 -12 0 300 300 Tm (${SECRET}) Tj ET\n`);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'Text squeezed too narrow to read on page 1');
});

test('a nearly flat cm undone by its inverse is ordinary text', async () => {
  // The first cm leaves text a hundredth as tall; the second restores it.
  const r = await run(BODY + 'q 1 0 1 0.01 0 0 cm 1 0 -100 100 0 0 cm BT /F1 12 Tf 72 700 Td (Ordinary heading text) Tj ET Q\n');
  assert.deepEqual(hidden(r), [], titles(r));
});

// ---- text filled with a pattern

const patterned = (pattern, content) =>
  run(BODY + content, (pdf) => `/Pattern << /P0 ${typeof pattern === 'function' ? pattern(pdf) : pattern} >>`);
const tiling = (cell, paintType = 1) => (pdf) => `${pdf.add(stream(`/PatternType 1 /PaintType ${paintType} /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10 /Resources << >>`, cell))} 0 R`;

test('text filled with a gradient from black to white is not hidden text', async () => {
  const r = await patterned(`<< /PatternType 2 /Shading ${axial('0', '1')} >>`, `q /Pattern cs /P0 scn ${text(72, 700, 24, 'Quarterly report')}Q\n`);
  assert.deepEqual(hidden(r), [], titles(r));
});

test('text filled with a white tile with dark dots is not hidden text', async () => {
  const r = await patterned(tiling('1 g 0 0 10 10 re f 0 g 4 4 2 2 re f'), `q /Pattern cs /P0 scn ${text(72, 700, 24, 'Quarterly report')}Q\n`);
  assert.deepEqual(hidden(r), [], titles(r));
});

test('text filled with an all-white tile is white text', async () => {
  const r = await patterned(tiling('1 g 0 0 10 10 re f 0.98 g 4 4 2 2 re f'), `q /Pattern cs /P0 scn ${text(72, 700, 24, SECRET)}Q\n`);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^White text on page 1/);
  assert.equal(f[0].recovered, SECRET);
});

test('text outlined only with a near-white gradient is white text', async () => {
  const r = await patterned(`<< /PatternType 2 /Shading ${axial('0.97', '1')} >>`, `q /Pattern CS /P0 SCN 1 w ${text(72, 700, 24, SECRET, '1 Tr ')}Q\n`);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^White text on page 1/);
});

test('text filled with a near-white gradient on a dark box raises nothing', async () => {
  const r = await patterned(`<< /PatternType 2 /Shading ${axial('0.97', '1')} >>`, `0.1 0.1 0.3 rg 60 690 500 40 re f q /Pattern cs /P0 scn ${text(72, 700, 24, 'Quarterly report')}Q\n`);
  assert.deepEqual(hidden(r), [], titles(r));
});

// ---- text set as a clip and painted through

const clipRes = (pdf) => {
  const im = pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode', '00>'));
  const mask = pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ImageMask true /BitsPerComponent 1 /Decode [1 0] /Filter /ASCIIHexDecode', 'FF>'));
  return `/XObject << /Im1 ${im} 0 R /Mk ${mask} 0 R >> /ExtGState << /Clear << /ca 0 >> >>`;
};
const clipText = (s) => text(72, 700, 24, s, '7 Tr ');

test('an image painted through text set as a clip is no box over the text beside it', async () => {
  // The photo spans BODY too, but only shows inside the heading's letters.
  const r = await run(`${BODY}q ${clipText('XXXXXXXXXXXXXX')}400 0 0 200 60 560 cm /Im1 Do Q\n`, clipRes);
  assert.deepEqual(leaks(r), [], titles(r));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a fill painted through a text clip away from its letters leaves them invisible', async () => {
  const r = await run(`${BODY}q ${clipText(SECRET)}0 g 60 100 400 40 re f Q\n`, clipRes);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^Invisible text on page 1/);
  assert.equal(f[0].recovered, SECRET);
});

test('a fully transparent fill through a text clip leaves it invisible', async () => {
  const r = await run(`${BODY}q ${clipText(SECRET)}/Clear gs 0 g 0 0 612 792 re f Q\n`, clipRes);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^Invisible text on page 1/);
});

test('a white stencil mask painted through a text clip is white text', async () => {
  const r = await run(`${BODY}q ${clipText(SECRET)}1 g 612 0 0 792 0 0 cm /Mk Do Q\n`, clipRes);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^White text on page 1/);
  assert.equal(f[0].recovered, SECRET);
});

test('white paint then dark paint through one text clip shows the letters', async () => {
  const r = await run(`${BODY}q ${clipText('Quarterly report')}1 g 0 0 612 792 re f 0.1 g 0 0 612 792 re f Q\n`, clipRes);
  assert.deepEqual(hidden(r), [], titles(r));
});

// ---- white text on a thick line

const white = (x, y, size, s) => `1 g BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET 0 g\n`;
const TITLE = 'Quarterly report for the board';

test('white text on a hairline (0 w) is still white text', async () => {
  const r = await run(BODY + '0 G 0 w 60 704 m 552 704 l S\n' + white(72, 699, 14, TITLE));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'White text on page 1');
  assert.equal(f[0].recovered, TITLE);
});

test('white text on a thick line clipped away where the text is, is still white text', async () => {
  const r = await run(BODY + 'q 0 0 50 792 re W n 0 G 24 w 30 704 m 552 704 l S Q\n' + white(72, 699, 14, TITLE));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'White text on page 1');
  assert.equal(f[0].recovered, TITLE);
});

test('white text under a thick black line drawn after it is still reported', async () => {
  // The line is painted later, over the text, as a marker redaction: it is
  // no backdrop for the text, and the words are still in the file.
  const r = await run(BODY + white(72, 699, 14, TITLE) + '0 G 24 w 60 704 m 552 704 l S\n');
  assert.ok(leaks(r).some((f) => f.recovered === TITLE), titles(r));
});

test('white text beside a thick line, not on it, is still white text', async () => {
  const r = await run(BODY + '0 G 24 w 60 750 m 552 750 l S\n' + white(72, 699, 14, TITLE));
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.equal(f[0].title, 'White text on page 1');
});

// ---- fully transparent text over a picture

function rgbaImage(pdf, w, h, rgb, alpha) {
  let a = '';
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a += String.fromCharCode(alpha(x, y));
  const sm = pdf.add(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${a.length} >>\nstream\n${a}\nendstream`);
  const px = String.fromCharCode(...rgb).repeat(w * h);
  return pdf.add(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${sm} 0 R /Length ${px.length} >>\nstream\n${px}\nendstream`);
}
const emoji = (pdf) => `/XObject << /Im1 ${rgbaImage(pdf, 16, 16, [230, 160, 40], (x) => (x >= 5 && x <= 8 ? 0 : 255))} 0 R >> /ExtGState << /Clear << /ca 0 >> >>`;
const EMOJI = `${text(41, 461, 12, 'Emoji')}q 15 0 0 15 94 458 cm /Im1 Do Q\n`;

test('a transparent sentence that only starts on an emoji picture is still invisible text', async () => {
  const r = await run(EMOJI + `q /Clear gs ${text(94, 461, 12, SECRET)}Q\n`, emoji);
  const f = hidden(r);
  assert.equal(f.length, 1, titles(r));
  assert.match(f[0].title, /^Invisible text on page 1/);
  assert.match(f[0].recovered, /Marta Kovac/);
});

test('two emoji characters at /ca 0 on their pictures raise nothing', async () => {
  const r = await run(
    EMOJI + `q 15 0 0 15 109 458 cm /Im1 Do Q\nq /Clear gs ${text(94, 461, 12, 'W')}${text(109, 461, 12, 'W')}Q\n`,
    emoji,
  );
  assert.deepEqual(r.findings.filter((f) => /Invisible|White text/.test(f.title)), [], titles(r));
});

test('a transparent glyph beside an emoji picture, not on it, is invisible text', async () => {
  const r = await run(EMOJI + `q /Clear gs ${text(200, 461, 12, 'W')}${text(200, 300, 12, SECRET)}Q\n`, emoji);
  assert.equal(hidden(r).filter((f) => /^Invisible text/.test(f.title)).length, 1, titles(r));
});
