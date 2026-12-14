// Scanned pages with grey bars and white-out: marks that are not black.
// A grey bar is a flat fill clearly darker than the paper; white-out leaves
// blank paper where the OCR layer still holds words. Pages are built in code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';
import { scannedPdf, BAR_A, BAR_B } from '../scripts/scan-fixtures.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);
const leaksOf = (r) => r.findings.filter((f) => f.severity === 'leak');
const near = (a, b, d = 2.5) => a.every((v, i) => Math.abs(v - b[i]) <= d);
const dump = (r) => JSON.stringify(r.findings.map((f) => [f.severity, f.title, f.recovered]), null, 1);
const noSafe = (r) => {
  for (const f of r.findings) assert.doesNotMatch(`${f.title} ${f.detail} ${f.fix || ''}`, /\bsafe/i);
};

// Deterministic noise.
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));

// A US Letter scan at P pt per pixel on paper of grey level paper, with
// scanner noise of +-jitter levels on every pixel. draw(put, P) paints:
// put(x, y, v) sets the pixel at page point (x, y) to grey level v.
function scanPage(ocr, { P = 72 / 150, paper = 232, jitter = 4, draw, seed = 1 } = {}) {
  const w = 612, h = 792;
  const iw = Math.round(w / P), ih = Math.round(h / P);
  const rand = rng(seed);
  const px = new Uint8Array(iw * ih);
  for (let i = 0; i < px.length; i++) px[i] = clamp(paper + (rand() * 2 - 1) * jitter);
  const put = (x, y, v) => {
    const i = Math.floor(x / P), j = Math.floor((h - y) / P);
    if (i >= 0 && i < iw && j >= 0 && j < ih) px[j * iw + i] = clamp(v + (rand() * 2 - 1) * jitter);
  };
  draw?.(put, P);
  const data = Buffer.from(px).toString('latin1');
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(`<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const content = `q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q\n${ocr}`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// Paints v(x, y) at every pixel centre inside page box b.
function fill(put, P, [x0, y0, x1, y1], v) {
  for (let y = Math.floor(y0 / P) * P + P / 2; y < y1; y += P) {
    for (let x = Math.floor(x0 / P) * P + P / 2; x < x1; x += P) if (x >= x0 && y >= y0) put(x, y, v(x, y));
  }
}

// Printed text: each letter of s (10 pt Helvetica at x, y) drawn as a stem
// and a top stroke in level v, where the font puts it.
function printed(put, P, x, y, s, v = 30) {
  let at = x;
  for (const c of s) {
    const cw = textWidth(c, 10);
    if (c.trim()) {
      fill(put, P, [at + 0.5, y, at + 1.6, y + 7], () => v);
      fill(put, P, [at + 0.5, y + 6, at + cw - 0.8, y + 7], () => v);
    }
    at += cw;
  }
}

const ocrLine = (x, y, s) => text(x, y, 10, s, '3 Tr ');
const BODY = 'The parties agree that the motion was filed on time and served.';
const bodyYs = [];
for (let y = 300; y > 80; y -= 14) bodyYs.push(y);
// Body text printed on the page, with its OCR layer on top.
const bodyInk = (put, P) => {
  printed(put, P, 72, 720, 'The court finds as follows.');
  for (const y of bodyYs) printed(put, P, 72, y, BODY);
};
const bodyOcr = ocrLine(72, 720, 'The court finds as follows.') + bodyYs.map((y) => ocrLine(72, y, BODY)).join('');

const GREY = 115; // luminance 0.45

// ---- grey bars

test('a grey bar with a name under it is a leak, called a grey bar', async () => {
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, BAR_B, () => GREY);
  };
  const r = await run(scanPage(bodyOcr + ocrLine(104, 404, 'John Smith'), { draw }));
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 1, dump(r));
  assert.equal(leaks[0].check, 'under-box');
  assert.equal(leaks[0].recovered, 'John Smith');
  assert.ok(near(leaks[0].rect, BAR_B), JSON.stringify(leaks[0].rect));
  assert.match(leaks[0].title, /^Words under a grey bar in a scanned page on page 1$/);
  assert.match(leaks[0].detail, /grey bar is painted into it/);
  assert.equal(verdictFor(r).tone, 'leak');
  noSafe(r);
});

test('grey bars of luminance 0.3 to 0.6, and one tilted 1.5 degrees, are found', async () => {
  for (const level of [77, 115, 153]) {
    const draw = (put, P) => {
      bodyInk(put, P);
      fill(put, P, BAR_B, () => level);
    };
    const r = await run(scanPage(bodyOcr + ocrLine(104, 404, 'John Smith'), { draw }));
    assert.equal(leaksOf(r).length, 1, `${level}: ${dump(r)}`);
  }
  const c = Math.cos(0.026), s = Math.sin(0.026);
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, [150, 380, 470, 440], (x, y) => {
      const u = (x - 310) * c + (y - 408) * s, v = (y - 408) * c - (x - 310) * s;
      return Math.abs(u) < 150 && Math.abs(v) < 8 ? GREY : 232;
    });
  };
  const r = await run(scanPage(bodyOcr + ocrLine(260, 404, 'John Smith'), { draw }));
  assert.equal(leaksOf(r).length, 1, dump(r));
  assert.match(leaksOf(r)[0].title, /grey bar/);
});

test('a grey bar with only OCR noise under it gives the warning', async () => {
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, BAR_A, () => GREY);
  };
  const r = await run(scanPage(bodyOcr + ocrLine(104, 604, '..1=1='), { draw }));
  assert.equal(leaksOf(r).length, 0, dump(r));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1, dump(r));
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].title, /^Scanned page: nothing readable under 1 grey bar on page 1$/);
  assert.ok(near(f[0].rect, BAR_A));
  noSafe(r);
});

test('a black bar and a grey bar with noise under both: "2 bars"', async () => {
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, BAR_A, () => GREY);
    fill(put, P, BAR_B, () => 10);
  };
  const r = await run(scanPage(bodyOcr + ocrLine(104, 604, '..1=1=') + ocrLine(104, 404, 'mailt9:Ma'), { draw }));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1, dump(r));
  assert.match(f[0].title, /nothing readable under 2 bars on page 1/);
});

test('a grey bar in a JPEG scan is found', async () => {
  const bytes = scannedPdf([{ bars: [BAR_A, BAR_B], tones: [10, GREY], under: ['..1=1=', 'John Smith'] }], { format: 'jpeg' });
  const r = await run(bytes);
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 1, dump(r));
  assert.match(leaks[0].title, /grey bar/);
  assert.ok(near(leaks[0].rect, BAR_B, 6), JSON.stringify(leaks[0].rect));
});

const HEADS = [[80, 'Name'], [258, 'Account'], [408, 'Amount']];
test('a shaded table header with dark text in it is not a bar', async () => {
  const HEAD = [72, 600, 540, 618];
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, HEAD, () => 150);
    for (const [x, word] of HEADS) printed(put, P, x, 605, word, 20);
    // Table grid lines.
    for (const y of [600, 618, 640, 662]) fill(put, P, [72, y - 0.5, 540, y + 0.5], () => 20);
    for (const x of [72, 250, 400, 540]) fill(put, P, [x - 0.5, 600, x + 0.5, 662], () => 20);
  };
  const r = await run(scanPage(bodyOcr + HEADS.map(([x, word]) => ocrLine(x, 605, word)).join(''), { draw }));
  assert.equal(of(r, 'under-box').length, 0, dump(r));
  assert.equal(leaksOf(r).length, 0);
  // The OCR layer is still noted, as on any scan with no bars.
  assert.match(of(r, 'hidden')[0]?.detail, /no black bars painted into the scan and no grey bars over its text/, dump(r));
});

test('empty shaded table cells with no text over them give nothing new', async () => {
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, [72, 600, 250, 618], () => 150);
    fill(put, P, [260, 600, 400, 618], () => 150);
  };
  const r = await run(scanPage(bodyOcr, { draw }));
  assert.equal(of(r, 'under-box').length, 0, dump(r));
  assert.equal(of(r, 'hidden').length, 1, dump(r));
  assert.equal(of(r, 'hidden')[0].severity, 'warn');
});

test('a header shaded with one short word in it is not a bar either', async () => {
  const HEAD = [72, 600, 300, 618];
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, HEAD, () => 140);
    printed(put, P, 80, 605, 'Total', 20);
  };
  const r = await run(scanPage(bodyOcr + ocrLine(80, 605, 'Total'), { draw }));
  assert.equal(of(r, 'under-box').length, 0, dump(r));
});

test('a photo-like noisy region with OCR over it is not a bar', async () => {
  const rand = rng(42);
  // Smooth shading (a few soft blobs) plus grain, like a printed photo.
  const blobs = Array.from({ length: 6 }, () => [100 + rand() * 300, 450 + rand() * 200, 30 + rand() * 60, rand() * 100 - 50]);
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, [100, 450, 400, 650], (x, y) => {
      let v = 120;
      for (const [bx, by, r, a] of blobs) v += a * Math.exp(-((x - bx) ** 2 + (y - by) ** 2) / (r * r));
      return v + (rand() * 2 - 1) * 30;
    });
  };
  const r = await run(scanPage(bodyOcr + ocrLine(120, 500, 'Jane Doe at the beach') + ocrLine(120, 600, 'Smith'), { draw }));
  assert.equal(of(r, 'under-box').length, 0, dump(r));
  assert.equal(leaksOf(r).length, 0);
});

test('a smooth grey photo patch without paper around it is not a bar', async () => {
  // A flat sky-like patch inside a darker photo: flat, but no paper round it.
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, [100, 450, 400, 650], () => 60);
    fill(put, P, [150, 500, 350, 560], () => 120);
  };
  const r = await run(scanPage(bodyOcr + ocrLine(160, 520, 'Jane Doe at the beach'), { draw }));
  assert.equal(of(r, 'under-box').length, 0, dump(r));
});

test('halftone areas are not grey bars, at 150 and 300 dpi', async () => {
  for (const P of [72 / 150, 72 / 300]) {
    // A dot screen: dark dots on paper about 1 pt apart, averaging mid-grey.
    const draw = (put, Pt) => {
      bodyInk(put, Pt);
      fill(put, Pt, BAR_B, (x, y) => ((x % 1.2) < 0.6) !== ((y % 1.2) < 0.6) ? 20 : 232);
    };
    const r = await run(scanPage(bodyOcr + ocrLine(104, 404, 'John Smith'), { draw, P }));
    assert.equal(of(r, 'under-box').length, 0, `${P}: ${dump(r)}`);
  }
});

// ---- white-out

// A redacted name: printed, then covered with white-out (whiter than the
// grey paper), its OCR words left in the layer.
const WHITE = [100, 398, 180, 414];
test('white-out with a name in the text layer over blank paper is a leak', async () => {
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, WHITE, () => 252);
  };
  const r = await run(scanPage(bodyOcr + ocrLine(104, 402, 'Jane Doe'), { draw }));
  const leaks = leaksOf(r);
  assert.equal(leaks.length, 1, dump(r));
  assert.equal(leaks[0].check, 'under-box');
  assert.match(leaks[0].title, /^Words in the text layer over a blank area of the scan on page 1$/);
  assert.match(leaks[0].detail, /2 readable words/);
  assert.equal(leaks[0].recovered, 'Jane Doe');
  assert.equal(leaks[0].rects.length, 1);
  const [x0, y0, x1, y1] = leaks[0].rect;
  assert.ok(x0 >= 100 && x1 <= 160 && y0 >= 395 && y1 <= 415, JSON.stringify(leaks[0].rect));
  assert.equal(verdictFor(r).tone, 'leak');
  noSafe(r);
});

test('a name erased to the paper tone (no white-out patch) leaks the same way', async () => {
  const r = await run(scanPage(bodyOcr + ocrLine(104, 402, 'Jane Doe'), { draw: bodyInk }));
  assert.equal(leaksOf(r).length, 1, dump(r));
  assert.equal(leaksOf(r)[0].recovered, 'Jane Doe');
});

test('normal OCR text over visible printed text is not reported', async () => {
  const draw = (put, P) => {
    bodyInk(put, P);
    printed(put, P, 104, 402, 'Jane Doe');
  };
  const r = await run(scanPage(bodyOcr + ocrLine(104, 402, 'Jane Doe'), { draw }));
  assert.equal(of(r, 'under-box').length, 0, dump(r));
  assert.equal(leaksOf(r).length, 0);
});

test('OCR shifted 2 pt off the printed text is not reported', async () => {
  for (const [dx, dy] of [[2, 0], [0, 2], [-2, -2]]) {
    const draw = (put, P) => {
      bodyInk(put, P);
      printed(put, P, 104, 402, 'Jane Doe');
    };
    const ocr = ocrLine(72 + dx, 720 + dy, 'The court finds as follows.') + bodyYs.map((y) => ocrLine(72 + dx, y + dy, BODY)).join('') + ocrLine(104 + dx, 402 + dy, 'Jane Doe');
    const r = await run(scanPage(ocr, { draw }));
    assert.equal(of(r, 'under-box').length, 0, `${dx},${dy}: ${dump(r)}`);
  }
});

test('one word over blank paper, or OCR noise there, is not enough', async () => {
  for (const s of ['Jane', '..1=1= ;;']) {
    const r = await run(scanPage(bodyOcr + ocrLine(104, 402, s), { draw: bodyInk }));
    assert.equal(of(r, 'under-box').length, 0, `${s}: ${dump(r)}`);
  }
});

test('a text layer that does not line up with the image at all is not white-out', async () => {
  // The whole layer sits half a line low: every word is over blank paper.
  const ocr = ocrLine(72, 713, 'The court finds as follows.') + bodyYs.map((y) => ocrLine(72, y - 7, BODY)).join('');
  const r = await run(scanPage(ocr, { draw: bodyInk }));
  assert.equal(of(r, 'under-box').length, 0, dump(r));
  assert.equal(leaksOf(r).length, 0);
});

test('a speck of ink near the words means the area is not blank', async () => {
  const draw = (put, P) => {
    bodyInk(put, P);
    fill(put, P, [120, 405, 121.5, 406.5], () => 40);
  };
  const r = await run(scanPage(bodyOcr + ocrLine(104, 402, 'Jane Doe'), { draw }));
  // "Jane" has ink in its box; "Doe" alone is one word, under the minimum.
  assert.equal(of(r, 'under-box').length, 0, dump(r));
});
