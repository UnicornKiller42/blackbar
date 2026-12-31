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

// A grey-paper scan, by default at 2 pt per pixel. bars: page boxes
// [x0, y0, x1, y1] painted black. A thin rule and a few printed letter-sized
// blobs are drawn too: they must not count as bars. draw(put, pt) paints
// more: put(x, y, v) sets the pixel at page point (x, y) to grey level v.
const PX = 2;
function scanImage({ bars = [], paper = 232, w = 612, h = 792, px: P = PX, draw } = {}) {
  const iw = Math.round(w / P), ih = Math.round(h / P);
  const px = new Uint8Array(iw * ih).fill(paper);
  const paint = ([x0, y0, x1, y1], v) => {
    for (let y = Math.round((h - y1) / P); y < Math.round((h - y0) / P); y++) {
      for (let x = Math.round(x0 / P); x < Math.round(x1 / P); x++) px[y * iw + x] = v;
    }
  };
  paint([72, 500, 540, 502], 20); // a rule, 2 pt high
  for (let i = 0; i < 12; i++) paint([72 + i * 9, 696, 78 + i * 9, 706], 25); // printed letters
  for (const b of bars) paint(b, 10);
  if (draw) {
    const put = (x, y, v) => {
      const i = Math.floor(x / P), j = Math.floor((h - y) / P);
      if (i >= 0 && i < iw && j >= 0 && j < ih) px[j * iw + i] = v;
    };
    draw(put, P);
  }
  return { iw, ih, data: Buffer.from(px).toString('latin1') };
}

// One page: scanned image (drawn first unless textFirst) and OCR content.
function scanPage(ocr, { bars = [], textFirst = false, place = [612, 0, 0, 792, 0, 0], paper, px, draw } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const { iw, ih, data } = scanImage({ bars, paper, px, draw });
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

// ---- realistic scans: banners, JPEG noise, skew, many bars

// Deterministic noise.
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Paints v(x, y) at every pixel whose centre lies in page box b and inside(x, y).
function fill(put, P, [x0, y0, x1, y1], inside, v) {
  for (let y = Math.floor(y0 / P) * P + P / 2; y < y1; y += P) {
    for (let x = Math.floor(x0 / P) * P + P / 2; x < x1; x += P) {
      if (x >= x0 && y >= y0 && inside(x, y)) put(x, y, v(x, y));
    }
  }
}

// Scanner toner: luminance 0 to 0.15, and 3% of pixels speckles up to 0.4.
const toner = (rand) => () => (rand() < 0.03 ? rand() * 102 : rand() * 38);

// A bar [x0, y0, x1, y1] turned deg degrees about its centre, in toner, with
// each edge moved in or out by up to one pixel row by row (ragged).
function bar(put, P, [x0, y0, x1, y1], { deg = 0, seed = 1 } = {}) {
  const rand = rng(seed);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, hl = (x1 - x0) / 2, hw = (y1 - y0) / 2;
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
  const jag = new Map();
  const j = (k) => (jag.has(k) ? jag.get(k) : (jag.set(k, (rand() * 2 - 1) * P), jag.get(k)));
  const r = hl + hw + 2 * P;
  fill(put, P, [cx - r, cy - r, cx + r, cy + r], (x, y) => {
    const u = (x - cx) * c + (y - cy) * s, v = (y - cy) * c - (x - cx) * s;
    const ru = Math.round(v / P), rv = Math.round(u / P);
    return u >= -hl + j(`l${ru}`) && u < hl + j(`r${ru}`) && v >= -hw + j(`b${rv}`) && v < hw + j(`t${rv}`);
  }, toner(rand));
}

// A black heading banner with 20 white letter shapes in it, each two stems
// and a top stroke, 8 by 16 pt: about 10% of the banner is white, so it is
// over 85% dark, like a bar.
const BANNER = [72, 712, 540, 744];
function banner(put, P, letters = 20) {
  fill(put, P, BANNER, () => true, () => 12);
  const white = () => 235;
  for (let k = 0; k < letters; k++) {
    const lx = 90 + k * 20, ly = 720;
    fill(put, P, [lx, ly, lx + 2, ly + 16], () => true, white);
    fill(put, P, [lx + 6, ly, lx + 8, ly + 16], () => true, white);
    fill(put, P, [lx, ly + 14, lx + 8, ly + 16], () => true, white);
  }
}
const bannerOcr = ocrLine(92, 722, 'CONFIDENTIAL REPORT OF THE BOARD');

const underBox = (r) => of(r, 'under-box');
const leaksOf = (r) => r.findings.filter((f) => f.severity === 'leak');
const inside = (outer, b, tol = 2.5) =>
  b[0] >= outer[0] - tol && b[1] >= outer[1] - tol && b[2] <= outer[2] + tol && b[3] <= outer[3] + tol;

test('a black heading banner with white letters in it is not a bar', async () => {
  const r = await run(scanPage(bannerOcr + ocrLine(72, 300, 'Signed by the clerk.'), { draw: banner }));
  assert.equal(underBox(r).length, 0, JSON.stringify(r.findings, null, 1));
  assert.equal(leaksOf(r).length, 0);
  const [f] = of(r, 'hidden');
  assert.match(f.detail, /no black bars/);
});

test('a wide banner with one short word in it is not a bar either', async () => {
  // Three letters leave under 1% of the banner white: their size gives them away.
  const r = await run(scanPage(ocrLine(92, 722, 'TOP') + ocrLine(72, 300, 'Signed by the clerk.'), { draw: (put, P) => banner(put, P, 3) }));
  assert.equal(underBox(r).length, 0, JSON.stringify(r.findings, null, 1));
  assert.equal(leaksOf(r).length, 0);
});

test('a dark panel with small white print in it is not a bar', async () => {
  // Marks 2 x 4 pt, too small to look like letters one by one, but 12% of the panel.
  const draw = (put, P) => {
    fill(put, P, BANNER, () => true, () => 12);
    for (let x = 82; x < 530; x += 6) fill(put, P, [x, 720, x + 2, 724], () => true, () => 235), fill(put, P, [x, 730, x + 2, 734], () => true, () => 235);
  };
  const r = await run(scanPage(ocrLine(84, 722, 'small print in a panel') + ocrLine(72, 300, 'Signed by the clerk.'), { draw }));
  assert.equal(underBox(r).length, 0, JSON.stringify(r.findings, null, 1));
});

test('a banner next to a real bar: only the bar is reported', async () => {
  const r = await run(scanPage(bannerOcr + ocr('John Smith'), { bars: [BAR_A, BAR_B], draw: banner }));
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 1, JSON.stringify(r.findings, null, 1));
  assert.ok(near(leaks[0].rect, BAR_B));
  assert.doesNotMatch(r.findings.filter((f) => f.check === 'under-box').map((f) => f.recovered).join('\n'), /CONFIDENTIAL/);
});

test('a bar with a few light specks of dust in it still counts', async () => {
  const draw = (put) => {
    for (const [x, y] of [[120, 608], [140, 606], [170, 610], [200, 604], [230, 608]]) put(x, y, 240);
    put(186, 606, 240), put(188, 606, 240), put(186, 608, 240), put(188, 608, 240); // a 2 x 2 px speck
  };
  const r = await run(scanPage(ocr('John Smith'), { bars: [BAR_A, BAR_B], draw }));
  const f = underBox(r);
  assert.equal(leaksOf(r).length, 1, JSON.stringify(r.findings, null, 1));
  const warn = f.find((x) => x.severity === 'warn');
  assert.ok(warn && near(warn.rect, BAR_A), JSON.stringify(f));
});

test('a noisy bar with ragged edges, as JPEG scans make them, still counts', async () => {
  const draw = (put, P) => {
    bar(put, P, BAR_A, { seed: 7 });
    bar(put, P, BAR_B, { seed: 9 });
  };
  const r = await run(scanPage(ocr('John Smith'), { draw }));
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 1, JSON.stringify(r.findings, null, 1));
  assert.ok(near(leaks[0].rect, BAR_B, 4), JSON.stringify(leaks[0].rect));
  const warn = underBox(r).find((x) => x.severity === 'warn');
  assert.match(warn.title, /nothing readable under 1 black bar/);
});

test('a long bar tilted 1.5 degrees by the scanner still counts, either way', async () => {
  const LONG = [156, 400, 456, 416]; // 300 x 16 pt
  for (const deg of [1.5, -1.5]) {
    // At 150 dpi, noisy and ragged like the bars above.
    const draw = (put, P) => bar(put, P, LONG, { deg, seed: 3 });
    const r = await run(scanPage(ocrLine(260, 404, 'John Smith'), { draw, px: 72 / 150 }));
    const leaks = leaksOf(r);
    assert.equal(leaks.length, 1, `${deg}: ${JSON.stringify(r.findings, null, 1)}`);
    assert.equal(leaks[0].recovered, 'John Smith');
    // The outline is the tilted bar's bounding box: about 300 x 24 pt.
    const [x0, y0, x1, y1] = leaks[0].rect;
    assert.ok(inside([150, 392, 462, 424], leaks[0].rect), JSON.stringify(leaks[0].rect));
    assert.ok(x1 - x0 > 295 && y1 - y0 > 20, JSON.stringify(leaks[0].rect));
  }
});

test('tilted rules, letter clusters and steeply turned bars do not count', async () => {
  const draw = (put, P) => {
    bar(put, P, [100, 400, 500, 402], { deg: 1.5, seed: 4 }); // a rule, 2 pt thick
    bar(put, P, [100, 200, 500, 203], { deg: -1, seed: 5 }); // a thicker rule
    // A word of touching letters: a baseline with a stem every 4 pt, tilted.
    const c = Math.cos(0.026), s = Math.sin(0.026);
    fill(put, P, [100, 290, 260, 320], (x, y) => {
      const u = (x - 100) * c + (y - 300) * s, v = (y - 300) * c - (x - 100) * s;
      return u >= 0 && u < 150 && v >= 0 && v < 12 && (v < 2 || u % 4 < 2);
    }, () => 15);
    bar(put, P, [300, 100, 500, 116], { deg: 20, seed: 6 }); // not scanner skew
  };
  const ocrText = ocrLine(120, 401, 'John Smith') + ocrLine(120, 201, 'John Smith') + ocrLine(102, 302, 'John Smith') + ocrLine(360, 105, 'John Smith');
  const r = await run(scanPage(ocrText, { draw }));
  assert.equal(underBox(r).length, 0, JSON.stringify(r.findings, null, 1));
  assert.equal(leaksOf(r).length, 0);
});

test('a 300 dpi page with 30 noisy, partly tilted bars is checked quickly', async (t) => {
  const P = 612 / 2550; // 2550 x 3300 pixels
  const boxes = [];
  for (let k = 0; k < 15; k++) {
    const y = 80 + k * 26;
    boxes.push([80, y, 260, y + 16], [330, y, 520, y + 16]);
  }
  const draw = (put) => boxes.forEach((b, i) => bar(put, P, b, { deg: i % 3 === 0 ? (i % 2 ? 1 : -1) : 0, seed: i + 11 }));
  const ocrText = boxes.map((b, i) => ocrLine(b[0] + 6, b[1] + 4, `Jane Doe ${4400 + i}`)).join('');
  const bytes = scanPage(ocrText, { draw, px: P });
  const t0 = performance.now();
  const r = await run(bytes);
  const ms = performance.now() - t0;
  t.diagnostic(`audit of a 2550 x 3300 scan with 30 bars: ${ms.toFixed(0)} ms`);
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 30, JSON.stringify(r.findings.map((f) => f.title)));
  for (const [i, b] of boxes.entries()) {
    const leak = leaks.find((f) => f.recovered === `Jane Doe ${4400 + i}`);
    assert.ok(inside([b[0] - 4, b[1] - 6, b[2] + 4, b[3] + 6], leak.rect), `bar ${i}: ${JSON.stringify(leak.rect)}`);
  }
  assert.ok(ms < 3000, `${ms} ms`); // about 10x headroom for slow CI machines
});

// ---- areas blackbar does not take for a bar: the OCR warning says so

const NO_BARS = /found no black bars painted into the scan/;
const HUGE = [20, 300, 592, 676]; // 45% of the page
const DEEP = 'Quinn Arbor was the witness';

test('a black area over more than 40% of a scan is not called no black bars', async () => {
  const r = await run(scanPage(ocrLine(72, 500, DEEP), { bars: [HUGE] }));
  assert.equal(leaksOf(r).length, 0);
  const [f] = of(r, 'hidden');
  assert.equal(f.severity, 'warn');
  assert.match(f.detail, /spans more than 40% of the scan.*did not check whether these words lie under it\. Apart from that area, it found no black bars/);
  assert.doesNotMatch(f.detail, /blackbar found no black bars/);
  assert.match(f.recovered, /Quinn Arbor/);
});

test('so is a flat grey one', async () => {
  const draw = (put, P) => {
    for (let y = HUGE[1]; y < HUGE[3]; y += P) for (let x = HUGE[0]; x < HUGE[2]; x += P) put(x, y, 120);
  };
  const [f] = of(await run(scanPage(ocrLine(72, 500, DEEP), { draw })), 'hidden');
  assert.match(f.detail, /spans more than 40% of the scan/);
});

test('words over the large area are not left out when the scan has a bar as well', async () => {
  const r = await run(scanPage(ocrLine(104, 204, 'John Smith') + ocrLine(72, 500, DEEP) + ocrLine(72, 100, 'Signed by the clerk.'), { bars: [HUGE, [100, 200, 250, 216]] }));
  assert.deepEqual(leaksOf(r).map((f) => f.recovered), ['John Smith']);
  const [f] = of(r, 'hidden');
  assert.equal(f.recovered, DEEP);
  assert.match(f.detail, /1 line of invisible text on top, besides the lines checked against its bars, which/);
  assert.doesNotMatch(f.detail, NO_BARS);
});

test('a large black area with white letters in it adds no warning next to a bar', async () => {
  const draw = (put, P) => {
    for (let k = 0; k < 20; k++) for (let y = 496; y < 510; y += P) for (let x = 72 + k * 12; x < 80 + k * 12; x += P) put(x, y, 240);
  };
  const r = await run(scanPage(ocrLine(72, 500, DEEP), { bars: [HUGE, [100, 200, 250, 216]], draw }));
  assert.deepEqual(r.findings, []);
});

test('a mostly dark scan says bars were not looked for', async () => {
  const r = await run(scanPage(ocrLine(72, 500, DEEP), { bars: [[12, 120, 600, 660]] }));
  const [f] = of(r, 'hidden');
  assert.match(f.detail, /More than half of the scan is dark, so blackbar did not look for black or grey bars in it\./);
  assert.doesNotMatch(f.detail, NO_BARS);
});
