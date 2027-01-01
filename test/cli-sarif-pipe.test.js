// "--sarif" naming a pipe, such as a named pipe (mkfifo) another program
// reads or, on Linux, >(gzip > log.gz) and /dev/stdout, hung for good: the
// check that a PDF is never written over opened the name to read its first
// bytes, and reading a pipe waits for what blackbar itself would write. Only
// a regular file can be a PDF on disk, so nothing else is opened to read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ENV = { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' };
const LIMIT_MS = 20000;

// Runs a command to its end, or, with a limit, stops it after that long and
// says so.
function run(cmd, args, cwd, limit = LIMIT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: ENV });
    let stdout = '', stderr = '';
    let hung = false;
    const timer = limit && setTimeout(() => { hung = true; child.kill('SIGKILL'); }, limit);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, hung }); });
  });
}

test('--sarif writes to a named pipe another program reads', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-pipe-'));
  try {
    const fifo = join(dir, 'log.pipe');
    execFileSync('mkfifo', [fifo]);
    const reader = run('cat', [fifo], dir, 0);
    const r = await run(process.execPath, [cli, '--sarif', fifo, join(root, 'examples', 'box-over-text.pdf')], dir);
    // After a hang cat still waits for a writer: open and close the pipe
    // once, without waiting, so it ends.
    if (r.hung) {
      try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* cat has ended */ }
    }
    const read = await reader;
    assert.equal(r.hung, false, 'blackbar hung opening the pipe');
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /leak/);
    const log = JSON.parse(read.stdout);
    assert.equal(log.version, '2.1.0');
    assert.ok(log.runs[0].results.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--sarif /dev/stdout puts the log on stdout', { skip: !existsSync('/dev/stdout') }, async () => {
  const r = await run(process.execPath, [cli, '--format', 'json', '--sarif', '/dev/stdout', join(root, 'examples', 'good.pdf')], root);
  assert.equal(r.hung, false, 'blackbar hung opening /dev/stdout');
  assert.equal(r.code, 0, r.stderr);
  const [line, ...rest] = r.stdout.split('\n');
  assert.equal(JSON.parse(line).file, join('examples', 'good.pdf'));
  assert.equal(JSON.parse(rest.join('\n')).version, '2.1.0');
});

test('--sarif /dev/stdout keeps what is already in the output file', { skip: !existsSync('/dev/stdout') }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-file-'));
  try {
    const out = join(dir, 'out.txt');
    const r = await run('sh', ['-c', '"$0" "$1" --format json --sarif /dev/stdout examples/good.pdf > "$2"', process.execPath, cli, out], root);
    assert.equal(r.code, 0, r.stderr);
    const [line, ...rest] = readFileSync(out, 'utf8').split('\n');
    assert.equal(JSON.parse(line).file, 'examples/good.pdf');
    assert.equal(JSON.parse(rest.join('\n')).version, '2.1.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--sarif /dev/stderr puts the log on stderr', { skip: !existsSync('/dev/stderr') }, async () => {
  const r = await run(process.execPath, [cli, '--quiet', '--sarif', '/dev/stderr', join(root, 'examples', 'good.pdf')], root);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stderr.slice(r.stderr.indexOf('{'))).version, '2.1.0');
});
