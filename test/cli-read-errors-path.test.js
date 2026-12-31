// A path that goes on past a file ("good.pdf/") and a name too long for the
// system got Node's raw "ENOTDIR: not a directory, open ..." and
// "ENAMETOOLONG: name too long, open ..." text. Both now get a plain sentence.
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
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const NOTDIR = 'Part of this path is a file, not a folder, so there is nothing here to check. Give the file name with no / after it.';
const LONG = 'This file name is too long for the system to open. Rename the file or move it to a shorter path.';

test('a file name with a slash after it says part of the path is a file', { skip: process.platform === 'win32' && 'Windows reads good.pdf/ as good.pdf' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-notdir-'));
  try {
    copyFileSync(join(root, 'examples', 'good.pdf'), join(dir, 'good.pdf'));
    const r = await run(['good.pdf/'], dir);
    assert.equal(r.code, 2);
    // Shown without the slash, as every path is.
    assert.equal(r.stderr, `error  good.pdf: ${NOTDIR}\n`);
    const deeper = await run(['good.pdf/a.pdf'], dir);
    assert.equal(deeper.code, 2);
    assert.equal(deeper.stderr, `error  good.pdf/a.pdf: ${NOTDIR}\n`);
    const j = await run(['--json', 'good.pdf/'], dir);
    assert.equal(j.code, 2);
    assert.deepEqual(JSON.parse(j.stdout), { file: 'good.pdf', error: NOTDIR });
    const s = await run(['--sarif', 'out.sarif', 'good.pdf/'], dir);
    assert.equal(s.code, 2);
    const log = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
    const texts = log.runs[0].invocations[0].toolExecutionNotifications.map((n) => n.message.text);
    assert.deepEqual(texts, [`good.pdf: ${NOTDIR}`]);
    // The file itself still checks as before.
    const ok = await run(['good.pdf'], dir);
    assert.equal(ok.code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file name too long for the system says so in a plain sentence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-long-'));
  try {
    const name = `${'a'.repeat(300)}.pdf`;
    const r = await run([name], dir);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, `error  ${name}: ${LONG}\n`);
    assert.doesNotMatch(r.stderr, /ENAMETOOLONG/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
