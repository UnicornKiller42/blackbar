// Earlier versions: incremental updates that still hold removed text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('old-revision.pdf: text from the first version is recovered', async () => {
  const r = await run(sample('old-revision.pdf'));
  assert.equal(statuses(r).revisions, 'leak');
  assert.equal(r.stats.revisions, 2);
  const f = of(r, 'revisions');
  assert.equal(f.length, 1);
  assert.equal(f[0].page, 1);
  assert.equal(f[0].recovered, 'Morgan Teller 4417 2209 1183');
  assert.match(f[0].title, /^Earlier version of page 1 still has removed text$/);
});

test('the current version of old-revision.pdf is itself clean of that text', async () => {
  const r = await run(sample('old-revision.pdf'));
  assert.equal(statuses(r)['under-box'], 'pass');
});

test('a single-revision file passes with one revision', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(statuses(r).revisions, 'pass');
  assert.equal(r.stats.revisions, 1);
});

test('case-file.pdf: the name removed from page 3 is in the earlier version', async () => {
  const r = await run(sample('case-file.pdf'));
  const f = of(r, 'revisions');
  assert.equal(r.stats.revisions, 2);
  assert.deepEqual(f.map((x) => [x.page, x.recovered]), [[3, 'Elm Okafor']]);
});
