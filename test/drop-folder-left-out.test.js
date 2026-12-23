// A folder dropped on the page is named as a folder, not as a file that
// couldn't be opened, and the batch status line counts the dropped files
// left out because they aren't PDFs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { splitFolders, openFailText, batchStatusLine, FOLDER_TEXT } from '../src/app.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const js = readFileSync(`${root}src/app.js`, 'utf8');

const file = (name, type = '', size = 1) => ({ name, type, size });
const item = (isDirectory) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory, isFile: !isDirectory }) });
const done = (name, index, pageCount = 1) => ({ id: index, index, name, state: 'done', report: { pageCount, findings: [] } });
const failed = (index) => ({ id: index, index, name: `bad-${index}.pdf`, state: 'error', error: 'x' });

test('the drop\'s items tell folders from files', () => {
  const files = [file('a.pdf', 'application/pdf'), file('Scans', '', 0), file('b.pdf', 'application/pdf')];
  const out = splitFolders(files, [item(false), item(true), item(false)]);
  assert.deepEqual(out.files.map((f) => f.name), ['a.pdf', 'b.pdf']);
  assert.deepEqual(out.folders.map((f) => f.name), ['Scans']);
  // Items of another kind (text dragged along) are skipped.
  const mixed = splitFolders([file('Scans', '', 0)], [{ kind: 'string', webkitGetAsEntry: () => null }, item(true)]);
  assert.deepEqual(mixed.folders.map((f) => f.name), ['Scans']);
});

test('without entries every dropped thing stays a file', () => {
  const files = [file('Scans', '', 0), file('a.pdf')];
  assert.deepEqual(splitFolders(files, []).files, files);
  assert.deepEqual(splitFolders(files, [{ kind: 'file' }, { kind: 'file' }]).files, files);
  assert.deepEqual(splitFolders(files, [{ kind: 'file', webkitGetAsEntry: () => { throw new Error('x'); } }, item(false)]).files, files);
  // Items that don't line up with the files are not trusted.
  assert.deepEqual(splitFolders(files, [item(true)]).files, files);
});

test('a folder alone gets its own message', () => {
  assert.match(FOLDER_TEXT, /folder/);
  assert.doesNotMatch(FOLDER_TEXT, /couldn't be opened/);
  const body = js.slice(js.indexOf("window.addEventListener('drop'"), js.indexOf('// ---- recovered text toggle'));
  assert.match(body, /splitFolders\(/);
  assert.match(body, /dataTransfer\.items/);
  assert.match(js.slice(js.indexOf('async function openFiles'), js.indexOf('function openFile(')), /folderText\(n\)/);
});

test('a read that fails on what looks like a folder says it may be one', () => {
  assert.equal(openFailText(file('a.pdf', 'application/pdf', 1200)), "This file couldn't be opened.");
  assert.match(openFailText(file('Scans', '', 0)), /^This file couldn't be opened\. If it's a folder, /);
  assert.match(js.slice(js.indexOf('function openFile('), js.indexOf('async function openSample')), /openFailText\(file\)/);
  assert.match(js.slice(js.indexOf('async function checkMany'), js.indexOf('function renderFiles')), /openFailText\(entry\.file\)/);
});

test('the batch status line counts the dropped files left out', () => {
  const two = [done('a.pdf', 0, 3), done('b.pdf', 1, 4)];
  assert.equal(batchStatusLine(two, 2140, { notPdf: 1 }), 'Checked 2 files (7 pages) in 2.1 s. 1 file left out, not a PDF');
  assert.equal(batchStatusLine(two, 10, { notPdf: 3 }), 'Checked 2 files (7 pages) in under 0.1 s. 3 files left out, not PDFs');
  assert.equal(batchStatusLine(two, 10, { folders: 2 }), 'Checked 2 files (7 pages) in under 0.1 s. 2 folders left out');
  assert.equal(batchStatusLine([...two, failed(2)], 10, { notPdf: 1, folders: 1 }), "Checked 2 of 3 files (7 pages) in under 0.1 s. 1 couldn't be checked. 1 file left out, not a PDF. 1 folder left out");
  assert.equal(batchStatusLine([failed(0), failed(1)], 10, { notPdf: 1 }), 'None of the 2 files could be checked. 1 file left out, not a PDF. Pick one in the list to see why');
  // Nothing left out reads as before.
  assert.equal(batchStatusLine(two, 10), 'Checked 2 files (7 pages) in under 0.1 s');
  assert.equal(batchStatusLine(two, 10, { notPdf: 0, folders: 0 }), 'Checked 2 files (7 pages) in under 0.1 s');
  // The app passes the count on from openFiles to the line.
  assert.match(js.slice(js.indexOf('async function openFiles'), js.indexOf('function openFile(')), /checkMany\(pdfs, \{ notPdf: files\.length - pdfs\.length, folders: folders\.length \}\)/);
  assert.match(js.slice(js.indexOf('async function checkMany'), js.indexOf('function renderFiles')), /batchStatusLine\(list, performance\.now\(\) - t0, leftOut\)/);
});
