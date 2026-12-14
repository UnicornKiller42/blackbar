// White-out: a box in the page's own colour painted over text, so the text
// cannot be seen but is still in the file. And the light boxes that are not
// white-out: form field backgrounds, table cell fills, highlights, and boxes
// with the text drawn again on top.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r, id) => r.findings.filter((f) => f.check === id);
const titles = (r) => r.findings.map((f) => f.title);
const under = (r) => of(r, 'under-box');

// One page. resources: extra entries for the page's /Resources; annots: annotation
// dictionaries; extra: more objects, numbered from 6 on (after the annotations).
function onePage(content, { resources = '', annots = [], extra = [] } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.reserve();
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const ids = annots.map((a) => pdf.add(a.replace('PAGE', `${pg} 0 R`)));
  const form = ids.length ? `/AcroForm << /Fields [${ids.map((n) => `${n} 0 R`).join(' ')}] >>` : '';
  const cat = pdf.add(`<< /Type /Catalog /Pages 4 0 R ${form} >>`);
  for (const e of extra) pdf.add(e);
  const annotList = ids.length ? `/Annots [${ids.map((n) => `${n} 0 R`).join(' ')}]` : '';
  pdf.set(pg, `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${resources} >> /Contents ${c} 0 R ${annotList} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const NAME = 'Dana Whitlock';
const W = textWidth(NAME, 12);
const LINE = text(72, 720, 14, 'Witness statement') + text(72, 700, 12, `Signed by ${NAME} today.`);
const X = 72 + textWidth('Signed by ', 12);
const over = (gray) => box(X - 1, 697, W + 2, 14, gray);

test('a white box over text is a leak: text under a white box', async () => {
  const r = await run(onePage(LINE + over(1)));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a white box on page 1');
  assert.equal(f[0].recovered, NAME);
  assert.match(f[0].detail, /same colour as the page/);
  assert.match(f[0].fix, /white box/);
  assert.deepEqual(of(r, 'hidden'), []);
});

test('a light grey box matching a grey page background is a leak', async () => {
  const bg = box(0, 0, 612, 792, 0.85);
  const r = await run(onePage(bg + LINE + over(0.85)));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a box in the page colour on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a white box on a grey band is still a box over text', async () => {
  // Visible as a white patch, but the text under it is gone from view.
  const band = box(60, 690, 300, 30, 0.85);
  const r = await run(onePage(band + LINE + over(1)));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].title, 'Text under a white box on page 1');
  assert.doesNotMatch(f[0].detail, /same colour as the page/);
});

test('a form field background with the field text drawn after it: nothing', async () => {
  // A flattened field: its old printed value, the field background painted
  // over it, then the new value on top. The widget is still on the page.
  const rect = [X - 2, 695, X + W + 40, 713];
  const content = LINE + `q 0.95 0.95 1 rg ${rect[0]} ${rect[1]} ${rect[2] - rect[0]} ${rect[3] - rect[1]} re f Q\n` + text(X, 700, 12, 'Jo Park');
  const widget = `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Jo Park) /Rect [${rect.join(' ')}] /F 4 /P PAGE >>`;
  const r = await run(onePage(content, { annots: [widget] }));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a white box over text where a form field sits: nothing', async () => {
  const rect = [X - 2, 695, X + W + 2, 713];
  const widget = `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [${rect.join(' ')}] /F 4 /P PAGE >>`;
  const r = await run(onePage(LINE + over(1), { annots: [widget] }));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a table with cell fills drawn before the text: nothing', async () => {
  let c = '';
  for (let row = 0; row < 4; row++) {
    const y = 600 - row * 20;
    c += box(72, y - 5, 150, 20, row % 2 ? 1 : 0.9) + box(222, y - 5, 150, 20, row % 2 ? 1 : 0.9);
  }
  for (let row = 0; row < 4; row++) {
    const y = 600 - row * 20;
    c += text(76, y, 11, `Item ${row + 1}`) + text(226, y, 11, `${(row + 1) * 120} EUR`);
  }
  const r = await run(onePage(c));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a white box with the same text drawn again on top: nothing', async () => {
  const r = await run(onePage(LINE + over(1) + text(X, 700, 12, NAME)));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a white box with different text drawn on top still hides the old text', async () => {
  const r = await run(onePage(LINE + over(1) + text(X, 700, 12, 'Jo Park')));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].title, 'Text under a white box on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a white box with the text re-drawn in white on top still hides it', async () => {
  const r = await run(onePage(LINE + over(1) + `q 1 g ${text(X, 700, 12, NAME).trim()} Q\n`));
  const f = under(r).filter((x) => x.title === 'Text under a white box on page 1');
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, NAME);
});

test('a white box over empty space: nothing', async () => {
  const r = await run(onePage(LINE + box(300, 400, 120, 40, 1)));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a Multiply-blend highlight over text: nothing', async () => {
  const hl = `q /GSm gs 1 1 0 rg ${X - 1} 697 ${W + 2} 14 re f Q\n`;
  const r = await run(onePage(LINE + hl, { resources: '/ExtGState << /GSm << /Type /ExtGState /BM /Multiply >> >>' }));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a half-transparent white box over text: nothing', async () => {
  const hl = `q /GSa gs 1 g ${X - 1} 697 ${W + 2} 14 re f Q\n`;
  const r = await run(onePage(LINE + hl, { resources: '/ExtGState << /GSa << /Type /ExtGState /ca 0.4 >> >>' }));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a black box with a Multiply blend still hides the text', async () => {
  const bb = `q /GSm gs 0 g ${X - 1} 697 ${W + 2} 14 re f Q\n`;
  const r = await run(onePage(LINE + bb, { resources: '/ExtGState << /GSm << /Type /ExtGState /BM /Multiply >> >>' }));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].title, 'Text under a black box on page 1');
});
