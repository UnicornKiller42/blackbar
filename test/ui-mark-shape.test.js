// Leak and warning outlines on the page, and the current finding in the
// list, differed only in colour (red against orange), which readers who
// can't tell the two apart miss, and which forced-colors mode paints the
// same. Warnings are now dashed, leaks stay solid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Top-level rules only: media blocks are cut out.
let css = readFileSync(join(root, 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
css = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '');

/** The value the last top-level rule naming exactly this selector gives a property. */
function last(selector, name) {
  let found;
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(',').map((s) => s.trim()).includes(selector)) continue;
    for (const d of m[2].split(';')) {
      const [k, ...v] = d.split(':');
      if (k.trim() === name) found = v.join(':').trim();
    }
  }
  return found;
}

/** Outline style as the cascade gives it to an element matching all these rules in order. */
function outlineStyle(selectors) {
  let style;
  for (const s of selectors) {
    const short = last(s, 'outline');
    if (short) style = short.split(/\s+/).find((w) => /^(solid|dashed|dotted|double|none)$/.test(w)) || style;
    style = last(s, 'outline-style') || style;
  }
  return style;
}

test('a leak outline is solid', () => {
  assert.equal(outlineStyle(['.mark']), 'solid');
  assert.equal(outlineStyle(['.mark', '.mark:focus-visible', '.mark.is-current']), 'solid');
});

test('a warning outline is dashed, focused or current too', () => {
  assert.equal(outlineStyle(['.mark', '.mark[data-severity="warn"]']), 'dashed');
  assert.equal(outlineStyle(['.mark', '.mark[data-severity="warn"]', '.mark:focus-visible', '.mark.is-current', '.mark[data-severity="warn"].is-current']), 'dashed');
});

test('the current warning in the list has a dashed edge, a leak a solid one', () => {
  const base = last('.finding.is-current', 'border-left');
  assert.match(base, /\bsolid\b/);
  assert.equal(last('.finding.is-current[data-severity="warn"]', 'border-left-style'), 'dashed');
  assert.equal(last('.finding.is-current[data-severity="leak"]', 'border-left-style') ?? 'solid', 'solid');
});

test('a warning page chip in the list has a dashed border, a leak chip a solid one', () => {
  // One check can hold both leaks and warnings, and the chip's colour was all
  // that told them apart on screen.
  assert.match(last('.page-chip', 'border'), /\bsolid\b/);
  assert.equal(last('.finding[data-severity="warn"] .page-chip', 'border-style'), 'dashed');
  assert.equal(last('.finding[data-severity="leak"] .page-chip', 'border-style') ?? 'solid', 'solid');
});
