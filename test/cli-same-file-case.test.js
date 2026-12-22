// On a disk that ignores case (macOS and Windows by default, and their
// GitHub runners), Docs/a.pdf and docs/A.pdf are one file. The CLI told files
// apart by their path as typed, so such a file was checked twice: its
// findings were printed twice and written twice to the SARIF log, where
// different fingerprints opened every code scanning alert twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ex = (name) => join(root, 'examples', name);

function run(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('a file named in two letter cases on a case-insensitive disk is checked once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-case-'));
  try {
    mkdirSync(join(dir, 'Docs'));
    copyFileSync(ex('box-over-text.pdf'), join(dir, 'Docs', 'a.pdf'));
    if (!existsSync(join(dir, 'docs', 'A.pdf'))) {
      t.skip('this disk tells letter cases apart');
      return;
    }
    const once = JSON.parse((await run(['--format', 'sarif', 'Docs/a.pdf'], dir)).stdout).runs[0].results.length;
    assert.ok(once > 0);
    for (const args of [['Docs', 'docs/A.pdf'], ['Docs/a.pdf', 'DOCS/A.PDF'], ['docs', 'Docs']]) {
      const r = await run(['--json', '--sarif', 'out.sarif', ...args], dir);
      assert.equal(r.code, 1, args.join(' '));
      assert.equal(r.stdout.trim().split('\n').length, 1, `one JSON line for ${args.join(' ')}`);
      const log = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
      assert.equal(log.runs[0].results.length, once, `no duplicate SARIF alerts for ${args.join(' ')}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
