// Folders dropped alone on the empty start page showed their message only in
// the verdict, a live region that came into view in the same moment, which
// screen readers often skip, so nothing was read out; dropping the same
// folder again changed no words. The hidden status region now says it too.
// Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Pdf, text } from '../scripts/make-samples.mjs';
import { folderText, folderHeadline, FOLDER_TEXT } from '../src/app.js';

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

const liveRegion = (doc) => Object.values(doc.byId).find((e) => /aria-live="polite"|role="status"/.test(e.attrs.raw) && /status/.test(e.id));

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
const live = (doc) => doc.byId['status-live'];
const newSaid = (doc, before) => live(doc).said.slice(before);

test('the start page hides the verdict until a file is opened', () => {
  assert.match(html, /<aside[^>]*id="checks-panel"[^>]*\shidden>/);
});

test('one folder dropped on the empty page is announced, and again when dropped twice', async () => {
  const said = `${folderHeadline(1)}. ${FOLDER_TEXT}`;
  const doc = await drop([[{ file: folder('Scans'), dir: true }], [{ file: folder('Scans'), dir: true }]], 'a11y-folder',
    (d, before) => newSaid(d, before).length > 0);
  assert.equal(doc.byId['checks-panel'].hidden, false);
  assert.equal(doc.byId['verdict-sub'].textContent, FOLDER_TEXT);
  const heard = live(doc).said.filter((t) => t);
  assert.deepEqual(heard, [said, `${said}\u00a0`]);
});

test('several folders dropped on the empty page are announced', async () => {
  const doc = await drop([[{ file: folder('Scans'), dir: true }, { file: folder('Old'), dir: true }]], 'a11y-folders',
    (d, before) => newSaid(d, before).length > 0);
  assert.equal(live(doc).textContent, `${folderHeadline(2)}. ${folderText(2)}`);
});

test('an error after "Reading file…" is left to the verdict, as before', async () => {
  const reason = "This file isn't a PDF.";
  const doc = await drop([[{ file: file('notes.docx', 'application/vnd', docx) }]], 'a11y-docx',
    (d) => d.byId.status.textContent === reason);
  assert.equal(doc.byId['verdict-sub'].textContent, reason);
  assert.ok(!live(doc).said.some((t) => t.includes(reason)), 'not said twice');
  assert.equal(live(doc).textContent, 'Reading file…');
});

test('a folder dropped after a checked PDF is left to the verdict, whose words change', async () => {
  const doc = await drop([[{ file: file('a.pdf', 'application/pdf', pdf) }], [{ file: folder('Scans'), dir: true }]], 'a11y-pdf-folder',
    (d, before, n) => (n === 0 ? /^Checked 1 page/.test(d.byId.status.textContent) : d.byId.status.textContent === FOLDER_TEXT));
  assert.equal(doc.byId['verdict-sub'].textContent, FOLDER_TEXT);
  assert.ok(!live(doc).said.some((t) => t.includes(FOLDER_TEXT)), 'not said twice');
});
