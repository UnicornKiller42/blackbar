// The downloaded report is named after the PDF. Only ASCII letters were kept,
// so a name in Cyrillic, Greek, Chinese or Japanese came out as
// blackbar-report-file.md for every file, and a long name cut at 80
// characters could end in a dash or dot (blackbar-report-...-.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportFileName } from '../src/app.js';

test('report file name keeps letters of any script', () => {
  assert.equal(reportFileName('Протокол допроса.pdf'), 'blackbar-report-Протокол-допроса.md');
  assert.equal(reportFileName('Αναφορά 2024.pdf'), 'blackbar-report-Αναφορά-2024.md');
  assert.equal(reportFileName('東京 報告書.pdf'), 'blackbar-report-東京-報告書.md');
  // Kana with voicing marks, Hangul and Cyrillic й and ё come back composed.
  assert.equal(reportFileName('Отчёт Сергей.pdf'), 'blackbar-report-Отчёт-Сергей.md');
  assert.equal(reportFileName('ガイド.pdf'), 'blackbar-report-ガイド.md');
  assert.equal(reportFileName('보고서.pdf'), 'blackbar-report-보고서.md');
  // Accents on Latin letters are still folded, and other characters still become dashes.
  assert.equal(reportFileName('Résumé.PDF'), 'blackbar-report-Resume.md');
  assert.equal(reportFileName('../../etc/passwd'), 'blackbar-report-etc-passwd.md');
  assert.equal(reportFileName('invoice‮fdp.pdf'), 'blackbar-report-invoice-fdp.md');
  assert.equal(reportFileName(''), 'blackbar-report-file.md');
});

test('report file name cut at 80 characters ends on a letter', () => {
  const name = `${'a'.repeat(79)} b.pdf`;
  assert.equal(reportFileName(name), `blackbar-report-${'a'.repeat(79)}.md`);
  const dotted = `${'a'.repeat(79)}.b.pdf`;
  assert.equal(reportFileName(dotted), `blackbar-report-${'a'.repeat(79)}.md`);
  // The cut counts characters, so it never splits one in two.
  const wide = `${'a'.repeat(79)}𠀀𠀁.pdf`;
  assert.equal(reportFileName(wide), `blackbar-report-${'a'.repeat(79)}𠀀.md`);
});
