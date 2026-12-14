// blackbar UI: wires the file picker, drag-and-drop and samples to the audit
// engine, renders the verdict and checks, and drives the page viewer.
// The PDF bytes are only ever held in memory; nothing is stored or sent.

// The engine comes first so any polyfills it installs are in place before
// pdf.js evaluates.
import { audit } from './audit.js';
import { Viewer } from './viewer.js';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
}

/** Fixed check order (matches the engine contract). */
export const CHECK_ORDER = ['under-box', 'unapplied', 'revisions', 'hidden', 'metadata', 'attachments', 'widths'];

const CHECK_INFO = {
  'under-box': { name: 'Text under boxes', about: 'Text that is still in the file underneath a black box.' },
  unapplied: { name: 'Unapplied redactions', about: 'Redaction marks that were drawn but never applied.' },
  revisions: { name: 'Earlier versions', about: 'Earlier saved versions of the file kept after the redaction.' },
  hidden: { name: 'Hidden text', about: 'White, tiny, off-page or hidden-layer text.' },
  metadata: { name: 'Metadata', about: 'Author, title, comments and other document properties.' },
  attachments: { name: 'Attachments', about: 'Files embedded inside the PDF.' },
  widths: { name: 'Box widths', about: 'How many characters each box could hide. It never guesses words.' },
};

const GLYPH = { leak: '✕', warn: '!', pass: '✓', na: '–' };
const STATUS_WORD = { leak: 'leak', warn: 'warning', pass: 'passed', na: 'not applicable' };

export const SAMPLE_CASE_FILE = 'examples/case-file.pdf';

export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Sort the report's checks into the fixed order, filling any that are missing. */
export function orderedChecks(report) {
  const byId = new Map((report.checks || []).map((c) => [c.id, c]));
  return CHECK_ORDER.map((id) => {
    const c = byId.get(id);
    return {
      id,
      name: c?.name || CHECK_INFO[id].name,
      status: c?.status || 'na',
      count: Number.isFinite(c?.count) ? c.count : 0,
    };
  });
}

// The one-line verdict. The strongest positive is "No leaks found by these checks".
export function verdictFor(report) {
  const findings = report.findings || [];
  const leaks = findings.filter((f) => f.severity === 'leak');
  const warns = findings.filter((f) => f.severity === 'warn');
  if (leaks.length) {
    const pages = new Set(leaks.filter((f) => f.page != null).map((f) => f.page));
    const offPage = leaks.some((f) => f.page == null);
    let line = plural(leaks.length, 'leak');
    if (pages.size) line += ` on ${plural(pages.size, 'page')}`;
    if (offPage) line += pages.size ? ' and in the file data' : ' in the file data';
    const sub = warns.length
      ? `Plus ${plural(warns.length, 'warning')} to review. Fix the leaks in the source file, then check again.`
      : 'Fix them in the source file, then check the new file again.';
    return { tone: 'leak', line, sub };
  }
  if (warns.length) {
    return {
      tone: 'warn',
      line: `No leaks, ${plural(warns.length, 'warning')} to review`,
      sub: 'A warning is worth a look before publishing; it is not a confirmed leak.',
    };
  }
  return {
    tone: 'pass',
    line: 'No leaks found by these checks',
    sub: "These checks don't read scanned images, and can't judge what the visible words themselves reveal.",
  };
}

export function statusLine(report, ms) {
  const n = report.pageCount ?? (report.pages || []).length;
  if (ms < 50) return `Checked ${plural(n, 'page')} in under 0.1 s`;
  const secs = (ms / 1000).toFixed(1);
  return `Checked ${plural(n, 'page')} in ${secs} s`;
}

/** Turn whatever went wrong into one plain sentence. */
export function plainError(err) {
  const name = err?.name || '';
  if (name === 'PasswordException') return 'This PDF is password-protected. Check an unlocked copy instead.';
  if (name === 'InvalidPDFException') return "This file couldn't be read as a PDF. It may be damaged.";
  const msg = typeof err?.message === 'string' ? err.message.trim() : '';
  if (msg && msg.length < 200 && !/^[A-Za-z]+Error\b|undefined|null|\bat\b.*:\d+/.test(msg)) return msg;
  return "This file couldn't be checked. It may be damaged or use a feature blackbar can't read.";
}

export function looksLikePdf(bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

function init() {
  const $ = (id) => document.getElementById(id);
  const el = {
    body: document.body,
    filename: $('filename'),
    fileInput: $('file-input'),
    openBtn: $('open-pdf'),
    sampleBtn: $('try-sample'),
    dropzone: $('dropzone'),
    empty: $('empty'),
    panel: $('checks-panel'),
    verdict: $('verdict'),
    verdictLine: $('verdict-line'),
    verdictSub: $('verdict-sub'),
    checks: $('checks'),
    showRecovered: $('show-recovered'),
    viewerEl: $('viewer'),
    pages: $('pages'),
    status: $('status'),
  };

  const viewer = new Viewer(el.pages, el.viewerEl, { onMarkClick: focusFinding });
  let run = 0;          // generation counter: a newer file cancels the older UI work
  let report = null;

  // ---- status -------------------------------------------------------------
  function setStatus(text, tone = '') {
    el.status.textContent = text;
    if (tone) el.status.dataset.tone = tone;
    else delete el.status.dataset.tone;
  }

  // ---- opening files ------------------------------------------------------
  el.openBtn.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', async () => {
    const file = el.fileInput.files?.[0];
    el.fileInput.value = '';
    if (file) openFile(file);
  });

  el.sampleBtn.addEventListener('click', () => openSample(SAMPLE_CASE_FILE));
  for (const chip of document.querySelectorAll('[data-sample]')) {
    chip.addEventListener('click', () => openSample(chip.dataset.sample));
  }

  async function openFile(file) {
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      showError(file.name, "This file couldn't be opened.");
      return;
    }
    check(bytes, file.name);
  }

  async function openSample(path) {
    const name = path.split('/').pop();
    const mine = ++run;
    showBusy(name, 'Loading sample…');
    let bytes;
    try {
      const res = await fetch(new URL(`../${path}`, import.meta.url), { cache: 'no-cache' });
      if (!res.ok) throw new Error(String(res.status));
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch {
      if (mine === run) showError(name, `Couldn't load the sample file (${name}).`);
      return;
    }
    if (mine === run) check(bytes, name);
  }

  // ---- drag and drop anywhere --------------------------------------------
  let dragDepth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    el.body.classList.add('is-dragging');
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.body.classList.remove('is-dragging');
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    el.body.classList.remove('is-dragging');
    const files = Array.from(e.dataTransfer.files || []);
    const file = files.find((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) || files[0];
    if (file) openFile(file);
  });

  // ---- recovered text toggle ---------------------------------------------
  el.showRecovered.addEventListener('change', () => {
    el.body.classList.toggle('show-recovered', el.showRecovered.checked);
  });

  // ---- states -------------------------------------------------------------
  function showWorkspace(name) {
    el.body.classList.remove('is-empty');
    el.empty.hidden = true;
    el.panel.hidden = false;
    el.filename.textContent = name;
    el.filename.title = name;
    document.title = `${name} · blackbar`;
    el.showRecovered.checked = false;
    el.body.classList.remove('show-recovered');
  }

  function showBusy(name, text) {
    showWorkspace(name);
    viewer.destroy();
    el.viewerEl.hidden = true;
    report = null;
    el.verdict.dataset.tone = 'busy';
    el.verdictLine.textContent = 'Checking…';
    el.verdictSub.textContent = '';
    el.checks.replaceChildren();
    setStatus(text);
  }

  function showError(name, message) {
    showWorkspace(name);
    viewer.destroy();
    el.viewerEl.hidden = true;
    report = null;
    el.verdict.dataset.tone = 'none';
    el.verdictLine.textContent = "This file couldn't be checked";
    el.verdictSub.textContent = message;
    el.checks.replaceChildren();
    setStatus(message, 'error');
  }

  async function check(bytes, name) {
    const mine = ++run;
    showBusy(name, 'Reading file…');
    if (!looksLikePdf(bytes)) {
      showError(name, "This file isn't a PDF.");
      return;
    }
    const t0 = performance.now();
    let result;
    try {
      result = await audit(bytes, {
        pdfjs,
        onProgress(done, total) {
          if (mine === run && total) setStatus(`Checking page ${Math.min(done, total)} of ${total}…`);
        },
      });
    } catch (err) {
      if (mine === run) showError(name, plainError(err));
      return;
    }
    if (mine !== run) return;
    report = result;
    const ms = Number.isFinite(result.stats?.ms) ? result.stats.ms : performance.now() - t0;
    renderReport(result);
    setStatus(statusLine(result, ms));

    el.viewerEl.hidden = false;
    el.viewerEl.scrollTop = 0;
    try {
      await viewer.load(bytes, pdfjs, result);
    } catch (err) {
      if (mine !== run) return;
      el.viewerEl.hidden = true;
      setStatus(`${statusLine(result, ms)}. The pages couldn't be drawn: ${plainError(err)}`, 'error');
    }
  }

  // ---- rendering the report ----------------------------------------------
  function renderReport(r) {
    const v = verdictFor(r);
    el.verdict.dataset.tone = v.tone;
    el.verdictLine.textContent = v.line;
    el.verdictSub.textContent = v.sub;

    const findings = r.findings || [];
    const items = orderedChecks(r).map((c) => {
      const mine = findings.map((f, i) => [f, i]).filter(([f]) => f.check === c.id);
      return renderCheck(c, mine);
    });
    el.checks.replaceChildren(...items);
  }

  function renderCheck(c, list) {
    const li = document.createElement('li');
    li.className = 'check';
    li.dataset.check = c.id;
    li.dataset.status = c.status;

    const bodyId = `check-body-${c.id}`;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'check-row';
    row.setAttribute('aria-controls', bodyId);
    const expanded = c.status === 'leak';
    row.setAttribute('aria-expanded', String(expanded));

    const glyph = span('glyph', GLYPH[c.status] || GLYPH.na);
    glyph.setAttribute('aria-hidden', 'true');
    const name = span('check-name', c.name);
    const count = span('check-count', c.status === 'na' ? '' : String(c.count));
    const sr = span('visually-hidden', `, ${STATUS_WORD[c.status] || c.status}${c.status === 'na' ? '' : `, ${c.count} found`}`);
    const chev = span('chev');
    chev.setAttribute('aria-hidden', 'true');
    name.append(sr);
    row.append(glyph, name, count, chev);

    const body = document.createElement('div');
    body.className = 'check-body';
    body.id = bodyId;
    body.hidden = !expanded;

    const about = document.createElement('p');
    about.className = 'check-empty';
    about.textContent = CHECK_INFO[c.id].about;
    body.append(about);

    if (list.length) {
      const ul = document.createElement('ul');
      ul.className = 'findings';
      for (const [f, i] of list) ul.append(renderFinding(f, i));
      body.append(ul);
    } else {
      const none = document.createElement('p');
      none.className = 'check-empty';
      none.textContent = c.status === 'na' ? 'Not applicable to this file.' : 'Nothing found.';
      body.append(none);
    }

    row.addEventListener('click', () => setExpanded(li, row.getAttribute('aria-expanded') !== 'true'));
    li.append(row, body);
    return li;
  }

  function renderFinding(f, index) {
    const li = document.createElement('li');
    li.className = 'finding';
    li.dataset.severity = f.severity === 'leak' ? 'leak' : 'warn';
    li.dataset.index = String(index);

    const head = document.createElement(f.page != null ? 'button' : 'div');
    head.className = 'finding-head';
    head.dataset.index = String(index);
    const chip = span('page-chip', f.page != null ? `p.${f.page}` : 'file');
    chip.setAttribute('aria-label', f.page != null ? `Page ${f.page}` : 'Whole file');
    head.append(chip, span('finding-title', f.title || ''));
    if (f.page != null) {
      head.type = 'button';
      head.title = `Show on page ${f.page}`;
      head.addEventListener('click', () => viewer.showFinding(index));
    }
    li.append(head);

    if (f.detail) {
      const p = document.createElement('p');
      p.className = 'finding-detail';
      p.textContent = f.detail;
      if (Number.isFinite(f.chars)) {
        p.append(' ', span('chars', `Fits about ${plural(Math.round(f.chars), 'character')}.`));
      }
      li.append(p);
    } else if (Number.isFinite(f.chars)) {
      const p = document.createElement('p');
      p.className = 'finding-detail';
      p.append(span('chars', `Fits about ${plural(Math.round(f.chars), 'character')}.`));
      li.append(p);
    }

    if (f.fix) {
      const p = document.createElement('p');
      p.className = 'finding-fix';
      p.append(span('label', 'How to fix'), document.createTextNode(f.fix));
      li.append(p);
    }

    if (typeof f.recovered === 'string' && f.recovered.length) {
      const pre = document.createElement('p');
      pre.className = 'recovered';
      pre.textContent = f.recovered;
      li.append(pre);
    }
    return li;
  }

  function setExpanded(li, open) {
    const row = li.querySelector('.check-row');
    const body = li.querySelector('.check-body');
    row.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
  }

  /** Overlay clicked: open the finding's check, then focus the finding. */
  function focusFinding(index) {
    const f = report?.findings?.[index];
    if (!f) return;
    const li = el.checks.querySelector(`.check[data-check="${CSS.escape(f.check)}"]`);
    if (!li) return;
    setExpanded(li, true);
    const target = li.querySelector(`.finding-head[data-index="${index}"]`);
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  // ---- offline shell -------------------------------------------------------
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register(new URL('../sw.js', import.meta.url)).catch(() => {});
  }
}

function span(cls, text) {
  const s = document.createElement('span');
  if (cls) s.className = cls;
  if (text != null) s.textContent = text;
  return s;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
}
