// Fixes from a twelfth review: empty standard input called "This file is
// empty.", "--sarif=-" writing a file named "-", and a dropped PDF with a
// late or missing header and no .pdf name left out of a batch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickPdfs } from '../src/app.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const good = join(root, 'examples', 'good.pdf');
const boxed = readFileSync(join(root, 'examples', 'box-over-text.pdf'));

function run(args, input, cwd = root) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('empty standard input names standard input, not a file', async () => {
  for (const args of [['-'], ['--', '-'], ['--json', '-']]) {
    const r = await run(args, '');
    assert.equal(r.code, 2);
    assert.doesNotMatch(r.stdout + r.stderr, /This file is empty/);
    assert.match(r.stdout + r.stderr, /Nothing was piped in: standard input was empty\./);
  }
  // The SARIF notification says so too.
  const s = await run(['--format', 'sarif', '-'], '');
  assert.equal(s.code, 2);
  assert.match(JSON.parse(s.stdout).runs[0].invocations[0].toolExecutionNotifications[0].message.text, /^-: Nothing was piped in: standard input was empty\./);
});

test('--sarif - and --sarif=- are a usage error, and no file named - is written', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blackbar-sarif-dash-')));
  try {
    for (const args of [['--sarif', '-', good], ['--sarif=-', good]]) {
      const r = await run(args, '', dir);
      assert.equal(r.code, 2);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /--sarif takes a file name, not - .*--format sarif/);
      assert.ok(!existsSync(join(dir, '-')));
    }
    // A file named - is still reached as ./-.
    const ok = await run(['--sarif=./-', good], '', dir);
    assert.equal(ok.code, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, '-'), 'utf8')).version, '2.1.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function file(name, type, bytes) {
  return {
    name,
    type,
    size: bytes.length,
    arrayBuffer: async () => bytes.slice().buffer,
    slice: (a, b) => ({ arrayBuffer: async () => bytes.slice(a, b).buffer }),
  };
}

test('a dropped PDF with a late or missing header and no .pdf name is kept in a batch', async () => {
  const late = new Uint8Array(Buffer.concat([Buffer.alloc(2000, 'x'), Buffer.from('\n'), boxed]));
  const headless = new Uint8Array(Buffer.from(boxed.toString('latin1').replace('%PDF-', '%XXX-'), 'latin1'));
  // A header right across the edge of a read chunk is still found.
  const far = new Uint8Array(Buffer.concat([Buffer.alloc((1 << 20) - 3, 'x'), boxed]));
  const files = [
    file('a.pdf', 'application/pdf', new TextEncoder().encode('%PDF-1.7\n')),
    file('late', '', late),
    file('headless', '', headless),
    file('far', '', far),
    file('notes.txt', 'text/plain', new TextEncoder().encode('hello')),
    file('empty', '', new Uint8Array(0)),
  ];
  const picked = await pickPdfs(files);
  assert.deepEqual(picked.map((f) => f.name), ['a.pdf', 'late', 'headless', 'far']);
  // So the left-out count, files.length - picked.length, is the text file and the empty one.
  assert.equal(files.length - picked.length, 2);
});

// The Action's sarif input is always a file, so "-" there is the file ./-.
function actionScript() {
  const lines = readFileSync(join(root, 'action.yml'), 'utf8').split('\n');
  const start = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  const body = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() && !l.startsWith('        ')) break;
    body.push(l.slice(8));
  }
  return body.join('\n');
}

test('action: a sarif input of - writes the file named -', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blackbar-action-sarif-dash-')));
  try {
    const r = await new Promise((resolve, reject) => {
      const child = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', actionScript()], {
        cwd: dir,
        env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '', GITHUB_ACTION_PATH: root, BLACKBAR_PATHS: good, BLACKBAR_FAIL_ON: 'leak', BLACKBAR_SARIF: '-' },
      });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
      child.stdin.end();
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(readFileSync(join(dir, '-'), 'utf8')).version, '2.1.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
