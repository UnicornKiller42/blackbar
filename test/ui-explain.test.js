// The plain sentences a first-time user sees at the top of a result, the
// label on recovered text, and the "Scanned page" sample chip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import * as app from '../src/app.js';
import { markRects } from '../src/viewer.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const sample = (name) => new Uint8Array(readFileSync(new URL(`../examples/${name}`, import.meta.url)));

test('each verdict comes with its plain sentence', () => {
  const leak = app.verdictFor({ findings: [{ check: 'under-box', severity: 'leak', page: 1, title: 'Text under a black box on page 1' }] });
  assert.equal(leak.sub, 'Hidden text can still be copied out of this file; click a finding below to see where it is on the page and what it says, then fix the source file and check again.');
  const warn = app.verdictFor({ findings: [{ check: 'widths', severity: 'warn', page: 1, title: 'Box fits about 12 characters' }] });
  assert.equal(warn.sub, "No leak was found, but blackbar can't judge some spots on its own; open each warning below to see what it found and why, and decide for yourself before you publish.");
  const pass = app.verdictFor({ findings: [] });
  assert.equal(pass.sub, "No hidden text could be copied out from under boxes or lines, earlier versions, hidden text, text outside the page, metadata or attachments; in scanned images they only look for black or grey bars and white-out, and can't judge what the visible words give away.");
  // The scan checks also find flat grey bars and white-out under a text layer.
  const v = Number(read('sw.js').match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 194, 'cache version bumped for the clean verdict sentence');
});

test('a scan gets sentences that explain its text layer the first time', () => {
  const leak = app.verdictFor({ findings: [{ check: 'under-box', severity: 'leak', page: 1, title: 'Words under a black bar in a scanned page on page 1' }] });
  assert.equal(leak.sub, app.VERDICT_TEXT.leakScan);
  assert.match(leak.sub, /^The scan's text layer \(the searchable text a scanner adds\)/);
  const warn = app.verdictFor({ findings: [{ check: 'under-box', severity: 'warn', page: 1, title: 'Scanned page: nothing readable under 2 black bars on page 1' }] });
  assert.equal(warn.sub, app.VERDICT_TEXT.warnScan);
  assert.match(warn.sub, /^No leak was found: the scan's text layer \(the searchable text a scanner adds\)/);
  // A scan warning next to other warnings falls back to the general sentence.
  const mixed = app.verdictFor({ findings: [
    { check: 'under-box', severity: 'warn', page: 1, title: 'Scanned page: nothing readable under 1 black bar on page 1' },
    { check: 'metadata', severity: 'warn', page: null, title: 'Author is filled in' },
  ] });
  assert.equal(mixed.sub, app.VERDICT_TEXT.warn);
});

test('leak sentences mention extra warnings at the end', () => {
  const one = app.verdictFor({ findings: [
    { check: 'hidden', severity: 'leak', page: 1, title: 'White text on page 1' },
    { check: 'widths', severity: 'warn', page: 1, title: 'w' },
  ] });
  assert.equal(one.sub, `${app.VERDICT_TEXT.leak} There is also 1 warning to look at.`);
});

test('the sentences are short, plain and never say safe', () => {
  for (const [key, s] of Object.entries(app.VERDICT_TEXT)) {
    assert.ok(!/\bsafe/i.test(s), `${key} says safe`);
    assert.ok(!/\bOCR\b/.test(s), `${key} uses the word OCR`);
    assert.equal((s.match(/[.!?](\s|$)/g) || []).length, 1, `${key} should be one sentence`);
    assert.ok(s.split(/\s+/).length <= 45, `${key} is too long`);
  }
});

test('recovered text is labelled with where it was found', () => {
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Text under a black box on page 1' }), 'Text found under the box:');
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Words under a black bar in a scanned page on page 1' }), 'Text found under the bar:');
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Scanned page: nothing readable under 2 black bars on page 1', rects: [[0, 0, 1, 1], [2, 2, 3, 3]] }), 'Text found under the bars:');
  assert.equal(app.recoveredLabel({ check: 'unapplied', title: 'x' }), 'Text found under the redaction mark:');
  assert.equal(app.recoveredLabel({ check: 'unapplied', title: 'Black square annotation over text on page 1' }), 'Text found under the annotation:');
  assert.equal(app.recoveredLabel({ check: 'unapplied', title: 'Black form field over text on page 1' }), 'Text found under the form field:');
  assert.equal(app.recoveredLabel({ check: 'unapplied', title: 'Dark grey form field over text on page 1' }), 'Text found under the form field:');
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Text under a black block of lines on page 1', rects: [[0, 0, 1, 1]] }), 'Text found under the lines:');
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Text under a black line on page 1', rects: [[0, 0, 1, 1]] }), 'Text found under the line:');
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Text under a filled line on page 1' }), 'Text found under the line:');
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Text under a white line on page 1' }), 'Text found under the line:');
  assert.equal(app.recoveredLabel({ check: 'revisions', title: 'x' }), 'Text found in the earlier version:');
  assert.equal(app.recoveredLabel({ check: 'hidden', title: 'x' }), 'Text found in the file:');
  assert.equal(app.recoveredLabel({ check: 'hidden', title: 'Hidden text in a form field on page 1' }), 'Text found in the form field:');
  assert.equal(app.recoveredLabel({ check: 'under-box', title: 'Form field text under a black box on page 1' }), 'Text found under the box:');
});

test('the Hidden text check names layers, pictures and form fields in its one-line summary', () => {
  const js = read('src/app.js');
  const about = js.match(/hidden: \{ name: 'Hidden text', about: '([^']+)' \}/)[1];
  assert.match(about, /hidden-layer/);
  assert.match(about, /pictures/);
  assert.match(about, /form field/);
  assert.ok(!/\bsafe/i.test(about));
});

test('the Attachments check names pinned and unlisted files in its one-line summary', () => {
  const js = read('src/app.js');
  const about = js.match(/attachments: \{ name: 'Attachments', about: '([^']+)' \}/)[1];
  assert.match(about, /pinned to a page/);
  assert.match(about, /attachment list leaves out/);
  assert.ok(!/\bsafe/i.test(about));
});

test('the Metadata check names XMP, not comments, in its one-line summary', () => {
  const js = read('src/app.js');
  const about = js.match(/metadata: \{ name: 'Metadata', about: '([^']+)' \}/)[1];
  assert.match(about, /XMP/);
  assert.match(about, /keywords/);
  assert.ok(!/comments/i.test(about), 'comments are reported under Text outside the page');
  assert.ok(!/\bsafe/i.test(about));
});

test('findings link to their outlines on the page, by click and by keyboard focus', () => {
  const js = read('src/app.js');
  assert.match(js, /head\.addEventListener\('click', \(\) => showOnPage\(index\)\)/);
  assert.match(js, /head\.addEventListener\('focus'/);
  assert.match(js, /recoveredLabel\(f\)/);
  // Every outline of a finding is pulsed, not just the first.
  assert.match(read('src/viewer.js'), /for \(const mark of marks\) this\.pulse\(mark\)/);
  assert.match(read('style.css'), /\.finding\.is-current/);
});

test('the Scanned page sample chip opens examples/scanned.pdf', () => {
  const html = read('index.html');
  assert.match(html, /<button type="button" class="chip" data-sample="examples\/scanned\.pdf">Scanned page<\/button>/);
  const v = Number(read('sw.js').match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 21, 'cache version bumped for the new sample');
});

test('the scanned sample gives a leak verdict with the scan sentence and labelled outlines', async () => {
  const r = await audit(sample('scanned.pdf'), { pdfjs });
  const v = app.verdictFor(r);
  assert.equal(v.tone, 'leak');
  assert.equal(v.line, '1 leak on 1 page');
  assert.equal(v.sub, `${app.VERDICT_TEXT.leakScan} There is also 1 warning to look at.`);
  const leak = r.findings.find((f) => f.severity === 'leak');
  assert.equal(app.recoveredLabel(leak), 'Text found under the bar:');
  assert.equal(markRects(leak).length, 1);
  const warn = r.findings.find((f) => f.severity === 'warn');
  assert.equal(app.recoveredLabel(warn), 'Text found under the bar:');
});
