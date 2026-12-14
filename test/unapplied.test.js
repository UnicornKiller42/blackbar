// Unapplied redactions: Redact marks and black annotations over live text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('unapplied.pdf: Redact and black Square annotations are leaks', async () => {
  const r = await run(sample('unapplied.pdf'));
  assert.equal(statuses(r).unapplied, 'leak');
  const f = of(r, 'unapplied');
  assert.equal(f.length, 2);
  assert.match(f[0].title, /^Redaction marked but not applied on page 1$/);
  assert.equal(f[0].recovered, 'Morgan Teller');
  assert.match(f[1].title, /^Black square annotation over text on page 1$/);
  assert.equal(f[1].recovered, '4417 2209 1183');
  for (const x of f) assert.equal(x.severity, 'leak');
});

test('annotations are not counted as boxes in the content', async () => {
  const r = await run(sample('unapplied.pdf'));
  assert.equal(statuses(r)['under-box'], 'pass');
  assert.equal(statuses(r).widths, 'na');
});

test('files without annotations pass', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(statuses(r).unapplied, 'pass');
});

test('case-file.pdf: the Redact mark on page 2 is found', async () => {
  const r = await run(sample('case-file.pdf'));
  const f = of(r, 'unapplied');
  assert.equal(f.length, 1);
  assert.equal(f[0].page, 2);
  assert.equal(f[0].recovered, 'Juno Pell');
});
