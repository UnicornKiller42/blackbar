// Text in a hole cut out of a clipping path: a page-sized clip with the box
// of a name taken out of it hides the name the way a black box would, but
// leaves no box to find. Before this only text outside the clip's bounding
// box (the whole page here) was reported.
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

const NAME = 'Quinn Arbor';
const ADDRESS = '12 Mill Lane';
const VISIBLE = 'Ordinary visible line of the letter.';
const w = textWidth(NAME, 12);
// The page with the box of a line at baseline y cut out of it.
const hole = (y, width = w) => `70 ${y - 5} ${width + 4} 18 re`;
const page = '0 0 612 792 re';

test('text in an even-odd hole of a page-sized clip is a leak', async () => {
  const r = await run(`q ${page} ${hole(700)} W* n\n${text(72, 740, 12, VISIBLE)}${text(72, 700, 12, NAME)}Q\n`);
  assert.equal(statusOf(r, 'hidden'), 'leak');
  const [f] = clipped(r);
  assert.ok(f, 'clipped finding');
  assert.equal(f.title, 'Text clipped out of view on page 1');
  assert.equal(f.severity, 'leak');
  assert.equal(f.recovered, NAME);
  assert.ok(f.rect[0] >= 71 && f.rect[2] <= 74 + w, `x ${f.rect[0]}..${f.rect[2]}`);
  assert.equal(r.findings.filter((x) => x.check === 'hidden').length, 1);
});

test('a nonzero clip with the hole wound the other way is a leak too', async () => {
  const x1 = 74 + w;
  const r = await run(`q ${page} 70 695 m 70 713 l ${x1} 713 l ${x1} 695 l h W n\n${text(72, 700, 12, NAME)}Q\n`);
  assert.equal(statusOf(r, 'hidden'), 'leak');
  assert.equal(clipped(r)[0]?.recovered, NAME);
});

test('every hole of the clip is read', async () => {
  const r = await run(`q ${page} ${hole(700)} ${hole(600, textWidth(ADDRESS, 12))} W* n\n${text(72, 700, 12, NAME)}${text(72, 600, 12, ADDRESS)}${text(72, 500, 12, VISIBLE)}Q\n`);
  assert.equal(statusOf(r, 'hidden'), 'leak');
  const got = clipped(r).map((f) => f.recovered).join('\n');
  assert.match(got, /Quinn Arbor/);
  assert.match(got, /12 Mill Lane/);
  assert.doesNotMatch(got, /Ordinary/);
});

test('text outside the hole, or straddling its edge, is not reported', async () => {
  // The hole covers only the lower half of the line: every glyph still shows in part.
  const r = await run(`q ${page} 70 690 ${w + 4} 7 re W* n\n${text(72, 500, 12, VISIBLE)}${text(72, 700, 12, NAME)}Q\n`);
  assert.equal(clipped(r).length, 0);
  assert.equal(statusOf(r, 'hidden'), 'pass');
});

test('an even-odd clip of separate rectangles shows the text inside them', async () => {
  const r = await run(`q 50 680 500 40 re 50 480 500 40 re W* n\n${text(72, 700, 12, NAME)}${text(72, 500, 12, ADDRESS)}Q\n`);
  assert.equal(clipped(r).length, 0);
  assert.equal(statusOf(r, 'hidden'), 'pass');
});

test('a rectangle nested inside another under W, wound the same way, hides nothing', async () => {
  const r = await run(`q ${page} ${hole(700)} W n\n${text(72, 700, 12, NAME)}Q\n`);
  assert.equal(clipped(r).length, 0);
  assert.equal(statusOf(r, 'hidden'), 'pass');
});
