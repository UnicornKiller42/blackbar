// A file in the current folder whose name starts with "..", such as
// ..foo.pdf, is inside the folder. The CLI tested the relative path with
// startsWith('..'), so it kept such a file's path as given, absolute, in the
// plain output and as a file:// URI in the SARIF log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, realpathSync, rmSync } from 'node:fs';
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

test('a file whose name starts with .. is shown relative to the current folder', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blackbar-dotdot-')));
  try {
    mkdirSync(join(dir, 'work'));
    const cwd = join(dir, 'work');
    copyFileSync(ex('box-over-text.pdf'), join(cwd, '..foo.pdf'));
    const plain = await run([join(cwd, '..foo.pdf')], cwd);
    assert.ok(plain.stdout.includes('..foo.pdf'), plain.stdout);
    assert.ok(!plain.stdout.includes(cwd), plain.stdout);
    const sarif = JSON.parse((await run(['--format', 'sarif', join(cwd, '..foo.pdf')], cwd)).stdout);
    const uris = sarif.runs[0].results.map((r) => r.locations[0].physicalLocation.artifactLocation.uri);
    assert.ok(uris.length > 0);
    for (const uri of uris) assert.equal(uri, '..foo.pdf');
    // A file truly in the parent folder still keeps the path as given.
    copyFileSync(ex('box-over-text.pdf'), join(dir, 'up.pdf'));
    const up = JSON.parse((await run(['--format', 'sarif', join(dir, 'up.pdf')], cwd)).stdout);
    assert.match(up.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, /^file:\/\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
