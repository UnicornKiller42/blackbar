// "--sarif late.pdf late.pdf" on a PDF whose header comes after its first
// 1024 bytes checked the file, found its leaks, and then wrote the SARIF log
// over it: the guard looked for "%PDF-" in the first 1024 bytes only, while
// pdf.js reads a PDF whose header comes later or is missing. A file being
// checked, and an existing file named .pdf, is never written over now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const late = Buffer.concat([Buffer.alloc(2000, 0x20), readFileSync(join(root, 'examples', 'box-over-text.pdf'))]);

test('--sarif never writes over a file it checks, whatever its header or name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-checked-'));
  try {
    writeFileSync(join(dir, 'late.pdf'), late);
    writeFileSync(join(dir, 'scan'), late);
    for (const [args, name] of [
      [['--sarif', 'late.pdf', 'late.pdf'], 'late.pdf'],
      [['--sarif=./late.pdf', '--', 'late.pdf'], 'late.pdf'],
      [['--sarif', 'scan', 'scan'], 'scan'],
      [['--format', 'json', '--sarif', 'scan', '.', 'scan'], 'scan'],
    ]) {
      const r = await run(args, dir);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.stderr, /could not write \.?\/?(late\.pdf|scan): it is one of the files being checked/, args.join(' '));
      assert.deepEqual(readFileSync(join(dir, name)), late, `${args.join(' ')} wrote over ${name}`);
    }
    // The file was still checked: its leaks are reported.
    const r = await run(['--format', 'json', '--sarif', 'scan', 'scan'], dir);
    assert.equal(JSON.parse(r.stdout.trim()).findings.filter((f) => f.severity === 'leak').length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--sarif never writes over an existing file named .pdf, even with a late header', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-checked-'));
  try {
    writeFileSync(join(dir, 'late.PDF'), late);
    writeFileSync(join(dir, 'b.pdf'), readFileSync(join(root, 'examples', 'good.pdf')));
    for (const args of [['--sarif', 'late.PDF', '--'], ['--sarif', 'late.PDF', 'b.pdf']]) {
      const r = await run(args, dir);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.stderr, /could not write late\.PDF: it is a PDF/, args.join(' '));
      assert.deepEqual(readFileSync(join(dir, 'late.PDF')), late, `${args.join(' ')} wrote over late.PDF`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control: --sarif still writes a new log, and over a file not being checked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-checked-'));
  try {
    writeFileSync(join(dir, 'late.pdf'), late);
    writeFileSync(join(dir, 'out.sarif'), '{"old": true}\n');
    for (const name of ['out.sarif', 'new.sarif', 'new.pdf']) {
      const r = await run(['--sarif', name, 'late.pdf'], dir);
      assert.equal(r.code, 1, name);
      const log = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      assert.equal(log.runs[0].results.filter((x) => x.level === 'error').length, 2, name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
