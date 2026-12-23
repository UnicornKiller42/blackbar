// "-" reads the PDF from standard input, as in "curl -s URL | blackbar -".
// It was read as a file named "-" and gave "No such file.", so a piped
// download with a leak exited 2 with no word about the leak.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const leaky = join(root, 'examples', 'box-over-text.pdf');
const good = join(root, 'examples', 'good.pdf');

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

test('- checks the PDF piped in', async () => {
  const r = await run(['-'], readFileSync(leaky));
  assert.equal(r.code, 1);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^2 leaks on 1 page {2}-\n/);
});

test('- is read once, next to named files, and its JSON line hashes the piped bytes', async () => {
  const bytes = readFileSync(good);
  const r = await run(['--json', '-', '-', good], bytes);
  assert.equal(r.code, 0);
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].file, '-');
  assert.equal(lines[0].sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(lines[1].file, 'examples/good.pdf');
});

test('- after -- is standard input too, and nothing piped in is named as such', async () => {
  const r = await run(['--', '-'], '');
  assert.equal(r.code, 2);
  assert.equal(r.stderr, 'error  -: Nothing was piped in: standard input was empty. Pipe a PDF in, as in blackbar - < file.pdf, or give its file name.\n');
});

// A file named "-" was shown as "-", like standard input, so a report could
// not tell the two apart. It is shown as ./- in every format.
test('a file named - is checked as ./- and shown as ./-, not as standard input', async () => {
  // The real path: under a TMPDIR behind a symlink (macOS /var) the child's
  // cwd is the real one, and the joined path would show as absolute.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blackbar-dash-')));
  try {
    copyFileSync(leaky, join(dir, '-'));
    const plain = await run(['./-'], '', dir);
    assert.equal(plain.code, 1);
    assert.match(plain.stdout, /^2 leaks on 1 page {2}\.\/-\n/);
    const asJson = await run(['--json', join(dir, '-')], '', dir);
    assert.equal(asJson.code, 1);
    assert.equal(JSON.parse(asJson.stdout).file, './-');
    const sarif = await run(['--format', 'sarif', './-'], '', dir);
    assert.equal(sarif.code, 1);
    const uris = JSON.parse(sarif.stdout).runs[0].results.map((r) => r.locations[0].physicalLocation.artifactLocation.uri);
    assert.ok(uris.length > 0);
    assert.ok(uris.every((u) => u === './-'), uris.join(' '));
    // The file and standard input side by side are two lines, told apart.
    const both = await run(['--json', './-', '-'], readFileSync(good), dir);
    assert.deepEqual(both.stdout.trim().split('\n').map((l) => JSON.parse(l).file), ['./-', '-']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
