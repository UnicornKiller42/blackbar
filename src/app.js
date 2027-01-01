// blackbar UI: wires the file picker, drag-and-drop and samples to the audit
// engine, renders the verdict and checks, and drives the page viewer.
// The PDF bytes are only ever held in memory; nothing is stored or sent.

// The engine comes first so any polyfills it installs are in place before
// pdf.js evaluates.
import { audit } from './audit.js';
import { Viewer, markRects } from './viewer.js';
import { showBidi } from './bidi.js';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  pinWorker(pdfjs.GlobalWorkerOptions);
}

// pdf.js starts a new worker from workerSrc for every file it opens, so the
// worker file was fetched again long after the page loaded. Once a newer
// copy of the site was deployed, the service worker took over the open tab
// and answered that fetch from its new cache: a tab still running the old
// pdf.js got the new worker, and every file failed with pdf.js's "API
// version does not match the Worker version" as if the PDF were damaged.
// The worker file is read once, as the page loads alongside pdf.js itself,
// and every worker starts from that copy. Where the copy can't be made, or
// the browser can't start a module worker from it (pdf.js then loads the
// worker file on the page instead, which a blob: URL isn't allowed to be),
// workerSrc stays the file's own address.
export async function pinWorker(opts, env = globalThis) {
  const { fetch, Blob, Worker } = env;
  const url = opts.workerSrc;
  const URLs = env.URL;
  if (typeof fetch !== 'function' || typeof Blob !== 'function' || typeof Worker !== 'function' || !URLs?.createObjectURL) return false;
  try {
    const probe = URLs.createObjectURL(new Blob([''], { type: 'text/javascript' }));
    try {
      new Worker(probe, { type: 'module' }).terminate();
    } finally {
      URLs.revokeObjectURL?.(probe);
    }
    const res = await fetch(url);
    if (!res?.ok) return false;
    const blob = new Blob([await res.arrayBuffer()], { type: 'text/javascript' });
    if (opts.workerSrc !== url) return false;
    opts.workerSrc = URLs.createObjectURL(blob);
    return true;
  } catch {
    return false;
  }
}

/** Fixed check order (matches the engine contract). */
export const CHECK_ORDER = ['under-box', 'unapplied', 'revisions', 'hidden', 'outside', 'metadata', 'attachments', 'widths'];

const CHECK_INFO = {
  'under-box': { name: 'Text under boxes', about: 'Text, form fields and comments still in the file under a black box or pasted image, or printed in the colour of its box, and pages too damaged, too deeply nested or too busy to read in full.' },
  unapplied: { name: 'Unapplied redactions', about: 'Redaction marks that were drawn but never applied, and dark annotations or form fields laid over text.' },
  revisions: { name: 'Earlier versions', about: 'Earlier saved versions of the file kept after the redaction, with their words and images, old page content no page draws any more, page thumbnails drawn before it, and files cut off or damaged at the end.' },
  hidden: { name: 'Hidden text', about: 'White, invisible, faint, tiny, squeezed, clipped, off-page or hidden-layer text, white text on white pictures, text in fonts that draw nothing, and form field values drawn in white.' },
  outside: { name: 'Text outside the page', about: 'Bookmarks, comments, form fields, tags, links, scripts, page labels, named destinations and document properties that hold words no page shows.' },
  metadata: { name: 'Metadata', about: 'Author, title, subject, keywords and other document properties, and the XMP metadata copy of them.' },
  attachments: { name: 'Attachments', about: 'Files embedded in the PDF or pinned to a page, and embedded files the attachment list leaves out.' },
  widths: { name: 'Box widths', about: 'How many characters each box could hide. It never guesses words.' },
};

const GLYPH = { leak: '✕', warn: '!', pass: '✓', na: '–' };
const STATUS_WORD = { leak: 'leak', warn: 'warning', pass: 'passed', na: 'not applicable' };

export const SAMPLE_CASE_FILE = 'examples/case-file.pdf';

export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// The "Fits about N characters." note for a box widths finding, or '' when
// the finding's own text already gives the count, as the engine's detail
// ("room for about 9 characters, spaces included") does.
export function charsNote(f) {
  if (!Number.isFinite(f?.chars)) return '';
  const count = plural(Math.round(f.chars), 'character');
  if (typeof f.detail === 'string' && f.detail.toLowerCase().includes(`about ${count}`)) return '';
  return `Fits about ${count}.`;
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

// Plain sentences under the verdict line: what the result means and what to
// do next, for someone who has never used blackbar.
export const VERDICT_TEXT = {
  leak: 'Hidden text can still be copied out of this file; click a finding below to see where it is on the page and what it says, then fix the source file and check again.',
  leakScan: "The scan's text layer (the searchable text a scanner adds) still holds words under a black bar, so anyone can copy them out; click the finding below to see where and what, then fix the source file and check again.",
  leakScanMany: "The scan's text layer (the searchable text a scanner adds) still holds words under black bars, so anyone can copy them out; click a finding below to see where and what, then fix the source file and check again.",
  warn: 'No leak was found, but blackbar can\'t judge some spots on its own; open each warning below to see what it found and why, and decide for yourself before you publish.',
  warnScanBar: "No leak was found: the scan's text layer (the searchable text a scanner adds) holds only stray characters under the bar, but it is still in the file, so read the warning below before you publish.",
  warnScan: "No leak was found: the scan's text layer (the searchable text a scanner adds) holds only stray characters under the bars, but it is still in the file, so read the warning below before you publish.",
  warnScanMany: "No leak was found: the scan's text layer (the searchable text a scanner adds) holds only stray characters under the bars, but it is still in the file, so read the warnings below before you publish.",
  incomplete: "Part of this file couldn't be read, so blackbar checked only the rest and found no leak there; open the warnings below, then get a complete copy of the file and check that before you publish.",
  pass: "No hidden text could be copied out from under boxes or lines, earlier versions, hidden text, text outside the page, metadata or attachments; in scanned images they only look for black or grey bars and white-out, and can't judge what the visible words give away.",
};

const isScanLeak = (f) => /^Words under a black bar in a scanned page/i.test(f.title || '');
const isScanNoise = (f) => /^Scanned page: nothing readable/i.test(f.title || '');
// The sentence for scan warnings: one warning per page, each of 1 or more
// bars ("under 2 black bars"), black, grey or both.
function warnScanText(warns) {
  if (warns.length > 1) return VERDICT_TEXT.warnScanMany;
  return /^Scanned page: nothing readable under 1 /i.test(warns[0].title) ? VERDICT_TEXT.warnScanBar : VERDICT_TEXT.warnScan;
}
// Findings that say part of the file was never read, so a clean result
// covers only the rest of it.
const isUnread = (f) => /^File is cut off or damaged at the end$|^Page \d+ is damaged and could only be read in part$|^Page \d+ nests content too deep to read in full$|^Page \d+ has too many drawing instructions to read$|^Pages left out of the page count$|^Parts of the file were too tangled to read in full$/.test(f.title || '');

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
    // A scan gives one leak per bar, and one warning per page of bars.
    const scan = leaks.length === 1 ? VERDICT_TEXT.leakScan : VERDICT_TEXT.leakScanMany;
    let sub = leaks.every(isScanLeak) ? scan : VERDICT_TEXT.leak;
    if (warns.length) sub += ` There ${warns.length === 1 ? 'is' : 'are'} also ${plural(warns.length, 'warning')} to look at.`;
    return { tone: 'leak', line, sub };
  }
  if (warns.some(isUnread)) {
    return { tone: 'warn', line: `Check incomplete, ${plural(warns.length, 'warning')} to review`, sub: VERDICT_TEXT.incomplete };
  }
  if (warns.length) {
    return {
      tone: 'warn',
      line: `No leaks, ${plural(warns.length, 'warning')} to review`,
      sub: warns.every(isScanNoise) ? warnScanText(warns) : VERDICT_TEXT.warn,
    };
  }
  return { tone: 'pass', line: 'No leaks found by these checks', sub: VERDICT_TEXT.pass };
}

/** The label above a finding's recovered text: where the text was found. */
export function recoveredLabel(f) {
  const many = Array.isArray(f?.rects) && f.rects.length > 1;
  if (f?.check === 'under-box') {
    if (/\bblock of lines\b/i.test(f.title || '')) return 'Text found under the lines:';
    if (/\blines?\b/i.test(f.title || '')) return 'Text found under the line:';
    if (/\bbars?\b/i.test(f.title || '') || Array.isArray(f.rects)) return `Text found under the ${many ? 'bars' : 'bar'}:`;
    return 'Text found under the box:';
  }
  if (f?.check === 'unapplied') {
    if (/form field over text/i.test(f.title || '')) return 'Text found under the form field:';
    return /annotation over text/i.test(f.title || '') ? 'Text found under the annotation:' : 'Text found under the redaction mark:';
  }
  if (f?.check === 'revisions') return /^Unused page content/.test(f.title || '') ? 'Text found in the unused content:' : 'Text found in the earlier version:';
  if (f?.check === 'hidden' && /\bform field\b/i.test(f.title || '')) return 'Text found in the form field:';
  return 'Text found in the file:';
}

/**
 * Says when page progress is due to be read out: on the first page, then at
 * most once every `every` ms. A polite live region reads every change, so a
 * message per page would queue hundreds of page numbers on a long file.
 */
export function progressAnnouncer(now = () => performance.now(), every = 5000) {
  let last = -Infinity;
  return () => {
    const t = now();
    if (t - last < every) return false;
    last = t;
    return true;
  };
}

/**
 * The status text for audit progress. The engine counts one step per page
 * and a last one for the checks of the whole file (earlier versions,
 * metadata, attachments), so `total` is one more than the page count.
 * `done` counts the pages already read (0 before the first), so the page
 * being read is the one after them. `prefix` names the file of a batch
 * ("File 2 of 3").
 */
export function progressText(done, total, prefix = '') {
  const pages = total - 1;
  const text = done < pages ? `checking page ${done + 1} of ${pages}…` : 'checking the rest of the file…';
  return prefix ? `${prefix}: ${text}` : text[0].toUpperCase() + text.slice(1);
}

export function statusLine(report, ms) {
  const n = report.pageCount ?? (report.pages || []).length;
  if (ms < 50) return `Checked ${plural(n, 'page')} in under 0.1 s`;
  const secs = (ms / 1000).toFixed(1);
  return `Checked ${plural(n, 'page')} in ${secs} s`;
}

/** Turn whatever went wrong into one plain sentence. */
export function plainError(err) {
  // pdf.js's worker could not be fetched, such as offline before the page
  // was stored for offline use. The file itself was never read.
  if (readerMissing(err)) {
    return "blackbar's PDF reader didn't load, so the file wasn't read. Check your connection, reload the page and open the file again.";
  }
  const name = err?.name || '';
  if (name === 'PasswordException') return 'This PDF is password-protected. Check an unlocked copy instead.';
  if (name === 'InvalidPDFException') return "This file couldn't be read as a PDF. It may be damaged.";
  const msg = typeof err?.message === 'string' ? err.message.trim() : '';
  if (msg && msg.length < 200 && !/^[A-Za-z]+Error\b|undefined|null|\bat\b.*:\d+/.test(msg)) return msg;
  return "This file couldn't be checked. It may be damaged or use a feature blackbar can't read.";
}

// What browsers say when a module can't be fetched (Chrome, Firefox, Safari),
// and pdf.js's wrapper when its worker script is missing.
const READER_MISSING = /Setting up fake worker failed|dynamically imported module|Importing a module script failed/i;

/** Whether err, or an error it was made from, is pdf.js's worker failing to load. */
function readerMissing(err) {
  for (let e = err, i = 0; e && i < 5; e = e.cause, i++) {
    if (READER_MISSING.test(typeof e.message === 'string' ? e.message : '')) return true;
  }
  return false;
}

export function looksLikePdf(bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}


export function isPdfFile(file) {
  return file?.type === 'application/pdf' || /\.pdf$/i.test(file?.name || '');
}

// What any PDF pdf.js can read holds: its header, wherever it comes, or,
// with the header missing, the catalog or the trailer's /Root that points to it.
const PDF_MARK = /%PDF-|\/Root|\/Catalog/;
const SNIFF_CHUNK = 1 << 20;

/** Whether bytes hold PDF_MARK anywhere, decoded a chunk at a time. */
function bytesHavePdfMark(bytes) {
  let tail = '';
  for (let at = 0; at < bytes.length; at += SNIFF_CHUNK) {
    const text = tail + new TextDecoder('latin1').decode(bytes.subarray(at, at + SNIFF_CHUNK));
    if (PDF_MARK.test(text)) return true;
    tail = text.slice(-8);   // a mark across two chunks
  }
  return false;
}

/** Whether file holds PDF_MARK anywhere, read a chunk at a time. */
async function hasPdfMark(file) {
  let tail = '';
  for (let at = 0; ; at += SNIFF_CHUNK) {
    const chunk = new Uint8Array(await file.slice(at, at + SNIFF_CHUNK).arrayBuffer());
    if (!chunk.length) return false;
    const text = tail + new TextDecoder('latin1').decode(chunk);
    if (PDF_MARK.test(text)) return true;
    tail = text.slice(-8);   // a mark across two chunks
    if (Number.isFinite(file.size) && at + chunk.length >= file.size) return false;
  }
}

/**
 * The PDFs among several files: those named or typed as PDF, and any other
 * file that holds the PDF header or, without one, a PDF's catalog, such as
 * a PDF saved with no extension, which a browser gives no type. The header
 * is looked for in the whole file, not only its first 1024 bytes: pdf.js
 * reads a PDF whose header comes later or is missing, and a file opened
 * alone is checked that way, so it must not be left out of a batch.
 */
export async function pickPdfs(files) {
  const keep = await Promise.all(files.map(async (file) => {
    if (isPdfFile(file)) return true;
    try {
      return await hasPdfMark(file);
    } catch {
      return false;
    }
  }));
  return files.filter((_, i) => keep[i]);
}

/** What the page says when a folder is dropped on it. */
export const FOLDER_TEXT = "This is a folder, and blackbar opens only files. Drop or open the PDFs inside it instead.";

/** What the page says when one folder or several are dropped alone. */
export function folderText(n) {
  return n === 1 ? FOLDER_TEXT : `These ${n} are folders, and blackbar opens only files. Drop or open the PDFs inside them instead.`;
}

/** The headline above it: a folder is not a file that couldn't be checked. */
export function folderHeadline(n) {
  return n === 1 ? "A folder can't be checked" : "Folders can't be checked";
}

/**
 * Dropped files split into folders and files. A browser gives a dropped
 * folder as a file of size 0 with no type that can't be read; the drop's
 * items of kind 'file', in the order of the files, say which are folders
 * where the browser can tell (webkitGetAsEntry). Without them, or when
 * they don't line up with the files, every one stays a file.
 */
export function splitFolders(files, items = []) {
  const entries = Array.from(items || []).filter((it) => it?.kind === 'file');
  const isFolder = (i) => {
    if (entries.length !== files.length) return false;
    try {
      return entries[i].webkitGetAsEntry?.()?.isDirectory === true;
    } catch {
      return false;
    }
  };
  const out = { files: [], folders: [] };
  files.forEach((f, i) => (isFolder(i) ? out.folders : out.files).push(f));
  return out;
}

/** A file that couldn't be read; one of size 0 with no type may be a folder. */
export function openFailText(file) {
  const text = "This file couldn't be opened.";
  return file?.size === 0 && !file?.type ? `${text} If it's a folder, drop or open the PDFs inside it instead.` : text;
}

/**
 * Open one picked file. The open is claimed before the file is read, so a
 * big file that finishes reading after a newer open is dropped, not shown.
 */
export async function openPicked(file, { claim, isCurrent, busy, fail, done }) {
  const mine = claim();
  busy();
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    if (isCurrent(mine)) fail();
    return;
  }
  if (isCurrent(mine)) done(bytes);
}

// ---------------------------------------------------------------------------
// Several files: one summary per file, worst first
// ---------------------------------------------------------------------------

function severityCounts(report) {
  let leaks = 0;
  let warns = 0;
  for (const f of report?.findings || []) {
    if (f.severity === 'leak') leaks++;
    else if (f.severity === 'warn') warns++;
  }
  return { leaks, warns };
}

/**
 * The one-line summary of a file in the file list.
 * entry: { state: 'queued'|'checking'|'done'|'error', report? }
 */
export function fileSummary(entry) {
  if (entry?.state === 'error') return { tone: 'error', glyph: GLYPH.na, text: "Couldn't check", leaks: 0, warns: 0 };
  if (entry?.state !== 'done' || !entry.report) {
    return { tone: 'busy', glyph: '·', text: entry?.state === 'checking' ? 'Checking…' : 'Waiting', leaks: 0, warns: 0 };
  }
  const { leaks, warns } = severityCounts(entry.report);
  if (leaks) return { tone: 'leak', glyph: GLYPH.leak, text: plural(leaks, 'leak'), leaks, warns };
  // A file read only in part says so, as its verdict does, not just "1 warning".
  if ((entry.report.findings || []).some((f) => f.severity === 'warn' && isUnread(f))) {
    return { tone: 'warn', glyph: GLYPH.warn, text: 'Check incomplete', leaks, warns, incomplete: true };
  }
  if (warns) return { tone: 'warn', glyph: GLYPH.warn, text: plural(warns, 'warning'), leaks, warns };
  return { tone: 'pass', glyph: GLYPH.pass, text: 'No leaks found', leaks, warns };
}

const TONE_RANK = { leak: 0, error: 1, warn: 2, pass: 3, busy: 4 };

/**
 * Worst first: files with leaks (most leaks first), then files that couldn't
 * be checked, then files read only in part, then warnings (most first), then
 * clean files, then files still waiting. Ties keep the order the files were
 * given in.
 */
export function orderFiles(entries) {
  return (entries || [])
    .map((entry, i) => ({ entry, i: Number.isFinite(entry?.index) ? entry.index : i, s: fileSummary(entry) }))
    .sort((a, b) => (TONE_RANK[a.s.tone] - TONE_RANK[b.s.tone])
      || (Number(Boolean(b.s.incomplete)) - Number(Boolean(a.s.incomplete)))
      || (b.s.leaks - a.s.leaks)
      || (b.s.warns - a.s.warns)
      || (a.i - b.i))
    .map((x) => x.entry);
}

/** Dropped with the files opened but not checked: other files, and folders. */
export function leftOutText({ notPdf = 0, folders = 0 } = {}) {
  const parts = [];
  if (notPdf) parts.push(`${plural(notPdf, 'file')} left out, not ${notPdf === 1 ? 'a PDF' : 'PDFs'}`);
  if (folders) parts.push(`${plural(folders, 'folder')} left out`);
  return parts.join('. ');
}

/** A status line or sentence with the dropped files left out added. */
export function withLeftOut(text, leftOut) {
  const left = leftOutText(leftOut);
  if (!left) return text;
  return /\.$/.test(text) ? `${text} ${left}.` : `${text}. ${left}`;
}

/** Status line once a batch of files is done. */
export function batchStatusLine(entries, ms, leftOut = {}) {
  const done = entries.filter((e) => e.state === 'done' && e.report);
  const failed = entries.length - done.length;
  const left = leftOutText(leftOut) ? `. ${leftOutText(leftOut)}` : '';
  if (!done.length && failed) return `None of the ${plural(failed, 'file')} could be checked${left}. Pick one in the list to see why`;
  const pages = done.reduce((sum, e) => sum + (e.report.pageCount ?? (e.report.pages || []).length), 0);
  const time = ms < 50 ? 'under 0.1 s' : `${(ms / 1000).toFixed(1)} s`;
  // Only the files actually checked; the rest are named after the time.
  const files = failed ? `${done.length} of ${plural(entries.length, 'file')}` : plural(entries.length, 'file');
  let line = `Checked ${files} (${plural(pages, 'page')}) in ${time}`;
  if (failed) line += `. ${failed} couldn't be checked`;
  // Files the list shows as "Check incomplete" (read only in part, no leak).
  const incomplete = done.filter((e) => fileSummary(e).incomplete).length;
  if (incomplete) line += `. ${plural(incomplete, 'check')} incomplete`;
  return line + left;
}

// ---------------------------------------------------------------------------
// Report export (Markdown)
// ---------------------------------------------------------------------------

/** The status once a finding's Show it button has shown the recovered text. */
const REVEALED = 'Recovered text is shown. Turn off Show recovered text to hide it again.';

/** The status when Copy as text can't reach the clipboard. */
const COPY_FAILED = "Couldn't copy to the clipboard. Use Download report instead.";

const STATUS_LABEL = { leak: 'Leak', warn: 'Warning', pass: 'Passed', na: 'Not applicable' };

/**
 * blackbar-report-<name>.md, with the name reduced to letters and digits of
 * any script, '_', '.' and '-'. Accents on Latin letters are folded
 * ("Résumé" gives "Resume"). The name is cut at 80 letters, and short
 * enough that the whole file name takes at most 200 UTF-8 bytes (ext4 and
 * APFS allow 255), always between whole letters (grapheme clusters), so a
 * letter keeps its accents and vowel signs.
 */
const REPORT_NAME_BYTES = 200;

export function reportFileName(name) {
  const trim = (s) => s.replace(/-{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  const folded = String(name || '')
    .replace(/\.pdf$/i, '')
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})[̀-ͯ]+/gu, '$1')
    .replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '-')
    .normalize('NFC');
  const prefix = 'blackbar-report-';
  const utf8 = new TextEncoder();
  let room = REPORT_NAME_BYTES - utf8.encode(`${prefix}.md`).length;
  let cut = '';
  let count = 0;
  for (const { segment } of new Intl.Segmenter().segment(trim(folded))) {
    room -= utf8.encode(segment).length;
    if (++count > 80 || room < 0) break;
    cut += segment;
  }
  return `${prefix}${trim(cut) || 'file'}.md`;
}

/**
 * Escape text for one Markdown line. A ~ is escaped too: ~~text~~ is struck
 * through; and a $: GitHub draws $...$ as math.
 */
function md(text) {
  return showBidi(text).replace(/\s*[\r\n]\s*/g, ' ').replace(/[\\`*_[\]<>|#&~$]/g, '\\$&').trim();
}

function longestRun(text, ch) {
  let best = 0;
  let cur = 0;
  for (const c of text) {
    cur = c === ch ? cur + 1 : 0;
    if (cur > best) best = cur;
  }
  return best;
}

/** An inline code span that survives backticks in the text. */
function codeSpan(text) {
  const s = showBidi(text).replace(/\s*[\r\n]\s*/g, ' ');
  const fence = '`'.repeat(longestRun(s, '`') + 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${s}${pad}${fence}`;
}

/**
 * Recovered text as shown: bidi controls by name, as showBidi does, and
 * control characters too. A font with no ToUnicode map whose glyph names
 * say nothing (a Type3 font with glyphs /g1, /g2 ...) gives each glyph its
 * raw code, which draws nothing, so text recovered in such a font looked
 * empty. Tabs and line breaks are left alone.
 */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
export function showRecovered(text) {
  return showBidi(text).replace(CONTROL, (c) => `[U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}]`);
}

/** A fenced code block that survives backtick fences in the text. */
function codeBlock(text) {
  const s = showRecovered(text);
  const fence = '`'.repeat(Math.max(3, longestRun(s, '`') + 1));
  return [`${fence}text`, s, fence];
}

function formatDate(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Findings in check order (the engine's order within a check), numbered from 1. */
function numberedFindings(report) {
  const rank = (id) => {
    const i = CHECK_ORDER.indexOf(id);
    return i === -1 ? CHECK_ORDER.length : i;
  };
  return (report.findings || [])
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f.check) - rank(b.f.check) || a.i - b.i)
    .map((x, k) => ({ ...x, n: k + 1 }));
}

const whereOf = (f) => (f.page != null ? `Page ${f.page}` : 'Whole file');

/**
 * The audit as a Markdown document: file, SHA-256, date, verdict, every check
 * and every finding. Recovered text is left out unless includeRecovered is
 * set, and then sits under its own heading at the end.
 */
export function buildReportText({ name, sha256, date, report, includeRecovered = false }) {
  const r = report || {};
  const v = verdictFor(r);
  const checks = orderedChecks(r);
  const nameOf = new Map(checks.map((c) => [c.id, c.name]));
  const list = numberedFindings(r);
  const pages = r.pageCount ?? (r.pages || []).length;

  const out = ['# blackbar report', ''];
  out.push(`- File: ${codeSpan(name || 'unnamed.pdf')}`);
  out.push(`- SHA-256: ${sha256 ? codeSpan(sha256) : 'not available in this browser'}`);
  out.push(`- Date: ${formatDate(date)}`);
  out.push(`- Pages: ${pages}`);
  out.push(`- Verdict: **${md(v.line)}**`);
  out.push('', md(v.sub), '');

  out.push('## Checks', '', '| Check | Status | Found |', '| --- | --- | --- |');
  for (const c of checks) {
    const status = `${GLYPH[c.status] || GLYPH.na} ${STATUS_LABEL[c.status] || md(c.status)}`;
    out.push(`| ${md(c.name)} | ${status} | ${c.status === 'na' ? '–' : c.count} |`);
  }
  out.push('');

  out.push('## Findings', '');
  if (!list.length) out.push('None.', '');
  let lastCheck;
  for (const { f, n } of list) {
    if (f.check !== lastCheck) {
      lastCheck = f.check;
      out.push(`### ${md(nameOf.get(f.check) || f.check || 'Other')}`, '');
    }
    out.push(`${n}. **${whereOf(f)}** (${f.severity === 'leak' ? 'Leak' : 'Warning'}): ${md(f.title)}`);
    // A paragraph stays in the list item only when indented as far as the
    // item's text: 3 spaces after "9. ", 4 after "10. ".
    const pad = ' '.repeat(`${n}. `.length);
    const detail = [md(f.detail), charsNote(f)].filter(Boolean).join(' ');
    if (detail) out.push('', `${pad}${detail}`);
    if (f.fix) out.push('', `${pad}How to fix: ${md(f.fix)}`);
    out.push('');
  }

  if (includeRecovered) {
    out.push('## Recovered text', '');
    out.push('> Included because "Show recovered text" was on. This is text that can still be read out of the file. Handle this report as carefully as the unredacted document.', '');
    const withText = list.filter(({ f }) => typeof f.recovered === 'string' && f.recovered.length);
    if (!withText.length) out.push('No recovered text in this file.', '');
    for (const { f, n } of withText) {
      out.push(`Finding ${n}, ${whereOf(f).toLowerCase()} (${md(nameOf.get(f.check) || f.check)}):`, '');
      out.push(...codeBlock(f.recovered), '');
    }
  }

  out.push('---', '', 'Checked on this device by blackbar. The file was not uploaded.');
  return `${out.join('\n')}\n`;
}

/** SHA-256 of the bytes as lowercase hex, or '' where crypto.subtle is missing. */
export async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return '';
  try {
    const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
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
    files: $('files'),
    fileList: $('file-list'),
    fileCount: $('file-count'),
    verdict: $('verdict'),
    verdictLine: $('verdict-line'),
    verdictSub: $('verdict-sub'),
    exportBox: $('export'),
    downloadBtn: $('download-report'),
    copyBtn: $('copy-report'),
    checksHead: $('checks-head'),
    checks: $('checks'),
    showRecovered: $('show-recovered'),
    viewerEl: $('viewer'),
    pages: $('pages'),
    status: $('status'),
    statusLive: $('status-live'),
  };

  const viewer = new Viewer(el.pages, el.viewerEl, { onMarkClick: focusFinding });
  let run = 0;          // generation counter: a newer file cancels the older UI work
  let stopper = null;   // stops the audit of the older file
  let view = 0;         // generation counter for switching between files of a batch
  let report = null;    // report shown in the panel
  let current = null;   // { name, sha, report } of the shown file, for export
  let entries = [];     // the files of a batch (empty for a single file)
  let selectedId = null;
  let userPicked = false;
  let quietFocus = -1;  // a finding focused from its outline: don't scroll the page again

  /** A newer open: older UI work is dropped and an audit still running stops. */
  function nextRun() {
    stopper?.abort();
    stopper = new AbortController();
    return ++run;
  }

  // ---- status -------------------------------------------------------------
  // The bar shows every message; screen readers hear the live region, which
  // gets every message but the page progress held back by progressAnnouncer.
  function setStatus(text, tone = '', { announce = true } = {}) {
    el.status.textContent = text;
    if (tone) el.status.dataset.tone = tone;
    else delete el.status.dataset.tone;
    if (announce && el.statusLive) el.statusLive.textContent = text;
  }

  // ---- opening files ------------------------------------------------------
  el.openBtn.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', () => {
    const files = Array.from(el.fileInput.files || []);
    el.fileInput.value = '';
    openFiles(files);
  });

  el.sampleBtn.addEventListener('click', () => openSample(SAMPLE_CASE_FILE));
  for (const chip of document.querySelectorAll('[data-sample]')) {
    chip.addEventListener('click', () => openSample(chip.dataset.sample));
  }

  /** One PDF opens as before; two or more PDFs are checked one after another. */
  let picks = 0;
  async function openFiles(files, folders = []) {
    if (!files.length) {
      if (!folders.length) return;
      ++picks;
      nextRun();
      endBatch();
      const n = folders.length;
      showError(n === 1 ? folders[0].name : plural(n, 'folder'), folderText(n), folderHeadline(n));
      return;
    }
    const pick = ++picks;
    const at = run;
    const pdfs = files.length > 1 ? await pickPdfs(files) : files;
    if (pick !== picks || at !== run) return;   // a newer open came first
    if (pdfs.length > 1) checkMany(pdfs, { notPdf: files.length - pdfs.length, folders: folders.length });
    // One file opens on its own; the status says what else was left out.
    else openFile(pdfs[0] || files[0], { notPdf: files.length - 1, folders: folders.length });
  }

  function openFile(file, leftOut = {}) {
    return openPicked(file, {
      claim: () => { const mine = nextRun(); endBatch(); return mine; },
      isCurrent: (mine) => mine === run,
      busy: () => showBusy(file.name, 'Reading file…'),
      fail: () => showError(file.name, withLeftOut(openFailText(file), leftOut)),
      done: (bytes) => check(bytes, file.name, leftOut),
    });
  }

  async function openSample(path) {
    const name = path.split('/').pop();
    const mine = nextRun();
    endBatch();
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
    const dropped = splitFolders(Array.from(e.dataTransfer.files || []), e.dataTransfer.items);
    openFiles(dropped.files, dropped.folders);
  });

  // ---- recovered text toggle ---------------------------------------------
  function setShowRecovered(on) {
    el.showRecovered.checked = on;
    el.body.classList.toggle('show-recovered', on);
  }
  // What the bar said before a finding's Show it button put REVEALED there.
  let beforeReveal = null;
  el.showRecovered.addEventListener('change', () => {
    setShowRecovered(el.showRecovered.checked);
    // Turned off after Show it, the bar still said the text was shown, and
    // told the user to do what they just did: it goes back to what it said
    // before. The switch says its own state, so nothing new is read out.
    if (!el.showRecovered.checked && beforeReveal) {
      if (el.status.textContent === REVEALED) setStatus(beforeReveal.text, beforeReveal.tone, { announce: false });
      if (beforeCopyFailed?.text === REVEALED) beforeCopyFailed = beforeReveal;
      beforeReveal = null;
    }
  });

  // ---- export ---------------------------------------------------------------
  function reportText() {
    if (!current?.report) return '';
    return buildReportText({
      name: current.name,
      sha256: current.sha,
      date: new Date(),
      report: current.report,
      includeRecovered: el.showRecovered.checked,
    });
  }

  el.downloadBtn.addEventListener('click', () => {
    const text = reportText();
    if (!text) return;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = reportFileName(current.name);
    a.hidden = true;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  let copyTimer = 0;
  // What the bar said before a failed copy put its message there.
  let beforeCopyFailed = null;
  el.copyBtn.addEventListener('click', async () => {
    const text = reportText();
    if (!text) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
      await navigator.clipboard.writeText(text);
      // A copy that works after one that failed takes the failure off the
      // bar, which otherwise still said "Couldn't copy" next to "Copied".
      if (beforeCopyFailed && el.status.textContent === COPY_FAILED) {
        setStatus(beforeCopyFailed.text, beforeCopyFailed.tone, { announce: false });
      }
      beforeCopyFailed = null;
      el.copyBtn.textContent = 'Copied';
      // A screen reader does not reliably read out a focused button's new
      // label, so say it in the live region too, leaving the bar as it is.
      // A live region whose text does not change may not be read again, so
      // a second copy in a row adds a no-break space nobody sees.
      const said = 'Report copied to the clipboard.';
      if (el.statusLive) el.statusLive.textContent = el.statusLive.textContent === said ? `${said}\u00a0` : said;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { el.copyBtn.textContent = 'Copy as text'; }, 1500);
    } catch {
      if (el.status.textContent !== COPY_FAILED) {
        beforeCopyFailed = { text: el.status.textContent, tone: el.status.dataset.tone || '' };
      }
      setStatus(COPY_FAILED, 'error', { announce: false });
      // A second failure in a row is read out too, as a second copy is.
      if (el.statusLive) el.statusLive.textContent = el.statusLive.textContent === COPY_FAILED ? `${COPY_FAILED}\u00a0` : COPY_FAILED;
    }
  });

  function setExport(entry) {
    current = entry && entry.report ? entry : null;
    el.exportBox.hidden = !current;
    clearTimeout(copyTimer);
    el.copyBtn.textContent = 'Copy as text';
  }

  // ---- states -------------------------------------------------------------
  function setTitle(name) {
    el.filename.textContent = showBidi(name);
    el.filename.title = showBidi(name);
    document.title = name ? `${showBidi(name)} · blackbar` : 'blackbar: check a redacted PDF before you publish';
  }

  function showWorkspace(name) {
    el.body.classList.remove('is-empty');
    // A sample chip or the drop zone pressed from the keyboard is about to be
    // hidden: move focus to the verdict, not back to the top of the page.
    const lost = el.empty.contains(document.activeElement);
    el.empty.hidden = true;
    el.panel.hidden = false;
    if (lost) el.verdict.focus({ preventScroll: true });
    setTitle(name);
    el.showRecovered.checked = false;
    el.body.classList.remove('show-recovered');
    beforeReveal = null;
  }

  function clearPanel(tone, line, sub) {
    viewer.destroy();
    el.viewerEl.hidden = true;
    report = null;
    setExport(null);
    el.verdict.dataset.tone = tone;
    el.verdictLine.textContent = line;
    el.verdictSub.textContent = sub;
    el.checks.replaceChildren();
    // No checks are listed yet, so the Checks heading and its Show recovered
    // text switch stay out of view until renderReport fills the list, as
    // while a file is read and checked.
    el.checksHead.hidden = true;
  }

  function showBusy(name, text) {
    showWorkspace(name);
    clearPanel('busy', 'Checking…', '');
    setStatus(text);
  }

  function showError(name, message, line = "This file couldn't be checked") {
    // The verdict area is a live region and says this in full, but a screen
    // reader often skips a live region shown and filled in the same moment,
    // as when folders alone are dropped on the start page, and may not read
    // one again whose words don't change, as when the same folder is dropped
    // twice. Then the hidden status region says it too.
    const unheard = el.panel.hidden
      || (el.verdictLine.textContent === line && el.verdictSub.textContent === message);
    showWorkspace(name);
    clearPanel('none', line, message);
    // Nothing was checked, so there are no checks to list: the Checks
    // heading and its Show recovered text switch stay out of view, as they
    // do for a file of a batch that couldn't be checked.
    el.checksHead.hidden = true;
    setStatus(message, 'error', { announce: false });
    if (unheard && el.statusLive) {
      const said = `${line}. ${message}`;
      el.statusLive.textContent = el.statusLive.textContent === said ? `${said} ` : said;
    }
  }

  /** Read, fingerprint and audit one file's bytes. Throws a plain sentence. */
  async function auditBytes(bytes, onProgress) {
    const signal = stopper?.signal;
    const sha = await sha256Hex(bytes);
    const t0 = performance.now();
    let result;
    try {
      result = await audit(bytes, { pdfjs, onProgress, signal });
    } catch (err) {
      // pdf.js, and so the command line, reads a PDF whose header comes
      // after its first 1024 bytes or is missing, so the header only picks
      // the message for a file it can't read. A file that holds a PDF's
      // header or catalog anywhere, as pickPdfs keeps in a batch, is a PDF
      // and keeps the engine's own message, such as a password or too many
      // pages. An empty file gets its own message from audit().
      const notPdf = bytes.length && !looksLikePdf(bytes) && !readerMissing(err)
        && !bytesHavePdfMark(bytes);
      throw new Error(notPdf ? "This file isn't a PDF." : plainError(err));
    }
    const ms = Number.isFinite(result.stats?.ms) ? result.stats.ms : performance.now() - t0;
    return { report: result, sha, ms };
  }

  async function check(bytes, name, leftOut = {}) {
    const mine = nextRun();
    endBatch();
    showBusy(name, 'Reading file…');
    let res;
    const due = progressAnnouncer();
    try {
      res = await auditBytes(bytes, (done, total) => {
        if (mine === run && total) setStatus(progressText(done, total), '', { announce: done === total - 1 || due() });
      });
    } catch (err) {
      if (mine === run) showError(name, withLeftOut(err.message, leftOut));
      return;
    }
    if (mine !== run) return;
    report = res.report;
    renderReport(res.report);
    setExport({ name, ...res });
    const done = withLeftOut(statusLine(res.report, res.ms), leftOut);
    setStatus(done);
    await showPages(bytes, res.report, () => mine === run, done);
  }

  async function showPages(bytes, r, stillMine, okStatus) {
    el.viewerEl.hidden = false;
    el.viewerEl.scrollTop = 0;
    try {
      await viewer.load(bytes, pdfjs, r);
    } catch (err) {
      if (!stillMine()) return;
      el.viewerEl.hidden = true;
      setStatus(`${okStatus}. The pages couldn't be drawn: ${plainError(err)}`, 'error');
    }
  }

  // ---- several files --------------------------------------------------------
  function endBatch() {
    entries = [];
    selectedId = null;
    el.files.hidden = true;
    el.fileList.replaceChildren();
  }

  async function checkMany(files, leftOut = {}) {
    const mine = nextRun();
    view++;
    const list = files.map((file, index) => ({ id: index, index, name: file.name, file, state: 'queued', report: null, sha: '', ms: 0, error: '' }));
    entries = list;
    selectedId = null;
    userPicked = false;

    showWorkspace(`${files.length} files`);
    clearPanel('busy', 'Checking…', `Checking ${plural(files.length, 'file')} one after another.`);
    el.checksHead.hidden = true;
    el.files.hidden = false;
    el.fileCount.textContent = String(files.length);
    renderFiles();

    const t0 = performance.now();
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const prefix = `File ${i + 1} of ${list.length}`;
      entry.state = 'checking';
      renderFiles();
      setStatus(`${prefix}: reading…`);
      let bytes;
      try {
        bytes = new Uint8Array(await entry.file.arrayBuffer());
      } catch {
        if (mine !== run) return;
        Object.assign(entry, { state: 'error', error: openFailText(entry.file) });
        renderFiles();
        continue;
      }
      if (mine !== run) return;
      try {
        const due = progressAnnouncer();
        const res = await auditBytes(bytes, (done, total) => {
          if (mine === run && total) setStatus(progressText(done, total, prefix), '', { announce: done === total - 1 || due() });
        });
        Object.assign(entry, { state: 'done', ...res });
      } catch (err) {
        Object.assign(entry, { state: 'error', error: err.message });
      }
      bytes = null;
      if (mine !== run) return;
      renderFiles();
    }

    setStatus(batchStatusLine(list, performance.now() - t0, leftOut));
    if (!userPicked) {
      const first = orderFiles(list)[0];
      if (first) await selectEntry(first.id, { keepStatus: true });
    }
  }

  function renderFiles() {
    // Rows are rebuilt (and re-sorted) as files finish; keep keyboard focus.
    const focused = document.activeElement?.closest?.('.file-row')?.dataset.id;
    const items = orderFiles(entries).map((entry) => {
      const s = fileSummary(entry);
      const li = document.createElement('li');
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'file-row';
      row.dataset.tone = s.tone;
      row.dataset.id = String(entry.id);
      row.disabled = s.tone === 'busy';
      if (entry.id === selectedId) row.setAttribute('aria-current', 'true');
      const glyph = span('glyph', s.glyph);
      glyph.setAttribute('aria-hidden', 'true');
      const name = span('file-name', entry.name);
      // A Hebrew or Arabic name reads right to left and is cut at its own end.
      name.dir = 'auto';
      name.title = showBidi(entry.name);
      // A screen reader runs the row's spans together ("case-file.pdf2
      // leaks"): a hidden comma parts the name from the summary.
      row.append(glyph, name, span('visually-hidden', ', '), span('file-sum', s.text));
      row.addEventListener('click', () => {
        userPicked = true;
        selectEntry(entry.id);
      });
      li.append(row);
      return li;
    });
    el.fileList.replaceChildren(...items);
    if (focused != null) el.fileList.querySelector(`.file-row[data-id="${focused}"]`)?.focus({ preventScroll: true });
  }

  /** Show one file of the batch: its verdict, checks and pages. */
  async function selectEntry(id, { keepStatus = false } = {}) {
    const entry = entries.find((e) => e.id === id);
    if (!entry || (entry.state !== 'done' && entry.state !== 'error')) return;
    const mine = run;
    const myView = ++view;
    const stillMine = () => mine === run && myView === view;
    selectedId = id;
    renderFiles();
    setTitle(entry.name);

    if (entry.state === 'error') {
      clearPanel('none', "This file couldn't be checked", entry.error);
      el.checksHead.hidden = true;
      if (!keepStatus) setStatus(entry.error, 'error', { announce: false });
      return;
    }

    clearPanel('busy', '', '');   // frees the previous file's pdf.js document
    report = entry.report;
    renderReport(entry.report);
    setExport(entry);
    const okStatus = statusLine(entry.report, entry.ms);
    if (!keepStatus) setStatus(okStatus);

    let bytes;
    try {
      bytes = new Uint8Array(await entry.file.arrayBuffer());
    } catch {
      if (stillMine()) setStatus(`${okStatus}. The pages couldn't be drawn: the file can no longer be read.`, 'error');
      return;
    }
    if (!stillMine()) return;
    await showPages(bytes, entry.report, stillMine, okStatus);
  }

  // ---- rendering the report ----------------------------------------------
  function renderReport(r) {
    const v = verdictFor(r);
    el.verdict.dataset.tone = v.tone;
    el.verdictLine.textContent = v.line;
    el.verdictSub.textContent = v.sub;
    el.checksHead.hidden = false;

    const findings = r.findings || [];
    // Open the checks that hold the worst findings, so they are in view.
    const openStatus = v.tone === 'leak' ? 'leak' : 'warn';
    const items = orderedChecks(r).map((c) => {
      const mine = findings.map((f, i) => [f, i]).filter(([f]) => f.check === c.id);
      return renderCheck(c, mine, c.status === openStatus);
    });
    el.checks.replaceChildren(...items);
  }

  function renderCheck(c, list, expanded) {
    const li = document.createElement('li');
    li.className = 'check';
    li.dataset.check = c.id;
    li.dataset.status = c.status;

    const bodyId = `check-body-${c.id}`;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'check-row';
    row.setAttribute('aria-controls', bodyId);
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
    // Screen readers skip an aria-label on a plain span, so the chip reads
    // its name from visually hidden text and hides the short "p.3" instead.
    // On screen the chip tells a leak from a warning by its colour and its
    // border, solid for a leak and dashed for a warning, as the outlines on
    // the page do. One check can hold both, so the severity is said in words
    // too.
    const chip = span('page-chip');
    const short = span(null, f.page != null ? `p.${f.page}` : 'file');
    short.setAttribute('aria-hidden', 'true');
    const severity = span('visually-hidden', f.severity === 'leak' ? 'Leak, ' : 'Warning, ');
    chip.append(short, severity, span('visually-hidden', f.page != null ? `Page ${f.page}: ` : 'Whole file: '));
    head.append(chip, span('finding-title', f.title || ''));
    if (f.page != null) {
      head.type = 'button';
      const outlines = markRects(f).length;
      const where = outlines > 1 ? `its ${outlines} outlines` : outlines ? 'its outline' : 'the page';
      head.title = `Show ${where} on page ${f.page}`;
      head.append(span('visually-hidden', `. Shows ${where} on page ${f.page}.`));
      // Clicking or tabbing to a finding brings its outline(s) into view.
      head.addEventListener('click', () => showOnPage(index));
      head.addEventListener('focus', () => {
        if (quietFocus === index) { quietFocus = -1; return; }
        showOnPage(index);
      });
    }
    li.append(head);

    const note = charsNote(f);
    if (f.detail) {
      const p = document.createElement('p');
      p.className = 'finding-detail';
      p.textContent = showBidi(f.detail);
      if (note) p.append(' ', span('chars', note));
      li.append(p);
    } else if (note) {
      const p = document.createElement('p');
      p.className = 'finding-detail';
      p.append(span('chars', note));
      li.append(p);
    }

    if (f.fix) {
      const p = document.createElement('p');
      p.className = 'finding-fix';
      p.append(span('label', 'How to fix'), document.createTextNode(showBidi(f.fix)));
      li.append(p);
    }

    if (typeof f.recovered === 'string' && f.recovered.length) {
      const box = document.createElement('div');
      box.className = 'recovered-box';
      const textId = `recovered-${index}`;
      const label = span('recovered-label', recoveredLabel(f));
      label.id = `${textId}-label`;
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.className = 'btn btn-quiet btn-small recovered-reveal';
      reveal.textContent = 'Show it';
      reveal.setAttribute('aria-describedby', label.id);
      reveal.addEventListener('click', () => {
        setShowRecovered(true);
        // A failed copy's message is not one to go back to: a later copy may
        // work before the switch is turned off.
        if (beforeCopyFailed && el.status.textContent === COPY_FAILED) {
          setStatus(beforeCopyFailed.text, beforeCopyFailed.tone, { announce: false });
        }
        if (el.status.textContent !== REVEALED) {
          beforeReveal = { text: el.status.textContent, tone: el.status.dataset.tone || '' };
        }
        setStatus(REVEALED);
        pre.focus({ preventScroll: true });
      });
      const pre = document.createElement('p');
      pre.className = 'recovered';
      pre.id = textId;
      pre.tabIndex = -1;
      pre.setAttribute('aria-labelledby', label.id);
      pre.textContent = showRecovered(f.recovered);
      box.append(label, reveal, pre);
      li.append(box);
    }
    return li;
  }

  /** Mark a finding as the current one in the list and outline it on the page. */
  function markCurrent(index) {
    for (const x of el.checks.querySelectorAll('.finding.is-current')) x.classList.remove('is-current');
    el.checks.querySelector(`.finding[data-index="${index}"]`)?.classList.add('is-current');
  }

  // A mouse click focuses the button and then clicks it: show it once.
  let lastShown = { index: -1, at: 0 };
  function showOnPage(index) {
    const now = performance.now();
    if (lastShown.index === index && now - lastShown.at < 400) return;
    lastShown = { index, at: now };
    markCurrent(index);
    viewer.showFinding(index);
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
    markCurrent(index);
    const target = li.querySelector(`.finding-head[data-index="${index}"]`);
    if (target) {
      // The page is already showing this outline: focus without scrolling it.
      // The focus event fires during focus(), or not at all when the finding
      // already has focus, so the flag is cleared straight after either way.
      quietFocus = index;
      target.focus({ preventScroll: true });
      quietFocus = -1;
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
  if (text != null) s.textContent = showBidi(text);
  return s;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
}
