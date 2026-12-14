// Text hidden by a clipping path: drawn, but outside the clip, so not shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content) => audit(onePage(content), { pdfjs });
const statusOf = (r, id) => r.checks.find((c) => c.id === id).status;
const clipped = (r) => r.findings.filter((f) => f.check === 'hidden' && /clipped/.test(f.title));

const SECRET = 'Informant: R. Okafor, 12 Mill Lane.';
const VISIBLE = 'Ordinary visible line of the letter.';

test('text inside a rectangular clip is not reported', async () => {
  const r = await run(`q 50 680 500 40 re W n\n${text(72, 700, 12, SECRET)}Q\n`);
  assert.equal(clipped(r).length, 0);
  assert.equal(statusOf(r, 'hidden'), 'pass');
});

test('text fully outside a rectangular clip is a leak', async () => {
  const r = await run(`${text(72, 740, 12, VISIBLE)}q 50 100 200 40 re W n\n${text(72, 500, 12, SECRET)}Q\n`);
  assert.equal(statusOf(r, 'hidden'), 'leak');
  const [f] = clipped(r);
  assert.ok(f, 'clipped finding');
  assert.equal(f.title, 'Text clipped out of view on page 1');
  assert.equal(f.severity, 'leak');
  assert.equal(f.page, 1);
  assert.equal(f.recovered, SECRET);
  // rect is the glyph run box
  assert.ok(f.rect[0] >= 71 && f.rect[0] <= 73, `x0 ${f.rect[0]}`);
  assert.ok(Math.abs(f.rect[2] - (72 + textWidth(SECRET, 12))) < 1, `x1 ${f.rect[2]}`);
  assert.ok(f.rect[1] < 500 && f.rect[3] > 508, `y ${f.rect[1]}..${f.rect[3]}`);
  assert.equal(r.findings.filter((x) => x.check === 'hidden').length, 1);
});

test('text that straddles the clip edge is not reported', async () => {
  // The clip covers only the lower half of the line: every glyph is partly inside.
  const r = await run(`q 50 690 500 14 re W n\n${text(72, 700, 12, SECRET)}Q\n`);
  assert.equal(clipped(r).length, 0);
  assert.equal(statusOf(r, 'hidden'), 'pass');
});

test('a clip restored by Q before the text does not apply', async () => {
  const r = await run(`q 50 100 200 40 re W n Q\n${text(72, 500, 12, SECRET)}`);
  assert.equal(clipped(r).length, 0);
  assert.equal(statusOf(r, 'hidden'), 'pass');
});

test('a non-rectangular clip whose box contains the text is not reported', async () => {
  // A triangle whose bounding box covers the line, though its shape cuts most glyphs.
  const r = await run(`q 60 690 m 560 690 l 60 760 l h W* n\n${text(300, 720, 12, SECRET)}Q\n`);
  assert.equal(clipped(r).length, 0);
  assert.equal(statusOf(r, 'hidden'), 'pass');
});

test('invisible or off-page text outside a clip is reported once, under its own title', async () => {
  const r = await run(`q 50 100 200 40 re W n\n${text(72, 500, 12, SECRET, '3 Tr ')}${text(72, 900, 12, VISIBLE, '0 Tr ')}Q\n`);
  assert.equal(clipped(r).length, 0);
  const titles = r.findings.filter((f) => f.check === 'hidden').map((f) => f.title).sort();
  assert.deepEqual(titles, ['Invisible text on page 1', 'Text outside the visible page on page 1']);
});
