// A black bar stored in pieces: printer drivers and converters write one bar
// as many thin filled boxes or image strips laid edge to edge, and an editor
// can lay two half-height boxes over a name. No piece hides a letter on its
// own; together they do. Rules, borders and stripes with gaps do not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth, stream } from '../scripts/make-samples.mjs';

const NAME = 'Quinn Arbor';
const LEAD = 'The witness is ';
const X = 72 + textWidth(LEAD, 12) - 1, W = textWidth(NAME, 12) + 2;
const LINE = text(72, 700, 12, 'Statement of the witness follows here.') + text(72, 600, 12, `${LEAD}${NAME} of Leeds.`);
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('');

async function run(content, grey = '\0', severity = 'leak') {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const im = pdf.add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', grey));
  const c = pdf.add(stream('', content));
  const pages = pdf.reserve();
  const pg = pdf.add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${im} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pages, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const r = await audit(pdf.bytes(`/Root ${pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`)} 0 R`), { pdfjs });
  return r.findings.filter((f) => f.severity === severity);
}
const said = (list) => list.map((f) => `${f.title}: ${f.recovered}`);
const LEAK = [`Text under a black box on page 1: ${NAME}`];

test('a bar drawn as thin boxes one under the other is a leak, once', async () => {
  const r = await run(LINE + times(14, (i) => box(X, 597 + i, W, 1)));
  assert.deepEqual(said(r), LEAK);
  const [x0, y0, x1, y1] = r[0].rect;
  assert.ok(x0 < X + 1 && x1 > X + W - 1 && y0 <= 598 && y1 >= 609, r[0].rect.join(' '));
});

test('so are the same boxes in one path, and boxes side by side', async () => {
  assert.deepEqual(said(await run(`${LINE}0 g ${times(14, (i) => `${X} ${597 + i} ${W} 1 re `)}f\n`)), LEAK);
  assert.deepEqual(said(await run(LINE + times(Math.ceil(W / 3), (i) => box(X + 3 * i, 597, 3, 14)))), LEAK);
});

test('two boxes that each hide half the height are a leak', async () => {
  assert.deepEqual(said(await run(LINE + box(X, 597, W, 6) + box(X, 603, W, 6))), LEAK);
});

test('a black picture placed in strips is a leak', async () => {
  const strips = times(7, (i) => `q ${W} 0 0 2 ${X} ${597 + 2 * i} cm /Im1 Do Q\n`);
  assert.deepEqual(said(await run(LINE + strips)), LEAK);
});

test('rows and columns of half a point or thinner make a bar too', async () => {
  for (const s of [0.5, 0.24, 0.12]) {
    assert.deepEqual((await run(LINE + times(Math.ceil(14 / s), (i) => box(X, 597 + s * i, W, s)))).map((f) => f.recovered), [NAME], `rows ${s}`);
  }
  const cols = times(Math.ceil(W / 0.24), (i) => box(X + 0.24 * i, 597, 0.24, 14));
  assert.deepEqual((await run(LINE + cols)).map((f) => f.recovered), [NAME], 'columns');
  // Hairlines with gaps, a table grid and rows printed under the words: no cover.
  assert.deepEqual(said(await run(LINE + times(14, (i) => box(X, 597 + i, W, 0.5)))), [], 'gaps');
  assert.deepEqual(said(await run(LINE + box(X, 596, W, 0.5) + box(X, 611, W, 0.5) + box(X, 596, 0.5, 15) + box(X + W, 596, 0.5, 15))), [], 'cell');
  assert.deepEqual(said(await run(cols + text(72, 600, 12, `${LEAD}${NAME}`, '0.6 g '))), [], 'drawn first');
});

test('controls: strips drawn first, stripes with gaps, rules and light rows', async () => {
  const strips = times(14, (i) => box(X, 597 + i, W, 1));
  assert.deepEqual(said(await run(strips + text(72, 600, 12, `${LEAD}${NAME}`, '0.6 g '))), []);
  assert.deepEqual(said(await run(LINE + times(5, (i) => box(X, 597 + 3 * i, W, 1)))), [], 'stripes with gaps');
  assert.deepEqual(said(await run(LINE + times(4, (i) => box(X, 596.7 + 4.4 * i, W, 2.6)))), [], 'wide stripes with gaps');
  assert.deepEqual(said(await run(LINE + box(X, 598, W, 1) + box(X, 603, W, 1.2) + box(X, 611, W, 1))), [], 'rules');
  assert.deepEqual(said(await run(LINE + box(X, 594, W, 5) + box(X, 611, W, 5))), [], 'a band above and one below');
  assert.deepEqual(said(await run(LINE + strips + text(X + 1, 600, 12, NAME, '1 g '))), [], 'printed again on top');
});

test('thousands of thin boxes that all touch are joined quickly', async () => {
  const words = 'the quick brown fox jumps over the lazy dog and runs away from all of it again and again '.repeat(2);
  const rows = times(8, (i) => text(20, 750 - 6 * i, 6, words));
  const bars = `0 g ${times(40000, (i) => `10 ${700 + (i % 60)} 590 1 re f\n`)}`;
  const t0 = performance.now();
  const r = await run(rows + bars);
  const ms = performance.now() - t0;
  assert.equal(r.length, 1);
  assert.ok(ms < 16000, `took ${Math.round(ms)} ms`); // over 24 s when each pair was compared
});

test('thousands of slivers over each of many letters do not hang the check, and the bar under them is found', async () => {
  const letters = `BT /F1 12 Tf -6.6 Tc 20 600 Td (${'n'.repeat(1500)}) Tj ET\n`; // on top of each other
  const bar = `0 g ${times(5, (i) => `10 ${594 + 4 * i} 590 4 re f\n`)}`;
  const slivers = times(10000, (i) => `10 601 ${590 + (i % 900) / 1000} 0.${2 + (i % 7)} re f\n`);
  const t0 = performance.now();
  const r = await run(letters + bar + slivers);
  const ms = performance.now() - t0;
  assert.equal(r.length, 1);
  assert.ok(r[0].recovered.length > 1000, `${r[0].recovered.length} letters`);
  assert.ok(ms < 40000, `took ${Math.round(ms)} ms`);
});

test('words printed again on their own bar stay in view when a bar drawn later touches it', async () => {
  const strips = (y) => times(7, (i) => box(X, y + 2 * i, W, 2));
  const again = text(X + 1, 600, 12, NAME, '1 g ');
  const next = text(X + 1, 586, 12, 'Milo Fenw', '0 g ');
  assert.deepEqual(said(await run(LINE + strips(596) + again + next + strips(582) + text(X + 1, 586, 12, 'Milo Fenw', '1 g '))), []);
  const leak = ['Text under a black box on page 1: Milo Fenw'];
  assert.deepEqual(said(await run(LINE + strips(596) + again + next + strips(582))), leak);
  assert.deepEqual(said(await run(LINE + box(X, 596, W, 14) + again + next + strips(582))), leak, 'the first bar in one piece');
  // Covered once more after that, they are hidden again.
  assert.equal((await run(LINE + strips(596) + again + strips(596))).length, 1);
});

test('its pieces are not also measured as empty boxes', async () => {
  const warned = async (bars) => (await run(LINE + bars, '\0', 'warn')).map((f) => f.title);
  assert.deepEqual(await warned(box(X, 597, W, 14)), [], 'one box');
  assert.deepEqual(await warned(box(X, 597, W, 6) + box(X, 603, W, 6)), [], 'two halves');
  // A box with nothing under it, on the same line, still is.
  const empty = box(72 + textWidth(`${LEAD}${NAME} of Leeds. `, 12), 597, 40, 14);
  assert.deepEqual(await warned(box(X, 597, W, 6) + box(X, 603, W, 6) + empty), ['Box on page 1 fits about 6 characters']);
});
