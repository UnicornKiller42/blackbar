// A name hyphenated across two lines under boxes, with an invisible run
// (3 Tr, over no scan) drawn between the two lines in the drawing order:
// a hidden marker, or a tagged-PDF artifact. The page reading skips such a
// run, but it broke the chain of runs the hyphen joins are read from, so
// the halves stayed two words, "whit" and "lock", and a bookmark naming
// "Whitlock" passed. The run is stepped over now, as a run of spaces is,
// and its own text no longer joins with the visible line before or after
// it, which made a word of "Whit-" and an invisible "lock". Invisible text
// under a box is still a hidden word of its own, joined with invisible
// text on the next line, and an OCR layer over a scan is read as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';
const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;

// One page drawing content, and a bookmark titled title. With scan, the
// page is a grey image the size of the page, drawn first.
function onePage(content, title, scan = false) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = scan ? pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8', '\xf0\xe8\xe8\xf0')) : null;
  const body = (scan ? 'q 612 0 0 792 0 0 cm /Im1 Do Q\n' : '') + content;
  const c = pdf.add(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16(title)} /Parent ${root} 0 R /Dest [${pg} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  const xo = scan ? ` /XObject << /Im1 ${im} 0 R >>` : '';
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >>${xo} >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const leaks = async (bytes) =>
  (await audit(bytes, { pdfjs })).findings.filter((f) => f.check === 'outside' && f.severity === 'leak').map((f) => [f.title, f.recovered]);
const LEAK = [['Bookmark title repeats hidden text on page 1', 'Interview with Whitlock']];
const W = (s) => textWidth(s, 12);
// Text drawn invisible (3 Tr), the render mode set inside q and Q so the
// text after it is drawn as before.
const hide = (x, y, s) => `q ${text(x, y, 12, s, '3 Tr ')}Q\n`;
// Boxes over "Whit-" after "Witness: Dana " on the line at 700, and over
// "lock" on the line at 686.
const boxes = box(72 + W('Witness: Dana ') - 1, 696, W('Whit-') + 2, 16) + box(71, 682, W('lock') + 2, 16);
const LINE1 = text(72, 700, 12, 'Witness: Dana Whit-');
const LINE2 = text(72, 686, 12, 'lock arrived.');

test('an invisible marker drawn between the two lines', async () => {
  const content = LINE1 + hide(300, 400, 'ref 0042') + LINE2 + boxes;
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('an invisible tagged artifact drawn between the two lines', async () => {
  const content = LINE1 + '/Artifact BMC\n' + hide(500, 40, 'Page 1 of 3') + 'EMC\n' + LINE2 + boxes;
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('control: an invisible run is not joined into a word with visible text', async () => {
  const content = LINE1 + hide(72, 686, 'lock') + boxes + text(72, 600, 12, 'The clerk took notes.');
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), []);
});

test('control: an invisible run ending in a hyphen is not joined with the visible line after it', async () => {
  const content = hide(72, 700, 'Witness: Dana Whit-') + LINE2 + boxes;
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), []);
});

test('invisible text under the boxes is still a hidden word, joined across its lines', async () => {
  const content = hide(72, 700, 'Witness: Dana Whit-') + hide(72, 686, 'lock arrived.') + boxes;
  assert.deepEqual(await leaks(onePage(content, 'Interview with Whitlock')), LEAK);
});

test('an OCR layer over a scan is read as before', async () => {
  const ocr = hide(72, 700, 'Witness: Dana Whit-') + hide(72, 686, 'lock arrived.');
  assert.deepEqual(await leaks(onePage(ocr + boxes, 'Interview with Whitlock', true)), LEAK);
  // An OCR word between the lines is read, so it parts them as before.
  const between = hide(72, 700, 'Witness: Dana Whit-') + hide(300, 400, 'ref 0042') + hide(72, 686, 'lock arrived.');
  assert.deepEqual(await leaks(onePage(between + boxes, 'Interview with Whitlock', true)), []);
});

test('the cache version is bumped for invisible runs stepped over in hyphen joins', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 218, 'cache version bumped for invisible runs stepped over in hyphen joins');
});
