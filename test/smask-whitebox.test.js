// Boxes under soft masks, and same-colour text on white boxes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);

// One page; extra objects are numbered from 6 on.
function onePage(content, resources = '', extra = []) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${resources} >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  for (const e of extra) pdf.add(e);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const SECRET = text(72, 700, 12, 'Secret Name');
const WHITE_SECRET = `q 1 g ${SECRET.trim()} Q\n`;
const blackBoxWith = (gs) => `q /${gs} gs 0 g 70 697 120 14 re f Q\n`;

test('/SMask /None is no mask: the box counts as covering', async () => {
  const r = await run(onePage(SECRET + blackBoxWith('GS0'), '/ExtGState << /GS0 << /Type /ExtGState /SMask /None >> >>'));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].title, /^Text under a black box on page 1$/);
  assert.equal(f[0].recovered, 'Secret Name');
});

test('a real soft mask: the text is reported, coverage not proven', async () => {
  // Luminosity mask whose form fills the page white. Its own content must
  // not count as a white box over the text.
  const mask = 'q 1 g 0 0 612 792 re f Q';
  const r = await run(
    onePage(
      SECRET + blackBoxWith('GS1'),
      '/ExtGState << /GS1 << /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G 6 0 R >> >> >>',
      [`<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency /CS /DeviceGray >> /Length ${mask.length} >>\nstream\n${mask}\nendstream`],
    ),
  );
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.match(f[0].title, /soft-masked box/);
  assert.match(f[0].detail, /soft mask/);
  assert.match(f[0].detail, /could not be proven/);
  assert.equal(f[0].recovered, 'Secret Name');
  assert.deepEqual(f[0].rect, [70, 697, 190, 711]);
  assert.equal(of(r, 'hidden').length, 0);
});

test('white box drawn over white text: one under-box finding, no hidden', async () => {
  const r = await run(onePage(WHITE_SECRET + box(70, 697, 120, 14, 1)));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].title, /white box/);
  assert.equal(f[0].recovered, 'Secret Name');
  assert.equal(of(r, 'hidden').length, 0);
});

test('white text on a white box: one same-colour finding, no hidden', async () => {
  const r = await run(onePage(box(70, 697, 120, 14, 1) + WHITE_SECRET));
  const f = of(r, 'under-box');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.match(f[0].title, /^White text on a white box on page 1$/);
  assert.equal(f[0].recovered, 'Secret Name');
  assert.equal(of(r, 'hidden').length, 0);
});

test('white text on a bare page is still hidden text', async () => {
  const r = await run(onePage(WHITE_SECRET));
  assert.equal(of(r, 'under-box').length, 0);
  const h = of(r, 'hidden');
  assert.equal(h.length, 1);
  assert.match(h[0].title, /^White text on page 1$/);
  assert.equal(h[0].recovered, 'Secret Name');
});

test('white text on a full-page white background is still hidden text', async () => {
  const r = await run(onePage(box(0, 0, 612, 792, 1) + WHITE_SECRET));
  assert.equal(of(r, 'under-box').length, 0);
  assert.match(of(r, 'hidden')[0]?.title ?? '', /^White text on page 1$/);
});
