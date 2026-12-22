// "--sarif a.pdf --" with nothing after "--" (a script that ends its options
// out of habit, meant to check a.pdf) wrote the SARIF log over a.pdf, since
// nothing after "--" now writes the log. A PDF is never written over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('--sarif naming a PDF never writes the log over it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-pdf-'));
  try {
    copyFileSync(join(root, 'examples', 'good.pdf'), join(dir, 'a.pdf'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'b.pdf'));
    mkdirSync(join(dir, 'empty'));
    const before = readFileSync(join(dir, 'a.pdf'));
    for (const args of [['--sarif', 'a.pdf', '--'], ['--sarif=a.pdf', '--'], ['--sarif', 'a.pdf', '--', 'empty'], ['--sarif', 'a.pdf', 'b.pdf']]) {
      const r = await run(args, dir);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.stderr, /could not write a\.pdf: it is a PDF/, args.join(' '));
      assert.deepEqual(readFileSync(join(dir, 'a.pdf')), before, `${args.join(' ')} wrote over a.pdf`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control: --sarif still writes over an earlier log, and creates a new file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-sarif-pdf-'));
  try {
    writeFileSync(join(dir, 'out.sarif'), '{"old": true}\n');
    for (const name of ['out.sarif', 'new.sarif']) {
      const r = await run(['--sarif', name, '--'], dir);
      assert.equal(r.code, 2);
      assert.equal(JSON.parse(readFileSync(join(dir, name), 'utf8')).version, '2.1.0', name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
