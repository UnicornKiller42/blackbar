// A file named directly and again through a symbolic link to its folder (or
// to itself) is the same file: it is checked once, as a file named twice
// through its own folder already was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ex = (name) => join(root, 'examples', name);

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('a file named directly and through a linked folder is checked once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-link-'));
  try {
    mkdirSync(join(dir, 'outgoing'));
    copyFileSync(ex('box-over-text.pdf'), join(dir, 'outgoing', 'a.pdf'));
    symlinkSync(join(dir, 'outgoing'), join(dir, 'current'));
    symlinkSync(join(dir, 'outgoing', 'a.pdf'), join(dir, 'alias.pdf'));
    const once = JSON.parse((await run(['--format', 'sarif', join(dir, 'outgoing', 'a.pdf')])).stdout).runs[0].results.length;
    assert.ok(once > 0);
    for (const args of [
      [join(dir, 'outgoing', 'a.pdf'), join(dir, 'current')],
      [join(dir, 'current', 'a.pdf'), join(dir, 'outgoing')],
      [join(dir, 'outgoing', 'a.pdf'), join(dir, 'alias.pdf')],
    ]) {
      const r = await run(['--json', '--sarif', join(dir, 'out.sarif'), ...args]);
      assert.equal(r.code, 1, args.join(' '));
      assert.equal(r.stdout.trim().split('\n').length, 1, `one JSON line for ${args.join(' ')}`);
      const log = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
      assert.equal(log.runs[0].results.length, once, `no duplicate SARIF alerts for ${args.join(' ')}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
