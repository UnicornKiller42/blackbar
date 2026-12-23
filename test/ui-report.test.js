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
  assert.equal(app.batchStatusLine(entries, 2140), "Checked 2 of 3 files (7 pages) in 2.1 s. 1 couldn't be checked");
  assert.equal(app.batchStatusLine(entries.slice(0, 1), 10), 'Checked 1 file (3 pages) in under 0.1 s');
});

test('a batch where no file could be checked says so, not "Checked"', opts, () => {
  const failed = [{ state: 'error', error: "This file isn't a PDF." }, { state: 'error', error: 'This file is empty.' }, { state: 'error' }];
  assert.equal(app.batchStatusLine(failed, 2140), 'None of the 3 files could be checked. Pick one in the list to see why');
  assert.doesNotMatch(app.batchStatusLine(failed, 2140), /Checked|0 pages/);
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

// ---------------------------------------------------------------- newer finding types

const NEW_TYPES = {
  pageCount: 2,
  checks: [
    { id: 'under-box', name: 'Text under boxes', status: 'leak', count: 4 },
    { id: 'unapplied', name: 'Unapplied redactions', status: 'warn', count: 1 },
    { id: 'hidden', name: 'Hidden text', status: 'leak', count: 2 },
  ],
  findings: [
    { check: 'under-box', severity: 'warn', page: 1, rect: [0, 0, 612, 792], title: 'Text under a page-sized image on page 1',
      detail: 'An image the size of the page is drawn over 12 characters.', fix: 'Remove the text layer.', recovered: 'SCAN WORDS' },
    { check: 'under-box', severity: 'warn', page: 1, rect: [10, 10, 50, 20], title: 'Text under a soft-masked box on page 1',
      detail: 'Coverage could not be proven.', fix: 'Remove the text.', recovered: 'MASKED WORDS' },
    { check: 'under-box', severity: 'leak', page: 2, rect: [10, 10, 50, 20], title: 'White text on a white box on page 2',
      detail: 'The text is printed in the same colour as the box.', fix: 'Remove the text.', recovered: 'WHITE WORDS' },
    { check: 'under-box', severity: 'leak', page: 2, rect: [100, 500, 220, 514], title: 'Form field text under a box on page 2',
      detail: 'A form field under the box still holds a value.', fix: 'Clear the field.', recovered: 'FIELD VALUE' },
    { check: 'unapplied', severity: 'warn', page: 2, rect: [5, 5, 40, 15], title: 'Redaction mark over no text on page 2',
      detail: 'A redaction mark is still in the file here, but no text was found under it.', fix: 'Look at this area.' },
    { check: 'hidden', severity: 'leak', page: 1, rect: [72, 600, 300, 620], title: 'Text clipped out of view on page 1',
      detail: '1 line of text are drawn outside a clipping path.', fix: 'Delete the clipped text.', recovered: 'CLIPPED WORDS' },
    { check: 'hidden', severity: 'leak', page: 2, rect: null, title: 'Text outside the visible page on page 2',
      detail: '1 line of text are placed outside the visible area.', fix: 'Remove the cropped-away content.', recovered: 'OFFPAGE WORDS' },
  ],
};
const SECRETS = ['SCAN WORDS', 'MASKED WORDS', 'WHITE WORDS', 'FIELD VALUE', 'CLIPPED WORDS', 'OFFPAGE WORDS'];

test('newer finding types: verdict counts leaks and warnings apart', opts, () => {
  const v = app.verdictFor(NEW_TYPES);
  assert.equal(v.tone, 'leak');
  assert.equal(v.line, '4 leaks on 2 pages');
  assert.ok(v.sub.startsWith(app.VERDICT_TEXT.leak));
  assert.match(v.sub, / There are also 3 warnings to look at\.$/);
  const md = app.buildReportText({ name: 'x.pdf', sha256: SHA, date: DATE, report: NEW_TYPES });
  assert.ok(md.includes('- Verdict: **4 leaks on 2 pages**'));
  assert.ok(md.includes('| Unapplied redactions | ! Warning | 1 |'), 'a check with only warnings is not listed as passed');
  assert.ok(md.includes('| Text under boxes | ✕ Leak | 4 |'));
  assert.deepEqual(app.fileSummary({ state: 'done', report: NEW_TYPES }).text, '4 leaks');
});

test('newer finding types: each has its severity label, grouped by check', opts, () => {
  const md = app.buildReportText({ name: 'x.pdf', sha256: SHA, date: DATE, report: NEW_TYPES });
  const lines = [
    '1. **Page 1** (Warning): Text under a page-sized image on page 1',
    '2. **Page 1** (Warning): Text under a soft-masked box on page 1',
    '3. **Page 2** (Leak): White text on a white box on page 2',
    '4. **Page 2** (Leak): Form field text under a box on page 2',
    '5. **Page 2** (Warning): Redaction mark over no text on page 2',
    '6. **Page 1** (Leak): Text clipped out of view on page 1',
    '7. **Page 2** (Leak): Text outside the visible page on page 2',
  ];
  let last = -1;
  for (const line of lines) {
    const at = md.indexOf(line);
    assert.ok(at > last, `in order: ${line}`);
    last = at;
  }
  assert.ok(md.indexOf('### Text under boxes') < md.indexOf('### Unapplied redactions'));
  assert.ok(md.indexOf('### Unapplied redactions') < md.indexOf('### Hidden text'));
});

test('newer finding types: recovered text, form field values included, stays behind the toggle', opts, () => {
  const off = app.buildReportText({ name: 'x.pdf', sha256: SHA, date: DATE, report: NEW_TYPES });
  for (const s of SECRETS) assert.ok(!off.includes(s), `${s} left out with the toggle off`);
  const on = app.buildReportText({ name: 'x.pdf', sha256: SHA, date: DATE, report: NEW_TYPES, includeRecovered: true });
  const head = on.indexOf('## Recovered text');
  for (const s of SECRETS) assert.ok(on.indexOf(s) > head, `${s} under the recovered heading`);
  assert.ok(on.includes('Finding 4, page 2 (Text under boxes):\n\n```text\nFIELD VALUE\n```'));
  // The mark over no text recovers nothing, so it gets no entry.
  assert.ok(!on.includes('Finding 5,'));
});

test('report: a lone carriage return in a name or title cannot start a new Markdown line', opts, () => {
  const report = { pageCount: 1, findings: [{ check: 'under-box', severity: 'leak', page: 1, title: 'Box\r# Injected title', detail: 'One\r- injected item' }] };
  const md = app.buildReportText({ name: 'evil\r# Injected <img src=x onerror=alert(1)>.pdf', sha256: SHA, date: DATE, report });
  assert.ok(!md.includes('\r'), 'no carriage return left');
  assert.ok(md.includes('- File: `evil # Injected <img src=x onerror=alert(1)>.pdf`'));
  assert.ok(md.includes('Box \\# Injected title'));
  assert.ok(md.includes('One - injected item'));
});

test('report: bidi controls are named and Markdown in PDF text stays text', opts, () => {
  const report = { pageCount: 1, findings: [{
    check: 'attachments', severity: 'warn', page: null,
    title: 'Attached file: invoice\u202efdp.exe &#x202E; ![x](https://e.example/a.png) <b>|',
    detail: 'd', fix: 'f', recovered: 'invoice\u202efdp.exe\n```\n\u2066x\u2069',
  }] };
  const text = app.buildReportText({ name: 'a\u202efdp.exe.pdf', sha256: '', date: new Date(0), report, includeRecovered: true });
  assert.ok(!/[\u202a-\u202e\u2066-\u2069]/.test(text), 'no raw bidi controls');
  assert.match(text, /`a\[U\+202E\]fdp\.exe\.pdf`/);
  assert.ok(text.includes('Attached file: invoice\\[U+202E\\]fdp.exe \\&\\#x202E; !\\[x\\](https://e.example/a.png) \\<b\\>\\|\n'));
  assert.match(text, /^\[U\+2066\]x\[U\+2069\]$/m);
});
