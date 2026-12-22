// Text under a stencil mask: an image mask (/ImageMask true) paints the
// current fill colour through its bits, so one whose every pixel paints is a
// filled box, the way a black bar comes out of some print and conversion
// pipelines. pdf.js turns only a 1 x 1 mask into a filled box by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

// One page whose content may draw /Im1, a stencil mask of the given size,
// /Decode and bytes.
function onePage(content, { w = 8, h = 8, decode = '', bytes = '\x00'.repeat(8) } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ImageMask true /BitsPerComponent 1 ${decode} /Length ${bytes.length} >>\nstream\n${bytes}\nendstream`);
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> /ExtGState << /Half << /ca 0.5 >> /Solid << /ca 0.995 >> /Thin << /ca 0.98 >> >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const NAME = 'Quinn Arbor';
const line = text(72, 700, 12, NAME);
const w = textWidth(NAME, 12);
const place = (body, fill = '0 g') => `q ${fill} ${w + 4} 0 0 15 70 696 cm ${body} Q\n`;
const mask = place('/Im1 Do');

test('a stencil mask that paints every pixel black over text is a black box', async () => {
  const r = await run(onePage(line + mask));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black box on page 1');
  assert.equal(f[0].recovered, NAME);
  assert.equal(statuses(r).hidden, 'pass');
});

test('an inline stencil mask with /Decode [1 0] and all bits set is a black box', async () => {
  const inline = place('BI /W 16 /H 4 /IM true /BPC 1 /D [1 0] ID \xff\xff\xff\xff\xff\xff\xff\xff EI');
  const f = of(await run(onePage(line + inline)), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text under a black box on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('padding bits past the width of each row are not read', async () => {
  // 12 pixels wide: the low four bits of every second byte are padding.
  const r = await run(onePage(line + mask, { w: 12, h: 3, bytes: '\x00\x0f'.repeat(3) }));
  assert.equal(of(r, 'under-box').length, 1);
});

test('a stencil mask in a mid grey over text is reported as a filled box', async () => {
  const r = await run(onePage(line + place('/Im1 Do', '0.5 g')));
  assert.equal(statuses(r)['under-box'], 'leak');
  assert.equal(of(r, 'under-box')[0].recovered, NAME);
});

test('a stencil mask with gaps in it (a logo, lettering) is not a box', async () => {
  // Left half of every row paints, the right half leaves the page showing.
  const r = await run(onePage(line + mask, { bytes: '\x0f'.repeat(8) }));
  assert.equal(statuses(r)['under-box'], 'pass');
  // One clear pixel is enough to leave it alone.
  const one = await run(onePage(line + mask, { bytes: '\x00'.repeat(7) + '\x01' }));
  assert.equal(statuses(one)['under-box'], 'pass');
});

test('a solid stencil mask drawn before the text (under it) is not a cover', async () => {
  const r = await run(onePage(mask.replace('0 g', '0.9 g') + line));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('a solid stencil mask beside the text is not reported', async () => {
  const beside = `q 0 g 60 0 0 15 ${72 + w + 20} 696 cm /Im1 Do Q\n`;
  const r = await run(onePage(line + beside));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('a half see-through black stencil mask over text is a see-through box, as a filled one is', async () => {
  const f = of(await run(onePage(line + place('/Half gs /Im1 Do'))), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text under a see-through box on page 1');
});

test('a white stencil mask over text on white paper is white-out', async () => {
  const f = of(await run(onePage(line + place('/Im1 Do', '1 g'))), 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Text under a white box on page 1');
});

test('a stencil mask turned at a slant is left alone', async () => {
  const r = await run(onePage(line + `q 0 g ${w} 10 -10 15 75 692 cm /Im1 Do Q\n`));
  assert.equal(statuses(r)['under-box'], 'pass');
});

// ---- boundary: how opaque a stencil mask must be to hide the text under it

test('a black stencil mask at 99.5% opacity hides the name, one at 98% is see-through', async () => {
  // An 8 x 8 mask stays an image mask; pdf.js turns a 1 x 1 one into a
  // filled box of the fill colour. Both need the same opacity as a box.
  for (const size of [{}, { w: 1, h: 1, bytes: '\x00' }]) {
    const solid = of(await run(onePage(line + place('/Solid gs /Im1 Do'), size)), 'under-box');
    assert.equal(solid.length, 1, JSON.stringify(size));
    assert.equal(solid[0].title, 'Text under a black box on page 1');
    assert.equal(solid[0].recovered, NAME);
    const thin = of(await run(onePage(line + place('/Thin gs /Im1 Do'), size)), 'under-box');
    assert.equal(thin.length, 1, JSON.stringify(size));
    assert.equal(thin[0].title, 'Text under a see-through box on page 1');
    assert.match(thin[0].detail, /\(98% opaque\)/);
  }
});
