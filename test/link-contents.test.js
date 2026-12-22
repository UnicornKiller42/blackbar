// A link's description (/Contents), which PDF/UA asks for and screen
// readers read out, is kept outside the page content. A tool can fill it
// from the link's own text before that text was blacked out, so words in it
// that no page shows are reported under Text outside the page: a leak when
// they repeat a word hidden under a box, a warning otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

const NAME = 'Quinn Arbor';
const w = textWidth(NAME, 12);
const RECT = `[70 696 ${74 + w} 711]`;

// One page reading "Write to" above NAME, NAME under a black box when boxed,
// and one link over NAME whose dict holds extra.
function onePage(extra, { boxed = false } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = `${text(72, 720, 12, 'Write to')}\n${text(72, 700, 12, NAME)}${boxed ? `\n0 g 70 696 ${w + 4} 15 re f` : ''}`;
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesNum = pdf.next + 1;
  const link = `<< /Type /Annot /Subtype /Link /Rect ${RECT} /Border [0 0 0] ${extra} /A << /S /URI /URI (https://example.org/) >> >>`;
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${link}] >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('a link description that names the person under the box is a leak', async () => {
  const r = await run(onePage(`/Contents (Write to ${NAME})`, { boxed: true }));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r, 'outside');
  assert.equal(statuses(r).outside, 'leak');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Link description repeats hidden text on page 1');
  assert.doesNotMatch(f[0].detail, /quinn/i);
});

test('a link description with words no page shows is a warning', async () => {
  const r = await run(onePage('/Contents (Write to Rowan Pell)'));
  const f = of(r, 'outside');
  assert.equal(statuses(r).outside, 'warn');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Link description on page 1 with words not printed on any page');
});

test('a link description that only repeats the page text raises nothing', async () => {
  const r = await run(onePage(`/Contents (Write to ${NAME})`));
  assert.equal(statuses(r).outside, 'pass');
});

test('a link with no description raises nothing', async () => {
  const r = await run(onePage(''));
  assert.equal(statuses(r).outside, 'pass');
});
