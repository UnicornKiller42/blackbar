// Hidden text: white, tiny, off-page, invisible and switched-off layers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
import { ocrScan } from '../scripts/make-samples.mjs';

test('hidden.pdf: every kind of hidden text is found', async () => {
  const r = await run(sample('hidden.pdf'));
  assert.equal(statuses(r).hidden, 'leak');
  const byTitle = Object.fromEntries(of(r, 'hidden').map((f) => [f.title, f.recovered]));
  assert.deepEqual(byTitle, {
    'White text on page 1': 'Internal: budget cut to 40k, staff not told.',
    'Text too small to read on page 1': 'Contact the auditor on 0170 555 0199.',
    'Text outside the visible page on page 1': 'Above the crop box: case 88-QX.\nRight of the page: file 2291.',
    'Text in a hidden layer on page 1': 'Draft layer: settlement was 120k.',
    'Invisible text on page 1': 'Invisible: second witness Lane.',
  });
  for (const f of of(r, 'hidden')) assert.equal(f.severity, 'leak');
});

test('hidden.pdf: the page size is the crop box', async () => {
  const r = await run(sample('hidden.pdf'));
  assert.deepEqual(r.pages[0], { n: 1, width: 612, height: 700 });
});

test('invisible OCR text over a scan is a warning, not a leak', async () => {
  const r = await run(ocrScan());
  assert.equal(statuses(r).hidden, 'warn');
  const [f] = of(r, 'hidden');
  assert.equal(f.severity, 'warn');
  assert.match(f.title, /OCR/);
  assert.equal(f.recovered, 'Scanned letter from the planning office.');
});

test('ordinary visible text passes', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(statuses(r).hidden, 'pass');
});
