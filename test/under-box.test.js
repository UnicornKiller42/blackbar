// Text under boxes: text still in the content stream under a filled box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

// One page with the given content stream.
function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('box-over-text.pdf: both covered strings are recovered', async () => {
  const r = await run(sample('box-over-text.pdf'));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'under-box');
  assert.deepEqual(f.map((x) => x.recovered), ['Morgan Teller', '4417 2209 1183']);
  for (const x of f) {
    assert.equal(x.severity, 'leak');
    assert.equal(x.page, 1);
    assert.match(x.title, /^Text under a black box on page 1$/);
  }
  // The rect is where the box is, in PDF user space.
  assert.ok(Math.abs(f[0].rect[1] - 677.25) < 0.5);
});

test('only the covered characters are recovered, not the whole line', async () => {
  const w = textWidth('Filed by ', 12);
  const bytes = onePage(text(72, 700, 12, 'Filed by Quinn Arbor today.') + box(72 + w - 1, 697, textWidth('Quinn Arbor', 12) + 2, 13));
  const r = await run(bytes);
  assert.equal(of(r, 'under-box')[0].recovered, 'Quinn Arbor');
});

test('scaled coordinates (cm) and white boxes are handled', async () => {
  const content = 'q 2 0 0 2 0 0 cm\n' + text(36, 300, 6, 'Plate RX-118') + 'Q\n' + box(70, 598, 80, 14, 1);
  const r = await run(onePage(content));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.match(f[0].title, /white box/);
  assert.match(f[0].recovered, /Plate RX-118/);
});

test('black text printed on top of a black box is a leak', async () => {
  const r = await run(onePage(box(70, 697, 120, 14) + text(72, 700, 12, 'Hidden Name')));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.match(f[0].title, /Black text on a black box/);
  assert.equal(f[0].recovered, 'Hidden Name');
});

test('CMYK black text on an RGB black box is black on black', async () => {
  // K=100% comes out as a dark grey (luminance about 0.18), the box as 0.
  const content = `q 0 0 0 rg 70 697 120 14 re f Q\nq 0 0 0 1 k ${text(72, 700, 12, 'Hidden Name').trim()} Q\n`;
  const f = of(await run(onePage(content)), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].title, /^Black text on a black box/);
  assert.equal(f[0].recovered, 'Hidden Name');
});

test('dark blue text on a black box is not called the same colour', async () => {
  const content = `q 0 0 0 rg 70 697 120 14 re f Q\nq 0 0 0.35 rg ${text(72, 700, 12, 'Hidden Name').trim()} Q\n`;
  assert.equal(of(await run(onePage(content)), 'under-box').length, 0);
});

test('white text on a black box drawn first is fine', async () => {
  const r = await run(onePage(box(70, 697, 120, 14) + `q 1 g ${text(72, 700, 12, 'Section 4').trim()} Q\n`));
  assert.equal(statuses(r)['under-box'], 'pass');
  assert.equal(statuses(r).hidden, 'pass');
});

test('a proper redaction passes', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(statuses(r)['under-box'], 'pass');
  assert.equal(of(r, 'under-box').length, 0);
});

test('text within 0.05 of a red box in every channel is the same colour, 0.09 off in one is not', async () => {
  const on = (rgb) => `q 0.8 0 0 rg 70 697 120 14 re f Q\nq ${rgb} rg ${text(72, 700, 12, 'Hidden Name').trim()} Q\n`;
  const f = of(await run(onePage(on('0.85 0.05 0.05'))), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text in the same colour as its box on page 1');
  assert.equal(f[0].recovered, 'Hidden Name');
  assert.equal(of(await run(onePage(on('0.89 0 0'))), 'under-box').length, 0);
});

// ---- boundary: how opaque a box must be to hide the text under it

test('a black box at 99.5% opacity hides the name, one at 98% is see-through', async () => {
  const w = textWidth('Filed by ', 12);
  const at = (ca) => {
    const pdf = new Pdf();
    const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const content = text(72, 700, 12, 'Filed by Quinn Arbor today.') + `q /A gs ${box(72 + w - 1, 697, textWidth('Quinn Arbor', 12) + 2, 13)}Q\n`;
    const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    const pg = pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /ExtGState << /A << /ca ${ca} >> >> >> /Contents ${c} 0 R >>`);
    pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
    const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
    return run(pdf.bytes(`/Root ${cat} 0 R`));
  };
  const solid = of(await at(0.995), 'under-box');
  assert.equal(solid.length, 1);
  assert.equal(solid[0].title, 'Text under a black box on page 1');
  assert.equal(solid[0].recovered, 'Quinn Arbor');
  const thin = of(await at(0.98), 'under-box');
  assert.equal(thin.length, 1);
  assert.equal(thin[0].title, 'Text under a see-through box on page 1');
  assert.match(thin[0].detail, /\(98% opaque\)/);
  assert.equal(thin[0].recovered, 'Quinn Arbor');
});
