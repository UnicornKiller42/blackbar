// In the Markdown report each finding is an item of a numbered list, and its
// detail and "How to fix" lines are paragraphs inside that item. A paragraph
// belongs to the item only when it is indented as far as the item's text
// starts: 3 spaces after "9. ", but 4 after "10. " and 5 after "100. ". With
// 3 spaces throughout, from finding 10 on the detail and fix fell out of
// their finding and every finding started a list of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReportText } from '../src/app.js';

test('report: detail and fix stay inside findings 10 and up', () => {
  const findings = Array.from({ length: 101 }, (_, i) => ({
    check: 'widths', severity: 'warn', page: 1,
    title: `Box ${i + 1}`, detail: `Detail ${i + 1}`, fix: `Fix ${i + 1}`,
  }));
  const text = buildReportText({ name: 'a.pdf', sha256: '', date: new Date(0), report: { pageCount: 1, findings } });
  for (const n of [1, 9, 10, 99, 100, 101]) {
    const pad = ' '.repeat(`${n}. `.length);
    assert.ok(text.includes(`\n${n}. **Page 1** (Warning): Box ${n}\n\n${pad}Detail ${n}\n\n${pad}How to fix: Fix ${n}\n`), `finding ${n}`);
  }
});
