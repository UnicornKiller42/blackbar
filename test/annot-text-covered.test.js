// The words a stamp, text box or other annotation draws can lie under a black
// fill drawn after them, its own or that of a second annotation on top. The
// page shows a black box, the file still holds the words. A dark background
// drawn first, a box that leaves the words in view and words printed again
// on top are ordinary, and raise nothing.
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
  const ids = annots.map(({ subtype = 'Stamp', extra = '', ap, rect = RECT, bbox = rect }) => {
    const form = ap == null ? null : pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [${bbox}] /Resources << /Font << /F1 ${font} 0 R >> ${res(pdf)} >>`, ap));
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

const WORDS = text(72, 600, 12, NAME, '0 g ');
const BAR = box(70, 596, 190, 16);
const ROUND = '0 g 74 596 m 256 596 l 260 596 260 612 256 612 c 74 612 l 70 612 70 596 74 596 c f\n';
const LEAK = `leak: Annotation text under a black box on page 1: ${NAME}`;

test('words of a stamp under its own black box are a leak', async () => {
  const r = await run({ ap: WORDS + BAR });
  assert.deepEqual(said(r), [LEAK]);
  assert.equal(r.findings[0].check, 'under-box');
});

test('words of a stamp under a second black stamp are a leak', async () => {
  assert.deepEqual(said(await run([{ ap: WORDS }, { ap: BAR }])), [LEAK]);
});

test('a rounded black shape over them counts too', async () => {
  assert.deepEqual(said(await run({ ap: WORDS + ROUND })), [LEAK.replace('box', 'shape')]);
});

test('white words under the box are reported once, as covered', async () => {
  assert.deepEqual(said(await run({ ap: text(72, 600, 12, NAME, '1 g ') + BAR })), [LEAK]);
});

test('a text box under its own black box, or under a black square, is reported once', async () => {
  const extra = `/Contents (${NAME}) /DA (/F1 12 Tf 0 g)`;
  assert.deepEqual(said(await run({ subtype: 'FreeText', extra, ap: WORDS + BAR })), [LEAK]);
  assert.deepEqual(said(await run([{ subtype: 'FreeText', extra, ap: WORDS }, { subtype: 'Square', ap: BAR }])), [`leak: Comment text under a box on page 1: ${NAME}`]);
});

const clean = {
  'white letters on a dark box drawn first': [{ ap: BAR + text(72, 600, 12, 'APPROVED', '1 g ') }],
  'a black stamp listed before the words': [[{ ap: BAR }, { ap: text(72, 600, 12, 'APPROVED', '1 g ') }]],
  'the words printed again in white on the box': [{ ap: WORDS + BAR + text(72, 600, 12, NAME, '1 g ') }],
  'a black box beside the words': [{ ap: WORDS + box(150, 596, 110, 16) }],
  'a black line under the words': [{ ap: WORDS + box(72, 596, 60, 2) }],
  'a black line through the words': [{ ap: WORDS + box(72, 603, 60, 1.5) }],
  'a black frame around the words': [{ ap: `${WORDS}0 G 2 w 71 597 188 14 re S\n` }],
  'a ring drawn around the words': [{ ap: `${WORDS}0 g 70 596 m 260 596 l 260 612 l 70 612 l h 71 597 m 71 611 l 259 611 l 259 597 l h f\n` }],
  'a see-through black square on the words': [[{ ap: WORDS }, { subtype: 'Square', extra: '/CA 0.3 /ca 0.3', ap: BAR }]],
  'a yellow highlight on the words': [[{ ap: WORDS }, { subtype: 'Highlight', ap: 'q 1 1 0 rg 70 596 190 16 re f Q\n' }]],
  'a black box of the page under the stamp': [{ ap: text(72, 600, 12, 'APPROVED', '1 g ') }, { content: SHOWN + BAR }],
  'a link that paints black, which viewers draw in different ways': [[{ ap: WORDS }, { subtype: 'Link', ap: BAR }]],
  'a pop-up window with a black appearance': [[{ ap: WORDS }, { subtype: 'Popup', ap: BAR }]],
  'the icon of a sticky note on two letters': [[{ ap: WORDS }, { subtype: 'Text', rect: '90 596 108 614', ap: '0 g 92 596 m 106 596 l 108 598 l 108 612 l 106 614 l 92 614 l 90 612 l 90 598 l f\n' }]],
  'a black fill clipped away from the words': [{ ap: `${WORDS}q 200 596 60 16 re W n 0 g 70 596 190 16 re f Q\n` }],
};
for (const [name, args] of Object.entries(clean)) {
  test(`${name}: nothing under a box`, async () => {
    const r = await run(...args);
    assert.deepEqual(r.findings.filter((f) => f.severity === 'leak').map((f) => f.title), []);
  });
}

test('thousands of words and boxes in one stamp are read in bounded time', async () => {
  let ap = '';
  for (let i = 0; i < 3000; i++) ap += WORDS + BAR;
  const t = Date.now();
  const r = await run({ ap });
  assert.equal(r.findings.filter((f) => f.check === 'under-box').length, 1);
  assert.ok(Date.now() - t < 20000, `${Date.now() - t} ms`);
});
