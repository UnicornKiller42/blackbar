// Every sample opens, matches the generator, and gets exactly the expected statuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r, id) => r.findings.filter((f) => f.check === id);
import * as S from '../scripts/make-samples.mjs';

const P = 'pass', L = 'leak', W = 'warn', N = 'na';
const ORDER = ['under-box', 'unapplied', 'revisions', 'hidden', 'outside', 'metadata', 'attachments', 'widths'];
const EXPECTED = {
  'good.pdf':          [P, P, P, P, P, P, P, W],
  'box-over-text.pdf': [L, P, P, P, P, P, P, N],
  'unapplied.pdf':     [P, L, P, P, P, P, P, N],
  'old-revision.pdf':  [P, P, L, P, P, P, P, W],
  'hidden.pdf':        [P, P, P, L, P, P, P, N],
  'metadata.pdf':      [P, P, P, P, P, W, P, W],
  'attachment.pdf':    [P, P, P, P, P, P, W, W],
  'case-file.pdf':     [L, L, L, L, P, W, W, W],
  'image-over-text.pdf': [L, P, P, P, P, P, P, N],
  'scanned.pdf':       [L, P, P, P, P, P, P, N],
  'outside-text.pdf':  [P, P, P, P, W, P, P, W],
};

for (const [name, want] of Object.entries(EXPECTED)) {
  test(`${name}: statuses`, async () => {
    const bytes = sample(name);
    assert.deepEqual(bytes, S.SAMPLES[name](), `${name} is stale: run npm run samples`);
    const r = await run(bytes);
    assert.deepEqual(r.checks.map((c) => c.id), ORDER);
    assert.deepEqual(r.checks.map((c) => c.status), want);
    for (const c of r.checks) assert.equal(c.count, of(r, c.id).length);
    assert.equal(r.pageCount, r.pages.length);
    assert.equal(r.stats.bytes, bytes.length);
    for (const f of r.findings) {
      assert.ok(['leak', 'warn'].includes(f.severity));
      assert.ok(f.title && f.detail && f.fix, `${f.title} needs title, detail and fix`);
      assert.ok(!/\bsafe\b/i.test(f.title + f.detail + f.fix), 'copy never says safe');
      if (f.rect) assert.equal(f.rect.length, 4);
    }
  });
}

test('good.pdf has no leaks, only box-width notes', async () => {
  const r = await run(sample('good.pdf'));
  assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 0);
  assert.deepEqual(r.pages, [{ n: 1, width: 612, height: 792 }]);
  assert.equal(r.stats.revisions, 1);
});

test('case-file.pdf has three pages and leaks on each', async () => {
  const r = await run(sample('case-file.pdf'));
  assert.equal(r.pageCount, 3);
  const pages = new Set(r.findings.filter((f) => f.severity === 'leak').map((f) => f.page));
  assert.deepEqual([...pages].sort(), [1, 2, 3]);
});

test('image-over-text.pdf reports each pasted black image as a box', async () => {
  const r = await run(sample('image-over-text.pdf'));
  const f = of(r, 'under-box');
  assert.equal(f.length, 2);
  for (const x of f) {
    assert.equal(x.severity, 'leak');
    assert.equal(x.title, 'Text under a black box on page 1');
    assert.match(x.detail, /image pasted over the text/);
  }
  assert.deepEqual(f.map((x) => x.recovered), ['Morgan Teller', '4417 2209 1183']);
});

test('scanned.pdf: one bar hides a name the text layer still holds, the other only OCR noise', async () => {
  const r = await run(sample('scanned.pdf'));
  assert.equal(r.pageCount, 1);
  const f = of(r, 'under-box');
  assert.equal(f.length, 2);
  const leak = f.find((x) => x.severity === 'leak');
  assert.equal(leak.title, 'Words under a black bar in a scanned page on page 1');
  assert.equal(leak.recovered, S.SCAN_NAME);
  assert.equal(S.SCAN_NAME, 'Jane Doe');
  const warn = f.find((x) => x.severity === 'warn');
  assert.equal(warn.title, 'Scanned page: nothing readable under 1 black bar on page 1');
  assert.equal(warn.recovered, '..1=1=');
  assert.equal(warn.rects.length, 1);
  // Neither outline is the page-sized scan itself.
  for (const x of f) assert.ok((x.rect[2] - x.rect[0]) * (x.rect[3] - x.rect[1]) < 0.05 * 612 * 792, x.title);
  // The page's other OCR text is not reported.
  assert.doesNotMatch(r.findings.map((x) => x.recovered || '').join('\n'), /hearing|court/);
});

test('outside-text.pdf: the page redaction holds, but the name is still in a bookmark and a comment', async () => {
  const r = await run(sample('outside-text.pdf'));
  assert.equal(S.OUTSIDE_NAME, 'Tamsin Hale');
  // Nothing of the name is left on the page.
  assert.equal(of(r, 'under-box').length, 0);
  assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 0);
  const f = of(r, 'outside');
  assert.deepEqual(f.map((x) => [x.severity, x.page, x.title]), [
    ['warn', 1, 'Bookmark title on page 1 with words not printed on any page'],
    ['warn', 1, 'Comment on page 1 with words not printed on any page'],
  ]);
  assert.deepEqual(f.map((x) => x.recovered), ['Statement of Tamsin Hale', 'Check the dates with Tamsin Hale before release.']);
});

test('the input bytes are not detached or changed', async () => {
  const bytes = sample('good.pdf');
  const copy = bytes.slice();
  await run(bytes);
  assert.equal(bytes.byteLength, copy.byteLength);
  assert.deepEqual(bytes, copy);
});

test('progress is reported up to the total', async () => {
  const calls = [];
  await audit(sample('case-file.pdf'), { pdfjs, onProgress: (d, t) => calls.push([d, t]) });
  assert.ok(calls.length >= 3);
  const [d, t] = calls.at(-1);
  assert.equal(d, t);
});

test('password-protected files throw a plain error', async () => {
  await assert.rejects(run(S.encrypted()), /password-protected/);
});

test('non-PDF bytes throw a plain error', async () => {
  await assert.rejects(run(new TextEncoder().encode('just some text')), /not a PDF/);
});

test('a 20-page file is checked in about a second', async () => {
  const bytes = S.longReport(20);
  await run(S.good()); // warm up pdf.js
  const r = await run(bytes);
  assert.equal(r.pageCount, 20);
  assert.ok(r.stats.ms < 1500, `took ${r.stats.ms} ms`);
});
