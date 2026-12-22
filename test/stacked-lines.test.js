// Covers drawn as many thin black lines laid edge to edge: 16 lines 1 pt
// wide, one under the other, paint a solid 16 pt block over a name, though
// each line on its own is too thin to hide a letter. The lines are joined
// into one block when they touch or overlap, so table rules, underlines,
// double underlines and hatching with gaps between its lines stay apart and
// raise nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';

function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(
    `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /ExtGState << /Half << /CA 0.4 >> >> >> /Contents ${c} 0 R >>`,
  );
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content) => audit(onePage(content), { pdfjs });
const under = (r) => r.findings.filter((f) => f.check === 'under-box');
const titles = (r) => r.findings.map((f) => f.title);
const f2 = (n) => +n.toFixed(2);

const NAME = 'Dana Whitlock';
const LINE = text(72, 700, 12, `Signed by ${NAME} today.`);
const X = f2(72 + textWidth('Signed by ', 12));
const XE = f2(X + textWidth(NAME, 12));

// n horizontal lines w wide, step apart, from y0 up, over the name: each
// stroked on its own (m l S), or all in one path.
const horiz = (n, w, step, { y0 = 695.5, one = false, colour = '0 G', from = X, to = XE } = {}) => {
  let path = '';
  for (let i = 0; i < n; i++) {
    const y = f2(y0 + i * step);
    path += `${from} ${y} m ${to} ${y} l${one ? ' ' : ' S\n'}`;
  }
  return `q ${colour} ${w} w\n${path}${one ? 'S\n' : ''}Q\n`;
};

test('16 black 1 pt lines stacked over a name are a leak', async () => {
  const r = await run(LINE + horiz(16, 1, 1));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black block of lines on page 1');
  assert.equal(f[0].recovered, NAME);
  assert.deepEqual(f[0].rects, [[X, 695, XE, 711]]);
});

test('the same lines in one path are a leak', async () => {
  const f = under(await run(LINE + horiz(16, 1, 1, { one: true })));
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

test('lines that overlap a little, and lines with hairline gaps, are a leak', async () => {
  const over = under(await run(LINE + horiz(20, 1, 0.8)));
  assert.equal(over.length, 1);
  assert.equal(over[0].recovered, NAME);
  // 1 pt lines 1.05 pt apart: gaps of 0.05 pt, solid black on the page.
  const gaps = under(await run(LINE + horiz(16, 1, 1.05)));
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].recovered, NAME);
});

test('upright lines side by side over a name are a leak', async () => {
  let path = '';
  for (let x = X + 0.25; x < XE; x += 0.5) path += `${f2(x)} 695 m ${f2(x)} 711 l S\n`;
  const f = under(await run(LINE + `q 0 G 0.5 w\n${path}Q\n`));
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

test('a block that covers only part of the name recovers only that part', async () => {
  const f = under(await run(LINE + horiz(16, 1, 1, { to: f2(X + textWidth('Dana', 12)) })));
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Dana');
});

test('black text drawn on a block of black lines is a leak', async () => {
  const f = under(await run(horiz(16, 1, 1) + LINE));
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Black text on a black block of lines on page 1');
});

test('hatching with gaps between its lines leaves the text readable', async () => {
  // 1 pt lines every 2 pt, and every 1.5 pt: half and a third of it is gap.
  for (const step of [2, 1.5]) {
    const r = await run(LINE + horiz(Math.ceil(16 / step), 1, step));
    assert.deepEqual(under(r), [], `step ${step}: ${titles(r).join('; ')}`);
  }
});

test('table rules, underlines and double lines raise nothing', async () => {
  // A table: a rule above and below each of three rows of text.
  let table = '';
  for (let row = 0; row < 3; row++) table += text(72, 600 - row * 16, 12, `Row ${row + 1} ${NAME}`);
  let rules = 'q 0 G 1 w\n';
  for (let row = 0; row <= 3; row++) rules += `70 ${f2(613 - row * 16)} m 300 ${f2(613 - row * 16)} l S\n`;
  rules += 'Q\n';
  // A thick rule drawn as two lines one on the other, at the same spot.
  const twice = 'q 0 G 1 w 70 565 m 300 565 l S 70 565 m 300 565 l S Q\n';
  // A double underline under the name, and a double strikethrough through it.
  const dbl = (y) => `q 0 G 0.6 w ${X} ${y} m ${XE} ${y} l S ${X} ${f2(y + 1.2)} m ${XE} ${f2(y + 1.2)} l S Q\n`;
  const r = await run(table + rules + twice + LINE + dbl(697) + dbl(702));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a stack too low for the text, or in grey, dashed or see-through, raises nothing', async () => {
  // Five 1 pt lines make a 5 pt band, as thin as a 5 pt line: the name stays readable.
  for (const [name, content] of [
    ['five lines', horiz(5, 1, 1, { y0: 701 })],
    ['grey', horiz(16, 1, 1, { colour: '0.6 G' })],
    ['dashed', horiz(16, 1, 1, { colour: '0 G [2 2] 0 d' })],
    ['see-through', horiz(16, 1, 1, { colour: '0 G /Half gs' })],
  ]) {
    const r = await run(LINE + content);
    assert.deepEqual(under(r), [], `${name}: ${titles(r).join('; ')}`);
  }
});

test('short lines laid end to end along the line are not joined', async () => {
  // Short lines one after another along a line of text, 1 pt apart: side
  // by side, not stacked, so no block.
  let row = 'q 0 G 1 w\n';
  for (let x = X; x < XE; x += 4) row += `${f2(x)} 696 m ${f2(x + 3)} 696 l S\n`;
  for (let x = X; x < XE; x += 4) row += `${f2(x)} 697 m ${f2(x + 3)} 697 l S\n`;
  row += 'Q\n';
  const r = await run(LINE + row);
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a line or block of two lines over 3 pt text hides it from 2.5 pt thick', async () => {
  // 3 pt text is under 3 pt tall, so 2.4 pt of black over its middle would
  // hide it, but lines thinner than 2.5 pt count only as thin rules.
  const S = 3;
  const small = text(72, 700, S, `Signed by ${NAME} today.`);
  const sx = f2(72 + textWidth('Signed by ', S));
  const sxe = f2(sx + textWidth(NAME, S));
  const one = (w) => small + `q 0 G ${w} w ${sx} 700.76 m ${sxe} 700.76 l S Q\n`;
  const two = (w) => small + horiz(2, w, w, { y0: f2(700.76 - w / 2), from: sx, to: sxe });
  const line = await run(one(2.6));
  assert.deepEqual(under(line).map((f) => [f.title, f.recovered]), [['Text under a black line on page 1', NAME]]);
  assert.deepEqual(under(await run(one(2.4))), []);
  const block = await run(two(1.3));
  assert.deepEqual(under(block).map((f) => [f.title, f.recovered]), [['Text under a black block of lines on page 1', NAME]]);
  assert.deepEqual(under(await run(two(1.2))), []);
});
