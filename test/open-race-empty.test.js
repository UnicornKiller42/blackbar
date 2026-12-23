// A slow file read must not overwrite a newer open, and an empty file gets
// its own message in the app and the CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openPicked } from '../src/app.js';
import { audit } from '../src/audit.js';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

// A file whose read finishes when the test says so.
function slowFile(name, bytes) {
  let finish, fail;
  const read = new Promise((res, rej) => { finish = () => res(bytes.buffer); fail = rej; });
  return { name, arrayBuffer: () => read, finish, fail };
}

// The same wiring openFile uses in the app: one shared generation counter.
function harness() {
  let run = 0;
  const shown = [];
  const errors = [];
  const busy = [];
  const open = (file) => openPicked(file, {
    claim: () => ++run,
    isCurrent: (mine) => mine === run,
    busy: () => busy.push(file.name),
    fail: () => errors.push(file.name),
    done: (bytes) => shown.push([file.name, bytes.length]),
  });
  return { open, shown, errors, busy };
}

test('a big file that finishes reading after a newer open is dropped', async () => {
  const h = harness();
  const big = slowFile('big.pdf', new Uint8Array(1000));
  const small = slowFile('small.pdf', new Uint8Array(10));
  const first = h.open(big);
  const second = h.open(small);
  assert.deepEqual(h.busy, ['big.pdf', 'small.pdf'], 'each open shows Reading file… before its read');
  small.finish();
  await second;
  big.finish();
  await first;
  assert.deepEqual(h.shown, [['small.pdf', 10]]);
});

test('the newest open still wins when it finishes last', async () => {
  const h = harness();
  const a = slowFile('a.pdf', new Uint8Array(3));
  const b = slowFile('b.pdf', new Uint8Array(4));
  const pa = h.open(a);
  const pb = h.open(b);
  a.finish();
  await pa;
  b.finish();
  await pb;
  assert.deepEqual(h.shown, [['b.pdf', 4]]);
});

test('a failed read of an older open shows no error over the newer file', async () => {
  const h = harness();
  const old = slowFile('old.pdf', new Uint8Array(1));
  const cur = slowFile('cur.pdf', new Uint8Array(2));
  const po = h.open(old);
  const pc = h.open(cur);
  cur.finish();
  await pc;
  old.fail(new Error('gone'));
  await po;
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.shown, [['cur.pdf', 2]]);

  const lone = slowFile('lone.pdf', new Uint8Array(1));
  const pl = h.open(lone);
  lone.fail(new Error('gone'));
  await pl;
  assert.deepEqual(h.errors, ['lone.pdf']);
});

test('the app claims the open before it reads the file', () => {
  const js = readFileSync(join(root, 'src', 'app.js'), 'utf8');
  const body = js.slice(js.indexOf('export async function openPicked'));
  assert.ok(body.indexOf('claim()') < body.indexOf('arrayBuffer()'));
  assert.match(js, /busy: \(\) => showBusy\(file\.name, 'Reading file…'\)/);
});

test('an empty file says so, not that it is not a PDF', async () => {
  await assert.rejects(audit(new Uint8Array(0), { pdfjs }), { message: 'This file is empty.' });
  // The app lets audit() name an empty file before it calls a file not a PDF.
  const js = readFileSync(join(root, 'src', 'app.js'), 'utf8');
  assert.match(js, /const notPdf = bytes\.length && !looksLikePdf\(bytes\)/);
  assert.match(js, /throw new Error\(notPdf \? "This file isn't a PDF\." : plainError\(err\)\)/);
  // One byte of text is still not a PDF.
  await assert.rejects(audit(new TextEncoder().encode(' '), { pdfjs }), /not a PDF/);
});

test('the CLI reports an empty file as empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blackbar-empty-'));
  try {
    const f = join(dir, 'empty.pdf');
    writeFileSync(f, '');
    const r = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(root, 'bin', 'blackbar.mjs'), f], {
        cwd: root, env: { ...process.env, NO_COLOR: '', BLACKBAR_DEBUG: '' },
      });
      let stderr = '';
      child.stdout.resume();
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /empty\.pdf: This file is empty\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
