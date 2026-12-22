// Two Windows paths that gave a SARIF artifact URI code scanning can't use.
// A drive-relative path that leads out of the folder on the same drive, such
// as C:..\up.pdf with the working folder C:\work, was kept as given, so it
// went into the log as the relative URI C%3A../up.pdf, a repository file that
// doesn't exist. And a Windows file name may hold a lone UTF-16 surrogate,
// which made encodeURIComponent throw, so blackbar crashed and wrote no log.
// displayPath and artifactUri are run here with Node's win32 path functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

const src = readFileSync(new URL('../bin/blackbar.mjs', import.meta.url), 'utf8');
const displayBody = src.match(/^function displayPath\(path\) \{[\s\S]*?^\}/m)?.[0];
const uriBody = src.match(/^function artifactUri\(file\) \{[\s\S]*?^\}/m)?.[0];

function load(cwd) {
  assert.ok(displayBody && uriBody, 'displayPath or artifactUri not found in bin/blackbar.mjs');
  return new Function('relative', 'isAbsolute', 'resolve', 'parse', 'sep', 'pathToFileURL', 'process',
    `${displayBody}\n${uriBody}\nreturn { displayPath, artifactUri };`,
  )(
    win32.relative,
    win32.isAbsolute,
    (...p) => win32.resolve(cwd, ...p),
    win32.parse,
    win32.sep,
    (p) => pathToFileURL(p, { windows: true }),
    { cwd: () => cwd },
  );
}

test('a drive-relative path out of the folder gets a file:// URI', () => {
  const { displayPath, artifactUri } = load('C:\\work');
  for (const given of ['C:..\\up.pdf', 'C:sub\\..\\..\\up.pdf']) {
    const shown = displayPath(given);
    assert.equal(shown, 'C:\\up.pdf', given);
    assert.equal(artifactUri(shown), 'file:///C:/up.pdf', given);
  }
  // Unchanged: inside the folder, the parent folder given in full, another drive.
  assert.equal(artifactUri(displayPath('C:\\work\\a b#.pdf')), 'a%20b%23.pdf');
  assert.equal(artifactUri(displayPath('C:\\work\\..\\up.pdf')), 'file:///C:/up.pdf');
  assert.equal(artifactUri(displayPath('C:\\work\\..foo.pdf')), '..foo.pdf');
  assert.match(artifactUri(displayPath('D:a.pdf')), /^file:\/\/\/D:\/.*a\.pdf$/);
});

test('a lone surrogate in a file name does not stop the SARIF log', () => {
  const { artifactUri } = load('C:\\work');
  assert.equal(artifactUri('sub\\a\uD800.pdf'), 'sub/a%EF%BF%BD.pdf');
  assert.equal(artifactUri('b\uDFFFc.pdf'), 'b%EF%BF%BDc.pdf');
});
