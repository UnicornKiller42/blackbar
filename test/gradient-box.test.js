// A box filled with a dark gradient instead of a flat colour. Word, Skia
// (Chrome's Save as PDF) and cairo write a gradient shape fill as a shading
// pattern or as sh through a clip, and a near-black gradient box drawn over
// a name hides it as well as a black one, while the text stays in the file.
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

// An axial shading from c0 to c1 across the page.
const axial = (c0, c1, { cs = '/DeviceGray', extend = true, type = 2, coords = '[0 0 612 0]' } = {}) =>
  `<< /ShadingType ${type} /ColorSpace ${cs} /Coords ${coords} /Function << /FunctionType 2 /Domain [0 1] /C0 [${c0}] /C1 [${c1}] /N 1 >>${extend ? ' /Extend [true true]' : ''} >>`;
const patternFill = (sh, draw = BOX) => ({ res: `/Pattern << /P0 << /PatternType 2 /Shading ${sh} >> >>`, content: `q /Pattern cs /P0 scn ${draw} f Q` });
const shFill = (sh) => ({ res: `/Shading << /S0 ${sh} >>`, content: `q ${BOX} W n /S0 sh Q` });

function build({ res, content }, { before = LINE, after = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', before + content + after));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${res} >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

function assertLeak(r) {
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a dark gradient box on page 1');
  assert.equal(f[0].recovered, NAME);
  assert.match(f[0].detail, /dark gradient/);
  assert.equal(r.checks.find((c) => c.id === 'under-box').status, 'leak');
}

test('a box filled with a dark gradient pattern over a name is a leak', async () => {
  assertLeak(await run(build(patternFill(axial('0', '0.15')))));
});

test('a dark gradient painted with sh through a box-shaped clip is a leak', async () => {
  assertLeak(await run(build(shFill(axial('0', '0.15')))));
});

test('a dark RGB gradient (navy to black) counts too', async () => {
  assertLeak(await run(build(patternFill(axial('0.05 0.1 0.3', '0 0 0', { cs: '/DeviceRGB' })))));
});

test('a gradient with a light or mid-tone colour in it is not a cover', async () => {
  for (const [c0, c1] of [['0', '0.6'], ['0.4', '0.9'], ['1', '1']]) {
    const r = await run(build(patternFill(axial(c0, c1))));
    assert.deepEqual(of(r, 'under-box'), [], `${c0} to ${c1}`);
  }
});

test('a gradient that may leave part of the box unpainted is not counted', async () => {
  // Not extended, or radial: what it paints depends on its geometry.
  for (const sh of [axial('0', '0.1', { extend: false }), axial('0', '0.1', { type: 3, coords: '[300 700 0 300 700 20]' })]) {
    const r = await run(build(patternFill(sh)));
    assert.deepEqual(of(r, 'under-box'), []);
  }
});

test('white text on a dark gradient banner raises nothing', async () => {
  const banner = patternFill(axial('0', '0.15'), '60 690 300 30 re');
  const r = await run(build(banner, { before: '', after: text(72, 700, 14, 'Quarterly report', '1 g ') }));
  assert.deepEqual(of(r, 'under-box'), []);
  assert.deepEqual(of(r, 'hidden'), []);
});
