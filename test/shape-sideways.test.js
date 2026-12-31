// A rounded box over a line that runs up the page is much taller than wide,
// like the stroke of a drawn letter. Over sideways text it is a cover; over
// level text the strokes of letters, bars and rules stay part of a drawing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, stream, text } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const LINE = text(72, 700, 12, 'Statement of the witness follows here.');

function onePage(content, page = '') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', content));
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] ${page} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
const run = (content, page) => audit(onePage(LINE + content, page), { pdfjs });
const said = (r) => r.findings.filter((f) => f.severity === 'leak').map((f) => `${f.title}: ${f.recovered}`);

const up = (s, x = 300, y = 300, extra = '0 g ') => `BT /F1 12 Tf ${extra}0 1 -1 0 ${x} ${y} Tm (${s}) Tj ET\n`;
const down = (s, x, y) => `BT /F1 12 Tf 0 g 0 -1 1 0 ${x} ${y} Tm (${s}) Tj ET\n`;
const round = (x0, y0, x1, y1, r = 3, colour = '0 g') =>
  `${colour} ${x0 + r} ${y0} m ${x1 - r} ${y0} l ${x1} ${y0} ${x1} ${y0} ${x1} ${y0 + r} c ${x1} ${y1 - r} l ${x1} ${y1} ${x1} ${y1} ${x1 - r} ${y1} c ${x0 + r} ${y1} l ${x0} ${y1} ${x0} ${y1} ${x0} ${y1 - r} c ${x0} ${y0 + r} l ${x0} ${y0} ${x0} ${y0} ${x0 + r} ${y0} c f\n`;
const LEAK = [`Text under a black shape on page 1: ${NAME}`];

test('a rounded box over a name that runs up the page is a leak', async () => {
  assert.deepEqual(said(await run(up(NAME) + round(286, 296, 304, 376))), LEAK);
});

test('and over one that runs down the page', async () => {
  assert.deepEqual(said(await run(down(NAME, 300, 370) + round(296, 300, 314, 374))), LEAK);
});

test('only the covered words of a sideways line are recovered', async () => {
  // "Filed by " is 48 pt long: the box starts after it.
  assert.deepEqual(said(await run(up(`Filed by ${NAME}`) + round(286, 346, 304, 420))), LEAK);
});

test('a rounded box on a page turned a quarter is a leak', async () => {
  assert.deepEqual(said(await run(up(NAME) + round(286, 296, 304, 376), '/Rotate 90')), LEAK);
});

const clean = {
  'the stem of a drawn letter over level text': text(72, 600, 12, 'I') + round(71, 592, 77, 616, 2),
  'drawn letters beside level text': text(100, 600, 12, 'Arbor and Sons') + round(72, 596, 78, 620, 2) + round(84, 596, 90, 620, 2),
  'a rotated page label beside a rounded bar': up('Exhibit 12, page 4', 30) + round(34, 290, 44, 420),
  'a thin rounded rule through a rotated label': up('Exhibit 12') + round(295, 296, 297, 380, 0.5),
  'a rotated label in white on a rounded bar': round(286, 296, 304, 420) + up('Exhibit 12', 300, 300, '1 g '),
  'a rounded bar drawn after a label it only touches': up('Exhibit 12') + round(301, 296, 319, 420),
  'a sideways label printed again on its rounded bar': up('Exhibit 12') + round(286, 296, 304, 420) + up('Exhibit 12', 300, 300, '1 g '),
};
for (const [name, content] of Object.entries(clean)) {
  test(`${name}: no leak`, async () => {
    assert.deepEqual(said(await run(content)), []);
  });
}

test('thousands of drawn letter strokes over sideways text stay quick', async () => {
  let s = '';
  for (let i = 0; i < 6000; i++) s += round(20 + (i % 90) * 6, 20 + ((i / 90) | 0) * 9, 22 + (i % 90) * 6, 28 + ((i / 90) | 0) * 9, 0.5);
  for (let i = 0; i < 40; i++) s = up('Column heading', 20 + i * 14, 20) + s;
  const t = Date.now();
  await run(s);
  assert.ok(Date.now() - t < 20000, `${Date.now() - t} ms`);
});
