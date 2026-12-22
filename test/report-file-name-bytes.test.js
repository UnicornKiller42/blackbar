// The report name was cut at 80 characters, so 80 Chinese letters took 240
// bytes and the whole name 259, over the 255-byte file-name limit of ext4
// and APFS. The cut also fell between code points, so a Devanagari letter
// at the cut lost its vowel sign (कि came out as a bare क).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportFileName } from '../src/app.js';

const bytes = (s) => new TextEncoder().encode(s).length;

test('report file name stays under 200 UTF-8 bytes', () => {
  const name = reportFileName(`${'東'.repeat(90)}.pdf`);
  assert.ok(bytes(name) <= 200, `${bytes(name)} bytes`);
  assert.equal(name, `blackbar-report-${'東'.repeat(60)}.md`);
  const wide = reportFileName(`${'𠀀'.repeat(80)}.pdf`);
  assert.ok(bytes(wide) <= 200, `${bytes(wide)} bytes`);
  assert.equal(wide, `blackbar-report-${'𠀀'.repeat(45)}.md`);
});

test('report file name is cut between whole letters', () => {
  assert.equal(reportFileName(`${'a'.repeat(79)}कि.pdf`), `blackbar-report-${'a'.repeat(79)}कि.md`);
  assert.equal(reportFileName(`${'a'.repeat(80)}कि.pdf`), `blackbar-report-${'a'.repeat(80)}.md`);
  // The byte cap never splits a letter from its vowel sign either.
  const name = reportFileName(`${'कि'.repeat(40)}.pdf`);
  assert.ok(bytes(name) <= 200, `${bytes(name)} bytes`);
  assert.equal(name, `blackbar-report-${'कि'.repeat(30)}.md`);
});
