// A symbolic link named *.pdf whose target is gone, or that leads round to
// itself, says so in a plain sentence. The first gave "No such file." for a
// file its folder lists, the second Node's own ELOOP text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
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

const GONE = "This is a symbolic link to a file that doesn't exist, so there is nothing to check. Point the link at the PDF again, or remove it.";
const LOOP = 'This is a symbolic link that leads back round to itself, so there is no file to check. Point the link at the PDF, or remove it.';

test('a broken link in a folder is named as a link, and the other PDFs are still checked', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-link-'));
  try {
    mkdirSync(join(dir, 'out'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'out', 'a.pdf'));
    symlinkSync('moved-away.pdf', join(dir, 'out', 'b.pdf'));
    symlinkSync('c.pdf', join(dir, 'out', 'c.pdf'));
    const r = await run(['out'], dir);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, `error  ${join('out', 'b.pdf')}: ${GONE}\nerror  ${join('out', 'c.pdf')}: ${LOOP}\n`);
    assert.match(r.stdout, /leak/);
    const j = await run(['--json', join('out', 'b.pdf'), join('out', 'c.pdf')], dir);
    assert.deepEqual(j.stdout.trim().split('\n').map((l) => JSON.parse(l)), [
      { file: join('out', 'b.pdf'), error: GONE },
      { file: join('out', 'c.pdf'), error: LOOP },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing file that is not a link is still "No such file."', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-link-'));
  try {
    const r = await run(['nowhere.pdf'], dir);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, 'error  nowhere.pdf: No such file.\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
