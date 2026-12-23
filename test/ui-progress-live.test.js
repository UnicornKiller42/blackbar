// The status bar shows "Checking page N of M…" for every page, but a screen
// reader hears the polite live region each time its text changes, so on a
// long file it read out every page number and queued them behind each other.
// Progress is now announced at most every few seconds, while the bar still
// shows every page and the final result is always announced.
// Runs app.js against a small stand-in for the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Pdf, text } from '../scripts/make-samples.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function pages(n) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesN = pdf.reserve();
  const kids = [];
  for (let i = 1; i <= n; i++) {
    const s = text(72, 700, 12, `Page ${i}`);
    const c = pdf.add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    kids.push(pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${n} >>`);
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
  const chips = [...html.matchAll(/data-sample="([^"]+)"/g)].map((m) => {
    const c = new El('', { tag: 'button' });
    c.dataset.sample = m[1];
    return c;
  });
  return {
    readyState: 'complete', body: new El('body'), title: '', activeElement: null, chips, byId,
    getElementById: (id) => byId[id] ?? null,
    querySelectorAll: (sel) => (sel === '[data-sample]' ? chips : []),
    createElement: (tag) => new El('', { tag }),
    addEventListener() {},
  };
}

/** The element a screen reader listens to: the one in a polite live region. */
function liveRegion(doc) {
  const live = Object.values(doc.byId).filter((e) => /aria-live="polite"|role="status"/.test(e.attrs.raw) && /status/.test(e.id));
  assert.equal(live.length, 1, 'one status live region');
  return live[0];
}

/** Open a sample of `n` pages through app.js and wait for its result line. */
async function runApp(n, tag) {
  const doc = fakeDocument();
  globalThis.document = doc;
  globalThis.window = { addEventListener() {} };
  globalThis.CSS = { escape: (s) => s };
  const bytes = pages(n);
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => bytes.slice().buffer });
  try {
    await import(`../src/app.js?${tag}`);
    const shown = doc.byId.status;
    const live = liveRegion(doc);
    const result = new RegExp(`^Checked ${n} pages?`);
    let watch;
    let timer;
    const done = new Promise((resolve) => { watch = setInterval(() => { if (result.test(shown.textContent)) resolve(); }, 20); });
    doc.chips[0].click();
    try {
      await Promise.race([done, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`stuck at ${shown.textContent}`)), 60000); })]);
    } finally {
      clearInterval(watch);
      clearTimeout(timer);
    }
    return { shown, live };
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.fetch;
    delete globalThis.CSS;
  }
}

test('a long file shows every page in the status bar but announces progress only now and then', async () => {
  const { shown, live } = await runApp(40, 'ui-progress-live');
  const visualPages = shown.said.filter((t) => /^Checking page \d+ of \d+…$/.test(t));
  assert.ok(visualPages.length >= 40, `the bar shows every page (${visualPages.length})`);
  assert.ok(shown !== live, 'the bar itself is not the live region');
  assert.equal(shown.attrs.raw.includes('aria-live'), false);
  const spokenPages = live.said.filter((t) => /^Checking page/.test(t));
  assert.ok(spokenPages.length >= 1 && spokenPages.length <= 3, `announced ${spokenPages.length} page updates: ${spokenPages.join(' | ')}`);
  assert.match(live.textContent, /^Checked 40 pages/, 'the final result is announced');
});

test('progress counts the pages the file has, then says the rest of the file is checked', async () => {
  const { shown, live } = await runApp(3, 'ui-progress-pages');
  const progress = shown.said.filter((t) => /^Checking/.test(t));
  assert.deepEqual(progress, ['Checking page 1 of 3…', 'Checking page 2 of 3…', 'Checking page 3 of 3…', 'Checking the rest of the file…', 'Checking the rest of the file…']);
  assert.ok(live.said.includes('Checking the rest of the file…'), 'the step after the pages is announced');
});

test('progress is announced on the first page, then at most every five seconds', async () => {
  const { progressAnnouncer } = await import('../src/app.js');
  let now = 0;
  const due = progressAnnouncer(() => now);
  const said = [];
  for (let page = 1; page <= 100; page++) {
    now = page * 300;          // 0.3 s a page
    if (due()) said.push(page);
  }
  assert.equal(said[0], 1);
  for (let i = 1; i < said.length; i++) assert.ok((said[i] - said[i - 1]) * 300 >= 5000, `pages ${said[i - 1]} and ${said[i]} too close`);
  assert.ok(said.length >= 5 && said.length <= 7, said.join(','));
});

test('progress text for one file and for a file of a batch', async () => {
  const { progressText } = await import('../src/app.js');
  // The engine counts one step per page and one for the whole-file checks;
  // `done` is the pages already read, so the page shown is the next one.
  assert.equal(progressText(0, 2), 'Checking page 1 of 1…');
  assert.equal(progressText(1, 2), 'Checking the rest of the file…');
  assert.equal(progressText(2, 2), 'Checking the rest of the file…');
  assert.equal(progressText(3, 11), 'Checking page 4 of 10…');
  assert.equal(progressText(3, 11, 'File 2 of 3'), 'File 2 of 3: checking page 4 of 10…');
  assert.equal(progressText(11, 11, 'File 2 of 3'), 'File 2 of 3: checking the rest of the file…');
});

// The verdict area is itself a polite status region, so when a file can't be
// checked it already says "This file couldn't be checked" and the reason.
// The bar still shows the reason, but the hidden live region no longer
// repeats it, so a screen reader hears it once.
test('a file that can not be checked is announced once, by the verdict', async () => {
  const doc = fakeDocument();
  globalThis.document = doc;
  globalThis.window = { addEventListener() {} };
  globalThis.CSS = { escape: (s) => s };
  const bytes = new TextEncoder().encode('not a pdf at all');
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => bytes.slice().buffer });
  try {
    await import('../src/app.js?ui-error-once');
    const shown = doc.byId.status;
    const live = liveRegion(doc);
    const reason = "This file isn't a PDF.";
    doc.chips[0].click();
    for (let i = 0; i < 500 && shown.textContent !== reason; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(shown.textContent, reason, 'the bar shows the reason');
    assert.equal(shown.dataset.tone, 'error');
    assert.equal(doc.byId['verdict-line'].textContent, "This file couldn't be checked");
    assert.equal(doc.byId['verdict-sub'].textContent, reason);
    assert.match(html, /<div role="status" aria-live="polite">\s*<p class="verdict-line" id="verdict-line"><\/p>\s*<p class="verdict-sub" id="verdict-sub"><\/p>/);
    assert.ok(!live.said.includes(reason), `the live region repeated it: ${live.said.join(' | ')}`);
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.fetch;
    delete globalThis.CSS;
  }
});
