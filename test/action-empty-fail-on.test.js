// The Action's fail-on input defaults to leak, but GitHub fills in a default
// only when the input is left out. A workflow that passes its own input on
// (fail-on: ${{ inputs.fail-on }}) with nothing set gives an empty string,
// and the command line rejected "--fail-on ''" as bad usage, so every run
// failed before a single PDF was checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

function runAction(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', actionScript()], {
      cwd: root,
      env: { ...process.env, ...ENV, GITHUB_ACTION_PATH: root, BLACKBAR_SARIF: '', ...env },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('action: an empty fail-on means the default, leak', async () => {
  const leak = await runAction({ BLACKBAR_FAIL_ON: '', BLACKBAR_PATHS: 'examples/box-over-text.pdf' });
  assert.equal(leak.code, 1, leak.stderr);
  assert.match(leak.stdout, /2 leaks on 1 page {2}examples\/box-over-text\.pdf/);
  const warn = await runAction({ BLACKBAR_FAIL_ON: '', BLACKBAR_PATHS: 'examples/good.pdf' });
  assert.equal(warn.code, 0, warn.stderr);
  assert.match(warn.stdout, /^No leaks, 2 warnings to review/);
});

test('action: a fail-on that is set is still passed on', async () => {
  assert.equal((await runAction({ BLACKBAR_FAIL_ON: 'warn', BLACKBAR_PATHS: 'examples/good.pdf' })).code, 1);
  assert.equal((await runAction({ BLACKBAR_FAIL_ON: 'none', BLACKBAR_PATHS: 'examples/box-over-text.pdf' })).code, 0);
  const bad = await runAction({ BLACKBAR_FAIL_ON: 'leaks', BLACKBAR_PATHS: 'examples/good.pdf' });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--fail-on must be leak, warn or none/);
});
