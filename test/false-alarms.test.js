// Ordinary PDFs that must not raise alarms: patterns seen in macOS (Quartz)
// output from AppKit text printing and WebKit, rebuilt here by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

// Pages that share one font and one resource dictionary. `objects(pdf)`
// may add objects first and return extra resource entries.
function doc(contents, objects = () => '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const extra = objects(pdf);
  const cs = contents.map((c) => pdf.add(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`));
  const pagesNum = pdf.next + contents.length;
  const kids = cs.map((c) =>
    pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${extra} >> /Contents ${c} 0 R >>`),
  );
  pdf.add(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (contents, objects) => audit(doc(contents, objects), { pdfjs });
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
