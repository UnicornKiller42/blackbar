// A path that can't be opened, such as "a.pdf/" or "nowhere/../a.pdf", took
// the place of a.pdf in the list of files, so a.pdf given after it was
// left out and its leaks went unreported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');

function run(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('a file is still checked after a path to it that cannot be opened', { skip: process.platform === 'win32' && 'Windows reads a.pdf/ as a.pdf' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-bad-path-'));
  try {
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'a.pdf'));
    for (const bad of ['a.pdf/', 'nowhere/../a.pdf']) {
      const r = await run([bad, 'a.pdf'], dir);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /^error  a\.pdf: [^\n]*\n$/, bad);
      assert.match(r.stdout, /leaks? on 1 page  a\.pdf/, bad);
    }
    // A missing file named twice still gives one error.
    const twice = await run(['gone.pdf', './gone.pdf'], dir);
    assert.equal(twice.stderr, 'error  gone.pdf: No such file.\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
