// A folder named on the command line that holds no PDF, next to paths that
// do, gets a warning on stderr, as a GitHub annotation and in SARIF. Before
// this it was skipped without a word, so a CI step naming
// `outgoing/ redacted/` passed in silence when `redacted/` had lost its PDFs.
// It doesn't change the exit code: a glob such as docs/* can list a folder of
// images next to the PDFs. Only empty folders, and nothing else, still exit 2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ex = (name) => join(root, 'examples', name);
const ENV = { NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' };

function run(args, { env = {}, cwd = root } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...ENV, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-empty-'));
  mkdirSync(join(dir, 'good'));
  copyFileSync(ex('good.pdf'), join(dir, 'good', 'a.pdf'));
  mkdirSync(join(dir, 'empty', 'sub'), { recursive: true });
  writeFileSync(join(dir, 'empty', 'notes.txt'), 'x');
  return dir;
}
const WARN = 'warning  empty: No PDF files in this folder, so nothing in it was checked.\n';

test('a named folder with no PDF next to one with PDFs gets a warning', async () => {
  const dir = setup();
  try {
    const r = await run(['good', 'empty'], { cwd: dir });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /good\/a\.pdf/);
    assert.equal(r.stderr, WARN);
    const leak = await run(['empty', join(root, 'examples', 'box-over-text.pdf')], { cwd: dir });
    assert.equal(leak.code, 1, 'the exit code still follows the findings');
    assert.equal(leak.stderr, WARN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--json keeps stdout to file reports and warns on stderr', async () => {
  const dir = setup();
  try {
    const r = await run(['--json', 'empty', 'good'], { cwd: dir });
    assert.equal(r.code, 0);
    const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.file), ['good/a.pdf']);
    assert.equal(r.stderr, WARN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SARIF and annotations name the empty folder as a warning', async () => {
  const dir = setup();
  try {
    const r = await run(['--sarif=out.sarif', 'good', 'empty'], { cwd: dir, env: { GITHUB_ACTIONS: 'true' } });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^::warning file=empty,title=blackbar found no PDF in this folder::No PDF files in this folder, so nothing in it was checked\.$/m);
    const inv = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8')).runs[0].invocations[0];
    assert.equal(inv.executionSuccessful, true);
    assert.equal(inv.toolExecutionNotifications.length, 1);
    const n = inv.toolExecutionNotifications[0];
    assert.equal(n.level, 'warning');
    assert.equal(n.message.text, 'empty: No PDF files in this folder, so nothing in it was checked.');
    assert.equal(n.locations[0].physicalLocation.artifactLocation.uri, 'empty');
    const bad = await run(['--format', 'sarif', 'empty', 'missing.pdf', 'good'], { cwd: dir });
    assert.equal(bad.code, 2);
    const badInv = JSON.parse(bad.stdout).runs[0].invocations[0];
    assert.equal(badInv.executionSuccessful, false, 'an unreadable file still fails the run');
    assert.deepEqual(badInv.toolExecutionNotifications.map((x) => x.level), ['warning', 'error']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a folder whose PDFs were already listed is not called empty, and one named twice warns once', async () => {
  const dir = setup();
  try {
    symlinkSync(join(dir, 'good'), join(dir, 'link'));
    const r = await run(['--json', 'good/a.pdf', 'good', 'link', 'good/'], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.equal(r.stdout.trim().split('\n').length, 1);
    const twice = await run(['good', 'empty', 'empty/'], { cwd: dir });
    assert.equal(twice.stderr, WARN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only empty folders still give the one "no PDF files found" error', async () => {
  const dir = setup();
  try {
    const r = await run(['empty', 'empty/sub'], { cwd: dir });
    assert.equal(r.code, 2);
    assert.equal(r.stderr, 'blackbar: no PDF files found in the given paths.\n');
    assert.equal(r.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
