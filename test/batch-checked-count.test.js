// The batch status line counts only the files that were checked, so a
// file that couldn't be checked is not also read out as checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchStatusLine } from '../src/app.js';

const done = (name, index, findings = [], pageCount = 1) => ({ id: index, index, name, state: 'done', report: { pageCount, findings } });
const failed = (index) => ({ id: index, index, name: `bad-${index}.pdf`, state: 'error', error: 'x' });
const cut = (i) => done(`cut-${i}.pdf`, i, [{ check: 'under-box', severity: 'warn', page: null, title: 'File is cut off or damaged at the end' }]);

test('a file that couldn\'t be checked is not counted as checked', () => {
  assert.equal(batchStatusLine([done('a.pdf', 0, [], 3), done('b.pdf', 1, [], 4), failed(2)], 2140), "Checked 2 of 3 files (7 pages) in 2.1 s. 1 couldn't be checked");
  // One checked, several not, and the other way round.
  assert.equal(batchStatusLine([failed(0), done('a.pdf', 1), failed(2)], 10), "Checked 1 of 3 files (1 page) in under 0.1 s. 2 couldn't be checked");
  assert.equal(batchStatusLine([done('a.pdf', 0), failed(1)], 10), "Checked 1 of 2 files (1 page) in under 0.1 s. 1 couldn't be checked");
  // With files read only in part, after the failures as before.
  assert.equal(batchStatusLine([cut(0), failed(1), cut(2)], 10), "Checked 2 of 3 files (2 pages) in under 0.1 s. 1 couldn't be checked. 2 checks incomplete");
  // When every file was checked, the line reads as before.
  assert.equal(batchStatusLine([done('a.pdf', 0), done('b.pdf', 1)], 10), 'Checked 2 files (2 pages) in under 0.1 s');
  assert.equal(batchStatusLine([cut(0)], 10), 'Checked 1 file (1 page) in under 0.1 s. 1 check incomplete');
  // When none was, it says so.
  assert.equal(batchStatusLine([failed(0), failed(1)], 10), 'None of the 2 files could be checked. Pick one in the list to see why');
});
