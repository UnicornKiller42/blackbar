// A cropped picture (Word, PowerPoint and Keynote save the whole picture and
// draw it through a clipping path) covers only what the clip lets show. Text
// next to the visible part is in plain view, though the picture's full
// frame reaches over it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const SHOWN = text(72, 740, 12, 'Statement of the witness follows here.');
const LINE = text(80, 600, 12, NAME);
// The picture's frame is 300 pt square with its corner at 72,400, so it
// holds LINE; clip is the path it is drawn through.
const picture = (clip) => `q ${clip} 300 0 0 300 72 400 cm /Im1 Do Q\n`;
const LOWER = '72 400 300 150 re W n';
const TRIANGLE = '72 400 m 372 400 l 372 700 l h W n'; // leaves the upper left corner out

function onePage(content, { grey = '\x80', media = '0 0 612 792' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', grey));
  const c = pdf.add(stream('', content));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [${media}] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  return pdf.bytes(`/Root ${pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`)} 0 R`);
}
const run = async (content, o) => (await audit(onePage(content, o), { pdfjs })).findings.map((f) => `${f.severity}: ${f.title}: ${f.recovered}`);

test('text over the cropped-away part of a picture is in view', async () => {
  assert.deepEqual(await run(SHOWN + LINE + picture(LOWER)), []);
  assert.deepEqual(await run(SHOWN + LINE + picture(LOWER), { grey: '\0' }), []);
});

test('so is text over the corner a slanted or round crop leaves out', async () => {
  assert.deepEqual(await run(SHOWN + LINE + picture(TRIANGLE)), []);
});

test('a page-sized picture cropped to a banner is no page-sized image', async () => {
  assert.deepEqual(await run(`${SHOWN}${LINE}q 0 0 612 200 re W n 612 0 0 792 0 0 cm /Im1 Do Q\n`), []);
});

test('text under the part that shows is a leak', async () => {
  assert.deepEqual(await run(SHOWN + LINE + picture('72 590 300 40 re W n')), [`leak: Text under an image on page 1: ${NAME}`]);
  assert.deepEqual(await run(SHOWN + LINE + picture('72 590 300 40 re W n'), { grey: '\0' }), [`leak: Text under a black box on page 1: ${NAME}`]);
  assert.deepEqual(await run(SHOWN + LINE + picture('72 700 m 372 700 l 72 400 l h W n')), [`leak: Text under an image on page 1: ${NAME}`]);
});

test('white text over the cropped-away part of a dark picture is hidden text', async () => {
  const white = text(80, 600, 12, NAME, '1 g ');
  assert.deepEqual(await run(SHOWN + picture(LOWER) + white, { grey: '\x20' }), [`leak: White text on page 1: ${NAME}`]);
  assert.deepEqual(await run(SHOWN + picture('72 590 300 40 re W n') + white, { grey: '\x20' }), []);
});

test('a crop through two outlines, one inside the other, leaves out what either does', async () => {
  const inner = '72 400 m 372 400 l 372 690 l h W n';
  assert.deepEqual(await run(SHOWN + LINE + picture(`${TRIANGLE} ${inner}`)), []);
  const over = '72 700 m 372 700 l 72 400 l h W n';
  assert.deepEqual(await run(SHOWN + LINE + picture(`${over} 72 698 m 370 698 l 72 402 l h W n`)), [`leak: Text under an image on page 1: ${NAME}`]);
});

test('text in a slanted hole cut out of the crop is in view', async () => {
  const hole = '72 400 300 300 re 76 590 m 276 590 l 276 630 l 80 630 l 76 625 l h';
  assert.deepEqual(await run(`${SHOWN}${LINE}${picture(`${hole} W* n`)}`), []);
  assert.deepEqual(await run(`${SHOWN}${LINE}${picture(`${hole} W n`)}`), [`leak: Text under an image on page 1: ${NAME}`], 'no hole: both wind the same way');
});

test('white text over the corner a slanted crop leaves out is hidden text', async () => {
  const white = text(80, 600, 12, NAME, '1 g ');
  assert.deepEqual(await run(SHOWN + picture(TRIANGLE) + white, { grey: '\x20' }), [`leak: White text on page 1: ${NAME}`]);
  assert.deepEqual(await run(SHOWN + picture('72 700 m 372 700 l 72 400 l h W n') + white, { grey: '\x20' }), []);
});
