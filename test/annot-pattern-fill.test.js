// A Square annotation whose appearance fills its rect with a dark pattern
// or gradient instead of a flat colour hides the name under it as a black
// fill does, while the text stays in the file. Only the flat fill counted:
// the same Square filled with a black tiling pattern or a dark axial
// gradient passed as "No leaks found". The page's own rules apply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id).map((f) => [f.title, f.recovered]);

const NAME = 'Dana Whitlock';
const X = 72 + textWidth('Witness: ', 12);
const W = +(textWidth(NAME, 12) + 4).toFixed(2);
const LINE = text(72, 700, 12, `Witness: ${NAME}`) + text(72, 600, 12, 'The witness arrived at noon.');

const tile = (cell, paint = 1) =>
  stream(`/Type /Pattern /PatternType 1 /PaintType ${paint} /TilingType 1 /BBox [0 0 8 8] /XStep 8 /YStep 8 /Resources << >>`, cell);
const shading = (c0, c1, extend = true) =>
  `<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 ${W} 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [${c0}] /C1 [${c1}] /N 1 >>${extend ? ' /Extend [true true]' : ''} >>`;
const axial = (c0, c1, extend) => `<< /PatternType 2 /Shading ${shading(c0, c1, extend)} >>`;

// One page with the name on it, under a red-outlined Square whose
// appearance fills its rect as `fill` says, with /P0 as given (or under
// the annotation `kind` says).
function build(pattern, fill = `/Pattern cs /P0 scn 0 0 ${W} 16 re f`, kind = '/Subtype /Square /C [1 0 0]') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fn = pdf.add('<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>');
  const pat = pdf.add(pattern);
  const sh = pdf.add(shading('0', '0.15'));
  const ap = pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 ${W} 16] /Resources << /Pattern << /P0 ${pat} 0 R >> /Shading << /S0 ${sh} 0 R >> /ColorSpace << /Pn [/Pattern [/Separation /None /DeviceGray ${fn} 0 R]] >> >>`, fill));
  const annot = pdf.add(`<< /Type /Annot ${kind} /Rect [${X - 2} 696 ${X - 2 + W} 712] /F 4 /AP << /N ${ap} 0 R >> >>`);
  const c = pdf.add(stream('', LINE));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${annot} 0 R] >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const LEAK = [['Black square annotation over text on page 1', NAME]];

test('a Square filled with a black coloured tiling pattern over a name is a leak', async () => {
  assert.deepEqual(of(await run(build(tile('0 g 0 0 8 8 re f'))), 'unapplied'), LEAK);
});

test('a Square filled with a dark axial gradient over a name is a leak', async () => {
  assert.deepEqual(of(await run(build(axial('0', '0.15'))), 'unapplied'), LEAK);
  assert.deepEqual(of(await run(build('null', `q 0 0 ${W} 16 re W n /S0 sh Q`)), 'unapplied'), LEAK);
});

test('a light pattern, a gradient with a light colour or one not extended is not a cover', async () => {
  for (const p of [tile('0.6 g 0 0 8 8 re f'), axial('0', '0.6'), axial('0', '0.1', false)]) {
    assert.deepEqual(of(await run(build(p)), 'unapplied'), []);
  }
});

test('an uncoloured pattern over /None in a Square still paints nothing', async () => {
  const r = await run(build(tile('0 0 8 8 re f', 2), `/Pn cs 1 /P0 scn 0 0 ${W} 16 re f`));
  assert.deepEqual(of(r, 'unapplied'), []);
});

// The fill paints only inside its clip, as a box on the page does: a dark
// band clipped to the top of the Square leaves the name under the rest of
// it in view. Through a clip over all of the box it is still a cover.
test('a dark fill clipped to a thin band of the Square is not a cover over the name', async () => {
  const band = (paint) => `q 0 13 ${W} 3 re W n ${paint} 0 0 ${W} 16 re f Q`;
  assert.deepEqual(of(await run(build(tile('0 g 0 0 8 8 re f'), band('/Pattern cs /P0 scn'))), 'unapplied'), []);
  assert.deepEqual(of(await run(build(axial('0', '0.15'), band('/Pattern cs /P0 scn'))), 'unapplied'), []);
  assert.deepEqual(of(await run(build('null', band('0 g'))), 'unapplied'), []);
  assert.deepEqual(of(await run(build(axial('0', '0.15'), `q 0 0 ${W} 16 re W n /Pattern cs /P0 scn 0 0 ${W} 16 re f Q`)), 'unapplied'), LEAK);
});

// A fill counts by the box it is drawn over and covers the text its clip
// shows: clipped to part of the name, or to two halves of the box that
// together cover all of it, it still hides what lies under the clip.
test('a dark fill clipped over the name, or over all of it in parts, is a cover', async () => {
  const halves = `q 0 0 ${W} 8 re W n 0 g 0 0 ${W} 16 re f Q q 0 8 ${W} 8 re W n 0 g 0 0 ${W} 16 re f Q`;
  assert.deepEqual(of(await run(build('null', halves)), 'unapplied'), LEAK);
  const left = of(await run(build('null', `q 0 0 ${(W * 0.4).toFixed(2)} 16 re W n 0 g 0 0 ${W} 16 re f Q`)), 'unapplied');
  assert.equal(left.length, 1);
  assert.equal(left[0][0], LEAK[0][0]);
  assert.ok(left[0][1].startsWith('Dana') && left[0][1].length < NAME.length, left[0][1]);
});

// Through a clip a fill paints only where its own box and the clip's box
// meet: a clip over the right half of a fill that stops at 60% of the box
// leaves "hitlock" in view but for the strip between the two.
test('a dark fill covers only where its box and its clip meet', async () => {
  const w = (f) => (W * f).toFixed(2);
  const r = of(await run(build('null', `q ${w(0.5)} 0 ${w(0.5)} 16 re W n 0 g 0 0 ${w(0.6)} 16 re f Q`)), 'unapplied');
  assert.ok(r.every(([, text]) => !/hitlock/.test(text) && text.length <= 2), JSON.stringify(r));
  const short = of(await run(build('null', `q 0 0 ${W} 16 re W n 0 g 0 0 ${w(0.6)} 16 re f Q`)), 'unapplied');
  assert.equal(short.length, 1);
  assert.ok(short[0][1].startsWith('Dana') && !short[0][1].endsWith('lock'), short[0][1]);
});

// A clip over a thin strip through the middle of the name shows a line
// as thin as a strike-through, which leaves the letters readable, as a
// thin band on the page does (see bandCovers).
test('a dark fill clipped to a thin strip through the name is not a cover', async () => {
  const strip = (h) => `q 0 7.5 ${W} ${h} re W n 0 g 0 0 ${W} 16 re f Q`;
  assert.deepEqual(of(await run(build('null', strip(1))), 'unapplied'), []);
  assert.deepEqual(of(await run(build('null', strip(2))), 'unapplied'), []);
  const nested = `q 0 0 ${W} 9 re W n q 0 7 ${W} 9 re W n 0 g 0 0 ${W} 16 re f Q Q`;
  assert.deepEqual(of(await run(build('null', nested)), 'unapplied'), []);
  assert.deepEqual(of(await run(build('null', strip(2), '/Subtype /Widget /FT /Tx /T (name)')), 'unapplied'), []);
  assert.deepEqual(of(await run(build('null', `q 0 0 ${W} 16 re W n 0 g 0 0 ${W} 16 re f Q`, '/Subtype /Widget /FT /Tx /T (name)')), 'unapplied'), [['Black form field over text on page 1', NAME]]);
});
