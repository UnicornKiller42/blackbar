// A clip with no area (a rectangle 0 points high or wide) shows nothing at
// all. The half-point allowance for rounding at a clip's edge made such a
// clip drawn through a line of text count as showing every letter it
// crosses, so the line passed, or lost its first letter from the finding.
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
const clipped = (r) => r.findings.filter((f) => f.check === 'hidden' && /clipped/.test(f.title));

const NAME = 'Quinn Arbor';
const w = textWidth(NAME, 12);

test('text under a clip 0 points high drawn through the line is clipped out of view', async () => {
  const [f, more] = clipped(await run(`q 70 704 ${w + 4} 0 re W n ${text(72, 700, 12, NAME)}Q\n`));
  assert.ok(f, 'clipped finding');
  assert.equal(more, undefined);
  assert.equal(f.severity, 'leak');
  assert.equal(f.recovered, NAME);
});

test('a clip 0 points wide that crosses a letter hides that letter too', async () => {
  const [f] = clipped(await run(`q 100 690 0 30 re W n ${text(72, 700, 12, NAME)}Q\n`));
  assert.ok(f, 'clipped finding');
  assert.equal(f.recovered, NAME);
});

test('a clip of zero size at the start of the line hides the whole line', async () => {
  const [f] = clipped(await run(`q 72 700 0 0 re W n ${text(72, 700, 12, NAME)}Q\n`));
  assert.ok(f, 'clipped finding');
  assert.equal(f.recovered, NAME);
});

test('a thin clip with some area is still judged by its edges', async () => {
  // 1 point high through the middle of the letters: a sliver of each shows.
  assert.equal(clipped(await run(`q 70 704 ${w + 4} 1 re W n ${text(72, 700, 12, NAME)}Q\n`)).length, 0);
});
