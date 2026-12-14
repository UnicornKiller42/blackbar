// Attachments: embedded files travel with the PDF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);

test('attachment.pdf: the embedded file is a warning with its name', async () => {
  const r = await run(sample('attachment.pdf'));
  assert.equal(statuses(r).attachments, 'warn');
  const f = of(r, 'attachments');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].title, 'Attached file: unredacted-notes.txt');
  assert.equal(f[0].recovered, 'unredacted-notes.txt');
});

test('files without attachments pass', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(statuses(r).attachments, 'pass');
});
