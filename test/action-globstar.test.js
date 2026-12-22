// The README says globs work in the Action's path input, and the run step
// lets bash expand them. Without globstar, bash reads "**" as "*", so
// "outgoing/**/*.pdf" matched only PDFs exactly one folder down: the ones
// in outgoing itself and in deeper folders were never checked, and a leak
// there passed the build with exit code 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

const bashMajor = Number(spawnSync('bash', ['-c', 'echo ${BASH_VERSINFO[0]}'], { encoding: 'utf8' }).stdout.trim());

test('action: the run step turns on globstar', () => {
  assert.match(actionScript(), /^shopt -s globstar\b/m);
});

test('action: ** in path reaches every folder depth', { skip: bashMajor < 4 && `bash ${bashMajor} has no globstar` }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-glob-'));
  try {
    mkdirSync(join(dir, 'outgoing', 'a', 'b'), { recursive: true });
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'outgoing', 'top.pdf'));
    copyFileSync(join(root, 'examples', 'good.pdf'), join(dir, 'outgoing', 'a', 'mid.pdf'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'outgoing', 'a', 'b', 'deep.pdf'));
    const r = await runAction(dir, { BLACKBAR_PATHS: 'outgoing/**/*.pdf' });
    assert.match(r.stdout, /outgoing\/top\.pdf/, r.stdout + r.stderr);
    assert.match(r.stdout, /outgoing\/a\/mid\.pdf/);
    assert.match(r.stdout, /outgoing\/a\/b\/deep\.pdf/);
    assert.equal(r.code, 1, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// With globstar, "docs/**" lists every file below docs, not only what is in
// docs itself. A README.md two folders down was read as a PDF, and the step
// that passed before failed with exit code 2. A word ending in "**" still
// gives what it gave before; the folders it lists are searched to every depth.
test('action: docs/** still checks only PDFs below docs', { skip: bashMajor < 4 && `bash ${bashMajor} has no globstar` }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-glob-'));
  try {
    mkdirSync(join(dir, 'docs', 'a', 'b'), { recursive: true });
    copyFileSync(join(root, 'examples', 'good.pdf'), join(dir, 'docs', 'a', 'mid.pdf'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'docs', 'a', 'b', 'deep.pdf'));
    writeFileSync(join(dir, 'docs', 'a', 'README.md'), 'not a PDF\n');
    const r = await runAction(dir, { BLACKBAR_PATHS: 'docs/**' });
    assert.match(r.stdout, /docs\/a\/mid\.pdf/, r.stdout + r.stderr);
    assert.match(r.stdout, /docs\/a\/b\/deep\.pdf/);
    assert.doesNotMatch(r.stderr, /README/);
    assert.equal(r.code, 1, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('action: a bash without globstar still runs the check', async () => {
  const r = await runAction(root, { BLACKBAR_PATHS: 'examples/good.pdf' });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /globstar/);
});

// Bash 5's globstar, like any bash glob without dotglob, skips names that
// start with a dot, and since bash 4.3 "**" doesn't go into a symbolic link
// to a folder. So outgoing/**/*.pdf passes a leak in outgoing/.drafts or
// behind a link, though the README said it finds PDFs in every folder below
// outgoing. A folder named on its own is walked by blackbar, which reads
// hidden folders and follows links.
test('action: ** skips hidden folders and folder links; a named folder does not', { skip: bashMajor < 4 && `bash ${bashMajor} has no globstar` }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-glob-'));
  try {
    mkdirSync(join(dir, 'outgoing', '.drafts'), { recursive: true });
    mkdirSync(join(dir, 'elsewhere', 'sub'), { recursive: true });
    copyFileSync(join(root, 'examples', 'good.pdf'), join(dir, 'outgoing', 'top.pdf'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'outgoing', '.drafts', 'hidden.pdf'));
    copyFileSync(join(root, 'examples', 'box-over-text.pdf'), join(dir, 'elsewhere', 'sub', 'linked.pdf'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'outgoing', 'link'));
    const globbed = await runAction(dir, { BLACKBAR_PATHS: 'outgoing/**/*.pdf' });
    assert.match(globbed.stdout, /outgoing\/top\.pdf/, globbed.stdout + globbed.stderr);
    assert.doesNotMatch(globbed.stdout, /hidden\.pdf|linked\.pdf/);
    assert.equal(globbed.code, 0, globbed.stderr);
    const named = await runAction(dir, { BLACKBAR_PATHS: 'outgoing/' });
    assert.match(named.stdout, /\.drafts\/hidden\.pdf/, named.stdout + named.stderr);
    assert.match(named.stdout, /link\/sub\/linked\.pdf/);
    assert.equal(named.code, 1, named.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('docs: say ** skips hidden folders and folder links', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const row = readme.split('\n').find((l) => l.startsWith('| `path` |'));
  assert.ok(row, 'README has a path input row');
  assert.match(row, /`\*` and `\*\*` skip names that start with a dot/);
  assert.match(row, /`\*\*` doesn't go into a symbolic link to a folder/);
  assert.match(row, /A folder named on its own, such as `outgoing\/`, is searched to every depth, hidden folders and symbolic links included/);
  const yml = readFileSync(join(root, 'action.yml'), 'utf8').replace(/\s+/g, ' ');
  assert.match(yml, /Like any bash glob, \* and \*\* skip hidden folders and files, and \*\* doesn't go into a symbolic link to a folder/);
  const log = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(log, /`outgoing\/\*\*\/\*\.pdf` doesn't check `outgoing\/\.drafts`/);
});
