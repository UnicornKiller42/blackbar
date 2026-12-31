// A file the web page couldn't check (not a PDF, damaged, or a folder)
// still showed the "Checks" heading and its "Show recovered text" switch
// above an empty list, though nothing had been checked; a file of a batch
// that couldn't be checked hides them. They are now out of view after any
// such error, and come back with the next checked file.
// Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Pdf, text } from '../scripts/make-samples.mjs';
import { FOLDER_TEXT } from '../src/app.js';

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
  for (const m of html.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g)) {
    byId[m[3]] = new El(m[3], { tag: m[1], raw: m[2] + m[4] });
    byId[m[3]].hidden = /\shidden(\s|$)/.test(m[2] + m[4]);
  }
  return {
    readyState: 'complete', body: new El('body'), title: '', activeElement: null, byId,
    getElementById: (id) => byId[id] ?? null,
    querySelectorAll: () => [],
    createElement: (tag) => new El('', { tag }),
    addEventListener() {},
  };
}

const blob = (bytes) => ({ arrayBuffer: async () => bytes.slice().buffer });
const file = (name, type, bytes) => ({ name, type, size: bytes.length, ...blob(bytes), slice: (a, b) => blob(bytes.slice(a, b)) });
const folder = (name) => ({ name, type: '', size: 0, arrayBuffer: async () => { throw new Error('folder'); }, slice: () => ({ arrayBuffer: async () => { throw new Error('folder'); } }) });
const item = (isDirectory) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory, isFile: !isDirectory }) });

/** Drop each list of `drops` in turn on one page of app.js, waiting until `until(doc, before, n)` holds after drop n. */
async function drop(drops, tag, until) {
  const doc = fakeDocument();
  const listeners = {};
  globalThis.document = doc;
  globalThis.window = { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } };
  globalThis.CSS = { escape: (s) => s };
  try {
    await import(`../src/app.js?${tag}`);
    for (const [n, things] of drops.entries()) {
      const before = doc.byId['status-live'].said.length;
      const e = {
        preventDefault() {},
        dataTransfer: { types: ['Files'], files: things.map((t) => t.file), items: things.map((t) => item(Boolean(t.dir))) },
      };
      for (const fn of listeners.drop) fn(e);
      const done = () => until(doc, before, n);
      for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(done(), `stuck at: ${doc.byId.status.textContent}`);
    }
    return doc;
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.CSS;
  }
}

const pdf = onePage();
const docx = new TextEncoder().encode('PK not a pdf');
const head = (doc) => doc.byId['checks-head'];
const NOT_PDF = "This file isn't a PDF.";
const checked = (d) => /^Checked 1 page/.test(d.byId.status.textContent);

test('index.html has the Checks heading the app hides', () => {
  assert.match(html, /<div class="checks-head" id="checks-head">[\s\S]*id="show-recovered"/);
});

test('a file that is not a PDF hides the Checks heading and its switch', async () => {
  const doc = await drop([[{ file: file('notes.docx', 'application/vnd', docx) }]], 'head-docx',
    (d) => d.byId.status.textContent === NOT_PDF);
  assert.equal(doc.byId['verdict-sub'].textContent, NOT_PDF);
  assert.equal(head(doc).hidden, true);
});

test('a folder dropped alone hides the Checks heading', async () => {
  const doc = await drop([[{ file: folder('Scans'), dir: true }]], 'head-folder',
    (d) => d.byId.status.textContent === FOLDER_TEXT);
  assert.equal(head(doc).hidden, true);
});

test('the heading comes back with the next checked file, and goes after an error', async () => {
  const seen = [];
  const reached = (d, n) => (n === 1 ? checked(d) : d.byId.status.textContent === (n === 0 ? NOT_PDF : FOLDER_TEXT));
  await drop([
    [{ file: file('notes.docx', 'application/vnd', docx) }],
    [{ file: file('a.pdf', 'application/pdf', pdf) }],
    [{ file: folder('Scans'), dir: true }],
  ], 'head-cycle', (d, before, n) => {
    if (!reached(d, n)) return false;
    seen[n] = d.byId['checks-head'].hidden;
    return true;
  });
  assert.deepEqual(seen, [true, false, true]);
});

test('a checked PDF shows the Checks heading', async () => {
  const doc = await drop([[{ file: file('a.pdf', 'application/pdf', pdf) }]], 'head-pdf', checked);
  assert.equal(head(doc).hidden, false);
  assert.ok(doc.byId.checks.children.length > 0, 'checks listed');
});
