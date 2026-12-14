// Pure geometry helpers of the page viewer, run without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toViewportRect, pixelRatioFor, fitScale } from '../src/viewer.js';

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
