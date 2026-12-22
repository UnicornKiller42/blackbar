// Text contrast of the muted labels against the surface they sit on,
// computed from the hex values in style.css (WCAG AA: 4.5:1 for text,
// 3:1 for meaningful glyphs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(join(root, 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const vars = {};
for (const m of css.match(/:root\s*\{([^}]*)\}/)[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
const resolve = (v) => {
  const m = /^var\((--[\w-]+)\)$/.exec(v.trim());
  return m ? resolve(vars[m[1]]) : v.trim();
};

// The colour the last rule naming exactly this selector gives it.
function colorOf(selector) {
  let found;
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1].split(',').map((s) => s.trim());
    if (!selectors.includes(selector)) continue;
    const c = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(m[2]);
    if (c) found = c[1];
  }
  assert.ok(found, `no color rule for ${selector}`);
  return resolve(found);
}

function luminance(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i, `not a 6-digit hex colour: ${hex}`);
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

const CASES = [
  // [selector, surface variable, minimum]
  ['.label', '--paper', 4.5], // "Samples" on the empty screen
  ['.label', '--panel', 4.5], // "Files", "Checks" in the side panel
  ['.files-count', '--panel', 4.5],
  ['.file-row[data-tone="busy"] .file-sum', '--paper', 4.5], // "Checking…" on the selected row
  ['.status-local', '--panel', 4.5], // "Processed on this device"
  ['.page-num', '--desk', 4.5], // page numbers under each page
  ['.check[data-status="na"] .glyph', '--paper', 3],
];

for (const [selector, surface, min] of CASES) {
  test(`${selector} on ${surface} meets ${min}:1`, () => {
    const fg = colorOf(selector);
    const bg = resolve(vars[surface]);
    const r = ratio(fg, bg);
    assert.ok(r >= min, `${selector} ${fg} on ${bg} is ${r.toFixed(2)}:1, below ${min}:1`);
  });
}

test('focus outline is only removed where :focus-visible draws one', () => {
  assert.match(css, /:focus\s*\{\s*outline:\s*none;\s*\}\s*:focus-visible\s*\{[^}]*outline:\s*2px solid/);
});
