// The GitHub runner reads a second, older command syntax besides "::name":
// "##[name]data" starts a workflow command anywhere on a line, not only at
// its start, and on stderr as well as stdout. Text from the PDF and file names
// must not carry it into the log in any output format.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'blackbar.mjs');
const ENV = { NO_COLOR: '', BLACKBAR_DEBUG: '', GITHUB_ACTIONS: 'true' };

function run(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...ENV } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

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

const LEGACY = /##\[/;

test('##[ from a PDF or a file name never reaches the Actions log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-legacy-'));
  try {
    const pdf = 'att ##[add-mask]x.pdf';
    const broken = '##[error]fake.pdf';
    writeFileSync(join(dir, pdf), attachmentPdf('notes ##[stop-commands]tok ##[error]pwned.txt'));
    writeFileSync(join(dir, broken), 'not a pdf');

    const text = await run(['--show-recovered', '.'], dir);
    assert.equal(text.code, 2);
    assert.match(text.stdout, /^::warning /m, 'annotations still printed');
    for (const out of [text.stdout, text.stderr]) {
      for (const line of out.split('\n')) assert.ok(!LEGACY.test(line), `command in line: ${line}`);
    }
    assert.match(text.stdout, /Attached file: notes ##\\x5bstop-commands\]tok ##\\x5berror\]pwned\.txt/);

    for (const args of [['--json'], ['--format', 'sarif']]) {
      const r = await run([...args, '.'], dir);
      assert.equal(r.code, 2);
      for (const line of `${r.stdout}\n${r.stderr}`.split('\n')) assert.ok(!LEGACY.test(line), `command in ${args}: ${line}`);
      // Machine output still carries the text as it is, once parsed.
      const data = args[0] === '--json'
        ? r.stdout.trim().split('\n').map((l) => JSON.parse(l))
        : JSON.parse(r.stdout);
      const flat = JSON.stringify(data);
      assert.ok(flat.includes('notes ##[stop-commands]tok ##[error]pwned.txt'), 'title kept in data');
      assert.ok(flat.includes(broken), 'file name kept in data');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The README tells what the command line does to odd characters. After the
// "##[" change it showed only \x01 for control characters and said JSON keeps
// the text as the file has it, though the raw --json, SARIF and --sarif file
// bytes now hold \u005b, so a grep for "##[" there finds nothing.
test('README says how ##[ is shown and written', async () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.match(readme, /`\[` of `##\[` as `\\x5b`/);
  assert.match(readme, /`--sarif` file[^.]*`\\u005b`/);
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-legacy-'));
  try {
    writeFileSync(join(dir, 'a.pdf'), attachmentPdf('n ##[error]x.txt'));
    const r = await run(['--format', 'sarif', '--sarif', 'out.sarif', 'a.pdf'], dir);
    assert.equal(r.code, 0);
    const file = readFileSync(join(dir, 'out.sarif'), 'utf8');
    assert.equal(file, r.stdout, 'the --sarif file is the log on stdout');
    assert.ok(file.includes('n ##\\u005berror]x.txt') && !file.includes('##['));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
