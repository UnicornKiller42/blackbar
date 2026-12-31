// An empty argument (blackbar "", or an unset "$FILE") printed
// "error  : No such file." with no name before the colon, and took the place
// of the current folder, so "blackbar '' ." left out the warning for an
// empty folder. It is now shown as "" with a sentence of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');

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

const EMPTY = 'This file name is empty, so there is nothing to check. A variable or quote in the command may have left it empty.';

test('an empty file name is shown as "" and named as empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-empty-name-'));
  try {
    const r = await run([''], dir);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, `error  "": ${EMPTY}\n`);
    const j = await run(['--json', ''], dir);
    assert.equal(j.code, 2);
    assert.deepEqual(JSON.parse(j.stdout), { file: '', error: EMPTY });
    const s = await run(['--sarif', 'out.sarif', ''], dir);
    assert.equal(s.code, 2);
    const log = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
    const [n] = log.runs[0].invocations[0].toolExecutionNotifications;
    assert.equal(n.message.text, `"": ${EMPTY}`);
    assert.equal(n.locations, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an empty file name does not stand in for the current folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-empty-name-'));
  try {
    const r = await run(['', '.'], dir);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, `error  "": ${EMPTY}\nwarning  .: No PDF files in this folder, so nothing in it was checked.\n`);
    copyFileSync(join(root, 'examples', 'good.pdf'), join(dir, 'good.pdf'));
    const both = await run(['', 'good.pdf'], dir);
    assert.equal(both.code, 2);
    assert.equal(both.stderr, `error  "": ${EMPTY}\n`);
    assert.match(both.stdout, /good\.pdf/);
    // A missing file still says so.
    const missing = await run(['nope.pdf'], dir);
    assert.equal(missing.stderr, 'error  nope.pdf: No such file.\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
