// Pure geometry helpers of the page viewer, run without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toViewportRect, pixelRatioFor, fitScale, rotatedSize, pageDisplaySize, markOrder } from '../src/viewer.js';

// A minimal stand-in for a pdf.js PageViewport (6.x has only convertToViewportPoint).
function fakeViewport({ width, height, scale, rotation = 0 }) {
  let transform;
  if (rotation === 0) transform = [scale, 0, 0, -scale, 0, height * scale];
  else if (rotation === 90) transform = [0, scale, scale, 0, 0, 0];
  else throw new Error('unsupported');
  return {
    convertToViewportPoint(x, y) {
      const [a, b, c, d, e, f] = transform;
      return [a * x + c * y + e, b * x + d * y + f];
    },
  };
}

test('PDF user space (origin bottom-left) maps to top-left CSS pixels', () => {
  const vp = fakeViewport({ width: 612, height: 792, scale: 1 });
  const r = toViewportRect(vp, [72, 700, 272, 720]);
  assert.deepEqual(r, { left: 72, top: 72, width: 200, height: 20 });
});

test('scale is applied and reversed corners are normalised', () => {
  const vp = fakeViewport({ width: 612, height: 792, scale: 1.5 });
  const r = toViewportRect(vp, [272, 720, 72, 700]);
  assert.deepEqual(r, { left: 108, top: 108, width: 300, height: 30 });
});

test('rotated pages keep a positive box', () => {
  const vp = fakeViewport({ width: 612, height: 792, scale: 1, rotation: 90 });
  const r = toViewportRect(vp, [72, 700, 272, 720]);
  assert.ok(r.width > 0 && r.height > 0);
  assert.equal(r.width, 20);
  assert.equal(r.height, 200);
});

test('uses convertToViewportRectangle when the viewport has it', () => {
  const vp = { convertToViewportRectangle: () => [10, 50, 40, 20] };
  assert.deepEqual(toViewportRect(vp, [0, 0, 1, 1]), { left: 10, top: 20, width: 30, height: 30 });
});

test('canvas pixel ratio is capped at 1.5 and shrinks for huge pages', () => {
  assert.equal(pixelRatioFor(600, 800, 1), 1);
  assert.equal(pixelRatioFor(600, 800, 3), 1.5);
  const r = pixelRatioFor(5000, 5000, 2);
  assert.ok(r < 1, `expected ratio below 1, got ${r}`);
  assert.ok(5000 * 5000 * r * r <= 4096 * 4096 + 1);
});

test('fit scale fits the widest page and stays within limits', () => {
  assert.equal(fitScale(660, [{ width: 612 }, { width: 400 }]), 1);
  assert.equal(fitScale(100, [{ width: 612 }]), 0.3);
  assert.equal(fitScale(4000, [{ width: 612 }]), 1.6);
});

test('rotated pages swap width and height for 90 and 270', () => {
  assert.deepEqual(rotatedSize(612, 792, 0), { width: 612, height: 792 });
  assert.deepEqual(rotatedSize(612, 792, 90), { width: 792, height: 612 });
  assert.deepEqual(rotatedSize(612, 792, 180), { width: 612, height: 792 });
  assert.deepEqual(rotatedSize(612, 792, 270), { width: 792, height: 612 });
  assert.deepEqual(rotatedSize(612, 792, -90), { width: 792, height: 612 });
  assert.deepEqual(rotatedSize(612, 792, 450), { width: 792, height: 612 });
  assert.deepEqual(rotatedSize(612, 792, undefined), { width: 612, height: 792 });
});

test('page display size prefers the rotation-aware viewport', () => {
  const proxy = { rotate: 90, getViewport: ({ scale }) => ({ width: 792 * scale, height: 612 * scale }) };
  assert.deepEqual(pageDisplaySize({ width: 612, height: 792 }, proxy), { width: 792, height: 612 });
  // Without a usable viewport, fall back to the report size, swapped for /Rotate 90.
  assert.deepEqual(pageDisplaySize({ width: 612, height: 792 }, { rotate: 90 }), { width: 792, height: 612 });
  assert.deepEqual(pageDisplaySize({ width: 612, height: 792 }, { rotate: 270, getViewport() { throw new Error('x'); } }),
    { width: 792, height: 612 });
  assert.deepEqual(pageDisplaySize(undefined, null), { width: 612, height: 792 });
});

test('fit scale uses the rotated width', () => {
  const pages = [rotatedSize(612, 792, 90)];
  assert.equal(fitScale(840, pages), 1);
});

test('marks skip findings without a usable rect instead of drawing them at 0,0', () => {
  const findings = [
    { check: 'hidden', severity: 'leak', page: 1, rect: null, title: 'Text outside the visible page on page 1' },
    { check: 'metadata', severity: 'warn', page: null, rect: null, title: 'Author is set' },
    { check: 'hidden', severity: 'leak', page: 1, rect: [0, NaN, 10, 10], title: 'broken' },
    { check: 'hidden', severity: 'leak', page: 1, rect: [0, 0, 10], title: 'short' },
    { check: 'hidden', severity: 'leak', page: 1, rect: [72, 600, 300, 620], title: 'Text clipped out of view on page 1' },
    { check: 'under-box', severity: 'leak', page: 2, rect: [72, 600, 300, 620], title: 'other page' },
  ];
  assert.deepEqual(markOrder(findings, 1), [4]);
  assert.deepEqual(markOrder(findings, 2), [5]);
  assert.deepEqual(markOrder(findings, 3), []);
  assert.deepEqual(markOrder(undefined, 1), []);
});

test('a leak box stays on top of a warning on the same rect', () => {
  // A comment under a box (leak, drawn with the cover box rect) and that
  // box's width (warning, same rect, comes later in the engine order).
  const box = [100, 500, 220, 514];
  const findings = [
    { check: 'under-box', severity: 'leak', page: 1, rect: box, title: 'Comment text under a box on page 1', recovered: 'secret' },
    { check: 'widths', severity: 'warn', page: 1, rect: box, title: 'Box on page 1 fits about 20 characters' },
  ];
  const order = markOrder(findings, 1);
  assert.deepEqual(order, [1, 0], 'the warning is drawn first, the leak on top');
});

test('a page-sized image warning sits under the smaller boxes on the page', () => {
  const findings = [
    { check: 'under-box', severity: 'leak', page: 1, rect: [100, 500, 220, 514], title: 'Text under a black box on page 1' },
    { check: 'under-box', severity: 'warn', page: 1, rect: [0, 0, 612, 792], title: 'Text under a page-sized image on page 1' },
    { check: 'under-box', severity: 'warn', page: 1, rect: [300, 300, 340, 312], title: 'Text under a soft-masked box on page 1' },
    { check: 'unapplied', severity: 'warn', page: 1, rect: [50, 50, 90, 60], title: 'Redaction mark over no text on page 1' },
  ];
  const order = markOrder(findings, 1);
  assert.equal(order[0], 1, 'the page-sized warning is at the bottom');
  assert.equal(order[order.length - 1], 0, 'the leak is on top');
  assert.deepEqual(order.slice(1, 3).sort(), [2, 3]);
});
