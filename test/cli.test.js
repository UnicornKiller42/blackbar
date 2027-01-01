// bin/blackbar.mjs run as a child process on the sample PDFs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ex = (name) => join(root, 'examples', name);

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '', ...env },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const jsonLines = (s) => s.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('a file with leaks exits 1 and prints verdict and findings', async () => {
  const r = await run([ex('box-over-text.pdf')]);
  assert.equal(r.code, 1);
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[0], /^2 leaks on 1 page {2}examples\/box-over-text\.pdf$/);
  assert.match(lines[1], /^ {2}p\.1 {4}leak {2}Text under a black box {2}\(fix: .+\)$/);
  assert.equal(r.stderr, '', 'pdf.js warnings are silenced');
  assert.ok(!r.stdout.includes('\x1b['), 'no colours when stdout is not a TTY');
});

test('a file with only warnings exits 0 by default and 1 with --fail-on warn', async () => {
  const def = await run([ex('good.pdf')]);
  assert.equal(def.code, 0);
  assert.match(def.stdout, /^No leaks, 2 warnings to review/);
  assert.match(def.stdout, /p\.1 {4}warn {2}Box fits about \d+ characters/);
  assert.equal((await run(['--fail-on', 'warn', ex('good.pdf')])).code, 1);
  assert.equal((await run(['--fail-on=warn', ex('good.pdf')])).code, 1);
});

test('--fail-on none exits 0 even with leaks', async () => {
  assert.equal((await run(['--fail-on', 'none', ex('case-file.pdf')])).code, 0);
});

test('--json prints one report per file with file name and sha256', async () => {
  const r = await run(['--json', ex('case-file.pdf'), ex('good.pdf')]);
  assert.equal(r.code, 1);
  const out = jsonLines(r.stdout);
  assert.equal(out.length, 2);
  const [cf, good] = out;
  assert.equal(cf.file, 'examples/case-file.pdf');
  assert.equal(cf.sha256, createHash('sha256').update(readFileSync(ex('case-file.pdf'))).digest('hex'));
  assert.equal(cf.pageCount, 3);
  assert.equal(cf.checks.length, 8);
  assert.deepEqual(cf.checks.map((c) => c.id), ['under-box', 'unapplied', 'revisions', 'hidden', 'outside', 'metadata', 'attachments', 'widths']);
  assert.ok(cf.findings.length > 0);
  for (const f of cf.findings) {
    assert.ok(['leak', 'warn'].includes(f.severity));
    assert.ok(f.check && f.title && f.fix);
  }
  assert.equal(typeof cf.stats.bytes, 'number');
  assert.equal(good.file, 'examples/good.pdf');
  assert.equal(good.findings.filter((f) => f.severity === 'leak').length, 0);
  // The README names chars among a finding's fields: Box widths findings
  // carry the count their title gives, and no other check sets it.
  const widths = good.findings.filter((f) => f.check === 'widths');
  assert.ok(widths.length > 0);
  for (const f of widths) {
    assert.ok(Number.isInteger(f.chars) && f.chars > 0, `${f.title} has no chars`);
    assert.match(f.title, new RegExp(`fits about ${f.chars} characters?$`));
  }
  for (const f of [...cf.findings, ...good.findings]) if (f.check !== 'widths') assert.equal(f.chars, undefined, `${f.title} has chars`);
});

test('recovered text is hidden by default and shown with --show-recovered', async () => {
  const hidden = await run(['--json', ex('case-file.pdf')]);
  const [h] = jsonLines(hidden.stdout);
  assert.ok(h.findings.every((f) => !('recovered' in f)));

  const shown = await run(['--json', '--show-recovered', ex('case-file.pdf')]);
  const [s] = jsonLines(shown.stdout);
  // Leak text only: some warning titles (attachment names) carry their value by design.
  const texts = s.findings.filter((f) => f.severity === 'leak').map((f) => f.recovered).filter(Boolean);
  assert.ok(texts.length > 0);
  // None of the recovered text appears in the default plain output either.
  const plain = await run([ex('case-file.pdf')]);
  for (const t of texts) assert.ok(!plain.stdout.includes(t), `plain output leaks ${JSON.stringify(t)}`);
  const plainShown = await run(['--show-recovered', ex('case-file.pdf')]);
  assert.ok(texts.some((t) => plainShown.stdout.includes(t.split('\n')[0])));
});

test('folders are searched recursively for PDFs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-cli-'));
  try {
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    copyFileSync(ex('good.pdf'), join(dir, 'good.pdf'));
    copyFileSync(ex('hidden.pdf'), join(dir, 'a', 'b', 'hidden.PDF'));
    writeFileSync(join(dir, 'a', 'notes.txt'), 'not a pdf');
    const r = await run(['--json', dir]);
    assert.equal(r.code, 1);
    const files = jsonLines(r.stdout).map((o) => o.file.replaceAll('\\', '/'));
    assert.equal(files.length, 2);
    assert.ok(files.some((f) => f.endsWith('a/b/hidden.PDF')));
    assert.ok(files.some((f) => f.endsWith('/good.pdf')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--quiet prints only files with findings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-cli-'));
  try {
    // A PDF with no findings at all: one page, no text, no boxes. It gets a
    // real xref table and startxref, or the cut-off check would warn.
    const objs = [
      '1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj\n',
      '2 0 obj <</Type/Pages/Kids[3 0 R]/Count 1>> endobj\n',
      '3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>> endobj\n',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = objs.map((o) => {
      const at = pdf.length;
      pdf += o;
      return at;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const at of offsets) pdf += `${String(at).padStart(10, '0')} 00000 n \n`;
    pdf += `trailer <</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
    writeFileSync(join(dir, 'blank.pdf'), pdf);
    const loud = await run([join(dir, 'blank.pdf')]);
    assert.equal(loud.code, 0);
    assert.match(loud.stdout, /^No leaks found by these checks/);
    const quiet = await run(['--quiet', join(dir, 'blank.pdf'), ex('unapplied.pdf')]);
    assert.equal(quiet.code, 1);
    assert.ok(!quiet.stdout.includes('blank.pdf'));
    assert.match(quiet.stdout, /examples\/unapplied\.pdf/);
    const q = await run(['-q', join(dir, 'blank.pdf'), ex('unapplied.pdf')]);
    assert.deepEqual([q.code, q.stdout, q.stderr], [quiet.code, quiet.stdout, quiet.stderr], '-q is --quiet');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable file exits 2, other files are still checked', async () => {
  const r = await run([join(root, 'README.md'), 'does-not-exist.pdf', ex('good.pdf')]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /README\.md: This file is not a PDF/);
  assert.match(r.stderr, /does-not-exist\.pdf: No such file/);
  assert.match(r.stdout, /examples\/good\.pdf/);

  const j = await run(['--json', 'does-not-exist.pdf']);
  assert.equal(j.code, 2);
  assert.deepEqual(jsonLines(j.stdout), [{ file: 'does-not-exist.pdf', error: 'No such file.' }]);
});

test('a --sarif file that can\'t be written says why in words, not an errno code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-cli-'));
  try {
    const missing = await run(['--sarif', join(dir, 'nowhere', 'out.sarif'), ex('good.pdf')]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /could not write .*out\.sarif: the folder it would go in does not exist\. Create the folder or give another path\.\n$/);
    const folder = await run(['--sarif', dir, ex('good.pdf')]);
    assert.equal(folder.code, 2);
    assert.match(folder.stderr, /: that is a folder\. Give a file name, such as results\.sarif\.\n$/);
    for (const r of [missing, folder]) {
      assert.doesNotMatch(r.stderr, /ENOENT|EISDIR|open '/);
      assert.match(r.stdout, /examples\/good\.pdf/, 'the files are still checked and printed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a folder blackbar may not list is called a folder, not a file', {
  skip: (process.getuid?.() === 0 && 'root lists every folder') || (process.platform === 'win32' && 'chmod does not lock folders on Windows'),
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-cli-'));
  const shut = join(dir, 'shut');
  try {
    mkdirSync(shut);
    copyFileSync(ex('good.pdf'), join(shut, 'a.pdf'));
    copyFileSync(ex('good.pdf'), join(dir, 'b.pdf'));
    chmodSync(shut, 0o000);
    const sentence = "Permission denied, so blackbar can't list the PDFs in this folder. Give yourself read access to it, or name its PDFs directly.";
    // Named directly, and reached while walking its parent.
    const direct = await run([shut]);
    assert.equal(direct.code, 2);
    assert.match(direct.stderr, new RegExp(`shut: ${sentence.replace(/[.()]/g, '\\$&')}\\n$`));
    const walked = await run(['--json', dir]);
    assert.equal(walked.code, 2);
    const lines = jsonLines(walked.stdout);
    assert.deepEqual(lines.filter((l) => 'error' in l).map((l) => l.error), [sentence]);
    assert.ok(lines.some((l) => l.file?.endsWith('b.pdf') && l.sha256), 'the readable PDF is still checked');
  } finally {
    chmodSync(shut, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--help, --version and bad usage', async () => {
  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--fail-on/);
  assert.ok(h.stdout.includes('./- (.\\- on Windows)'), 'the backslash of the Windows form is lost');
  const v = await run(['--version']);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
  const hShort = await run(['-h']);
  assert.deepEqual([hShort.code, hShort.stdout], [0, h.stdout], '-h is --help');
  const vShort = await run(['-v']);
  assert.deepEqual([vShort.code, vShort.stdout], [0, v.stdout], '-v is --version');
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['--fail-on', 'maybe', ex('good.pdf')])).code, 2);
  assert.equal((await run(['--frobnicate', ex('good.pdf')])).code, 2);
});

test('an unreadable file and a leak exit 2, as --help and the README say', async () => {
  const r = await run([ex('box-over-text.pdf'), 'does-not-exist.pdf']);
  assert.equal(r.code, 2);
  const h = await run(['--help']);
  assert.match(h.stdout.replace(/\s+/g, ' '), /An unreadable file gives 2 even when other files have findings/);
});

test('--help says a "Check incomplete" result exits 0 unless --fail-on warn', async () => {
  // Same as the README: a file read only in part gets warn findings, and the
  // exit code is 1 only for findings at or above --fail-on (default leak).
  const h = await run(['--help']);
  const text = h.stdout.replace(/\s+/g, ' ');
  assert.match(text, /read only in part \("Check incomplete"\) has only warnings, so it exits 0 under the default --fail-on leak/);
  assert.match(text, /Use --fail-on warn to make it fail/);
});

test('--help names every warning that makes a check incomplete', async () => {
  // isUnread in src/app.js: these titles turn a clean result into "Check incomplete".
  const text = (await run(['--help'])).stdout.replace(/\s+/g, ' ');
  for (const title of ['File is cut off or damaged at the end', 'Page N is damaged and could only be read in part', 'Page N nests content too deep to read in full', 'Page N has too many drawing instructions to read', 'Pages left out of the page count', 'Parts of the file were too tangled to read in full']) {
    assert.ok(text.includes(`"${title}"`), `--help leaves out ${title}`);
  }
});

test('--help says what --json gives for an unreadable file and that a file named twice is checked once', async () => {
  // Both were only in the README. Check the behaviour too, so the help stays true.
  const h = await run(['--help']);
  const text = h.stdout.replace(/\s+/g, ' ');
  assert.match(text, /A file that can't be read gives \{"file", "error"\}/);
  assert.match(text, /A file named more than once \(directly and through its folder, say\) is checked once/);
  const r = await run(['--json', ex('good.pdf'), './examples/good.pdf', 'does-not-exist.pdf']);
  const lines = jsonLines(r.stdout);
  assert.equal(lines.filter((l) => l.file === 'examples/good.pdf').length, 1);
  assert.deepEqual(lines.filter((l) => 'error' in l), [{ file: 'does-not-exist.pdf', error: 'No such file.' }]);
});

test('--help and the README name every environment variable the CLI reads', async () => {
  // NO_COLOR and BLACKBAR_DEBUG were read but documented nowhere.
  const src = readFileSync(cli, 'utf8');
  const names = new Set([...src.matchAll(/process\.env\.([A-Z_]+)|'([A-Z_]+)' in process\.env/g)].map((m) => m[1] ?? m[2]));
  assert.deepEqual([...names].sort(), ['BLACKBAR_DEBUG', 'GITHUB_ACTIONS', 'NO_COLOR']);
  const help = (await run(['--help'])).stdout.replace(/\s+/g, ' ');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  for (const name of names) {
    assert.ok(help.includes(name), `--help leaves out ${name}`);
    assert.ok(readme.includes(`\`${name}`), `README leaves out ${name}`);
  }
  assert.match(help, /NO_COLOR set to any non-empty value turns it off/);
  assert.match(help, /unless BLACKBAR_DEBUG is set to a non-empty value/);
  assert.match(readme, /Set `NO_COLOR` to any non-empty value to turn it off/);
  assert.match(readme, /unless `BLACKBAR_DEBUG` is set to a non-empty value/);
});

test('package.json exposes the CLI as a bin', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.bin.blackbar, 'bin/blackbar.mjs');
  for (const f of ['bin/', 'src/', 'vendor/']) assert.ok(pkg.files.includes(f));
  assert.match(readFileSync(cli, 'utf8'), /^#!\/usr\/bin\/env node\n/);
});
