// The Action promises its SARIF file is written even when no PDF is found,
// so the upload step still has a log to read. A `path` input that comes out
// empty (a list of changed PDFs with none in it) reached the command line as
// no paths at all, which wrote no log, and the upload step then failed on a
// missing file instead of the check failing on its own message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ENV = { NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' };

function spawnRun(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: root, env: { ...process.env, ...ENV, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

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

const emptyLog = (text) => {
  const log = JSON.parse(text);
  assert.equal(log.version, '2.1.0');
  assert.deepEqual(log.runs[0].results, []);
  const inv = log.runs[0].invocations[0];
  assert.equal(inv.executionSuccessful, false);
  assert.equal(inv.toolExecutionNotifications.length, 1);
  assert.equal(inv.toolExecutionNotifications[0].level, 'error');
};

test('action: an empty path still writes the SARIF log, and fails', async () => {
  for (const paths of ['', '   ']) {
    const dir = mkdtempSync(join(tmpdir(), 'blackbar-empty-'));
    try {
      const target = join(dir, 'blackbar.sarif');
      const r = await spawnRun('bash', ['-c', actionScript()], {
        GITHUB_ACTION_PATH: root, BLACKBAR_FAIL_ON: 'leak', BLACKBAR_SARIF: target, BLACKBAR_PATHS: paths,
      });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /no files given/);
      emptyLog(readFileSync(target, 'utf8'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('cli: nothing after -- with --format sarif prints a log, and exits 2', async () => {
  const r = await spawnRun(process.execPath, [cli, '--format', 'sarif', '--']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /no files given/);
  emptyLog(r.stdout);
});

test('cli: no paths without -- is still a plain usage error that writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-empty-'));
  try {
    const pdf = join(dir, 'a.pdf');
    copyFileSync(join(root, 'examples', 'good.pdf'), pdf);
    const before = readFileSync(pdf);
    for (const args of [['--json'], ['--json', '--'], ['--format', 'sarif'], ['--sarif', pdf]]) {
      const r = await spawnRun(process.execPath, [cli, ...args]);
      assert.equal(r.code, 2, args.join(' '));
      assert.equal(r.stdout, '', args.join(' '));
      assert.equal(r.stderr, 'blackbar: no files given\nRun blackbar --help for usage.\n');
    }
    assert.deepEqual(readFileSync(pdf), before, '--sarif a.pdf did not write over the PDF');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
