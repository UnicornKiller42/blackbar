// Ordinary PDFs that must not raise alarms: patterns seen in macOS (Quartz)
// output from AppKit text printing and WebKit, rebuilt here by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, pdfString } from '../scripts/make-samples.mjs';

// Pages that share one font and one resource dictionary. `objects(pdf)`
// may add objects first and return extra resource entries.
function doc(contents, objects = () => '', mediaBox = '0 0 612 792', pageExtra = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const extra = objects(pdf);
  const cs = contents.map((c) => pdf.add(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`));
  const pagesNum = pdf.next + contents.length;
  const kids = cs.map((c) =>
    pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [${mediaBox}] ${pageExtra}/Resources << /Font << /F1 ${font} 0 R >> ${extra} >> /Contents ${c} 0 R >>`),
  );
  pdf.add(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (contents, objects, mediaBox, pageExtra) => audit(doc(contents, objects, mediaBox, pageExtra), { pdfjs });
const titles = (r) => r.findings.map((f) => f.title);
const has = (r, re) => r.findings.filter((f) => re.test(f.title));

const A = 'The committee met on Tuesday evening.';
const B = 'Minutes were approved without changes.';
const C = 'The next meeting is in the library.';

// ---- pagination overflow (AppKit prints a whole block on each page it
// touches, clipped to the page: the lines past the clip are on the next page)

test('a line clipped off page 1 and shown on page 2 is not hidden text', async () => {
  const p1 = `q 54 60 504 680 re W n\n${text(72, 700, 12, A)}${text(72, 40, 12, B)}Q\n`;
  const p2 = `q 54 60 504 680 re W n\n${text(72, 1000, 12, A)}${text(72, 700, 12, B)}${text(72, 680, 12, C)}Q\n`;
  const r = await run([p1, p2]);
  assert.deepEqual(has(r, /clipped|outside the visible/), [], titles(r).join('; '));
  assert.equal(r.checks.find((c) => c.id === 'hidden').status, 'pass');
});

test('a clipped line that no neighbouring page shows is still reported', async () => {
  const p1 = `q 54 60 504 680 re W n\n${text(72, 700, 12, A)}${text(72, 40, 12, B)}Q\n`;
  const p2 = `${text(72, 700, 12, C)}`;
  const p3 = `${text(72, 700, 12, B)}`; // not adjacent to page 1
  const r = await run([p1, p2, p3]);
  const f = has(r, /clipped/);
  assert.equal(f.length, 1);
  assert.equal(f[0].page, 1);
  assert.equal(f[0].recovered, B);
});

test('a clipped line only partly shown on the next page is still reported', async () => {
  const p1 = `q 54 60 504 680 re W n\n${text(72, 700, 12, A)}${text(72, 40, 12, B)}Q\n`;
  const p2 = `${text(72, 700, 12, B.slice(0, 20))}`;
  const r = await run([p1, p2]);
  assert.equal(has(r, /clipped/).length, 1);
});

// ---- white text on fills that are not plain opaque rectangles

test('white text on a dark rounded box is not white text', async () => {
  // Rounded rectangle 60..400 x 680..730, corner radius 10, as WebKit draws it.
  const rounded =
    '0.13 g 70 730 m 390 730 l 395.5 730 400 725.5 400 720 c 400 690 l 400 684.5 395.5 680 390 680 c ' +
    '70 680 l 64.5 680 60 684.5 60 690 c 60 720 l 60 725.5 64.5 730 70 730 c h f\n';
  const r = await run([`${rounded}1 g ${text(80, 700, 12, A)}0 g ${text(72, 600, 12, B)}`]);
  assert.deepEqual(has(r, /White text/), [], titles(r).join('; '));
});

test('white text on a dark circle is not white text', async () => {
  const k = 0.5523 * 30;
  const circle = `0.8 0 0 rg 330 700 m 330 ${700 + k} ${300 + k} 730 300 730 c ${300 - k} 730 270 ${700 + k} 270 700 c ` +
    `270 ${700 - k} ${300 - k} 670 300 670 c ${300 + k} 670 330 ${700 - k} 330 700 c h f\n`;
  const r = await run([`${circle}1 g ${text(288, 696, 10, '42%')}`]);
  assert.deepEqual(has(r, /White text/), []);
});

const SHADING = '<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 680 0 730] /Extend [true true] ' +
  '/Function << /FunctionType 2 /Domain [0 1] /C0 [0.07 0.13 0.2] /C1 [0.27 0.33 0.4] /N 1 >> >>';

test('white text on a gradient (clip, then sh) is not white text', async () => {
  const r = await run(
    [`q 60 680 400 50 re W n /Sh1 sh Q\n1 g ${text(72, 700, 12, A)}`],
    () => `/Shading << /Sh1 ${SHADING} >>`,
  );
  assert.deepEqual(has(r, /White text/), [], titles(r).join('; '));
});

test('white text on a box filled with a gradient pattern is not white text', async () => {
  const r = await run(
    [`q /Pattern cs /P1 scn 60 680 400 50 re f Q\n1 g ${text(72, 700, 12, A)}`],
    () => `/Pattern << /P1 << /PatternType 2 /Shading ${SHADING} >> >>`,
  );
  assert.deepEqual(has(r, /White text/), [], titles(r).join('; '));
});

test('white text on a half-transparent black box is not white text', async () => {
  const r = await run(
    [`q /Half gs 0 g 60 680 400 50 re f Q\n1 g ${text(72, 700, 12, A)}`],
    () => '/ExtGState << /Half << /ca 0.5 >> >>',
  );
  assert.deepEqual(has(r, /White text/), [], titles(r).join('; '));
});

test('white text on a nearly clear box is still white text', async () => {
  const r = await run(
    [`q /Faint gs 0 g 60 680 400 50 re f Q\n1 g ${text(72, 700, 12, A)}`],
    () => '/ExtGState << /Faint << /ca 0.03 >> >>',
  );
  assert.equal(has(r, /White text on page 1/).length, 1);
});

test('a gradient elsewhere on the page does not excuse white text', async () => {
  const r = await run(
    [`q 60 100 400 50 re W n /Sh1 sh Q\n1 g ${text(72, 700, 12, A)}`],
    () => `/Shading << /Sh1 ${SHADING} >>`,
  );
  assert.equal(has(r, /White text on page 1/).length, 1);
});

// ---- transparent images (signatures, stamps) drawn over text

// An RGB image with an 8-bit SMask; alpha(x, y) gives 0..255, y = 0 is the top row.
function rgbaImage(pdf, w, h, rgb, alpha) {
  let a = '';
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a += String.fromCharCode(alpha(x, y));
  const sm = pdf.add(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${a.length} >>\nstream\n${a}\nendstream`);
  const px = String.fromCharCode(...rgb).repeat(w * h);
  return pdf.add(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${sm} 0 R /Length ${px.length} >>\nstream\n${px}\nendstream`);
}

const NAME = 'Alex Example, Treasurer';
const nameW = textWidth(NAME, 12);

test('a transparent signature drawn over a name is not a cover', async () => {
  // A one-row pen stroke across the middle of the line; the rest is clear.
  const objects = (pdf) => `/XObject << /Im1 ${rgbaImage(pdf, 40, 10, [20, 30, 90], (x, y) => (y === 5 ? 255 : 0))} 0 R >>`;
  const r = await run([`${text(72, 700, 12, NAME)}q ${nameW + 10} 0 0 16 66 696 cm /Im1 Do Q\n`], objects);
  assert.deepEqual(has(r, /under/), [], titles(r).join('; '));
  assert.equal(r.checks.find((c) => c.id === 'under-box').status, 'pass');
});

test('a rotated, half-transparent stamp over text is not a cover', async () => {
  const objects = (pdf) => `/XObject << /Im1 ${rgbaImage(pdf, 20, 10, [200, 20, 20], (x, y) => (x === 0 || y === 0 || x === 19 || y === 9 ? 140 : 0))} 0 R >>`;
  // 160 x 60 pt, turned by -12 degrees, over two lines of text.
  const c = Math.cos(-0.21), s = Math.sin(-0.21);
  const cm = [160 * c, 160 * s, -60 * s, 60 * c, 120, 660].map((v) => v.toFixed(3)).join(' ');
  const r = await run([`${text(72, 700, 12, A)}${text(72, 680, 12, B)}q ${cm} cm /Im1 Do Q\n`], objects);
  assert.deepEqual(has(r, /under/), [], titles(r).join('; '));
});

test('an opaque bar inside a transparent image still covers the text', async () => {
  // Columns 2..7 of 10 are solid black; the text sits inside them.
  const objects = (pdf) => `/XObject << /Im1 ${rgbaImage(pdf, 10, 10, [0, 0, 0], (x) => (x >= 2 && x <= 7 ? 255 : 0))} 0 R >>`;
  const W = nameW * 2.5;
  const r = await run([`${text(72, 700, 12, NAME)}q ${W} 0 0 26 ${72 - 0.75 * nameW} 690 cm /Im1 Do Q\n`], objects);
  const f = has(r, /under an image|under a black box/);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, NAME);
});

test('a transparent glyph over an emoji picture is not invisible text', async () => {
  // Quartz draws a colour emoji as a picture and lays its character over it
  // at /ca 0, so it can be copied. A family emoji is clear between the figures,
  // where the character's centre falls.
  const objects = (pdf) => `/XObject << /Im1 ${rgbaImage(pdf, 16, 16, [230, 160, 40], (x) => (x >= 5 && x <= 8 ? 0 : 255))} 0 R >> /ExtGState << /Clear << /ca 0 >> >>`;
  const r = await run([`${text(41, 461, 12, 'Emoji')}q 15 0 0 15 94 458 cm /Im1 Do Q\nq /Clear gs ${text(94, 461, 12, 'W')}Q\n`], objects);
  assert.deepEqual(has(r, /Invisible|White text/), [], titles(r).join('; '));
  // Without the picture, the same glyph is still invisible text.
  const bare = await run([`${text(41, 461, 12, 'Emoji')}q /Clear gs ${text(94, 461, 12, 'W')}Q\n`], objects);
  assert.equal(has(bare, /Invisible text/).length, 1, titles(bare).join('; '));
});

// ---- document properties

test('a placeholder title such as Untitled is not reported', async () => {
  const withInfo = (title) => {
    const pdf = new Pdf();
    const c = text(72, 700, 12, A);
    const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const cs = pdf.add(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
    const pagesNum = pdf.next + 1;
    const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${cs} 0 R >>`);
    pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
    const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
    const info = pdf.add(`<< /Title (${title}) /Producer (macOS Quartz PDFContext) >>`);
    return audit(pdf.bytes(`/Root ${cat} 0 R /Info ${info} 0 R`), { pdfjs });
  };
  for (const t of ['Untitled', 'Untitled 2', 'untitled-1']) {
    const r = await withInfo(t);
    assert.deepEqual(r.findings.filter((f) => f.check === 'metadata'), [], t);
  }
  const named = await withInfo('Minutes for R. Okafor');
  assert.equal(named.findings.filter((f) => f.check === 'metadata').length, 1);
});

// ---- found by a sweep over PDFs that ship with macOS and its apps
// (regulatory labels, keyboard reference cards, device icons). Rebuilt here.

// A rectangle as a closed path, counter-clockwise or clockwise.
const ccw = (x0, y0, x1, y1) => `${x0} ${y0} m ${x1} ${y0} l ${x1} ${y1} l ${x0} ${y1} l h `;
const cw = (x0, y0, x1, y1) => `${x0} ${y0} m ${x0} ${y1} l ${x1} ${y1} l ${x1} ${y0} l h `;
const lineW = textWidth(A, 12);

test('text inside a dark box outline (a frame with a hole) is not under a box', async () => {
  // Outer rectangle one way, inner the other: nonzero fill leaves a 0.5 pt border.
  const r = await run([`${text(72, 700, 12, A)}0.17 0.18 0.21 rg ${ccw(66, 690, 80 + lineW, 718)}${cw(66.5, 690.5, 79.5 + lineW, 717.5)}f\n`]);
  assert.deepEqual(has(r, /under/), [], titles(r).join('; '));
  // Even-odd fill makes the same hole, whatever the winding.
  const eo = await run([`${text(72, 700, 12, A)}0 g ${ccw(66, 690, 80 + lineW, 718)}${ccw(66.5, 690.5, 79.5 + lineW, 717.5)}f*\n`]);
  assert.deepEqual(has(eo, /under/), [], titles(eo).join('; '));
  // Both one way under nonzero fill: a solid box, still a leak.
  const solid = await run([`${text(72, 700, 12, A)}0 g ${ccw(66, 690, 80 + lineW, 718)}${ccw(66.5, 690.5, 79.5 + lineW, 717.5)}f\n`]);
  assert.equal(has(solid, /Text under a black box on page 1/).length, 1, titles(solid).join('; '));
});

test('grey text in a grey frame is not text in the same colour as its box', async () => {
  const grey = '0.39 0.43 0.45';
  const r = await run([`${grey} rg ${ccw(66, 690, 80 + lineW, 718)}${cw(66.3, 690.3, 79.7 + lineW, 717.7)}f\n${text(72, 700, 12, A)}`]);
  assert.deepEqual(has(r, /same colour/), [], titles(r).join('; '));
  const filled = await run([`${grey} rg ${ccw(66, 690, 80 + lineW, 718)}f\n${text(72, 700, 12, A)}`]);
  assert.equal(has(filled, /same colour/).length, 1, titles(filled).join('; '));
});

test('white text in a hairline dark frame is still white text', async () => {
  const r = await run([`0 g ${ccw(66, 690, 80 + lineW, 718)}${cw(66.3, 690.3, 79.7 + lineW, 717.7)}f\n1 g ${text(72, 700, 12, A)}`]);
  assert.equal(has(r, /White text on page 1/).length, 1, titles(r).join('; '));
});

// Text line at y = 700 (12 pt), ending at x = 72 + lineW.
const x = 90 + lineW;

test('the stem of a letter drawn as outlines is not a redaction box', async () => {
  // 7 pt text: a 2.2 pt stem is more than half a character wide.
  const small = text(72, 700, 7, A);
  const sx = 80 + textWidth(A, 7);
  const r = await run([`${small}0 g ${sx} 698 2.2 9.5 re f\n`]);
  assert.deepEqual(has(r, /fits about/), [], titles(r).join('; '));
  // A real box on the same line is still measured.
  const real = await run([`${small}0 g ${sx} 698 30 8 re f\n`]);
  assert.equal(has(real, /fits about/).length, 1, titles(real).join('; '));
});

test('a block letter beside curved letters in the same ink is not a redaction box', async () => {
  // An "o" (curved) and an "I" (a 5 x 9 rectangle) of a wordmark drawn as paths.
  const k = 0.5523 * 4.5;
  const o = `${x + 16} 702.5 m ${x + 16} ${702.5 + k} ${x + 11.5 + k} 707 ${x + 11.5} 707 c ${x + 11.5 - k} 707 ${x + 7} ${702.5 + k} ${x + 7} 702.5 c ` +
    `${x + 7} ${702.5 - k} ${x + 11.5 - k} 698 ${x + 11.5} 698 c ${x + 11.5 + k} 698 ${x + 16} ${702.5 - k} ${x + 16} 702.5 c h f\n`;
  const r = await run([`${text(72, 700, 12, A)}0 g ${x} 698 5 9 re f\n${o}`]);
  assert.deepEqual(has(r, /fits about/), [], titles(r).join('; '));
});

test('a dark tile with a symbol drawn on it is not a redaction box', async () => {
  const k = 0.5523 * 5;
  const dot = `${x + 14} 704 m ${x + 14} ${704 + k} ${x + 9 + k} 709 ${x + 9} 709 c ${x + 9 - k} 709 ${x + 4} ${704 + k} ${x + 4} 704 c ` +
    `${x + 4} ${704 - k} ${x + 9 - k} 699 ${x + 9} 699 c ${x + 9 + k} 699 ${x + 14} ${704 - k} ${x + 14} 704 c h f\n`;
  const r = await run([`${text(72, 700, 12, A)}0 g ${x} 695 18 18 re f\n1 g ${dot}`]);
  assert.deepEqual(has(r, /fits about/), [], titles(r).join('; '));
});

test('a black square filled through a plus-shaped clip is an icon, not a box', async () => {
  // Quartz draws a "+" icon by clipping a filled square to the plus shape.
  const plus = '9 18 m 9 14 l 13 14 l 13 13 l 9 13 l 9 9 l 8 9 l 8 13 l 4 13 l 4 14 l 8 14 l 8 18 l h W* n ';
  const label = text(19, 6, 15, 'ENV');
  const r = await run([`q ${plus}0 g -1 4 19 19 re f Q\n${label}`], undefined, '0 0 50 22');
  assert.deepEqual(has(r, /fits about/), [], titles(r).join('; '));
  const square = await run([`q 0 g -1 4 19 19 re f Q\n${label}`], undefined, '0 0 50 22');
  assert.equal(has(square, /fits about/).length, 1, titles(square).join('; '));
});

test('labels on an icon-sized page are not too small to read', async () => {
  // A 130 x 32 pt device picture with 1.46 pt port labels: shown enlarged.
  const labels = `${text(26, 19.7, 1.46, 'OUT 1')}${text(80, 19.7, 1.46, 'IN 1')}`;
  const icon = await run([labels], undefined, '0 0 130 32');
  assert.deepEqual(has(icon, /too small/), [], titles(icon).join('; '));
  // The same labels on a letter page are tiny.
  const letter = await run([labels]);
  assert.equal(has(letter, /too small/).length, 1);
  // Text far smaller than the icon's own scale still is.
  const dust = await run([text(26, 10, 0.3, 'PIN 4471')], undefined, '0 0 130 32');
  assert.equal(has(dust, /too small/).length, 1);
});

test('a tiny trademark sign on a logo is not hidden text', async () => {
  const r = await run([`${text(72, 700, 12, A)}${text(300, 708, 0.69, 'MR')}${text(320, 708, 0.7, '®')}`]);
  assert.deepEqual(has(r, /too small/), [], titles(r).join('; '));
  const words = await run([`${text(72, 700, 12, A)}${text(300, 708, 0.69, 'PIN 4471')}`]);
  assert.equal(has(words, /too small/).length, 1);
});

// ---- found by a second sweep (a LaTeX manual, a device picture, a
// regulatory sheet). Rebuilt here.

test('a line too long for an uncropped page runs off the edge without being hidden text', async () => {
  // TeX's overfull line: an unbreakable link set past the right margin, with
  // the comma after it in its own run, flush against it, fully off the page.
  const link = 'How to avoid memory waste when manipulating multiple similar topologies?';
  const lx = 440, end = lx + textWidth(link, 9);
  assert.ok(end > 700, 'more than half of the link is past the edge');
  const line = `${text(72, 400, 9, 'See also')}0 0 1 rg ${text(lx, 400, 9, link)}0 g ${text(end, 400, 9, ',')}`;
  const r = await run([line]);
  assert.deepEqual(has(r, /outside the visible/), [], titles(r).join('; '));
  // The same page cut down by a crop box: the words past it were cropped away.
  const cropped = await run([line], undefined, undefined, '/CropBox [0 0 560 792] ');
  assert.equal(has(cropped, /outside the visible/).length, 1, titles(cropped).join('; '));
  // A line set wholly to the right of the page is still reported.
  const away = await run([`${text(72, 400, 9, 'See also')}${text(650, 300, 9, 'Right of the page: file 2291.')}`]);
  const f = has(away, /outside the visible/);
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Right of the page: file 2291.');
});

test('text on an icon-sized page drawn on a device display is not too small to read', async () => {
  // A 128 x 46 pt keyboard picture: 0.45 pt light green text on its black display.
  const screen = `0 g 76.5 25.3 11 3.1 re f\n0.75 0.99 0.43 rg ${text(77.7, 27.1, 0.45, 'Mega Mix 1 06 09 06')}`;
  const r = await run([screen], undefined, '0 0 128 46');
  assert.deepEqual(has(r, /too small/), [], titles(r).join('; '));
  // The same text on bare paper of the icon page is still too small.
  const bare = await run([`0 g ${text(77.7, 27.1, 0.45, 'Mega Mix 1 06 09 06')}`], undefined, '0 0 128 46');
  assert.equal(has(bare, /too small/).length, 1, titles(bare).join('; '));
  // And over a dark band on a full page.
  const page = await run([`${text(72, 700, 12, A)}0 g 76.5 625.3 11 3.1 re f\n1 g ${text(77.7, 627.1, 0.45, 'PIN 4471')}`]);
  assert.equal(has(page, /too small/).length, 1, titles(page).join('; '));
});

test('the stem and dot of an exclamation mark in a warning sign are not a redaction box', async () => {
  // A dark ring with a "!" in it: a 3.5 x 9 stem over a 3.5 x 3.7 dot, beside a text line.
  const k = 0.5523, ring = (c, r0) =>
    `${c[0] + r0} ${c[1]} m ${c[0] + r0} ${c[1] + k * r0} ${c[0] + k * r0} ${c[1] + r0} ${c[0]} ${c[1] + r0} c ` +
    `${c[0] - k * r0} ${c[1] + r0} ${c[0] - r0} ${c[1] + k * r0} ${c[0] - r0} ${c[1]} c ` +
    `${c[0] - r0} ${c[1] - k * r0} ${c[0] - k * r0} ${c[1] - r0} ${c[0]} ${c[1] - r0} c ` +
    `${c[0] + k * r0} ${c[1] - r0} ${c[0] + r0} ${c[1] - k * r0} ${c[0] + r0} ${c[1]} c h `;
  const ink = '0.17 0.18 0.21 rg ';
  const sign = `${ink}${ring([x + 12, 700], 12)}${ring([x + 12, 700], 10.5)}f*\n`;
  const r = await run([`${text(72, 699, 9, A)}${sign}${ink}${x + 10.2} 699.3 3.5 9 re f\n${x + 10.2} 693.5 3.5 3.7 re f\n`]);
  assert.deepEqual(has(r, /fits about/), [], titles(r).join('; '));
  // A box with a thin rule under it (an underline, not a dot) is still measured.
  const ruled = await run([`${text(72, 699, 9, A)}${ink}${x} 699.3 30 9 re f\n${x} 697.5 30 0.6 re f\n`]);
  assert.equal(has(ruled, /fits about/).length, 1, titles(ruled).join('; '));
  // And so is a lone box of the stem's size.
  const lone = await run([`${text(72, 699, 9, A)}${ink}${x + 10.2} 699.3 3.5 9 re f\n`]);
  assert.equal(has(lone, /fits about/).length, 1, titles(lone).join('; '));
});

// ---- found by a third sweep (iOS simulator artwork: wallet badges and
// Touch Bar icons; a keyboard reference card saved twice). Rebuilt here.

test('a white symbol on an icon-sized page is not white text', async () => {
  // A 25 x 25 pt badge glyph, drawn white to be laid on a coloured circle.
  const r = await run([`1 g ${text(4, 4, 21, '!')}`], undefined, '0 0 25 25');
  assert.deepEqual(has(r, /White text/), [], titles(r).join('; '));
  const star = await run([`1 g ${text(4, 4, 21, '*')}`], undefined, '0 0 25 25');
  assert.deepEqual(has(star, /White text/), [], titles(star).join('; '));
  // White letters or digits on the same page are still white text.
  const pin = await run([`1 g ${text(1, 10, 4, 'PIN 4471')}`], undefined, '0 0 25 25');
  assert.equal(has(pin, /White text on page 1/).length, 1, titles(pin).join('; '));
  // And so is a white symbol on a letter page.
  const page = await run([`${text(72, 700, 12, A)}1 g ${text(72, 600, 21, '!')}`]);
  assert.equal(has(page, /White text on page 1/).length, 1, titles(page).join('; '));
});

test('a black box filled through an icon-shaped clip does not cover the glyph beside it', async () => {
  // A 60 x 60 Touch Bar icon: a box filled through a small note-shaped clip
  // (a 4 pt round head and a stem), then a large black "!" drawn over the box.
  const k = 0.5523 * 4;
  const note = `29 22 m ${29 + k} 22 33 ${26 - k} 33 26 c 33 38 l 31 38 l 31 ${26 + k} ${29 + k} 30 29 30 c ` +
    `${29 - k} 30 25 ${26 + k} 25 26 c 25 ${26 - k} ${29 - k} 22 29 22 c h `;
  const glyph = `0 g ${text(18, 14, 34, '!')}`;
  const icon = await run([`q ${note}W n 0 g 15.6 12 28 36 re f Q\n${glyph}`], undefined, '0 0 60 60');
  assert.deepEqual(has(icon, /black box|under/), [], titles(icon).join('; '));
  // Through a plain rectangular clip the box is a box: black on black.
  const plain = await run([`q 10 10 40 40 re W n 0 g 15.6 12 28 36 re f Q\n${glyph}`], undefined, '0 0 60 60');
  assert.equal(has(plain, /Black text on a black box/).length, 1, titles(plain).join('; '));
  // Through a rounded clip it still covers the glyph, drawn over it or under it.
  const r0 = 3, b = [15.6, 12, 43.6, 48];
  const rounded = `${b[0] + r0} ${b[1]} m ${b[2] - r0} ${b[1]} l ${b[2]} ${b[1]} ${b[2]} ${b[1]} ${b[2]} ${b[1] + r0} c ` +
    `${b[2]} ${b[3] - r0} l ${b[2]} ${b[3]} ${b[2]} ${b[3]} ${b[2] - r0} ${b[3]} c ${b[0] + r0} ${b[3]} l ` +
    `${b[0]} ${b[3]} ${b[0]} ${b[3]} ${b[0]} ${b[3] - r0} c ${b[0]} ${b[1] + r0} l ${b[0]} ${b[1]} ${b[0]} ${b[1]} ${b[0] + r0} ${b[1]} c h `;
  const fill = `q ${rounded}W n 0 g 15.6 12 28 36 re f Q\n`;
  const onTop = await run([`${fill}${glyph}`], undefined, '0 0 60 60');
  assert.equal(has(onTop, /Black text on a black box/).length, 1, titles(onTop).join('; '));
  const over = await run([`${glyph}${fill}`], undefined, '0 0 60 60');
  assert.equal(has(over, /Text under a black box/).length, 1, titles(over).join('; '));
});

// Two revisions of one page; fonts F1 and F2 are both Helvetica, so a line
// can switch font mid-word.
function revised(before, after) {
  const pdf = new Pdf();
  const f1 = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${before.length} >>\nstream\n${before}\nendstream`);
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.newRevision();
  pdf.set(c, `<< /Length ${after.length} >>\nstream\n${after}\nendstream`);
  return audit(pdf.bytes(`/Root ${cat} 0 R`), { pdfjs });
}

// "Go to line /column", with the font switched after "l" and before "c":
// the "/" runs into "column" and is no longer a word of its own.
const parts = ['Go to l', 'ine /', 'c', 'olumn'];
const switched = (y, tail = '') =>
  `BT 8 0 0 8 72 ${y} Tm ${parts.map((s, i) => `/F${(i % 2) + 1} 1 Tf ${pdfString(s)} Tj`).join(' ')} ET\n` + (tail && text(72, y - 12, 8, tail));

test('words recased, or split or joined by a font change, in a later save are not removed text', async () => {
  const before = text(72, 700, 8, 'Line / Column') + text(72, 688, 8, 'Next method');
  const r = await revised(before, switched(700, 'Next method'));
  assert.deepEqual(r.findings.filter((f) => f.check === 'revisions'), [], titles(r).join('; '));
  // A name taken out in the same save is still reported, and only the name.
  const named = await revised(before + text(72, 676, 8, 'Owner Quinn Arbor'), switched(700, 'Next method') + text(72, 676, 8, 'Owner'));
  assert.deepEqual(named.findings.filter((f) => f.check === 'revisions').map((f) => f.recovered), ['Quinn Arbor']);
  // A removed word is not excused by a longer word that holds it.
  const inside = await revised(before + text(72, 676, 8, 'Signed Lee'), switched(700, 'Next method') + text(72, 676, 8, 'Signed asleep'));
  assert.deepEqual(inside.findings.filter((f) => f.check === 'revisions').map((f) => f.recovered), ['Lee']);
});
