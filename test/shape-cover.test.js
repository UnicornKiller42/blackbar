// Text under filled shapes that are not rectangles: rounded boxes, ellipses
// and polygons. A glyph counts as covered when more than half of it lies
// inside the shape's true outline (round corners, holes and fill rule
// included), so text beside a corner, inside a ring or next to a bullet or
// a logo drawn as outlines is not reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const gs = pdf.add('<< /Type /ExtGState /ca 0.4 >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(
    `<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /ExtGState << /Half ${gs} 0 R /Solid << /ca 0.995 >> /Thin << /ca 0.98 >> >> >> /Contents ${c} 0 R >>`,
  );
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 5 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content) => audit(onePage(content), { pdfjs });
const under = (r) => r.findings.filter((f) => f.check === 'under-box');
const titles = (r) => r.findings.map((f) => f.title);
const f2 = (n) => +n.toFixed(2);
const K = 0.5523;

// Path data (no paint operator) for shapes, counterclockwise unless cw.
function roundPath(x, y, w, h, r) {
  const k = r * (1 - K);
  return [
    `${f2(x + r)} ${f2(y)} m`,
    `${f2(x + w - r)} ${f2(y)} l`,
    `${f2(x + w - k)} ${f2(y)} ${f2(x + w)} ${f2(y + k)} ${f2(x + w)} ${f2(y + r)} c`,
    `${f2(x + w)} ${f2(y + h - r)} l`,
    `${f2(x + w)} ${f2(y + h - k)} ${f2(x + w - k)} ${f2(y + h)} ${f2(x + w - r)} ${f2(y + h)} c`,
    `${f2(x + r)} ${f2(y + h)} l`,
    `${f2(x + k)} ${f2(y + h)} ${f2(x)} ${f2(y + h - k)} ${f2(x)} ${f2(y + h - r)} c`,
    `${f2(x)} ${f2(y + r)} l`,
    `${f2(x)} ${f2(y + k)} ${f2(x + k)} ${f2(y)} ${f2(x + r)} ${f2(y)} c h`,
  ].join(' ');
}
function ellipsePath(cx, cy, rx, ry, cw = false) {
  const a = rx * K, b = ry * K;
  const ccw = [
    `${f2(cx + rx)} ${f2(cy)} m`,
    `${f2(cx + rx)} ${f2(cy + b)} ${f2(cx + a)} ${f2(cy + ry)} ${f2(cx)} ${f2(cy + ry)} c`,
    `${f2(cx - a)} ${f2(cy + ry)} ${f2(cx - rx)} ${f2(cy + b)} ${f2(cx - rx)} ${f2(cy)} c`,
    `${f2(cx - rx)} ${f2(cy - b)} ${f2(cx - a)} ${f2(cy - ry)} ${f2(cx)} ${f2(cy - ry)} c`,
    `${f2(cx + a)} ${f2(cy - ry)} ${f2(cx + rx)} ${f2(cy - b)} ${f2(cx + rx)} ${f2(cy)} c h`,
  ];
  if (!cw) return ccw.join(' ');
  return [
    `${f2(cx + rx)} ${f2(cy)} m`,
    `${f2(cx + rx)} ${f2(cy - b)} ${f2(cx + a)} ${f2(cy - ry)} ${f2(cx)} ${f2(cy - ry)} c`,
    `${f2(cx - a)} ${f2(cy - ry)} ${f2(cx - rx)} ${f2(cy - b)} ${f2(cx - rx)} ${f2(cy)} c`,
    `${f2(cx - rx)} ${f2(cy + b)} ${f2(cx - a)} ${f2(cy + ry)} ${f2(cx)} ${f2(cy + ry)} c`,
    `${f2(cx + a)} ${f2(cy + ry)} ${f2(cx + rx)} ${f2(cy + b)} ${f2(cx + rx)} ${f2(cy)} c h`,
  ].join(' ');
}
const fill = (path, op = 'f', colour = '0 g') => `q ${colour} ${path} ${op} Q\n`;

const NAME = 'Quinn Arbor';
const LINE = `Filed by ${NAME} today.`;
const nameX = 72 + textWidth('Filed by ', 12);
const nameW = textWidth(NAME, 12);

test('a rounded black box over text is a leak', async () => {
  const r = await run(text(72, 700, 12, LINE) + fill(roundPath(nameX - 4, 694, nameW + 8, 18, 5)));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black shape on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('an ellipse over text is a leak, the letters outside its curve are not', async () => {
  // The ellipse is as wide as the name: its ends cut through the outer letters.
  const r = await run(text(72, 700, 12, LINE) + fill(ellipsePath(nameX + nameW / 2, 704, nameW / 2 + 14, 11)));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].title, 'Text under a black shape on page 1');
  assert.match(f[0].recovered, /Quinn Arbor/);
  assert.doesNotMatch(f[0].recovered, /today/);
});

test('a black polygon (hexagon) over text is a leak', async () => {
  const x0 = nameX - 5, x1 = nameX + nameW + 5;
  const hex = `${f2(x0)} 704 m ${f2(x0 + 5)} 694 l ${f2(x1 - 5)} 694 l ${f2(x1)} 704 l ${f2(x1 - 5)} 714 l ${f2(x0 + 5)} 714 l h`;
  const f = under(await run(text(72, 700, 12, LINE) + fill(hex)));
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

test('black text on a black ellipse is a leak; white text on it is not', async () => {
  const shape = fill(ellipsePath(nameX + nameW / 2, 704, nameW / 2 + 14, 12));
  const black = await run(shape + text(nameX, 700, 12, NAME));
  assert.deepEqual(under(black).map((f) => f.title), ['Black text on a black shape on page 1']);
  const white = await run(shape + text(nameX, 700, 12, NAME, '1 g '));
  assert.deepEqual(under(white), [], titles(white).join('; '));
});

test('a see-through rounded box over text is reported as see-through', async () => {
  const r = await run(text(72, 700, 12, LINE) + `q /Half gs 0 g ${roundPath(nameX - 4, 694, nameW + 8, 18, 5)} f Q\n`);
  assert.deepEqual(under(r).map((f) => f.title), ['Text under a see-through shape on page 1']);
});

test('text beside the round corner of a box, inside its bounding box, is not covered', async () => {
  // The word sits in the top-left corner of the box's bounding box, outside the 25 pt arc.
  const word = text(100.5, 736.5, 5, 'ab');
  const round = await run(word + fill(roundPath(100, 690, 200, 50, 25)));
  assert.deepEqual(under(round), [], titles(round).join('; '));
  // The same word under a square box of that size is covered: the corner matters.
  const square = await run(word + box(100, 690, 200, 50));
  assert.equal(under(square).length, 1);
});

test('text inside a ring (donut) is not covered, whatever the fill rule', async () => {
  const msg = 'Hi there';
  const w = textWidth(msg, 10);
  const words = text(300 - w / 2, 300, 10, msg);
  const outer = ellipsePath(300, 303, 60, 60);
  // Nonzero: the inner circle winds the other way.
  const nz = await run(words + fill(`${outer} ${ellipsePath(300, 303, 40, 40, true)}`));
  assert.deepEqual(under(nz), [], titles(nz).join('; '));
  // Even-odd: both circles wind the same way.
  const eo = await run(words + fill(`${outer} ${ellipsePath(300, 303, 40, 40)}`, 'f*'));
  assert.deepEqual(under(eo), [], titles(eo).join('; '));
  // Nonzero with both circles the same way: no hole, the text is covered.
  const solid = await run(words + fill(`${outer} ${ellipsePath(300, 303, 40, 40)}`));
  assert.equal(under(solid).length, 1, titles(solid).join('; '));
  assert.equal(under(solid)[0].recovered, msg);
});

test('a square frame with a round hole does not cover the text in the hole', async () => {
  const msg = 'Hi there';
  const w = textWidth(msg, 10);
  const r = await run(text(300 - w / 2, 300, 10, msg) + fill(`240 243 120 120 re ${ellipsePath(300, 303, 40, 40)}`, 'f*'));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('logo letters drawn as curved outlines next to text are not covers', async () => {
  // "OC" after the words: an O ring and a C (a thick arc closed as a polygon of curves).
  const lx = 72 + textWidth('Acme Holdings', 14) + 6;
  const o = `${ellipsePath(lx + 7, 705, 7, 8)} ${ellipsePath(lx + 7, 705, 4, 5, true)}`;
  const cx = lx + 24;
  const c = `${f2(cx + 6)} 711 m ${f2(cx)} 714 ${f2(cx - 7)} 711 ${f2(cx - 7)} 705 c ${f2(cx - 7)} 699 ${f2(cx)} 696 ${f2(cx + 6)} 699 c ${f2(cx + 6)} 702 l ${f2(cx + 1)} 700 ${f2(cx - 4)} 701 ${f2(cx - 4)} 705 c ${f2(cx - 4)} 709 ${f2(cx + 1)} 710 ${f2(cx + 6)} 708 c h`;
  const r = await run(text(72, 700, 14, 'Acme Holdings') + fill(o) + fill(c) + text(72, 670, 11, 'Annual report, page one.'));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a filled circle drawn as a bullet beside text is not a cover', async () => {
  const r = await run(fill(ellipsePath(76, 704, 2.5, 2.5)) + text(84, 700, 12, 'First point of the list') +
    text(84, 684, 12, 'Second point') + fill(ellipsePath(76, 688, 2.5, 2.5)));
  assert.deepEqual(under(r), [], titles(r).join('; '));
  assert.deepEqual(r.findings.filter((f) => f.severity === 'leak'), []);
});

test('a rounded box with a picture drawn on it is part of a drawing', async () => {
  // A dark badge with a white symbol on top, drawn over the end of a caption.
  const badge = fill(roundPath(nameX - 4, 694, nameW + 8, 18, 5)) + fill(ellipsePath(nameX + nameW / 2, 703, 4, 4), 'f', '1 g');
  const r = await run(text(72, 700, 12, LINE) + badge);
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a slightly tilted black box over text is a leak', async () => {
  // Turned 3 degrees about the middle of the name.
  const cx = nameX + nameW / 2, cy = 704, a = (3 * Math.PI) / 180;
  const pt = (x, y) => `${f2(cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a))} ${f2(cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a))}`;
  const x0 = nameX - 3, x1 = nameX + nameW + 2;
  const quad = `${pt(x0, 694)} m ${pt(x1, 694)} l ${pt(x1, 714)} l ${pt(x0, 714)} l h`;
  const f = under(await run(text(72, 700, 12, LINE) + fill(quad)));
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, NAME);
});

// ---- boundary: how opaque a shape must be to hide the text under it

test('a rounded black box at 99.5% opacity hides the name, one at 98% is see-through', async () => {
  const at = (gs) => run(text(72, 700, 12, LINE) + `q /${gs} gs 0 g ${roundPath(nameX - 4, 694, nameW + 8, 18, 5)} f Q\n`);
  const solid = under(await at('Solid'));
  assert.equal(solid.length, 1);
  assert.equal(solid[0].title, 'Text under a black shape on page 1');
  assert.equal(solid[0].recovered, NAME);
  const thin = under(await at('Thin'));
  assert.equal(thin.length, 1);
  assert.equal(thin[0].title, 'Text under a see-through shape on page 1');
  assert.match(thin[0].detail, /\(98% opaque\)/);
});
