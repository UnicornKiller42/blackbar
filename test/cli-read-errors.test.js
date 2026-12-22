// A file the CLI can't read gets a plain sentence, as a missing file or a
// folder does, not Node's own error text: one it may not open, and one over
// the 2 GB Node reads into memory at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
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

test('a file over 2 GB is refused for its size in a plain sentence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-big-'));
  try {
    const big = join(dir, 'big.pdf');
    writeFileSync(big, '');
    truncateSync(big, 3 * 2 ** 30); // sparse: takes no space on disk
    const r = await run(['big.pdf'], dir);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, 'error  big.pdf: This file is over 2 GB, too large for blackbar to check.\n');
    const j = await run(['--json', 'big.pdf'], dir);
    assert.deepEqual(JSON.parse(j.stdout), { file: 'big.pdf', error: 'This file is over 2 GB, too large for blackbar to check.' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file blackbar may not open says so in a plain sentence', { skip: process.getuid?.() === 0 && 'root reads every file' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-perm-'));
  const shut = join(dir, 'shut.pdf');
  try {
    copyFileSync(join(root, 'examples', 'good.pdf'), shut);
    chmodSync(shut, 0o000);
    const r = await run(['shut.pdf'], dir);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, "error  shut.pdf: Permission denied, so blackbar can't read this file.\n");
  } finally {
    chmodSync(shut, 0o644);
    rmSync(dir, { recursive: true, force: true });
  }
});
