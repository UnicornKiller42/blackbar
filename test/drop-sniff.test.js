// A PDF saved with no extension and no MIME type is still picked from a drop
// of several files, as it is when dropped alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pickPdfs } from '../src/app.js';

const root = fileURLToPath(new URL('..', import.meta.url));

function file(name, type, text) {
  const bytes = new TextEncoder().encode(text);
  return {
    name,
    type,
    arrayBuffer: async () => bytes.buffer,
    slice: (a, b) => ({ arrayBuffer: async () => bytes.slice(a, b).buffer }),
  };
}

test('a PDF with no extension or type is picked from a drop by its header', async () => {
  const files = [
    file('a.pdf', 'application/pdf', '%PDF-1.7\n'),
    file('scan-0042', '', '%PDF-1.4\n%\xe2\xe3\n1 0 obj'),
    file('notes.txt', 'text/plain', 'hello'),
    file('README', '', 'not a pdf'),
  ];
  const picked = await pickPdfs(files);
  assert.deepEqual(picked.map((f) => f.name), ['a.pdf', 'scan-0042']);
});

test('a file that cannot be read is left out, not thrown', async () => {
  const broken = { name: 'gone', type: '', slice: () => ({ arrayBuffer: async () => { throw new Error('gone'); } }) };
  assert.deepEqual(await pickPdfs([broken, file('b.pdf', '', '%PDF-1.7')]).then((p) => p.map((f) => f.name)), ['b.pdf']);
});

test('the app picks dropped files with pickPdfs', () => {
  const js = readFileSync(`${root}src/app.js`, 'utf8');
  const body = js.slice(js.indexOf('function openFiles'), js.indexOf('function openFile('));
  assert.match(body, /await pickPdfs\(files\)/);
});
