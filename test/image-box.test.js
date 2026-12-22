// Text under images: a solid image pasted over text is a box too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

// A 2x2 RGB image of one grey level, optionally with a half-transparent SMask.
function imageObj(pdf, gray, smask) {
  let sm = '';
  if (smask) {
    const s = pdf.add('<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x80\x80\x80\x80\nendstream');
    sm = ` /SMask ${s} 0 R`;
  }
  const px = String.fromCharCode(gray, gray, gray).repeat(4);
  return pdf.add(`<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8${sm} /Length 12 >>\nstream\n${px}\nendstream`);
}

// One page whose content may use /Im1 and the /Half graphics state.
function onePage(content, { gray = 0, smask = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = imageObj(pdf, gray, smask);
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> /ExtGState << /Half << /ca 0.5 >> >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const NAME = 'Quinn Arbor';
const line = text(72, 700, 12, NAME);
const w = textWidth(NAME, 12);
const imageAt = (x, y, iw, ih) => `q ${iw} 0 0 ${ih} ${x} ${y} cm /Im1 Do Q\n`;
const over = imageAt(70, 696, w + 4, 15);

test('a black image pasted over text is a black box', async () => {
  const r = await run(onePage(line + over));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black box on page 1');
  assert.equal(f[0].recovered, NAME);
  // Not reported a second time as hidden text.
  assert.equal(statuses(r).hidden, 'pass');
});

test('a black inline image over text is a black box', async () => {
  const inline = 'q ' + (w + 4) + ' 0 0 15 70 696 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI Q\n';
  const f = of(await run(onePage(line + inline)), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text under a black box on page 1');
});

test('an opaque light image over text is reported without calling it black', async () => {
  const f = of(await run(onePage(line + over, { gray: 200 })), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under an image on page 1');
});

test('an image beside the text is not reported', async () => {
  const r = await run(onePage(line + imageAt(72 + w + 20, 690, 120, 80)));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('an image only grazing the text is not reported', async () => {
  // Covers the bottom 3 pt of the line, well under half of each glyph box.
  const r = await run(onePage(line + imageAt(70, 680, w + 4, 18)));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('an image drawn before the text (under it) is not reported', async () => {
  const r = await run(onePage(over + line));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('an image with an SMask is not a certain cover', async () => {
  const r = await run(onePage(line + over, { smask: true }));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].title, 'Text under an image on page 1');
  assert.match(f[0].detail, /could not be proven/);
  assert.equal(f[0].recovered, NAME);
});

test('a half-opaque image (ca 0.5) is not a certain cover', async () => {
  const f = of(await run(onePage(line + 'q /Half gs\n' + over + 'Q\n')), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
});

test('invisible OCR text under a page-sized scan is left to the hidden check', async () => {
  const content = '3 Tr\n' + line + '0 Tr\n' + imageAt(0, 0, 612, 792);
  const r = await run(onePage(content, { gray: 255 }));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('invisible text over a page-sized image is described as a scanned page', async () => {
  const content = imageAt(0, 0, 612, 792) + '3 Tr\n' + line + '0 Tr\n';
  const [f] = of(await run(onePage(content, { gray: 255 })), 'hidden');
  assert.equal(f.title, 'Invisible OCR text over a scanned image on page 1');
  assert.match(f.detail, /^This page is a scanned image with 1 line of invisible text on top/);
});

test('invisible text over a small picture does not call the page a scan', async () => {
  // A logo-sized image under the line: the title stays (alerts match on
  // it), but the page is not a scanned image.
  const content = imageAt(60, 680, w + 30, 40) + '3 Tr\n' + line + '0 Tr\n';
  const r = await run(onePage(content, { gray: 200 }));
  const [f] = of(r, 'hidden');
  assert.equal(f.severity, 'warn');
  assert.equal(f.title, 'Invisible OCR text over a scanned image on page 1');
  assert.doesNotMatch(f.detail, /This page is a scanned image|scanned/);
  assert.match(f.detail, /picture that covers only part of the page/);
  assert.equal(f.recovered, NAME);
});

test('visible text under a page-sized image is a warning, not a box', async () => {
  const r = await run(onePage(line + imageAt(0, 0, 612, 792), { gray: 255 }));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].title, /page-sized image/);
});
