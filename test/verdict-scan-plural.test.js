// A scanned page gives one leak per black bar with words under it, and one
// warning per page whose bars hold only stray characters. The sentence under
// the verdict spoke of "a black bar" and "the finding below", or "the warning
// below", however many there were, so a scan with three leaking bars said
// "3 leaks on 2 pages" over a sentence about one bar and one finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as app from '../src/app.js';

const leak = (page) => ({ check: 'under-box', severity: 'leak', page, title: `Words under a black bar in a scanned page on page ${page}` });
const noise = (page) => ({ check: 'under-box', severity: 'warn', page, title: `Scanned page: nothing readable under 1 black bar on page ${page}` });

test('one scan leak or warning keeps the singular sentence', () => {
  assert.equal(app.verdictFor({ findings: [leak(1)] }).sub, app.VERDICT_TEXT.leakScan);
  assert.equal(app.verdictFor({ findings: [noise(1)] }).sub, app.VERDICT_TEXT.warnScanBar);
  assert.match(app.VERDICT_TEXT.leakScan, /under a black bar\b.*\bthe finding below\b/);
  assert.match(app.VERDICT_TEXT.warnScanBar, /\bthe warning below\b/);
});

test('several scan leaks speak of bars and findings', () => {
  const v = app.verdictFor({ findings: [leak(1), leak(1), leak(2)] });
  assert.equal(v.line, '3 leaks on 2 pages');
  assert.equal(v.sub, app.VERDICT_TEXT.leakScanMany);
  assert.match(v.sub, /under black bars\b/);
  assert.match(v.sub, /\bclick a finding below\b/);
  assert.doesNotMatch(v.sub, /\ba black bar\b|\bthe finding below\b/);
  const w = app.verdictFor({ findings: [leak(1), leak(2), noise(3)] });
  assert.equal(w.sub, `${app.VERDICT_TEXT.leakScanMany} There is also 1 warning to look at.`);
});

test('several scan warnings speak of warnings', () => {
  const v = app.verdictFor({ findings: [noise(1), noise(2)] });
  assert.equal(v.line, 'No leaks, 2 warnings to review');
  assert.equal(v.sub, app.VERDICT_TEXT.warnScanMany);
  assert.match(v.sub, /\bthe warnings below\b/);
  assert.doesNotMatch(v.sub, /\bthe warning below\b/);
});

test('the plural sentences follow the rules of the others', () => {
  for (const key of ['leakScanMany', 'warnScanBar', 'warnScan', 'warnScanMany']) {
    const s = app.VERDICT_TEXT[key];
    assert.equal(typeof s, 'string', key);
    assert.ok(!/\bsafe/i.test(s), `${key} says safe`);
    assert.ok(!/\bOCR\b/.test(s), `${key} uses the word OCR`);
    assert.equal((s.match(/[.!?](\s|$)/g) || []).length, 1, `${key} should be one sentence`);
    assert.ok(s.split(/\s+/).length <= 45, `${key} is too long`);
  }
});

// One warning can stand for one bar or several, and its bars can be grey.
// The sentence said "under the black bars" for one warning about 1 bar, and
// for grey bars too.
const noiseBars = (page, n, kind) => ({ check: 'under-box', severity: 'warn', page, title: `Scanned page: nothing readable under ${n} ${kind}${n === 1 ? '' : 's'} on page ${page}` });

test('a scan warning about one bar speaks of one bar', () => {
  const v = app.verdictFor({ findings: [noiseBars(1, 1, 'black bar')] });
  assert.match(v.sub, /\bunder the bar\b/);
  assert.match(v.sub, /\bthe warning below\b/);
  assert.equal(app.verdictFor({ findings: [noiseBars(1, 2, 'black bar')] }).sub, app.VERDICT_TEXT.warnScan);
  assert.match(app.VERDICT_TEXT.warnScan, /\bunder the bars\b.*\bthe warning below\b/);
});

test('the scan warning sentences do not call grey bars black', () => {
  for (const findings of [[noiseBars(1, 1, 'grey bar')], [noiseBars(1, 2, 'grey bar')], [noiseBars(1, 1, 'grey bar'), noiseBars(2, 3, 'bar')]]) {
    assert.doesNotMatch(app.verdictFor({ findings }).sub, /\bblack\b/);
  }
});

// Black text printed on top of a bar in a scan is not the scan's text layer,
// so the scan sentence, which says the text layer holds words, doesn't fit it.
test('black text on a black bar gets the general leak sentence', () => {
  const onBar = (page) => ({ check: 'under-box', severity: 'leak', page, title: `Black text on a black bar in a scanned page on page ${page}` });
  assert.equal(app.verdictFor({ findings: [onBar(1)] }).sub, app.VERDICT_TEXT.leak);
  assert.equal(app.verdictFor({ findings: [onBar(1), leak(2)] }).sub, app.VERDICT_TEXT.leak);
});
