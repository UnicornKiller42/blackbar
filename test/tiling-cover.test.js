// A box filled with a black tiling pattern instead of a flat colour
// (/Pattern cs /P0 scn ... re f, the tile itself painting black). It hides a
// name as well as a black box does, while the text stays in the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Dana Whitlock';
const X = 72 + textWidth('Witness: ', 12);
const W = textWidth(NAME, 12);
const LINE = text(72, 700, 12, `Witness: ${NAME}`) + text(72, 600, 12, 'The witness arrived at noon.');
const BOX = `${(X - 1).toFixed(2)} 696 ${(W + 2).toFixed(2)} 16 re`;

// A tiling pattern with an 8 x 8 cell drawn by cell.
const tile = (cell, { paint = 1, step = 8 } = {}) =>
  stream(`/Type /Pattern /PatternType 1 /PaintType ${paint} /TilingType 1 /BBox [0 0 8 8] /XStep ${step} /YStep ${step} /Resources << >>`, cell);

function build(pattern, { fill = `q /Pattern cs /P0 scn ${BOX} f Q`, before = LINE, after = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pat = pdf.add(pattern);
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', before + fill + after));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /Pattern << /P0 ${pat} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

function assertLeak(r) {
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a dark pattern box on page 1');
  assert.equal(f[0].recovered, NAME);
  assert.match(f[0].detail, /repeating pattern/);
  assert.equal(r.checks.find((c) => c.id === 'under-box').status, 'leak');
}

test('a box filled with a black tiling pattern over a name is a leak', async () => {
  assertLeak(await run(build(tile('0 g 0 0 8 8 re f'))));
});

test('a tile of dark squares in two tones counts too', async () => {
  assertLeak(await run(build(tile('0 0 0 rg 0 0 8 8 re f 0.1 0.1 0.15 rg 0 0 4 4 re f 4 4 4 4 re f'))));
});

test('an uncoloured pattern painted black with scn counts too', async () => {
  const fill = `q [/Pattern /DeviceGray] cs 0 /P0 scn ${BOX} f Q`;
  assertLeak(await run(build(tile('0 0 8 8 re f', { paint: 2 }), { fill })));
});

test('a light pattern, or one with a light colour in its tile, is not a cover', async () => {
  for (const cell of ['0.6 g 0 0 8 8 re f', '1 g 0 0 8 8 re f', '0 g 0 0 8 8 re f 1 g 3 3 2 2 re f']) {
    const r = await run(build(tile(cell)));
    assert.deepEqual(of(r, 'under-box'), [], cell);
  }
  const light = `q [/Pattern /DeviceGray] cs 0.9 /P0 scn ${BOX} f Q`;
  assert.deepEqual(of(await run(build(tile('0 0 8 8 re f', { paint: 2 }), { fill: light })), 'under-box'), []);
});

test('a hatch, dots, or tiles with gaps between them are not covers', async () => {
  for (const [cell, opts] of [
    ['0 g 0 0 8 2 re f', {}], // stripes
    ['0 g 4 1 m 7 1 7 7 4 7 c 1 7 1 1 4 1 c f', {}], // round dots
    ['0 g 0 0 8 8 re f', { step: 12 }], // a gap between tiles
    ['0 G 4 w 0 4 m 8 4 l S', {}], // a stroke
  ]) {
    const r = await run(build(tile(cell, opts)));
    assert.deepEqual(of(r, 'under-box'), [], cell);
  }
});

test('white text on a dark pattern banner raises nothing', async () => {
  const r = await run(build(tile('0 g 0 0 8 8 re f'), { before: '', fill: 'q /Pattern cs /P0 scn 60 690 300 30 re f Q', after: text(72, 700, 14, 'Quarterly report', '1 g ') }));
  assert.deepEqual(of(r, 'under-box'), []);
  assert.deepEqual(of(r, 'hidden'), []);
});
