// Type3 glyphs that paint themselves black still paint at the text's
// opacity and in its blend mode: at 2% opacity, or black in Screen, nothing
// shows on white paper, as with any other font.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, stream } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const hidden = (r) => r.findings.filter((f) => f.check === 'hidden').map((f) => [f.title, f.recovered]);
const LETTERS = 'abcdefghijklmnopqrstuvwxyzADW ';
const OWN_BLACK = '500 0 d0 0 g 0 0 450 700 re f';

// The name in the Type3 font (F3) or Helvetica (F1), after `pre`.
function build(pre, font = 'F3') {
  const pdf = new Pdf();
  const helv = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const procs = [...LETTERS].map((ch) => `/g${ch.charCodeAt(0)} ${pdf.add(stream('', ch === ' ' ? '500 0 d0' : OWN_BLACK))} 0 R`);
  const diffs = [...LETTERS].map((ch) => `${ch.charCodeAt(0)} /g${ch.charCodeAt(0)}`).join(' ');
  const widths = Array.from({ length: 256 }, () => 500).join(' ');
  const t3 = pdf.add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 0 500 700] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << ${procs.join(' ')} >> /Encoding << /Type /Encoding /Differences [${diffs}] >> /FirstChar 0 /LastChar 255 /Widths [${widths}] >>`);
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const content = text(72, 600, 12, 'The witness arrived at noon.') + `q ${pre} BT /${font} 12 Tf 72 700 Td (Witness Dana Whitlock) Tj ET Q\n`;
  const c = pdf.add(stream('', content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${helv} 0 R /F3 ${t3} 0 R >> /ExtGState << /Faint << /ca 0.02 >> /Scr << /BM /Screen >> >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const INVISIBLE = [['Invisible text on page 1', 'Witness Dana Whitlock']];

test('control: Helvetica at 2% opacity or black in Screen is invisible text', async () => {
  assert.deepEqual(hidden(await run(build('/Faint gs 0 g', 'F1'))), INVISIBLE);
  assert.deepEqual(hidden(await run(build('/Scr gs 0 g', 'F1'))), INVISIBLE);
});

test('self-coloured Type3 text at 2% opacity is invisible text, whatever the text colour', async () => {
  assert.deepEqual(hidden(await run(build('/Faint gs 0 g'))), INVISIBLE);
  assert.deepEqual(hidden(await run(build('/Faint gs 1 g'))), INVISIBLE);
});

test('self-coloured black Type3 text in Screen is invisible text', async () => {
  assert.deepEqual(hidden(await run(build('/Scr gs 0 g'))), INVISIBLE);
});

test('control: self-coloured Type3 text at full opacity is not hidden, also with a white text colour', async () => {
  assert.deepEqual(hidden(await run(build('0 g'))), []);
  assert.deepEqual(hidden(await run(build('1 g'))), []);
});
