// The command line reads a path of "-" as standard input. In the Action's
// path input a glob such as "*" lists a folder named "-" as "-", not "./-",
// so the step read an empty stdin: "-: This file is empty." and exit code 2,
// with no word about the leaks in the folder. The Action never means
// standard input, so a word "-" reaches the CLI as ./-.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const ENV = { NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' };

// The action's run: body, verbatim from action.yml.
function actionScript() {
  const lines = readFileSync(join(root, 'action.yml'), 'utf8').split('\n');
  const start = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  assert.ok(start > 0, 'action.yml has a run: | block');
  const body = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() && !l.startsWith('        ')) break;
    body.push(l.slice(8));
  }
  return body.join('\n');
}

// As GitHub runs a composite step with shell: bash, with nothing on stdin.
function runAction(cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', actionScript()], {
      cwd,
      env: { ...process.env, ...ENV, GITHUB_ACTION_PATH: root, BLACKBAR_SARIF: '', BLACKBAR_FAIL_ON: 'leak', ...env },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    // Nothing piped in: a step that read "-" as standard input gets an
    // empty file, as on a runner, rather than waiting for input.
    child.stdin.end();
  });
}

test('action: a folder named - listed by * is checked, and its leak fails the step', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blackbar-action-dash-')));
  try {
    mkdirSync(join(dir, '-'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, '-', 'leak.pdf'));
    const r = await runAction(dir, { BLACKBAR_PATHS: '*' });
    assert.doesNotMatch(r.stderr, /empty/, r.stderr);
    assert.match(r.stdout, /2 leaks on 1 page {2}-\/leak\.pdf/, r.stdout + r.stderr);
    assert.equal(r.code, 1, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('action: a file named - typed as - is the file, shown as ./-', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blackbar-action-dash-')));
  try {
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, '-'));
    const r = await runAction(dir, { BLACKBAR_PATHS: '- *' });
    assert.equal(r.stderr, '');
    assert.match(r.stdout, /^2 leaks on 1 page {2}\.\/-\n/, r.stdout);
    assert.equal(r.code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('docs: say a word - in path is the file or folder named -', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const row = readme.split('\n').find((l) => l.startsWith('| `path` |'));
  assert.match(row, /never standard input: a word `-`, typed or listed by a glob such as `\*`, is the file or folder named `-`/);
  const yml = readFileSync(join(root, 'action.yml'), 'utf8').replace(/\s+/g, ' ');
  assert.match(yml, /A word -, typed or listed by a glob, is the file or folder named -\./);
});
