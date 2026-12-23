// bin/blackbar.mjs and action.yml against hostile input: path words that look
// like options, control characters in names and PDF text, symbolic links,
// empty folders, duplicate SARIF fingerprints and a reader that closes the pipe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ex = (name) => join(root, 'examples', name);
const ENV = { NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: '' };

function spawnRun(cmd, args, { env = {}, cwd = root } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...ENV, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const run = (args, opts) => spawnRun(process.execPath, [cli, ...args], opts);

const tmp = () => mkdtempSync(join(tmpdir(), 'blackbar-hard-'));

// A one-page PDF with an embedded file whose name is `name` (a PDF string body).
function attachmentPdf(name) {
  const stream = (d, extra = '') => `<< /Length ${d.length} ${extra}>>\nstream\n${d}\nendstream`;
  const objs = {
    1: `<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(a) 7 0 R] >> >> >>`,
    2: '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    3: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    4: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 3 0 R >> >> >>',
    5: stream('BT /F1 12 Tf 72 700 Td (Hello) Tj ET'),
    6: stream('hi', '/Type /EmbeddedFile '),
    7: `<< /Type /Filespec /F (${name}) /UF (${name}) /EF << /F 6 0 R >> >>`,
  };
  let src = '%PDF-1.7\n';
  const off = {};
  for (const n of Object.keys(objs).map(Number)) { off[n] = src.length; src += `${n} 0 obj\n${objs[n]}\nendobj\n`; }
  const x = src.length;
  src += 'xref\n0 8\n0000000000 65535 f \n';
  for (let n = 1; n < 8; n++) src += `${String(off[n]).padStart(10, '0')} 00000 n \n`;
  src += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(src, 'latin1');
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
const runAction = (env) => spawnRun('bash', ['-c', actionScript()], {
  env: { GITHUB_ACTION_PATH: root, BLACKBAR_FAIL_ON: 'leak', BLACKBAR_SARIF: '', ...env },
});

// ---- 1. option-looking paths in the Action, and "--" in the CLI

test('action: a path word like --fail-on=none is a path, not an option', async () => {
  const r = await runAction({ BLACKBAR_PATHS: 'examples/box-over-text.pdf --fail-on=none' });
  assert.notEqual(r.code, 0, 'the gate is not turned off');
  assert.match(r.stdout, /2 leaks on 1 page {2}examples\/box-over-text\.pdf/);
  assert.match(r.stderr, /--fail-on=none: No such file\./);
});

test('action: --show-recovered and --sarif= in path stay paths', async () => {
  const dir = tmp();
  try {
    const target = join(dir, 'written.sarif');
    const r = await runAction({ BLACKBAR_PATHS: `--show-recovered --sarif=${target} examples/attachment.pdf` });
    assert.equal(r.code, 2);
    assert.ok(!r.stdout.includes('|'), 'no recovered text printed');
    assert.ok(!existsSync(target), 'no file written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('action: globs and several paths still work', async () => {
  const r = await runAction({ BLACKBAR_PATHS: 'examples/box-*.pdf examples/good.pdf' });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /examples\/box-over-text\.pdf/);
  assert.match(r.stdout, /examples\/good\.pdf/);
});

test('cli: everything after -- is a path', async () => {
  const r = await run(['--', ex('box-over-text.pdf'), '--fail-on=none']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--fail-on=none: No such file\./);
});

// ---- 2. control characters in printed text

test('a newline in a file name cannot start a workflow command', async () => {
  const dir = tmp();
  try {
    const name = 'a\n::stop-commands::pwn\n\x1b[2J.pdf';
    copyFileSync(ex('box-over-text.pdf'), join(dir, name));
    writeFileSync(join(dir, 'b\n::error::fake.pdf'), 'not a pdf');
    const r = await run([dir], { env: { GITHUB_ACTIONS: 'true' } });
    for (const out of [r.stdout, r.stderr]) {
      for (const line of out.split('\n')) assert.ok(!/^::(stop-commands|error::fake)/.test(line), `injected line: ${line}`);
      assert.ok(!out.includes('\x1b'), 'no raw ESC');
    }
    assert.match(r.stdout, /a\\x0a::stop-commands::pwn\\x0a\\x1b\[2J\.pdf/);
    assert.match(r.stderr, /b\\x0a::error::fake\.pdf/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PDF-controlled titles and recovered text are escaped', async () => {
  const dir = tmp();
  try {
    // \n and \033 are PDF string escapes: a newline and ESC in the name.
    writeFileSync(join(dir, 'att.pdf'), attachmentPdf('notes.txt\\n::stop-commands::off\\n\\033]0;x\\007\\342\\200\\250.txt'));
    for (const env of [{}, { GITHUB_ACTIONS: 'true' }]) {
      const r = await run(['--show-recovered', join(dir, 'att.pdf')], { env });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /Attached file: notes\.txt\\x0a::stop-commands::off\\x0a/);
      for (const line of r.stdout.split('\n')) assert.ok(!line.startsWith('::stop-commands'), `injected line: ${line}`);
      assert.ok(!/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(r.stdout), 'no control characters but line ends');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A UTF-16BE PDF string body (octal escapes) for text with non-Latin-1 characters.
const utf16 = (text) => [0xfe, 0xff, ...[...text].flatMap((c) => [c.charCodeAt(0) >> 8, c.charCodeAt(0) & 0xff])]
  .map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('');

test('bidi controls in PDF text and file names are shown by name', async () => {
  const dir = tmp();
  try {
    // "invoice" + RLO + "fdp.exe" reads as "invoiceexe.pdf" if printed as is.
    writeFileSync(join(dir, 'att.pdf'), attachmentPdf(utf16('invoice\u202efdp.exe')));
    copyFileSync(join(dir, 'att.pdf'), join(dir, 'x\u2067fdp.pdf'));
    const BIDI = /[\u202a-\u202e\u2066-\u2069]/;
    for (const env of [{}, { GITHUB_ACTIONS: 'true' }]) {
      const r = await run(['--show-recovered', dir], { env });
      assert.equal(r.code, 0);
      assert.ok(!BIDI.test(r.stdout) && !BIDI.test(r.stderr), 'no raw bidi controls');
      assert.match(r.stdout, /Attached file: invoice\[U\+202E\]fdp\.exe/);
      assert.match(r.stdout, /x\[U\+2067\]fdp\.pdf/);
    }
    const s = await run(['--format', 'sarif', join(dir, 'att.pdf')]);
    const msg = JSON.parse(s.stdout).runs[0].results[0].message.text;
    assert.match(msg, /^Attached file: invoice\[U\+202E\]fdp\.exe\./);
    // JSON is data: the name stays as the file has it.
    const j = await run(['--format', 'json', join(dir, 'att.pdf')]);
    assert.ok(j.stdout.includes('invoice\u202efdp.exe'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. symbolic links and no PDFs at all

test('symlinked PDFs and folders are followed, link loops end', async () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, 'real'));
    copyFileSync(ex('box-over-text.pdf'), join(dir, 'real', 'leak.pdf'));
    mkdirSync(join(dir, 'scan'));
    symlinkSync(ex('box-over-text.pdf'), join(dir, 'scan', 'link.pdf'));
    symlinkSync(join(dir, 'real'), join(dir, 'scan', 'folder'));
    symlinkSync(join(dir, 'scan'), join(dir, 'scan', 'loop'));
    const r = await run(['--json', join(dir, 'scan')]);
    assert.equal(r.code, 1);
    const files = r.stdout.trim().split('\n').map((l) => JSON.parse(l).file);
    assert.equal(files.length, 2);
    assert.ok(files.some((f) => f.endsWith('folder/leak.pdf')));
    assert.ok(files.some((f) => f.endsWith('link.pdf')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no PDF in the given paths exits 2 with a message', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'notes.txt'), 'x');
    const r = await run([dir]);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, 'blackbar: no PDF files found in the given paths.\n');
    assert.equal(r.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 4. SARIF fingerprints

test('SARIF: two leaks on one page get different fingerprints and a rect', async () => {
  const r = await run(['--format', 'sarif', ex('box-over-text.pdf')]);
  const results = JSON.parse(r.stdout).runs[0].results;
  assert.equal(results.length, 2);
  const prints = results.map((x) => x.partialFingerprints['blackbarFinding/v2']);
  assert.ok(prints.every((p) => /^[0-9a-f]{64}$/.test(p)));
  assert.equal(new Set(prints).size, 2, 'distinct');
  for (const x of results) {
    assert.ok(!('blackbarFinding/v1' in x.partialFingerprints));
    assert.equal(x.properties.rect.length, 4);
    assert.ok(x.properties.rect.every(Number.isInteger));
  }
  assert.notDeepEqual(results[0].properties.rect, results[1].properties.rect);
  // Stable across runs.
  const again = JSON.parse((await run(['--format', 'sarif', ex('box-over-text.pdf')])).stdout);
  assert.deepEqual(again.runs[0].results.map((x) => x.partialFingerprints['blackbarFinding/v2']), prints);
});

// ---- 5. a reader that closes the pipe

test('a closed pipe (| head -c 1) exits quietly with the real exit code', async () => {
  const r = await spawnRun('bash', ['-c', `set -o pipefail; "${process.execPath}" "${cli}" examples | head -c 1 >/dev/null`]);
  assert.equal(r.stderr, '');
  assert.equal(r.code, 1, 'examples has leaks');
});

test('a closed pipe for stdout and stderr (2>&1 | head -c 1) still exits 2 for an unreadable file', async () => {
  // The second file takes long enough to check that head has gone before the
  // read error goes to stderr.
  const files = [ex('good.pdf'), ex('case-file.pdf'), 'no-such-file.pdf'].map((f) => `"${f}"`).join(' ');
  const r = await spawnRun('bash', ['-c', `set -o pipefail; "${process.execPath}" "${cli}" ${files} 2>&1 | head -c 1 >/dev/null`]);
  assert.equal(r.code, 2);
});

test('--sarif followed by an option is a usage error, not a file named after it', async () => {
  const dir = tmp();
  try {
    const r = await run(['--sarif', '--json', ex('good.pdf')], { cwd: dir });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--sarif needs a file name/);
    assert.ok(!existsSync(join(dir, '--json')));
    // The = form still takes any name.
    const ok = await run(['--sarif=-out.sarif', ex('good.pdf')], { cwd: dir });
    assert.equal(ok.code, 0);
    JSON.parse(readFileSync(join(dir, '-out.sarif'), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('colour follows each stream: no escape codes in redirected stderr', async () => {
  const dir = tmp();
  try {
    // Make stdout look like a terminal while stderr stays a pipe (blackbar x.pdf 2> errors.log).
    const tty = join(dir, 'tty.mjs');
    writeFileSync(tty, "Object.defineProperty(process.stdout, 'isTTY', { value: true });\n");
    const r = await spawnRun(process.execPath, ['--import', tty, cli, ex('good.pdf'), 'does-not-exist.pdf']);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /\x1b\[/, 'stdout on a terminal is coloured');
    assert.equal(r.stderr, 'error  does-not-exist.pdf: No such file.\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 6. the same file named twice

test('a file named twice (directly and through its folder) is checked once', async () => {
  const dir = tmp();
  try {
    copyFileSync(ex('box-over-text.pdf'), join(dir, 'a.pdf'));
    const once = await run(['--format', 'sarif', join(dir, 'a.pdf')]);
    const onceCount = JSON.parse(once.stdout).runs[0].results.length;
    assert.ok(onceCount > 0);
    const r = await run(['--json', '--sarif', join(dir, 'out.sarif'), dir, join(dir, 'a.pdf'), join(dir, '.', 'a.pdf')]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout.trim().split('\n').length, 1, 'one JSON line');
    const log = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8'));
    assert.equal(log.runs[0].results.length, onceCount, 'no duplicate SARIF alerts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 7. --fail-on values that are names on every object

test('--fail-on toString or constructor is a usage error, not a gate that never fails', async () => {
  for (const v of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const r = await run(['--fail-on', v, ex('box-over-text.pdf')]);
    assert.equal(r.code, 2, v);
    assert.match(r.stderr, /--fail-on must be leak, warn or none/, v);
  }
});
