// Bash matches a glob's letters exactly, so the Action's path input
// "outgoing/*.pdf" skipped a file saved as SCAN_0001.PDF, as scanners and
// Windows tools often name them. A leak in it passed the step with exit code
// 0, while "outgoing/" named on its own (searched for .pdf in any case)
// found it and failed. Globs now ignore letter case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

// As GitHub runs a composite step with shell: bash.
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
  });
}

test('action: *.pdf in path also finds a file saved as .PDF', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-glob-case-'));
  try {
    mkdirSync(join(dir, 'outgoing'));
    copyFileSync(join(root, 'examples', 'good.pdf'), join(dir, 'outgoing', 'clean.pdf'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'outgoing', 'SCAN_0001.PDF'));
    const r = await runAction(dir, { BLACKBAR_PATHS: 'outgoing/*.pdf' });
    assert.match(r.stdout, /outgoing\/clean\.pdf/, r.stdout + r.stderr);
    assert.match(r.stdout, /2 leaks on 1 page {2}outgoing\/SCAN_0001\.PDF/);
    assert.equal(r.code, 1, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('docs: say globs ignore letter case', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const row = readme.split('\n').find((l) => l.startsWith('| `path` |'));
  assert.match(row, /Globs ignore letter case, so `\*\.pdf` also finds `SCAN\.PDF`/);
  const yml = readFileSync(join(root, 'action.yml'), 'utf8').replace(/\s+/g, ' ');
  assert.match(yml, /Globs ignore letter case, so \*\.pdf also finds SCAN\.PDF\./);
});
