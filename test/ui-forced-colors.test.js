// In forced-colors mode (Windows High Contrast and the like) the browser
// paints every background in the system Canvas colour, so the knob and the
// filled track of the "Show recovered text" switch, which are drawn only as
// backgrounds, vanish and the switch looks the same on and off. A
// forced-colors block draws them in system colours instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(join(root, 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function forcedBlock() {
  const start = css.search(/@media\s*\(\s*forced-colors\s*:\s*active\s*\)\s*\{/);
  assert.ok(start >= 0, 'style.css has no @media (forced-colors: active) block');
  let i = css.indexOf('{', start) + 1;
  let depth = 1;
  const from = i;
  for (; depth && i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
  }
  return css.slice(from, i - 1);
}

function decls(block, selector) {
  let out = '';
  for (const m of block.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1].split(',').map((s) => s.trim()).includes(selector)) out += `${m[2]};`;
  }
  return out;
}
const prop = (d, name) => new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`).exec(d)?.[1].trim();

test('the switch knob is drawn in a system colour in forced-colors mode', () => {
  const block = forcedBlock();
  const off = decls(block, '.toggle-track::after');
  const on = decls(block, '.toggle input:checked + .toggle-track::after');
  assert.equal(prop(off, 'background'), 'CanvasText', 'knob is visible when off');
  assert.equal(prop(on, 'background'), 'HighlightText', 'knob is visible on the filled track');
  assert.equal(prop(decls(block, '.toggle-track'), 'forced-color-adjust'), 'none');
  assert.equal(prop(off, 'forced-color-adjust'), 'none');
});

test('the switch track fills in a system colour when it is on', () => {
  const block = forcedBlock();
  const off = decls(block, '.toggle-track');
  const on = decls(block, '.toggle input:checked + .toggle-track');
  assert.equal(prop(off, 'background'), 'Canvas');
  assert.equal(prop(off, 'border-color'), 'CanvasText');
  assert.equal(prop(on, 'background'), 'Highlight');
  assert.equal(prop(on, 'border-color'), 'Highlight');
});
