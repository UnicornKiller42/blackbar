// Text set as a clip (7 Tr) and then painted through, with a gradient (sh),
// a fill or an image, is how design tools and cairo draw gradient or photo
// lettering: the letters show in what is painted through them. Before this
// the Hidden text check judged 7 Tr text by its mode alone and called every
// such heading "Invisible text". Text set as a clip that nothing paints
// through stays invisible text, and letters painted near white are white text.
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

const axial = (c0, c1) =>
  `<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 612 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [${c0}] /C1 [${c1}] /N 1 >> /Extend [true true] >>`;

function build(content, { sh = axial('0', '0.3'), pixel = '00' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode', `${pixel}>`));
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const c = pdf.add(stream('', BODY + content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /Shading << /Sh0 ${sh} >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const clipText = (s = 'Quarterly report') => text(72, 700, 24, s, '7 Tr ');

test('a heading set as a clip and painted with a dark gradient (sh) is not hidden text', async () => {
  const r = await run(build(`q ${clipText()}/Sh0 sh Q\n`));
  assert.deepEqual(r.findings.filter((f) => f.severity === 'leak'), [], titles(r));
  assert.deepEqual(hidden(r), [], titles(r));
});

test('a heading set as a clip and painted with a fill or an image is not hidden text', async () => {
  const fill = build(`q ${clipText()}0 0 0.4 rg 0 0 612 792 re f Q\n`);
  const image = build(`q ${clipText()}612 0 0 792 0 0 cm /Im1 Do Q\n`);
  for (const bytes of [fill, image]) {
    const r = await run(bytes);
    assert.deepEqual(r.findings.filter((f) => f.severity === 'leak'), [], titles(r));
    assert.deepEqual(hidden(r), [], titles(r));
  }
});

test('a fill painted through text set as a clip is not a box over other text', async () => {
  // The black fill only paints the letters of the heading, not BODY under it.
  const r = await run(build(`q ${text(72, 600, 30, 'XXXXXXXXXXXXXX', '7 Tr ')}0 g 60 590 400 40 re f Q\n`));
  assert.deepEqual(r.findings.filter((f) => f.check === 'under-box' || f.severity === 'leak'), [], titles(r));
});

test('text set as a clip that nothing paints through is still invisible text', async () => {
  // Nothing painted before Q; the gradient after Q fills the page, not the letters.
  for (const content of [`q ${clipText(NAME)}Q\n`, `q ${clipText(NAME)}Q /Sh0 sh\n`]) {
    const r = await run(build(content));
    const f = hidden(r);
    assert.equal(f.length, 1, titles(r));
    assert.match(f[0].title, /^Invisible text on page 1/);
    assert.match(JSON.stringify(f[0]), /Dana Whitlock/);
  }
});

test('text set as a clip and painted near white is white text', async () => {
  const sh = build(`q ${clipText(NAME)}/Sh0 sh Q\n`, { sh: axial('0.97', '1') });
  const fill = build(`q ${clipText(NAME)}1 g 0 0 612 792 re f Q\n`);
  for (const bytes of [sh, fill]) {
    const r = await run(bytes);
    const f = hidden(r);
    assert.equal(f.length, 1, titles(r));
    assert.equal(f[0].severity, 'leak');
    assert.match(f[0].title, /^White text on page 1/);
    assert.match(JSON.stringify(f[0]), /Dana Whitlock/);
  }
});
