// A stamp, text box or other annotation can draw words in its appearance
// that never show: white on a white page, set at 1 pt, or in render mode 3.
// Nothing on the page tells they are there, but they are in the file. White
// letters on a dark fill, image, field or gradient of thin lines, small print in a scaled-down seal
// and a white halo behind shown letters are ordinary, and raise nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text, box } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const RECT = '70 596 260 612';
const SHOWN = text(72, 700, 12, 'Statement of the witness follows here.');

// One page with a visible line and annotations, each { subtype, extra, ap,
// rect, bbox }; ap is drawn in page coordinates unless bbox says otherwise.
function onePage(annots, { content = SHOWN, res = () => '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const ids = annots.map(({ subtype = 'Stamp', extra = '', ap, rect = RECT, bbox = rect, extraForm = '' }) => {
    const form = ap == null ? null : pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${bbox}] ${extraForm} /Resources << /Font << /F1 ${font} 0 R >> ${res(pdf)} >>`, ap));
    return pdf.add(`<< /Type /Annot /Subtype /${subtype} /Rect [${rect}] /F 4 ${extra} ${form ? `/AP << /N ${form} 0 R >>` : ''} >>`);
  });
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${res(pdf)} >> /Contents ${c} 0 R /Annots [${ids.map((i) => `${i} 0 R`).join(' ')}] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const run = (annots, o) => audit(onePage([annots].flat(), o), { pdfjs });
const said = (r) => r.findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);
const image = (level) => (pdf) => `/XObject << /Im ${pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8', String.fromCharCode(level).repeat(4)))} 0 R >>`;
// A fill faded by a soft mask, as design tools draw soft edges; here it shows in full.
const softMask = (pdf) => `/ExtGState << /G << /SMask << /S /Luminosity /G ${pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency /CS /DeviceGray >> /Resources << >>', '1 g 0 0 612 792 re f'))} 0 R >> >> >>`;
const seal = (size) => (pdf) => `/XObject << /Seal ${pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 1000 1000] /Resources << /Font << /F1 ${pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')} 0 R >> >>`, text(60, 500, size, 'STATE OF OREGON REGISTERED ENGINEER')))} 0 R >>`;
// A gradient as design tools flatten it: thin lines side by side, each in a colour of its own.
const LINES = (dy = 1, w = 1.05) => {
  let s = '';
  for (let y = 596, k = 0; y < 612; y += dy, k++) s += `q 0.${20 + k} 0.3 0.${60 + k} RG ${w} w 70 ${y + dy / 2} m 260 ${y + dy / 2} l S Q\n`;
  return s;
};
const UPRIGHT = Array.from({ length: 95 }, (_, k) => `q 0 0.4 0.${10 + (k >> 1)} RG 2 w ${71 + 2 * k} 596 m ${71 + 2 * k} 612 l S Q\n`).join('');
const PLACE = 'q 190 0 0 16 70 596 cm /Im Do Q\n';

const WHITE = text(72, 600, 12, NAME, '1 g ');
const TINY = text(72, 600, 1, NAME);
const MODE3 = text(72, 600, 12, NAME, '3 Tr ');

for (const [subtype, extra] of [['Stamp', ''], ['FreeText', `/Contents (${NAME}) /DA (/F1 12 Tf 0 g)`], ['Watermark', '']]) {
  for (const [ap, title] of [[WHITE, 'White text'], [TINY, 'Text too small to read'], [MODE3, 'Invisible text']]) {
    test(`${title} in the appearance of a ${subtype} annotation is a leak, reported once`, async () => {
      const r = await run({ subtype, extra, ap });
      assert.deepEqual(said(r), [`leak: ${title} on page 1: ${NAME}`]);
      assert.equal(r.findings[0].check, 'hidden');
    });
  }
}

test('a white line next to shown words in one stamp is reported without them', async () => {
  const r = await run({ ap: text(72, 600, 12, 'APPROVED') + text(150, 600, 12, NAME, '1 g ') });
  assert.deepEqual(said(r), [`leak: White text on page 1: ${NAME}`]);
});

test('white text on a white fill of the stamp is a leak', async () => {
  assert.deepEqual(said(await run({ ap: box(70, 596, 190, 16, 1) + WHITE })), [`leak: White text on page 1: ${NAME}`]);
});

// An axial gradient from one colour to another, painted by sh over the whole box.
const gradient = (from, to) => ({ res: () => `/Shading << /S0 << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [70 0 260 0] /Extend [true true] /Function << /FunctionType 2 /Domain [0 1] /C0 [${from}] /C1 [${to}] /N 1 >> >> >>` });

test('white letters on a gradient over the whole stamp are not a leak', async () => {
  assert.deepEqual(said(await run({ ap: `/S0 sh\n${WHITE}` }, gradient('0 0.4 0', '0 0.7 0.2'))), []);
  assert.deepEqual(said(await run({ ap: `/S0 sh\n${WHITE}` }, gradient('1 1 1', '0 0.5 0'))), []);
});

test('white text on a near-white gradient, or beside a gradient stamp, is a leak', async () => {
  const leak = [`leak: White text on page 1: ${NAME}`];
  assert.deepEqual(said(await run({ ap: `/S0 sh\n${WHITE}` }, gradient('1 1 1', '0.98 0.98 0.98'))), leak);
  assert.deepEqual(said(await run([{ rect: '70 500 260 516', ap: '/S0 sh\n' }, { ap: WHITE }], gradient('0 0.4 0', '0 0.7 0.2'))), leak);
});

const clean = {
  'a stamp with white letters on its own coloured box': [{ ap: `q 0 0.5 0.2 rg 70 596 190 16 re f Q\n${text(72, 600, 12, 'APPROVED', '1 g ')}` }],
  'a stamp with white letters on its own rounded box': [{ ap: `q 0.7 0 0 rg 74 596 m 256 596 l 260 596 260 612 256 612 c 74 612 l 70 612 70 596 74 596 c f Q\n${text(74, 600, 12, 'APPROVED', '1 g ')}` }],
  'a stamp with white letters on a thick line': [{ ap: `q 0 0 0.6 RG 16 w 70 604 m 260 604 l S Q\n${text(74, 600, 12, 'APPROVED', '1 g ')}` }],
  'a stamp with white letters on its own dark image': [{ ap: PLACE + WHITE }, { res: image(20) }],
  'a text box with white letters on its own dark background': [{ subtype: 'FreeText', extra: `/Contents (${NAME})`, ap: box(70, 596, 190, 16) + WHITE }],
  'a text box with white letters and a dark background colour only': [{ subtype: 'FreeText', extra: `/Contents (${NAME}) /C [0 0 0.4]`, ap: WHITE }],
  'a text box with white letters on a dark band of the page': [{ subtype: 'FreeText', extra: `/Contents (${NAME})`, ap: WHITE }, { content: SHOWN + box(0, 580, 612, 60) }],
  'a text box with white letters on a dark photo of the page': [{ subtype: 'FreeText', extra: `/Contents (${NAME})`, ap: WHITE }, { content: SHOWN + PLACE, res: image(20) }],
  'a text box with white letters on a black square drawn before it': [[{ subtype: 'Square', ap: box(70, 596, 190, 16) }, { subtype: 'FreeText', ap: WHITE }]],
  'a text box with white letters on a square with no appearance': [[{ subtype: 'Square', extra: '/IC [0 0 0]' }, { subtype: 'FreeText', ap: WHITE }]],
  'a text box with white letters on a dark button listed after it': [[{ subtype: 'FreeText', ap: WHITE }, { subtype: 'Widget', extra: '/FT /Btn /Ff 65536 /T (b1)', ap: box(70, 596, 190, 16) }]],
  'a stamp with white letters on its own soft-masked fill': [{ ap: `q /G gs 0 0 0.6 rg 70 596 190 16 re f Q\n${WHITE}` }, { res: softMask }],
  'a text box with white letters on a soft-masked shape of the page': [{ subtype: 'FreeText', ap: WHITE }, { content: `${SHOWN}q /G gs 0 0 0.6 rg 74 596 m 256 596 l 260 604 l 256 612 l 74 612 l 70 604 l f Q\n`, res: softMask }],
  'a stamp with white letters on a gradient of thin lines': [{ ap: LINES() + WHITE }],
  'a stamp with white letters on a gradient of thin upright lines': [{ ap: UPRIGHT + WHITE }],
  'a stamp with white letters on a gradient of thin slanted lines': [{ ap: Array.from({ length: 220 }, (_, k) => `q 0.5 0 0.${10 + (k >> 2)} RG 1 w ${50 + k} 596 m ${66 + k} 612 l S Q\n`).join('') + WHITE }],
  'a text box with white letters on a gradient of thin lines on the page': [{ subtype: 'FreeText', ap: WHITE }, { content: SHOWN + LINES(0.5, 0.5) }],
  'white letters with a dark outline': [{ ap: text(72, 600, 12, NAME, '2 Tr 1 g 0 G ') }],
  'a white halo behind the same words': [{ ap: text(72, 600, 12, NAME, '1 g ') + text(72.5, 600, 12, NAME, '0 g ') }],
  'a seal scaled down to a tenth': [{ bbox: '0 0 1000 1000', rect: '70 560 170 660', ap: text(60, 500, 14, 'STATE OF OREGON REGISTERED ENGINEER') }],
  'a seal scaled down by the matrix of its form': [{ rect: '70 560 170 660', bbox: '0 0 1000 1000', extraForm: '/Matrix [0.1 0 0 0.1 0 0]', ap: text(60, 500, 14, 'STATE OF OREGON REGISTERED ENGINEER') }],
  'a seal drawn as a form scaled down inside the stamp': [{ rect: '70 560 170 660', bbox: '0 0 100 100', ap: 'q 0.1 0 0 0.1 0 0 cm /Seal Do Q\n' }, { res: seal(14) }],
  'a text box with a /Rect of no size, whose words are its comment': [{ subtype: 'FreeText', extra: `/Contents (${NAME})`, rect: '70 596 70 596', bbox: RECT, ap: text(72, 600, 12, NAME) }],
  'a trademark sign in tiny type': [{ ap: text(72, 600, 12, 'Acme') + text(110, 606, 1.5, 'TM') }],
  'OCR text over an image in a stamp': [{ ap: PLACE + MODE3 }, { res: image(200) }],
  'invisible text under letters drawn as shapes': [{ ap: MODE3 + [74, 84, 94, 104].map((x) => `0 g ${x} 600 m ${x + 7} 600 l ${x + 3} 609 l f\n`).join('') }],
  'white dashes': [{ ap: text(72, 600, 12, 'APPROVED') + text(150, 600, 12, '-- --', '1 g ') }],
  'grey letters': [{ ap: text(72, 600, 12, NAME, '0.6 g ') }],
};
for (const [name, args] of Object.entries(clean)) {
  test(`${name}: nothing hidden`, async () => {
    const r = await run(...args);
    assert.deepEqual(r.findings.filter((f) => f.check === 'hidden').map((f) => f.title), []);
  });
}

test('white letters of the page itself on a gradient of thin lines raise nothing, on a rule they do', async () => {
  const hidden = (r) => r.findings.filter((f) => f.check === 'hidden').map((f) => f.title);
  assert.deepEqual(hidden(await run([], { content: SHOWN + LINES() + WHITE })), []);
  assert.deepEqual(hidden(await run([], { content: SHOWN + LINES(4, 0.5) + WHITE })), ['White text on page 1']);
});

test('white letters on ruled paper, near-white lines, or lines drawn after them stay a leak', async () => {
  const leak = [`leak: White text on page 1: ${NAME}`];
  const light = LINES().replace(/[\d.]+ 0.3 [\d.]+ RG/g, '0.98 G');
  for (const [ap, content] of [[LINES(4, 0.5) + WHITE, SHOWN], [light + WHITE, SHOWN], [WHITE + LINES(), SHOWN], [WHITE, SHOWN + LINES(4, 0.5)]]) assert.deepEqual(said(await run({ ap }, { content })), leak);
  // One line through the middle of the letters, and one under them.
  assert.deepEqual(said(await run({ ap: `0 G 1 w 70 604.3 m 260 604.3 l S 70 598 m 260 598 l S\n${WHITE}` })), leak);
});

test('text set tiny inside a scaled-down form, or flattened by its matrix, is a leak', async () => {
  const sealed = { rect: '70 560 170 660', bbox: '0 0 100 100', ap: 'q 0.1 0 0 0.1 0 0 cm /Seal Do Q\n' };
  assert.deepEqual(said(await run(sealed, { res: seal(1) })), ['leak: Text too small to read on page 1: STATE OF OREGON REGISTERED ENGINEER']);
  assert.deepEqual(said(await run({ ap: text(72, 600, 12, NAME), extraForm: '/Matrix [1 0 0 0 0 0]' })), [`leak: Text too small to read on page 1: ${NAME}`]);
});

test('thousands of white lines in a text box are read in bounded time', async () => {
  let ap = '';
  for (let i = 0; i < 4000; i++) ap += text(72, 600, 12, `Arbor ${i}`, '1 g ') + box(70, 580, 1, 1);
  const t = Date.now();
  const r = await run({ ap });
  assert.equal(r.findings.filter((f) => f.check === 'hidden').length, 1);
  assert.ok(Date.now() - t < 20000, `${Date.now() - t} ms`);
});
