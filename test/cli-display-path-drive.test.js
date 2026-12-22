// On Windows, path.relative gives an absolute path when the file is on
// another drive. Before 147 the CLI showed that resolved path, so the SARIF
// log got a file:// URI. 147 showed the path as given instead, and a
// drive-relative path such as D:a.pdf is not absolute, so it went into the
// SARIF log as the relative URI D%3Aa.pdf, a file in the repository that
// doesn't exist. displayPath is run here with Node's win32 path functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';

const src = readFileSync(new URL('../bin/blackbar.mjs', import.meta.url), 'utf8');
const body = src.match(/^function displayPath\(path\) \{[\s\S]*?^\}/m)?.[0];

test('a file on another Windows drive is shown as an absolute path', () => {
  assert.ok(body, 'displayPath not found in bin/blackbar.mjs');
  const displayPath = new Function('relative', 'isAbsolute', 'resolve', 'parse', 'sep', 'process', `${body}\nreturn displayPath;`)(
    win32.relative, win32.isAbsolute, win32.resolve, win32.parse, win32.sep, { cwd: () => 'C:\\work' },
  );
  // Drive-relative on another drive: resolved, so it is absolute.
  const drive = displayPath('D:a.pdf');
  assert.ok(win32.isAbsolute(drive), drive);
  assert.match(drive, /^D:\\.*a\.pdf$/);
  // Absolute on another drive, and UNC, stay as they are.
  assert.equal(displayPath('D:\\x\\a.pdf'), 'D:\\x\\a.pdf');
  assert.equal(displayPath('\\\\srv\\share\\a.pdf'), '\\\\srv\\share\\a.pdf');
  // Inside the folder, a name starting with .. stays relative.
  assert.equal(displayPath('C:\\work\\..foo.pdf'), '..foo.pdf');
  assert.equal(displayPath('C:\\work\\sub\\a.pdf'), 'sub\\a.pdf');
  // In the parent folder: kept as given.
  assert.equal(displayPath('C:\\work\\..\\up.pdf'), 'C:\\work\\..\\up.pdf');
  assert.equal(displayPath('C:\\up.pdf'), 'C:\\up.pdf');
});
