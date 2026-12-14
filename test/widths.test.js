// Box widths: how many characters a proper redaction box fits. Never words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('good.pdf: each box gets an approximate character count', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(statuses(r).widths, 'warn');
  const f = of(r, 'widths');
  assert.deepEqual(f.map((x) => x.title), ['Box on page 1 fits about 11 characters', 'Box on page 1 fits about 13 characters']);
  // The removed strings were 13 and 14 characters: close, not exact.
  assert.deepEqual(f.map((x) => x.chars), [11, 13]);
  for (const x of f) {
    assert.equal(x.severity, 'warn');
    assert.equal(x.recovered, undefined, 'the width check never guesses words');
  }
});

test('boxes that cover live text are not width findings', async () => {
  const r = await run(sample('box-over-text.pdf'));
  assert.equal(statuses(r).widths, 'na');
});

test('files without boxes are not applicable', async () => {
  const r = await run(sample('hidden.pdf'));
  assert.equal(statuses(r).widths, 'na');
});

test('the width check never produces a leak', async () => {
  const r = await run(sample('case-file.pdf'));
  assert.equal(statuses(r).widths, 'warn');
  assert.ok(of(r, 'widths').every((f) => f.severity === 'warn' && f.chars > 0));
});
