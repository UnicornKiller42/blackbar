// The file list of a batch names a file read only in part as "Check
// incomplete", as its verdict does, and lists it before files with
// ordinary warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdictFor, fileSummary, orderFiles, batchStatusLine } from '../src/app.js';

const done = (name, index, findings) => ({ id: index, index, name, state: 'done', report: { pageCount: 1, findings } });
const warn = (title, page = 1) => ({ check: 'under-box', severity: 'warn', page, title });
const widths = { check: 'widths', severity: 'warn', page: 1, title: 'Box fits about 6 characters' };

test('a file read only in part shows as "Check incomplete" in the file list', () => {
  for (const title of [
    'File is cut off or damaged at the end',
    'Page 2 is damaged and could only be read in part',
    'Page 1 nests content too deep to read in full',
    'Page 3 has too many drawing instructions to read',
    'Pages left out of the page count',
    'Parts of the file were too tangled to read in full',
  ]) {
    const entry = done('cut.pdf', 0, [warn(title, null), widths]);
    assert.match(verdictFor(entry.report).line, /^Check incomplete/);
    const s = fileSummary(entry);
    assert.equal(s.text, 'Check incomplete', title);
    assert.equal(s.tone, 'warn');
    assert.equal(s.warns, 2);
  }
  // A leak still comes first, as in the verdict.
  const leaky = done('leak.pdf', 0, [warn('File is cut off or damaged at the end', null), { check: 'under-box', severity: 'leak', page: 1, title: 'Text under a black box' }]);
  assert.equal(fileSummary(leaky).text, '1 leak');
  // Ordinary warnings keep their count.
  assert.equal(fileSummary(done('w.pdf', 0, [widths, widths])).text, '2 warnings');
});

test('files read only in part are listed before files with ordinary warnings', () => {
  const entries = [
    done('clean.pdf', 0, []),
    done('widths.pdf', 1, [widths, widths, widths]),
    done('cut.pdf', 2, [warn('File is cut off or damaged at the end', null)]),
    { id: 3, index: 3, name: 'broken.pdf', state: 'error', error: 'x' },
    done('leak.pdf', 4, [{ check: 'under-box', severity: 'leak', page: 1, title: 'Text under a black box' }]),
  ];
  assert.deepEqual(orderFiles(entries).map((e) => e.name), ['leak.pdf', 'broken.pdf', 'cut.pdf', 'widths.pdf', 'clean.pdf']);
});

test('the batch status line counts files read only in part', () => {
  const cut = (i) => done(`cut-${i}.pdf`, i, [warn('File is cut off or damaged at the end', null)]);
  const clean = (i) => done(`clean-${i}.pdf`, i, []);
  assert.equal(batchStatusLine([clean(0), cut(1), clean(2)], 2140), 'Checked 3 files (3 pages) in 2.1 s. 1 check incomplete');
  assert.equal(batchStatusLine([cut(0), cut(1), clean(2)], 2140), 'Checked 3 files (3 pages) in 2.1 s. 2 checks incomplete');
  // After the files that couldn't be checked.
  assert.equal(batchStatusLine([cut(0), { state: 'error' }], 10), "Checked 1 of 2 files (1 page) in under 0.1 s. 1 couldn't be checked. 1 check incomplete");
  // Each of the five warnings counts; ordinary warnings and leaks do not.
  const titles = ['Page 2 is damaged and could only be read in part', 'Page 1 nests content too deep to read in full', 'Page 3 has too many drawing instructions to read', 'Pages left out of the page count'];
  assert.match(batchStatusLine(titles.map((t, i) => done(`p-${i}.pdf`, i, [warn(t)])), 10), /\. 4 checks incomplete$/);
  const leaky = done('leak.pdf', 0, [warn('File is cut off or damaged at the end', null), { check: 'under-box', severity: 'leak', page: 1, title: 'Text under a black box' }]);
  assert.equal(batchStatusLine([leaky, done('w.pdf', 1, [widths])], 10), 'Checked 2 files (2 pages) in under 0.1 s');
  // A batch with no file read in part reads as before.
  assert.equal(batchStatusLine([clean(0)], 10), 'Checked 1 file (1 page) in under 0.1 s');
});
