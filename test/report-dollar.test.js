// A $ in text from the PDF must stay a $ in the Markdown report: GitHub
// draws $...$ and $$...$$ as math, so a title such as "Paid $5 to J. Doe,
// $20 to K. Roe" lost its dollar signs and the text between them came out
// as a formula.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReportText } from '../src/app.js';

test('report: dollar signs in PDF text are escaped, not math', () => {
  const report = { pageCount: 1, findings: [{
    check: 'attachments', severity: 'warn', page: null,
    title: 'Attached file: paid $5 to J. Doe, $20 to K.txt', detail: 'Saved by $$x$$', fix: 'Remove $it$',
  }] };
  const text = buildReportText({ name: 'a.pdf', sha256: '', date: new Date(0), report });
  assert.ok(text.includes('Attached file: paid \\$5 to J. Doe, \\$20 to K.txt\n'), text);
  assert.ok(text.includes('   Saved by \\$\\$x\\$\\$\n'));
  assert.ok(text.includes('   How to fix: Remove \\$it\\$\n'));
});
