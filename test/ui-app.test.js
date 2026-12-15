// Verdict and status wording from src/app.js, run without a browser.
// Skips until the engine (src/audit.js) exists, since app.js imports it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const hasEngine = existsSync(fileURLToPath(new URL('../src/audit.js', import.meta.url)));
const app = hasEngine ? await import('../src/app.js') : null;
const opts = { skip: hasEngine ? false : 'src/audit.js not written yet' };

test('leak verdict counts leaks and distinct pages', opts, () => {
  const v = app.verdictFor({ findings: [
    { check: 'under-box', severity: 'leak', page: 2 },
    { check: 'under-box', severity: 'leak', page: 2 },
    { check: 'hidden', severity: 'leak', page: 5 },
  ] });
  assert.equal(v.tone, 'leak');
  assert.equal(v.line, '3 leaks on 2 pages');
});

test('leaks without a page are described as in the file data', opts, () => {
  assert.equal(app.verdictFor({ findings: [{ check: 'metadata', severity: 'leak', page: null }] }).line,
    '1 leak in the file data');
});

test('warnings only and clean verdicts never say safe', opts, () => {
  const w = app.verdictFor({ findings: [{ check: 'widths', severity: 'warn', page: 1 }] });
  assert.equal(w.tone, 'warn');
  assert.equal(w.line, 'No leaks, 1 warning to review');
  const c = app.verdictFor({ findings: [] });
  assert.equal(c.tone, 'pass');
  assert.equal(c.line, 'No leaks found by these checks');
  assert.match(c.sub, /scanned images/);
  for (const v of [w, c]) assert.ok(!/\bsafe\b/i.test(v.line + v.sub));
});

test('checks always come out as all eight, in contract order', opts, () => {
  const out = app.orderedChecks({ checks: [
    { id: 'widths', name: 'Box widths', status: 'warn', count: 2 },
    { id: 'under-box', name: 'Text under boxes', status: 'leak', count: 1 },
  ] });
  assert.deepEqual(out.map((c) => c.id), app.CHECK_ORDER);
  assert.equal(out[0].status, 'leak');
  assert.equal(out[7].count, 2);
  assert.equal(out[3].status, 'na');
});

test('status line and plain errors', opts, () => {
  assert.equal(app.statusLine({ pageCount: 14 }, 812), 'Checked 14 pages in 0.8 s');
  assert.equal(app.statusLine({ pageCount: 1 }, 40), 'Checked 1 page in under 0.1 s');
  assert.equal(app.plainError(new Error('This PDF is password-protected.')), 'This PDF is password-protected.');
  assert.match(app.plainError(new TypeError("Cannot read properties of undefined (reading 'x')")), /couldn't be checked/);
  assert.ok(app.looksLikePdf(new TextEncoder().encode('%PDF-1.7\n')));
  assert.ok(!app.looksLikePdf(new Uint8Array([0x50, 0x4b, 3, 4])));
});

test('warnings from the newer checks never count as leaks, and keep their check status', opts, () => {
  const report = {
    checks: [
      { id: 'under-box', name: 'Text under boxes', status: 'warn', count: 2 },
      { id: 'unapplied', name: 'Unapplied redactions', status: 'warn', count: 1 },
    ],
    findings: [
      { check: 'under-box', severity: 'warn', page: 1, rect: [0, 0, 612, 792], title: 'Text under a page-sized image on page 1', recovered: 'x' },
      { check: 'under-box', severity: 'warn', page: 1, rect: [1, 1, 9, 9], title: 'Text under an image on page 1', recovered: 'y' },
      { check: 'unapplied', severity: 'warn', page: 1, rect: [1, 1, 9, 9], title: 'Redaction mark over no text on page 1' },
    ],
  };
  const v = app.verdictFor(report);
  assert.equal(v.tone, 'warn');
  assert.equal(v.line, 'No leaks, 3 warnings to review');
  const checks = app.orderedChecks(report);
  assert.equal(checks.find((c) => c.id === 'under-box').status, 'warn');
  assert.equal(checks.find((c) => c.id === 'unapplied').status, 'warn');
});
