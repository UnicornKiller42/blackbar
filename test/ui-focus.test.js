// Keyboard focus when a check starts: the Samples chips and the drop zone sit
// in the start screen, which is hidden as soon as a file opens. Focus must not
// be left on a hidden button (browsers drop it to the page body, so a keyboard
// or screen-reader user starts again from the top). It moves to the verdict.
// Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

class El {
  constructor(id = '', attrs = {}) {
    this.id = id;
    this.hidden = false;
    this.dataset = {};
    this.style = {};
    this.attrs = { ...attrs };
    this.children = [];
    this.parent = null;
    this.textContent = '';
    this.listeners = {};
    const cls = new Set();
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => (on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c), contains: (c) => cls.has(c) };
  }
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
  // Only elements a browser lets focus: controls, and anything with a tabindex.
  focus() { if (/^(button|a|input)$/.test(this.attrs.tag) || this.attrs.tabindex != null) globalThis.document.activeElement = this; }
  get shown() { for (let n = this; n; n = n.parent) if (n.hidden) return false; return true; }
}

// The ids app.js looks up, read from index.html with their tabindex.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function fakeDocument() {
  const byId = {};
  const body = new El('body');
  for (const m of html.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g)) {
    const attrs = { tag: m[1] };
    const tab = /tabindex="([^"]+)"/.exec(m[2] + m[4]);
    if (tab) attrs.tabindex = tab[1];
    byId[m[3]] = new El(m[3], attrs);
  }
  // The start screen holds the drop zone and the sample chips.
  const empty = byId.empty;
  empty.append(byId.dropzone);
  const chips = [...html.matchAll(/data-sample="([^"]+)"/g)].map((m) => {
    const c = new El('', { tag: 'button' });
    c.dataset.sample = m[1];
    empty.append(c);
    return c;
  });
  byId.verdict.append(byId['verdict-line'], byId['verdict-sub'], byId.export);
  byId['checks-panel'].append(byId.files, byId.verdict, byId['checks-head'], byId.checks);
  body.append(byId.empty, byId['checks-panel'], byId.viewer, byId.status);
  return {
    readyState: 'complete', body, title: '', activeElement: body, chips,
    getElementById: (id) => byId[id] ?? null,
    querySelectorAll: (sel) => (sel === '[data-sample]' ? chips : []),
    createElement: (tag) => new El('', { tag }),
    addEventListener() {},
  };
}

test('focus moves from a sample chip to the verdict when the start screen hides', async () => {
  const doc = fakeDocument();
  globalThis.document = doc;
  globalThis.window = { addEventListener() {} };
  globalThis.fetch = () => new Promise(() => {}); // the sample never arrives: stay on "Checking…"
  try {
    await import('../src/app.js?ui-focus');
    const chip = doc.chips[0];
    chip.focus();
    assert.equal(doc.activeElement, chip);
    chip.click();
    assert.equal(doc.getElementById('empty').hidden, true);
    assert.ok(doc.activeElement !== doc.body && doc.activeElement.shown, `focus left on ${doc.activeElement.id || doc.activeElement.attrs.tag}, which is hidden`);
    assert.equal(doc.activeElement, doc.getElementById('verdict'));
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.fetch;
  }
});
