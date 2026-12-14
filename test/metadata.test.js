// Metadata: document properties and XMP that name people.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('metadata.pdf: Info and XMP author fields are warnings', async () => {
  const r = await run(sample('metadata.pdf'));
  assert.equal(statuses(r).metadata, 'warn');
  const f = of(r, 'metadata');
  assert.equal(f.length, 2);
  assert.equal(f[0].title, 'Document properties name Author, Title');
  assert.equal(f[0].recovered, 'Author: Ada Fenwick\nTitle: Draft memo for A. Fenwick');
  assert.equal(f[1].recovered, 'XMP creator: Ada Fenwick');
  for (const x of f) {
    assert.equal(x.severity, 'warn');
    assert.equal(x.page, null);
    assert.equal(x.rect, null);
  }
});

test('an app name in Creator or Producer is not reported', async () => {
  const r = await run(sample('metadata.pdf'));
  assert.ok(!of(r, 'metadata').some((f) => /Writer|blackbar sample writer/.test(f.recovered)));
});

test('a file with only a Producer passes', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(statuses(r).metadata, 'pass');
});
