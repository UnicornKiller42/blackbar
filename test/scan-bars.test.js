// Scanned pages: one page-sized image with black bars burnt into its pixels
// and an OCR text layer. The image is the page, not a box; each bar is a box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { markRects } from '../src/viewer.js';
import { Pdf, text } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);

// A grey-paper scan at 2 pt per pixel. bars: page boxes [x0, y0, x1, y1]
// painted black. A thin rule and a few printed letter-sized blobs are drawn
// too: they must not count as bars.
const PX = 2;
function scanImage({ bars = [], paper = 232, w = 612, h = 792 } = {}) {
  const iw = w / PX, ih = h / PX;
  const px = new Uint8Array(iw * ih).fill(paper);
  const paint = ([x0, y0, x1, y1], v) => {
    for (let y = Math.round((h - y1) / PX); y < Math.round((h - y0) / PX); y++) {
      for (let x = Math.round(x0 / PX); x < Math.round(x1 / PX); x++) px[y * iw + x] = v;
    }
  };
  paint([72, 500, 540, 502], 20); // a rule, 2 pt high
  for (let i = 0; i < 12; i++) paint([72 + i * 9, 696, 78 + i * 9, 706], 25); // printed letters
  for (const b of bars) paint(b, 10);
  return { iw, ih, data: Buffer.from(px).toString('latin1') };
}

// One page: scanned image (drawn first unless textFirst) and OCR content.
function scanPage(ocr, { bars = [], textFirst = false, place = [612, 0, 0, 792, 0, 0], paper } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const { iw, ih, data } = scanImage({ bars, paper });
  const im = pdf.add(`<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const image = `q ${place.join(' ')} cm /Im1 Do Q\n`;
  const content = textFirst ? ocr + image : image + ocr;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const BAR_A = [100, 600, 250, 616];
const BAR_B = [100, 400, 230, 416];
const ocrLine = (x, y, s, mode = '3 Tr ') => text(x, y, 10, s, mode);
const ocr = (underB, mode) =>
  ocrLine(72, 700, 'The court finds as follows.', mode) +
  ocrLine(104, 604, '..1=1=', mode) +
  ocrLine(104, 404, underB, mode) +
  ocrLine(72, 300, 'Signed by the clerk of the court.', mode);

const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2.5);

test('(a) a scan with OCR noise under its bars: nothing readable, no leak, no page outline', async () => {
  const r = await run(scanPage(ocr('mailt9:Ma'), { bars: [BAR_A, BAR_B] }));
  assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 0, JSON.stringify(r.findings, null, 1));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].title, /^Scanned page: nothing readable under 2 black bars on page 1$/);
  assert.match(f[0].detail, /scanned image/);
  assert.match(f[0].detail, /OCR layer/);
  assert.doesNotMatch(f[0].detail + f[0].title + f[0].fix, /\bsafe/i);
  // One outline per bar, none the size of the page.
  assert.equal(f[0].rects.length, 2);
  assert.ok(near(f[0].rects[0], BAR_A), JSON.stringify(f[0].rects));
  assert.ok(near(f[0].rects[1], BAR_B), JSON.stringify(f[0].rects));
  assert.deepEqual(markRects(f[0]), f[0].rects);
  for (const x of r.findings) if (x.rect) assert.ok(area(x.rect) < 0.25 * 612 * 792, x.title);
  // Only what is under the bars, not the page's OCR text.
  assert.equal(f[0].recovered, '..1=1=\nmailt9:Ma');
  assert.doesNotMatch(r.findings.map((x) => x.recovered || '').join('\n'), /court/);
  assert.equal(statuses(r).hidden, 'pass');
  assert.equal(verdictFor(r).tone, 'warn');
});

test('(b) a scan with real words under one bar: a leak naming them, for that bar only', async () => {
  const r = await run(scanPage(ocr('John Smith'), { bars: [BAR_A, BAR_B] }));
  const leaks = r.findings.filter((f) => f.severity === 'leak');
  assert.equal(leaks.length, 1, JSON.stringify(r.findings, null, 1));
  const [leak] = leaks;
  assert.equal(leak.check, 'under-box');
  assert.equal(leak.recovered, 'John Smith');
  assert.ok(near(leak.rect, BAR_B), JSON.stringify(leak.rect));
  assert.match(leak.title, /black bar in a scanned page/);
  assert.match(leak.detail, /OCR layer/);
  assert.match(leak.detail, /2 readable words/);
  // The other bar has only noise under it.
  const warn = of(r, 'under-box').find((f) => f.severity === 'warn');
  assert.match(warn.title, /nothing readable under 1 black bar on/);
  assert.equal(warn.rects.length, 1);
  assert.ok(near(warn.rect, BAR_A));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(verdictFor(r).tone, 'leak');
});

test('an OCR layer drawn under the scan (before the image) is read the same way', async () => {
  const r = await run(scanPage(ocr('John Smith', ''), { bars: [BAR_A, BAR_B], textFirst: true }));
  const leaks = r.findings.filter((f) => f.severity === 'leak');
  assert.equal(leaks.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(leaks[0].recovered, 'John Smith');
  assert.ok(!r.findings.some((f) => /page-sized image/.test(f.title)));
});

test('digits under a bar count as readable: an account number is not noise', async () => {
  const r = await run(scanPage(ocr('Acct 4417-0093'), { bars: [BAR_A, BAR_B] }));
  const leaks = r.findings.filter((f) => f.severity === 'leak');
  assert.equal(leaks.length, 1);
  assert.equal(leaks[0].recovered, 'Acct 4417-0093');
});

test('a bar with no OCR text under it is not reported', async () => {
  const r = await run(scanPage(ocrLine(72, 700, 'The court finds as follows.'), { bars: [BAR_A, BAR_B] }));
  assert.equal(of(r, 'under-box').length, 0);
  assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 0);
});

test('a scan with no bars keeps the OCR warning and is never a leak', async () => {
  const r = await run(scanPage(ocr('plain words')));
  assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 0);
  const [f] = of(r, 'hidden');
  assert.equal(f.severity, 'warn');
  assert.match(f.detail, /no black bars/);
});

test('a near page-sized light image over visible text is not a box', async () => {
  // Covers 85% of the page: before, this read as an opaque image hiding the whole page.
  const r = await run(scanPage(ocr('plain words', ''), { textFirst: true, place: [580, 0, 0, 720, 16, 36] }));
  assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 0, JSON.stringify(r.findings, null, 1));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.match(f[0].title, /page-sized image/);
});

test('the command line and SARIF report the scan the same way', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-scan-'));
  try {
    const file = join(dir, 'scan.pdf');
    writeFileSync(file, scanPage(ocr('John Smith'), { bars: [BAR_A, BAR_B] }));
    const cli = fileURLToPath(new URL('../bin/blackbar.mjs', import.meta.url));
    const out = await new Promise((resolve, reject) => {
      const env = { ...process.env, NO_COLOR: '' };
      delete env.GITHUB_ACTIONS;
      const child = spawn(process.execPath, [cli, '--format', 'sarif', file], { env });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
    });
    assert.equal(out.code, 1);
    const results = JSON.parse(out.stdout).runs[0].results;
    assert.deepEqual(results.map((x) => [x.ruleId, x.level]).sort(), [['under-box', 'error'], ['under-box', 'warning']]);
    assert.ok(results.some((x) => /nothing readable under 1 black bar/.test(x.message.text)));
    assert.ok(!JSON.stringify(results).includes('John Smith'), 'recovered text stays out without --show-recovered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
