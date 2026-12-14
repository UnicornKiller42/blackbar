// Pure helpers behind the multi-file list and the Markdown report export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const hasEngine = existsSync(fileURLToPath(new URL('../src/audit.js', import.meta.url)));
const app = hasEngine ? await import('../src/app.js') : null;
const opts = { skip: hasEngine ? false : 'src/audit.js not written yet' };

const done = (name, index, findings, pageCount = 1) => ({
  id: index, index, name, state: 'done', report: { pageCount, findings },
});
const leak = (page = 1) => ({ check: 'under-box', severity: 'leak', page });
const warn = (page = 1) => ({ check: 'widths', severity: 'warn', page });

// ---------------------------------------------------------------- file list

test('file summaries: leaks, warnings, clean, error, pending', opts, () => {
  assert.deepEqual(
    (({ tone, glyph, text }) => ({ tone, glyph, text }))(app.fileSummary(done('a.pdf', 0, [leak(), leak(), leak(), warn()]))),
    { tone: 'leak', glyph: '✕', text: '3 leaks' });
  assert.equal(app.fileSummary(done('b.pdf', 1, [warn(), warn()])).text, '2 warnings');
  assert.equal(app.fileSummary(done('b.pdf', 1, [warn()])).text, '1 warning');
  const clean = app.fileSummary(done('c.pdf', 2, []));
  assert.equal(clean.text, 'No leaks found');
  assert.equal(clean.glyph, '✓');
  assert.equal(app.fileSummary({ state: 'error' }).tone, 'error');
  assert.equal(app.fileSummary({ state: 'checking' }).text, 'Checking…');
  assert.equal(app.fileSummary({ state: 'queued' }).text, 'Waiting');
});

test('files are ordered worst first, ties in the order given', opts, () => {
  const entries = [
    done('clean-1.pdf', 0, []),
    done('warn-1.pdf', 1, [warn()]),
    done('leak-1.pdf', 2, [leak()]),
    { id: 3, index: 3, name: 'broken.pdf', state: 'error', error: 'x' },
    done('leak-3.pdf', 4, [leak(), leak(), leak()]),
    done('warn-2.pdf', 5, [warn(), warn()]),
    { id: 6, index: 6, name: 'waiting.pdf', state: 'queued' },
    done('clean-2.pdf', 7, []),
    done('leak-1-warn.pdf', 8, [leak(), warn()]),
  ];
  assert.deepEqual(app.orderFiles(entries).map((e) => e.name), [
    'leak-3.pdf', 'leak-1-warn.pdf', 'leak-1.pdf',
    'broken.pdf',
    'warn-2.pdf', 'warn-1.pdf',
    'clean-1.pdf', 'clean-2.pdf',
    'waiting.pdf',
  ]);
  // Pure: the input is not reordered.
  assert.equal(entries[0].name, 'clean-1.pdf');
  assert.deepEqual(app.orderFiles([]), []);
});

test('batch status line counts files, pages and failures', opts, () => {
  const entries = [done('a.pdf', 0, [], 3), done('b.pdf', 1, [], 4), { state: 'error' }];
  assert.equal(app.batchStatusLine(entries, 2140), "Checked 3 files (7 pages) in 2.1 s. 1 couldn't be checked");
  assert.equal(app.batchStatusLine(entries.slice(0, 1), 10), 'Checked 1 file (3 pages) in under 0.1 s');
});

test('only PDFs are picked from a mixed drop', opts, () => {
  assert.ok(app.isPdfFile({ name: 'A.PDF', type: '' }));
  assert.ok(app.isPdfFile({ name: 'scan', type: 'application/pdf' }));
  assert.ok(!app.isPdfFile({ name: 'notes.txt', type: 'text/plain' }));
});

// ---------------------------------------------------------------- report

const REPORT = {
  pageCount: 3,
  checks: [
    { id: 'under-box', name: 'Text under boxes', status: 'leak', count: 1 },
    { id: 'metadata', name: 'Metadata', status: 'warn', count: 1 },
    { id: 'widths', name: 'Box widths', status: 'warn', count: 1 },
    { id: 'attachments', name: 'Attachments', status: 'pass', count: 0 },
  ],
  findings: [
    { check: 'widths', severity: 'warn', page: 3, rect: [0, 0, 1, 1], title: 'Short box on page 3',
      detail: 'A short box narrows down who it is.', fix: 'Make the boxes a uniform size.', chars: 6.4 },
    { check: 'metadata', severity: 'warn', page: null, rect: null, title: 'Author is set',
      detail: 'The Author field names a person.', fix: 'Clear the document properties.', recovered: 'Jane Q. Clerk' },
    { check: 'under-box', severity: 'leak', page: 2, rect: [0, 0, 1, 1], title: 'Text under a black box on page 2',
      detail: 'The text is still in the file.', fix: "Use Acrobat's Redact > Apply.", recovered: 'SECRET NAME' },
  ],
};
const SHA = 'a'.repeat(64);
const DATE = new Date(Date.UTC(2026, 11, 14, 9, 5));

test('report has file, hash, date, verdict and every check', opts, () => {
  const md = app.buildReportText({ name: 'case file.pdf', sha256: SHA, date: DATE, report: REPORT });
  assert.match(md, /^# blackbar report\n/);
  assert.ok(md.includes('- File: `case file.pdf`'));
  assert.ok(md.includes(`- SHA-256: \`${SHA}\``));
  assert.ok(md.includes('- Date: 2026-12-14 09:05 UTC'));
  assert.ok(md.includes('- Pages: 3'));
  assert.ok(md.includes('- Verdict: **1 leak on 1 page**'));
  for (const id of app.CHECK_ORDER) {
    const name = app.orderedChecks(REPORT).find((c) => c.id === id).name;
    assert.match(md, new RegExp(`^\\| ${name} \\| `, 'm'), `check row for ${id}`);
  }
  assert.ok(md.includes('| Text under boxes | ✕ Leak | 1 |'));
  assert.ok(md.includes('| Attachments | ✓ Passed | 0 |'));
  assert.ok(md.includes('| Hidden text | – Not applicable | – |'));
  assert.ok(!/\bsafe\b/i.test(md));
});

test('every finding has page, title, detail and fix, in check order', opts, () => {
  const md = app.buildReportText({ name: 'x.pdf', sha256: SHA, date: DATE, report: REPORT });
  const a = md.indexOf('1. **Page 2** (Leak): Text under a black box on page 2');
  const b = md.indexOf('2. **Whole file** (Warning): Author is set');
  const c = md.indexOf('3. **Page 3** (Warning): Short box on page 3');
  assert.ok(a > 0 && b > a && c > b, 'findings numbered in check order');
  assert.ok(md.includes('   The text is still in the file.'));
  assert.ok(md.includes("   How to fix: Use Acrobat's Redact \\> Apply."));
  assert.ok(md.includes('   A short box narrows down who it is. Fits about 6 characters.'));
  assert.ok(md.indexOf('### Text under boxes') < md.indexOf('### Metadata'));
});

test('recovered text is left out unless the toggle is on, then under its own heading', opts, () => {
  const off = app.buildReportText({ name: 'x.pdf', sha256: SHA, date: DATE, report: REPORT });
  assert.ok(!off.includes('SECRET NAME'));
  assert.ok(!off.includes('Jane Q. Clerk'));
  assert.ok(!off.includes('Recovered text'));

  const on = app.buildReportText({ name: 'x.pdf', sha256: SHA, date: DATE, report: REPORT, includeRecovered: true });
  const head = on.indexOf('## Recovered text');
  assert.ok(head > on.indexOf('## Findings'));
  assert.ok(on.indexOf('SECRET NAME') > head);
  assert.ok(on.indexOf('Jane Q. Clerk') > head);
  assert.ok(on.includes('Finding 1, page 2 (Text under boxes):\n\n```text\nSECRET NAME\n```'));
});

test('clean report, missing hash and hostile text stay well-formed', opts, () => {
  const md = app.buildReportText({
    name: 'we`ird|name.pdf',
    sha256: '',
    date: DATE,
    report: { pageCount: 1, checks: [], findings: [
      { check: 'hidden', severity: 'leak', page: 1, title: 'Line\nbreak | pipe', detail: '', fix: '', recovered: 'has ``` fence' },
    ] },
    includeRecovered: true,
  });
  assert.ok(md.includes('- File: ``we`ird|name.pdf``'));
  assert.ok(md.includes('- SHA-256: not available in this browser'));
  assert.ok(md.includes('Line break \\| pipe'));
  assert.ok(md.includes('````text\nhas ``` fence\n````'));

  const clean = app.buildReportText({ name: 'g.pdf', sha256: SHA, date: DATE, report: { pageCount: 2, checks: [], findings: [] } });
  assert.ok(clean.includes('- Verdict: **No leaks found by these checks**'));
  assert.ok(clean.includes('## Findings\n\nNone.'));
});

test('report file name', opts, () => {
  assert.equal(app.reportFileName('Case File (final).pdf'), 'blackbar-report-Case-File-final.md');
  assert.equal(app.reportFileName('Résumé.PDF'), 'blackbar-report-Resume.md');
  assert.equal(app.reportFileName('../../etc/passwd'), 'blackbar-report-etc-passwd.md');
  assert.equal(app.reportFileName(''), 'blackbar-report-file.md');
});

test('SHA-256 is hex of the bytes', opts, async () => {
  const hex = await app.sha256Hex(new TextEncoder().encode('abc'));
  assert.equal(hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
