// When fewer than two PDFs are dropped with other files or folders, the one
// file opens on its own; the status now says how many of the rest were left
// out, as the batch status line does. Several folders dropped alone are
// counted, and the headline above a folder no longer calls it a file.
// Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Pdf, text } from '../scripts/make-samples.mjs';
import { leftOutText, withLeftOut, folderText, folderHeadline, FOLDER_TEXT, batchStatusLine } from '../src/app.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function onePage() {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const s = text(72, 700, 12, 'Page 1');
  const c = pdf.add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  const page = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

class El {
  constructor(id = '', attrs = {}) {
    this.id = id;
    this.hidden = false;
    this.dataset = {};
    this.style = {};
    this.attrs = { ...attrs };
    this.children = [];
    this.parent = null;
    this.said = [];
    this._text = '';
    this.listeners = {};
    const cls = new Set();
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => (on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c), contains: (c) => cls.has(c) };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); this.said.push(this._text); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ type: 'click' }); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...cs) { for (const c of cs) if (c instanceof El) { c.parent = this; this.children.push(c); } }
  replaceChildren(...cs) { this.children = []; this.append(...cs); }
  contains(x) { for (let n = x; n; n = n.parent) if (n === this) return true; return false; }
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {}
}

function fakeDocument() {
  const byId = {};
  for (const m of html.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g)) byId[m[3]] = new El(m[3], { tag: m[1], raw: m[2] + m[4] });
  return {
    readyState: 'complete', body: new El('body'), title: '', activeElement: null, byId,
    getElementById: (id) => byId[id] ?? null,
    querySelectorAll: () => [],
    createElement: (tag) => new El('', { tag }),
    addEventListener() {},
  };
}

const liveRegion = (doc) => Object.values(doc.byId).find((e) => /aria-live="polite"|role="status"/.test(e.attrs.raw) && /status/.test(e.id));

const blob = (bytes) => ({ arrayBuffer: async () => bytes.slice().buffer });
const file = (name, type, bytes) => ({ name, type, size: bytes.length, ...blob(bytes), slice: (a, b) => blob(bytes.slice(a, b)) });
const folder = (name) => ({ name, type: '', size: 0, arrayBuffer: async () => { throw new Error('folder'); }, slice: () => ({ arrayBuffer: async () => { throw new Error('folder'); } }) });
const item = (isDirectory) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory, isFile: !isDirectory }) });

/** Drop `things` on app.js's page and wait until `until(doc)` holds. */
async function drop(things, tag, until) {
  const doc = fakeDocument();
  const listeners = {};
  globalThis.document = doc;
  globalThis.window = { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } };
  globalThis.CSS = { escape: (s) => s };
  try {
    await import(`../src/app.js?${tag}`);
    const e = {
      preventDefault() {},
      dataTransfer: { types: ['Files'], files: things.map((t) => t.file), items: things.map((t) => item(Boolean(t.dir))) },
    };
    for (const fn of listeners.drop) fn(e);
    for (let i = 0; i < 1000 && !until(doc); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(until(doc), `stuck at: ${doc.byId.status.textContent}`);
    return doc;
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.CSS;
  }
}

const pdf = onePage();
const docx = new TextEncoder().encode('PK not a pdf');

test('the left-out counts read as in the batch status line', () => {
  assert.equal(leftOutText({}), '');
  assert.equal(leftOutText({ notPdf: 0, folders: 0 }), '');
  assert.equal(leftOutText({ notPdf: 1 }), '1 file left out, not a PDF');
  assert.equal(leftOutText({ notPdf: 2, folders: 1 }), '2 files left out, not PDFs. 1 folder left out');
  assert.equal(leftOutText({ folders: 3 }), '3 folders left out');
  const two = [{ state: 'done', report: { pageCount: 1, findings: [] } }, { state: 'done', report: { pageCount: 1, findings: [] } }];
  assert.ok(batchStatusLine(two, 10, { notPdf: 2, folders: 1 }).endsWith(`. ${leftOutText({ notPdf: 2, folders: 1 })}`));
  // Added to a status line, or to a sentence that ends with a full stop.
  assert.equal(withLeftOut('Checked 1 page in under 0.1 s', { folders: 1 }), 'Checked 1 page in under 0.1 s. 1 folder left out');
  assert.equal(withLeftOut("This file isn't a PDF.", { folders: 1 }), "This file isn't a PDF. 1 folder left out.");
  assert.equal(withLeftOut('Checked 1 page in under 0.1 s', {}), 'Checked 1 page in under 0.1 s');
  assert.equal(withLeftOut("This file isn't a PDF.", undefined), "This file isn't a PDF.");
});

test('one folder or several are named as folders, with a headline that fits', () => {
  assert.equal(folderText(1), FOLDER_TEXT);
  assert.equal(folderText(3), 'These 3 are folders, and blackbar opens only files. Drop or open the PDFs inside them instead.');
  assert.equal(folderHeadline(1), "A folder can't be checked");
  assert.equal(folderHeadline(2), "Folders can't be checked");
});

test('one PDF dropped with another file and a folder says both were left out', async () => {
  const doc = await drop([{ file: file('a.pdf', 'application/pdf', pdf) }, { file: file('notes.docx', 'application/vnd', docx) }, { file: folder('Scans'), dir: true }],
    'drop-one-pdf', (d) => /^Checked 1 page/.test(d.byId.status.textContent));
  // The stand-in can't draw pages, so the line set once the check is done.
  const line = doc.byId.status.said.find((t) => /^Checked/.test(t));
  assert.match(line, /^Checked 1 page in .+ s\. 1 file left out, not a PDF\. 1 folder left out$/);
  assert.ok(liveRegion(doc).said.includes(line), 'announced');
});

test('one PDF dropped alone reads as before', async () => {
  const doc = await drop([{ file: file('a.pdf', 'application/pdf', pdf) }], 'drop-one-alone', (d) => /^Checked 1 page/.test(d.byId.status.textContent));
  assert.match(doc.byId.status.said.find((t) => /^Checked/.test(t)), /^Checked 1 page in .+ s$/);
});

test('one other file dropped with a folder says the folder was left out', async () => {
  const reason = "This file isn't a PDF. 1 folder left out.";
  const doc = await drop([{ file: file('notes.docx', 'application/vnd', docx) }, { file: folder('Scans'), dir: true }],
    'drop-docx-folder', (d) => d.byId.status.textContent === reason);
  assert.equal(doc.byId['verdict-line'].textContent, "This file couldn't be checked");
  assert.equal(doc.byId['verdict-sub'].textContent, reason);
});

test('several folders dropped alone are counted', async () => {
  const doc = await drop([{ file: folder('Scans'), dir: true }, { file: folder('Other'), dir: true }, { file: folder('Old'), dir: true }],
    'drop-folders', (d) => d.byId.status.textContent === folderText(3));
  assert.equal(doc.byId['verdict-line'].textContent, "Folders can't be checked");
  assert.equal(doc.byId['verdict-sub'].textContent, folderText(3));
  assert.equal(doc.byId.filename.textContent, '3 folders');
});

test('one folder dropped alone has a folder headline', async () => {
  const doc = await drop([{ file: folder('Scans'), dir: true }], 'drop-folder', (d) => d.byId.status.textContent === FOLDER_TEXT);
  assert.equal(doc.byId['verdict-line'].textContent, "A folder can't be checked");
  assert.equal(doc.byId.filename.textContent, 'Scans');
});
