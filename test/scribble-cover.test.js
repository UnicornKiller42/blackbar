// A name scribbled out with a thin black pen, or struck by two marker lines
// one above the other, in the page's own content (a pen drawing flattened
// into the page). No single line is thick enough to hide a letter; together
// they do. Underlines, strikethroughs, hatching and loose scribbles do not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, stream } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const X = 72 + textWidth('The witness is ', 12) - 1, X1 = X + textWidth(NAME, 12) + 2;
const LINE = text(72, 700, 12, 'Statement of the witness follows here.') + text(72, 600, 12, `The witness is ${NAME} of Leeds.`);
// One pen stroke that runs back and forth over the name and a little past it
// (at its turns the lines lie further apart), step pt apart.
const scribble = (width, step, tone = '0 G') => {
  let d = `q ${width} w 1 J 1 j ${tone} ${X - 2} 598 m`;
  for (let y = 598, k = 1; y <= 609; y += step, k++) d += ` ${k % 2 ? X1 + 2 : X - 2} ${y + step / 2} l`;
  return `${d} S Q\n`;
};
const level = (width, y, op = '0 G') => `q ${width} w ${op} ${X} ${y} m ${X1} ${y} l S Q\n`;

async function run(content, severity = 'leak') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(stream('', content));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const r = await audit(pdf.bytes(`/Root ${pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`)} 0 R`), { pdfjs });
  return r.findings.filter((f) => f.severity === severity).map((f) => `${f.title}: ${f.recovered}`);
}
const LEAK = [`Text under a black line on page 1: ${NAME}`];

test('a name scribbled out with a 4 pt pen is a leak, once', async () => {
  assert.deepEqual(await run(LINE + scribble(4, 2)), LEAK);
});

test('a name under two or three marker lines one above the other is a leak', async () => {
  assert.deepEqual(await run(LINE + level(6.5, 600) + level(6.5, 606)), LEAK);
  assert.deepEqual(await run(LINE + level(5, 599) + level(5, 603.5) + level(5, 608)), LEAK);
});

test('controls: lines that leave the words readable, or lie under them, raise nothing', async () => {
  for (const [name, content] of Object.entries({
    'a loose scribble': LINE + scribble(3, 8),
    'underline and strikethrough': LINE + level(3, 597.5) + level(3, 603.5),
    'a double underline': LINE + level(3, 598) + level(3, 594),
    'hatching with gaps': LINE + Array.from({ length: 4 }, (_, i) => level(2.6, 598 + i * 4.4)).join(''),
    'a scribble drawn first': scribble(4, 3) + text(72, 600, 12, NAME, '0.6 g '),
    'a light marker': LINE + scribble(4, 3, '1 1 0.4 RG'),
  })) assert.deepEqual(await run(content), [], name);
});

test('a letter here and there under a thick pen line is no leak', async () => {
  // A signature of a few wide loops, written over the typed name.
  const loops = (n, w) => {
    let d = '';
    for (let t = 0; t <= n * 16; t++) {
      const u = t / 16;
      d += `${(78 + ((X1 - X + 10) * u) / n + 2.5 * Math.cos(u * 2 * Math.PI)).toFixed(2)} ${(603 + 11 * Math.sin(u * 2 * Math.PI)).toFixed(2)} ${t ? 'l' : 'm'} `;
    }
    return `q ${w} w 1 J 1 j 0 G ${d} S Q\n`;
  };
  const typed = text(72, 700, 12, 'Statement of the witness follows here.') + text(80, 600, 12, NAME);
  for (const [n, w] of [[8, 4], [10, 4], [10, 3], [12, 3]]) assert.deepEqual(await run(typed + loops(n, w)), [], `${n} loops, ${w} pt`);
  assert.equal((await run(typed + loops(16, 4))).length, 1, 'loops with no gap between them');
});

test('nor is a narrow letter on a thick table rule drawn once for each cell', async () => {
  const x = 72 + textWidth('Bi', 12) + 1.3;
  const cells = `q 3 w 0 G 60 590 ${x - 60} 25 re S ${x} 590 80 25 re S Q\n`;
  assert.deepEqual(await run(text(72, 700, 12, 'Statement of the witness follows here.') + text(72, 600, 12, 'Bill of sale') + cells), []);
  const rule = `q 3 w 0 G 73.3 450 m 73.3 630 l S Q\n`;
  assert.deepEqual(await run(Array.from({ length: 10 }, (_, i) => text(72, 600 - 14 * i, 12, 'l')).join('') + rule + rule), [], 'one letter on each of ten lines');
});

test('a short name under two marker lines is still a leak', async () => {
  const x0 = 72 + textWidth('Signed by ', 12);
  const bars = [600, 606].map((y) => `q 6.5 w 0 G ${x0 - 1} ${y} m ${x0 + textWidth('Al', 12) + 1} ${y} l S Q\n`).join('');
  assert.deepEqual(await run(text(72, 700, 12, 'Statement of the witness follows here.') + text(72, 600, 12, 'Signed by Al. Thanks') + bars), ['Text under a black line on page 1: Al']);
});

test('marker lines over a name are not also measured as empty boxes', async () => {
  assert.deepEqual(await run(LINE + level(7, 600) + level(7, 606), 'warn'), []);
});
