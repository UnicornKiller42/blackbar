// A ~ in text from the PDF must stay a ~ in the Markdown report: GitHub
// and most Markdown viewers draw ~~text~~ (and often ~text~) struck
// through, so a title such as "~draft~ minutes" lost its tildes and read as
// crossed out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReportText } from '../src/app.js';

test('report: tildes in PDF text are escaped, not strikethrough', () => {
  const report = { pageCount: 1, findings: [{
    check: 'attachments', severity: 'warn', page: null,
    title: 'Attached file: ~~old~~ minutes~v2.txt', detail: 'Saved by ~j.doe', fix: 'Remove ~it',
  }] };
  const text = buildReportText({ name: 'a.pdf', sha256: '', date: new Date(0), report });
  assert.ok(text.includes('Attached file: \\~\\~old\\~\\~ minutes\\~v2.txt\n'), text);
  assert.ok(text.includes('   Saved by \\~j.doe\n'));
  assert.ok(text.includes('   How to fix: Remove \\~it\n'));
  assert.ok(!/(^|[^\\])~/m.test(text.replace(/^[`~]{3,}.*$/gm, '')), 'no unescaped tilde');
});
