#!/usr/bin/env node
// blackbar on the command line: audit redacted PDFs in scripts and CI.
//
//   blackbar file.pdf [more.pdf | folder | - ...] [--format text|json|sarif]
//            [--sarif <file>] [--fail-on leak|warn|none]
//
// Exit codes: 0 nothing at or above --fail-on, 1 findings at or above it,
// 2 a file could not be read, no PDF was found, the --sarif file could not be
// written, or bad usage.

import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { showBidi } from '../src/bidi.js';

const HELP = `blackbar - check redacted PDFs for leaks before you publish them

Usage:
  blackbar [options] <file.pdf | folder> ...

Folders are searched recursively for *.pdf files, following symbolic links.
A file named more than once (directly and through its folder, say) is
checked once. A folder given that holds no PDF gives a warning, which
doesn't change the exit code unless no path given holds a PDF.
Everything after -- is read as a path, even if it starts with "-", but
a - there is still standard input. A path of - reads one PDF from
standard input, as in "curl -s URL | blackbar -". A file named - is
reached as ./-, and shown as ./- (.\\- on Windows) so it differs from
standard input.

Options:
  --json             One JSON object per file (one per line): the engine report
                     plus "file" and "sha256". Recovered text is left out.
                     A file that can't be read gives {"file", "error"}.
  --format <fmt>     text (default), json (same as --json) or sarif (one
                     SARIF 2.1.0 log for all files, for GitHub code scanning).
  --sarif <file>     Also write a SARIF 2.1.0 log to <file>, next to the
                     normal output. Use --sarif=<file> for a name that
                     starts with "-". A PDF, or any file being
                     checked, is never written over, and - is refused:
                     --format sarif prints the log.
  --show-recovered   Include the recovered text (in JSON, SARIF and the plain
                     output). Handle the output like the unredacted document.
  --fail-on <level>  leak (default), warn or none. Exit 1 if any finding is at
                     or above this level.
  -q, --quiet        Only print files that have findings (and read errors
                     and warnings about folders with no PDF).
  -h, --help         Show this help.
  -v, --version      Show the version.

In GitHub Actions (GITHUB_ACTIONS=true) each finding is also printed as an
::error or ::warning workflow command, so it shows as an annotation. Not
with --json or --format sarif, which keep stdout machine-readable.

Colour is used only on a terminal, for stdout and stderr each. NO_COLOR set
to any non-empty value turns it off. pdf.js's own "Warning: ..." lines on
stderr are left out unless BLACKBAR_DEBUG is set to a non-empty value.

Exit codes:
  0  no findings at or above --fail-on
  1  findings at or above --fail-on
  2  a file could not be read, no PDF files were found in the given paths,
     the --sarif file could not be written, or the command line was wrong.
     An unreadable file gives 2 even when other files have findings.

A file read only in part ("Check incomplete") has only warnings, so it exits
0 under the default --fail-on leak. Use --fail-on warn to make it fail. The
warnings that make a check incomplete are "File is cut off or damaged at the
end", "Page N is damaged and could only be read in part", "Page N nests
content too deep to read in full", "Page N has too many drawing instructions
to read", "Pages left out of the page count" and "Parts of the file were too
tangled to read in full".

"No leaks found by these checks" is the strongest result it gives, and it
never promises more than that.
`;

// pdf.js prints "Warning: ..." lines on stderr (missing canvas package,
// DOMMatrix/Path2D polyfills, fonts). They are noise for a CLI user, so drop
// them unless BLACKBAR_DEBUG is set. Must run before pdf.js is imported.
if (!process.env.BLACKBAR_DEBUG) {
  const warn = console.warn.bind(console);
  const log = console.log.bind(console);
  const noisy = (args) => typeof args[0] === 'string' && /^Warning: /.test(args[0]);
  console.warn = (...args) => { if (!noisy(args)) warn(...args); };
  console.log = (...args) => { if (!noisy(args)) log(...args); };
}

// A reader closing the pipe early (blackbar dir | head -1) is not an error:
// stop printing, but keep checking so the exit code still tells the truth.
// The same for stderr, which shares the pipe in "blackbar dir 2>&1 | head".
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (err?.code !== 'EPIPE') throw err;
    stream.write = () => true;
  });
}

// Untrusted text (file names, titles and details from the PDF, recovered
// text, error messages) must not carry control characters to a terminal or a
// CI log: a newline could start a GitHub workflow command, an ESC a terminal
// escape sequence. They are shown as \xNN or \uNNNN instead, and bidi
// controls, which turn the rest of a line round, as [U+202E]. The GitHub
// runner also reads an older command syntax, "##[error]text", anywhere on a
// line and on stderr too, so its "[" is shown as \x5b.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const clean = (s) => showBidi(s).replace(CONTROL, (c) => {
  const n = c.charCodeAt(0);
  return n <= 0xff ? `\\x${n.toString(16).padStart(2, '0')}` : `\\u${n.toString(16).padStart(4, '0')}`;
}).replace(/##\[/g, '##\\x5b');

// JSON on stdout reaches the Actions log too. "#" only occurs inside its
// strings, where "[" written as \u005b reads back the same.
const jsonForLog = (json) => json.replace(/##\[/g, '##\\u005b');

// Node's errors from reading a file, as plain sentences. Node reads at most
// 2 GB into memory at once. ENOTDIR comes from a path that goes on past a
// file, as "good.pdf/" does, ENAMETOOLONG from a name the system won't take,
// and EBUSY from a file another program holds open on Windows.
const READ_ERRORS = {
  ENOENT: 'No such file.',
  EISDIR: 'Is a directory.',
  ENOTDIR: 'Part of this path is a file, not a folder, so there is nothing here to check. Give the file name with no / after it.',
  ENAMETOOLONG: 'This file name is too long for the system to open. Rename the file or move it to a shorter path.',
  EBUSY: "Another program is using this file, so blackbar can't read it. Close it there and try again.",
  EACCES: "Permission denied, so blackbar can't read this file.",
  EPERM: "Permission denied, so blackbar can't read this file.",
  ERR_FS_FILE_TOO_LARGE: 'This file is over 2 GB, too large for blackbar to check.',
  STDIN_TTY: 'Nothing was piped in. Pipe a PDF in, as in blackbar - < file.pdf, or give its file name.',
  STDIN_EMPTY: 'Nothing was piped in: standard input was empty. Pipe a PDF in, as in blackbar - < file.pdf, or give its file name.',
  EMPTY_NAME: 'This file name is empty, so there is nothing to check. A variable or quote in the command may have left it empty.',
};

// An empty argument ("" or an unset "$FILE") was printed as "error  : No
// such file." with nothing before the colon. It is shown as "" and told
// apart from a missing file.
const EMPTY_SHOWN = '""';

// "-" is standard input, as for most command-line tools: "curl -s URL |
// blackbar -" checks the download. It was read as a file named "-", which
// gave "No such file." A file named "-" is still reached as ./-, and is
// shown as ./- (see displayPath) so it is not taken for standard input.
const STDIN = '-';

// The PDF piped in, read to the end. Refused when stdin is a terminal, where
// reading would wait for typing, and over 2 GB, as readFileSync refuses a file.
// Empty stdin (": | blackbar -", or a curl that failed) is named as stdin, not
// called "This file is empty." as if a file had been given.
async function readStdin() {
  if (process.stdin.isTTY) throw Object.assign(new Error('stdin is a terminal'), { code: 'STDIN_TTY' });
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 2 ** 31 - 1) throw Object.assign(new Error('stdin too large'), { code: 'ERR_FS_FILE_TOO_LARGE' });
    chunks.push(chunk);
  }
  if (!size) throw Object.assign(new Error('stdin is empty'), { code: 'STDIN_EMPTY' });
  return Buffer.concat(chunks);
}

// Node's errors from writing the --sarif file, as what went wrong and what to do.
const WRITE_ERRORS = {
  ENOENT: 'the folder it would go in does not exist. Create the folder or give another path.',
  ENOTDIR: 'part of the path is a file, not a folder. Give another path.',
  EISDIR: 'that is a folder. Give a file name, such as results.sarif.',
  EACCES: 'permission denied. Give a path you can write to.',
  EPERM: 'permission denied. Give a path you can write to.',
  EROFS: 'the disk is read-only. Give a path on a writable disk.',
  ENOSPC: 'the disk is full. Free some space or give a path on another disk.',
  ISPDF: 'it is a PDF, and blackbar never writes over one. Give another name, such as results.sarif.',
  CHECKED: 'it is one of the files being checked, and blackbar never writes over one. Give another name, such as results.sarif.',
};

// Whether file is a PDF already on disk ("%PDF-" in its first 1024 bytes,
// or a name ending in .pdf): "--sarif a.pdf --" or "--sarif a.pdf b.pdf",
// meant to check a.pdf, must not replace it with the log. pdf.js also reads
// a PDF whose header comes later or is missing, so the name counts too.
// Only a regular file is read: reading a pipe (mkfifo, or >(gzip) and
// /dev/stdout on Linux) waits for what blackbar itself would write, so it
// hung for good.
function isPdfFile(file) {
  let fd;
  try {
    if (!statSync(file).isFile()) return false;
    if (/\.pdf$/i.test(file)) return true;
    fd = openSync(file, 'r');
    const head = Buffer.alloc(1024);
    const n = readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, n).includes('%PDF-');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A path as the disk names it, through links and letter case, or resolved
// when it doesn't exist; expand() tells files apart the same way.
function diskName(p) {
  // An empty name resolves to the current folder, which it is not.
  if (p === '') return p;
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

// Whether file is one of the paths in the set of disk names.
function sameFile(file, set) {
  return set.size > 0 && set.has(diskName(file));
}

const NO_PDF = 'No PDF files in this folder, so nothing in it was checked.';

// A symbolic link whose target is gone gave "No such file." for a file that
// ls lists, and a link that leads round to itself gave Node's own "ELOOP:
// too many symbolic links encountered" text. Both say what the link is.
const LINK_ERRORS = {
  ENOENT: "This is a symbolic link to a file that doesn't exist, so there is nothing to check. Point the link at the PDF again, or remove it.",
  ELOOP: 'This is a symbolic link that leads back round to itself, so there is no file to check. Point the link at the PDF, or remove it.',
};

// Whether path itself is a symbolic link (not standard input).
function isLink(path) {
  if (path === STDIN) return false;
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

const FOLDER_DENIED = "Permission denied, so blackbar can't list the PDFs in this folder. Give yourself read access to it, or name its PDFs directly.";

const LEVELS = { none: Infinity, warn: 1, leak: 2 };
const RANK = { warn: 1, leak: 2 };
const FORMATS = ['text', 'json', 'sarif'];

// One SARIF rule per check, with a longer full description where one
// line can't cover every kind of finding. The anchors are the section ids in how-it-works.html.
const DOCS = 'https://unicornkiller42.github.io/blackbar/how-it-works.html';
const RULES = [
  ['under-box', 'Text under boxes', 'Text is still in the page under a box, a filled shape, a thick line or a pasted image.', 'error'],
  ['unapplied', 'Unapplied redactions', 'A redaction mark was placed over text but never applied, or a dark annotation or form field sits on top of text that is still in the page.', 'error'],
  ['revisions', 'Earlier versions', 'An earlier saved version inside the file, or old page content no page draws any more, still has text the final version removed, an earlier version has an image from before black bars were painted into it, or a page thumbnail shows the page before its boxes went on.', 'error'],
  ['hidden', 'Hidden text', 'White, invisible, faint, tiny, squeezed, off-page, clipped-out or switched-off text, text in a font whose letters draw nothing, or a form field value drawn in white, is still in the file.', 'error',
    'Text is in the file but drawn so that nobody sees it. This covers white or near-white text on the bare page, on a white part of a picture or stencil logo, or on a box in a layer that is switched off, where only the words that sit on white are reported; text that is invisible or so faint that nothing shows, smaller than 2 points, squeezed to a smudge, off the page, clipped out or in a switched-off layer; text in a Type3 font whose letters draw nothing; and form field values drawn white or near white with no coloured field background. Anyone can still select, copy or search the text, or read a field value from the form data. Delete the text or clear the field, or use a remove-hidden-information command, then save as a new file.'],
  ['outside', 'Text outside the page', 'A bookmark, comment, form field, tag, link, script, page label, named destination or document property holds words no page shows, or words hidden under a box.', 'warning'],
  ['metadata', 'Metadata', 'Document properties or XMP metadata name a person or describe the document.', 'warning'],
  ['attachments', 'Attachments', 'Files are embedded in the PDF or pinned to a page.', 'warning'],
  ['widths', 'Box widths', 'A redaction box is sized to its hidden word, so its width tells how many characters it hides.', 'warning'],
].map(([id, name, text, level, full = text]) => ({
  id,
  name,
  shortDescription: { text },
  fullDescription: { text: full },
  helpUri: `${DOCS}#${id}`,
  help: { text: `${full} See ${DOCS}#${id}` },
  defaultConfiguration: { level },
  properties: { tags: ['security', 'redaction'] },
}));
const RULE_INDEX = new Map(RULES.map((r, i) => [r.id, i]));
const SARIF_LEVEL = { leak: 'error', warn: 'warning' };

// A path relative to the current folder, or as given when it lies outside it.
// Only a ".." segment leads out, so a file named ..foo.pdf stays relative.
// On another Windows drive relative() gives the resolved absolute path, kept
// as it is, since a drive-relative D:a.pdf as given is not absolute. For the
// same reason a drive-relative C:..\a.pdf that leads out is resolved.
// Standard input is shown as "-"; a real file that would also show as "-"
// (./- in the current folder) is shown as ./-, so the two differ. "-" is
// written out rather than STDIN: tests run this function on its own.
function displayPath(path) {
  if (path === '-') return '-';
  const rel = relative(process.cwd(), path);
  if (rel === '-') return `.${sep}-`;
  if (isAbsolute(rel)) return rel;
  const outside = rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../');
  if (!outside) return rel || path;
  return parse(path).root && !isAbsolute(path) ? resolve(path) : path;
}

// A path as a SARIF artifact URI: relative with forward slashes, or file:// when absolute.
// A lone surrogate, possible in a Windows file name, becomes U+FFFD, as in a file:// URI.
function artifactUri(file) {
  if (isAbsolute(file)) return pathToFileURL(file).href;
  return file.toWellFormed().split(sep).join('/').split('/').map(encodeURIComponent).join('/');
}

// Where on the page a finding is, rounded to whole points, so two findings
// on one page get different fingerprints.
function findingRect(f) {
  const r = Array.isArray(f.rect) ? f.rect : Array.isArray(f.rects?.[0]) ? f.rects[0] : null;
  return r && r.every(Number.isFinite) ? r.map((v) => Math.round(v)) : null;
}

// seen: Map shared by one log, counting findings that hash the same, so exact
// duplicates still get distinct fingerprints.
function sarifResult(file, f, showRecovered, seen = new Map()) {
  const page = f.page ?? null;
  const rect = findingRect(f);
  const properties = { severity: f.severity };
  if (page != null) properties.page = page;
  if (rect) properties.rect = rect;
  if (f.fix) properties.fix = f.fix;
  if (showRecovered && typeof f.recovered === 'string' && f.recovered) properties.recovered = f.recovered;
  const result = {
    ruleId: f.check,
    level: SARIF_LEVEL[f.severity] ?? 'warning',
    message: { text: showBidi(f.detail ? `${f.title}. ${f.detail}` : f.title) },
    locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(file) } } }],
    // GitHub matches alerts across runs by fingerprint; a PDF has no lines to hash.
    partialFingerprints: { 'blackbarFinding/v2': fingerprint(file, f, page, rect, seen) },
    properties,
  };
  if (RULE_INDEX.has(f.check)) result.ruleIndex = RULE_INDEX.get(f.check);
  return result;
}

function fingerprint(file, f, page, rect, seen) {
  const key = [file, f.check, page ?? '', f.title, rect ? rect.join(',') : ''].join('\0');
  const occurrence = (seen.get(key) ?? 0) + 1;
  seen.set(key, occurrence);
  return createHash('sha256').update(`${key}\0${occurrence}`).digest('hex');
}

function sarifLog(version, results, notifications) {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'blackbar',
          version,
          semanticVersion: version,
          informationUri: 'https://unicornkiller42.github.io/blackbar/',
          rules: RULES,
        },
      },
      // A warning (a folder with no PDF) leaves the run successful.
      invocations: [{ executionSuccessful: !notifications.some((n) => n.level === 'error'), toolExecutionNotifications: notifications }],
      results,
    }],
  };
}

// GitHub workflow commands: https://docs.github.com/actions/reference/workflow-commands-for-github-actions
const escapeData = (s) => clean(String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A'));
const escapeDataRaw = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeDataRaw(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
function annotation(kind, file, title, message) {
  return `::${kind} file=${clean(escapeProperty(file))},title=${clean(escapeProperty(title))}::${escapeData(message)}\n`;
}

function usageError(msg) {
  process.stderr.write(`blackbar: ${clean(msg)}\nRun blackbar --help for usage.\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { format: 'text', sarifFile: null, showRecovered: false, failOn: 'leak', quiet: false, paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag) => (flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : argv[++i]);
    if (a === '--') { opts.paths.push(...argv.slice(i + 1)); opts.endOfOptions = true; break; }
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version' || a === '-v') opts.version = true;
    else if (a === '--json') opts.format = 'json';
    else if (a === '--format' || a.startsWith('--format=')) {
      const v = value(a);
      if (!FORMATS.includes(v)) usageError(`--format must be text, json or sarif (got ${v === undefined ? 'nothing' : JSON.stringify(v)})`);
      opts.format = v;
    } else if (a === '--sarif' || a.startsWith('--sarif=')) {
      const v = value(a);
      // "-" would read as standard output, but the log always goes to a file:
      // --format sarif prints it. It was written to a file named "-".
      if (v === '-') usageError('--sarif takes a file name, not - (use --format sarif to print the log, or --sarif=./- for a file named -)');
      // "--sarif --json" would otherwise write the log to a file named --json.
      if (!v || (a === '--sarif' && v.startsWith('-'))) usageError('--sarif needs a file name');
      opts.sarifFile = v;
    }
    else if (a === '--show-recovered') opts.showRecovered = true;
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--fail-on' || a.startsWith('--fail-on=')) {
      const v = value(a);
      if (!Object.hasOwn(LEVELS, v ?? '')) usageError(`--fail-on must be leak, warn or none (got ${v === undefined ? 'nothing' : JSON.stringify(v)})`);
      opts.failOn = v;
    } else if (a.startsWith('-') && a !== '-') usageError(`unknown option ${a}`);
    else opts.paths.push(a);
  }
  return opts;
}

// Expand folders into their *.pdf files (sorted, recursive). Symbolic links
// are followed; a folder reached twice (a link loop) is walked once. Paths
// that cannot be listed are returned as-is so reading them reports the error.
// A path named twice (a.pdf and ./a.pdf, or a file and its folder) is checked
// once, so its findings are not printed, counted and uploaded twice. That
// holds through symbolic links too (a.pdf and link-to-its-folder/a.pdf), and
// for letter case on a disk that ignores it (Docs/a.pdf and docs/A.pdf): the
// native realpath gives the name as the disk stores it.
// A folder named in paths that holds no PDF at any depth is returned too, in
// its place, and listed in `empty`, so it is reported rather than skipped.
function expand(paths) {
  const out = [];
  const empty = new Set();
  const listed = new Set();
  const add = (p) => {
    // "a.pdf/" can't be opened, and must not take the place of a.pdf.
    const key = existsSync(p) ? diskName(p) : `\0${diskName(p)}`;
    if (listed.has(key)) return;
    listed.add(key);
    out.push(p);
  };
  // The PDFs (and unlistable folders) found under each folder walked, so a
  // folder reached again (named twice, or through a link) is not called empty.
  const found = new Map();
  const walk = (dir) => {
    let real;
    try { real = realpathSync(dir); } catch { real = dir; }
    if (found.has(real)) return found.get(real);
    found.set(real, 0);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      add(dir);
      found.set(real, 1);
      return 1;
    }
    let n = 0;
    for (const e of entries) {
      const p = join(dir, e.name);
      let isDir = e.isDirectory(), isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const st = statSync(p);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          isFile = true; // a dangling link named *.pdf is reported when read
        }
      }
      if (isDir) n += walk(p);
      else if (isFile && /\.pdf$/i.test(e.name)) { add(p); n++; }
    }
    found.set(real, n);
    return n;
  };
  for (const p of paths) {
    // Standard input is read once, however often "-" is given.
    if (p === STDIN) {
      if (!listed.has(STDIN)) { listed.add(STDIN); out.push(p); }
      continue;
    }
    let st = null;
    try { st = statSync(p); } catch { /* reported when read */ }
    if (!st?.isDirectory()) add(p);
    else if (!walk(p)) {
      const before = out.length;
      add(p);
      if (out.length > before) empty.add(p);
    }
  }
  return { files: out, empty };
}

// Colour only on a terminal, decided per stream: "blackbar x.pdf 2> errors.log"
// must not put escape codes in the log.
const noColour = 'NO_COLOR' in process.env && process.env.NO_COLOR !== '';
const useColour = process.stdout.isTTY && !noColour;
const paint = (code) => (s) => (useColour ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = paint('31;1'), yellow = paint('33;1'), green = paint('32;1'), dim = paint('2');
const errorTag = process.stderr.isTTY && !noColour ? '\x1b[31;1merror\x1b[0m' : 'error';
const warningTag = process.stderr.isTTY && !noColour ? '\x1b[33;1mwarning\x1b[0m' : 'warning';
const TONE = { leak: red, warn: yellow, pass: green };

function dropPage(title, page) {
  if (page == null) return title;
  const colon = title.indexOf(': ');
  const head = colon < 0 ? title : title.slice(0, colon);
  const phrase = new RegExp(` on page ${page}\\b`);
  if (phrase.test(head) || colon < 0) return head.replace(phrase, '') + title.slice(head.length);
  // A label with no page before the colon ("Scanned page: nothing readable
  // under 1 black bar on page 1") puts the page at the end. A head that
  // names the page ("File attached to page 1:") is followed by a file name.
  if (new RegExp(`\\bpage ${page}\\b`).test(head)) return title;
  return title.replace(new RegExp(` on page ${page}$`), '');
}

function plainSummary(file, report, verdict, showRecovered) {
  const lines = [`${TONE[verdict.tone](clean(verdict.line))}  ${clean(file)}`];
  // The page column is as wide as this file's longest label, so "p.1000"
  // lines up with "p.3" and "file".
  const label = (f) => (f.page != null ? `p.${f.page}` : 'file');
  const width = report.findings.reduce((w, f) => Math.max(w, label(f).length), 5);
  const indent = ' '.repeat(width + 4);
  for (const f of report.findings) {
    const where = label(f).padEnd(width);
    const sev = (f.severity === 'leak' ? red : yellow)(f.severity.padEnd(4));
    // "on page N" in a title repeats the first column. Not after a colon,
    // where a title quotes a name from the file: an attachment named
    // "minutes on page 3.txt" is printed whole.
    const title = clean(dropPage(String(f.title), f.page));
    lines.push(`  ${where}  ${sev}  ${title}  ${dim(`(fix: ${clean(f.fix)})`)}`);
    if (showRecovered && typeof f.recovered === 'string' && f.recovered) {
      for (const l of f.recovered.split(/\r?\n/)) lines.push(`${indent}${dim('|')} ${clean(l)}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (opts.version) { process.stdout.write(`${pkg.version ?? '0.0.0'}\n`); return 0; }
  const sarif = opts.format === 'sarif' || opts.sarifFile != null;
  // Nothing after "--" (the Action's path input left empty) still writes the
  // SARIF log below. Without "--" it is a plain usage error, so a mistyped
  // "--sarif file.pdf" never writes over file.pdf.
  if (!opts.paths.length && !(sarif && opts.endOfOptions)) usageError('no files given');

  // The engine first, so its polyfills are in place before pdf.js evaluates.
  const { audit } = await import('../src/audit.js');
  const pdfjs = await import('../vendor/pdfjs/pdf.min.mjs');
  const { verdictFor } = await import('../src/app.js');

  const json = opts.format === 'json';
  // The files given to check, found by expand below, as the disk names them.
  let checked = new Set();
  // Prints the SARIF log and writes it to --sarif; false if that file could
  // not be written.
  const emitSarif = (results, notifications) => {
    const log = jsonForLog(JSON.stringify(sarifLog(pkg.version ?? '0.0.0', results, notifications), null, 2)) + '\n';
    if (opts.format === 'sarif') process.stdout.write(log);
    if (opts.sarifFile != null) {
      try {
        // A file just checked is never replaced by the log, whatever its
        // name or header: "--sarif scan b.pdf" meant to check scan too.
        if (sameFile(opts.sarifFile, checked)) throw Object.assign(new Error('checked'), { code: 'CHECKED' });
        if (isPdfFile(opts.sarifFile)) throw Object.assign(new Error('a PDF'), { code: 'ISPDF' });
        // Linux can't open these names when another program reads the output
        // through a socket, as Node does: writing failed with ENXIO.
        const stream = { '/dev/stdout': process.stdout, '/dev/stderr': process.stderr }[opts.sarifFile];
        if (stream) stream.write(log);
        else writeFileSync(opts.sarifFile, log);
      } catch (err) {
        const why = Object.hasOwn(WRITE_ERRORS, err?.code ?? '') ? WRITE_ERRORS[err.code] : err?.message || String(err);
        process.stderr.write(`blackbar: could not write ${clean(opts.sarifFile)}: ${clean(why)}\n`);
        return false;
      }
    }
    return true;
  };

  // An empty path list after "--" is still a usage error, but the log is
  // written, as when no PDF is found.
  if (!opts.paths.length) {
    process.stderr.write('blackbar: no files given\nRun blackbar --help for usage.\n');
    emitSarif([], [{ level: 'error', message: { text: 'No files were given to check.' } }]);
    return 2;
  }

  const { files, empty } = expand(opts.paths);
  checked = new Set(files.filter((p) => p !== STDIN && !empty.has(p)).map(diskName));
  if (files.length === empty.size) {
    process.stderr.write('blackbar: no PDF files found in the given paths.\n');
    // Still a valid log, so a following upload-sarif step finds its file.
    if (sarif) emitSarif([], [{ level: 'error', message: { text: 'No PDF files were found in the given paths.' } }]);
    return 2;
  }

  const threshold = LEVELS[opts.failOn];
  const annotate = process.env.GITHUB_ACTIONS === 'true' && opts.format === 'text';
  const results = [];
  const notifications = [];
  let failed = false;
  let unreadable = false;
  let printed = 0;
  const seen = new Map();

  for (const path of files) {
    const file = displayPath(path);
    if (empty.has(path)) {
      // A warning, not an error: a glob such as docs/* can list a folder of
      // images next to the PDFs, and that must not fail the run.
      process.stderr.write(`${warningTag}  ${clean(file)}: ${NO_PDF}\n`);
      if (annotate) process.stdout.write(annotation('warning', file, 'blackbar found no PDF in this folder', NO_PDF));
      if (sarif) {
        notifications.push({
          level: 'warning',
          message: { text: showBidi(`${file}: ${NO_PDF}`) },
          locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(file) } } }],
        });
      }
      continue;
    }
    let bytes, report;
    try {
      if (path === '') throw Object.assign(new Error('empty file name'), { code: 'EMPTY_NAME' });
      bytes = new Uint8Array(path === STDIN ? await readStdin() : readFileSync(path));
      report = await audit(bytes, { pdfjs });
    } catch (err) {
      unreadable = true;
      let message = Object.hasOwn(READ_ERRORS, err?.code ?? '') ? READ_ERRORS[err.code] : err?.message || String(err);
      // A folder that can't be listed comes here too (see expand), and is not a file.
      if (err?.code === 'EACCES' || err?.code === 'EPERM') {
        let dir = false;
        try { dir = statSync(path).isDirectory(); } catch { /* keep the file sentence */ }
        if (dir) message = FOLDER_DENIED;
      }
      if (Object.hasOwn(LINK_ERRORS, err?.code ?? '') && isLink(path)) message = LINK_ERRORS[err.code];
      // --json keeps the name as given, "".
      const shown = path === '' ? EMPTY_SHOWN : file;
      if (json) process.stdout.write(jsonForLog(JSON.stringify({ file, error: message })) + '\n');
      else process.stderr.write(`${errorTag}  ${clean(shown)}: ${clean(message)}\n`);
      if (annotate) process.stdout.write(annotation('error', file, 'blackbar could not read this file', message));
      if (sarif) {
        notifications.push({
          level: 'error',
          message: { text: showBidi(`${shown}: ${message}`) },
          // An empty name has no file for a location to point at.
          ...(path === '' ? {} : { locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(file) } } }] }),
        });
      }
      continue;
    }
    if (report.findings.some((f) => RANK[f.severity] >= threshold)) failed = true;
    if (sarif) for (const f of report.findings) results.push(sarifResult(file, f, opts.showRecovered, seen));
    if (opts.quiet && !report.findings.length) continue;

    if (opts.format === 'sarif') {
      // Printed once, after the last file.
    } else if (json) {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const findings = opts.showRecovered ? report.findings : report.findings.map(({ recovered, ...f }) => f);
      process.stdout.write(jsonForLog(JSON.stringify({ file, sha256, ...report, findings })) + '\n');
    } else {
      if (printed++) process.stdout.write('\n');
      process.stdout.write(plainSummary(file, report, verdictFor(report), opts.showRecovered) + '\n');
      if (annotate) {
        for (const f of report.findings) {
          process.stdout.write(annotation(f.severity === 'leak' ? 'error' : 'warning', file, f.title, f.detail || f.title));
        }
      }
    }
  }
  if (sarif && !emitSarif(results, notifications)) return 2;
  return unreadable ? 2 : failed ? 1 : 0;
}

// A crash's stack, with its message cleaned like any untrusted text, so a
// newline in it stays \x0a, and each stack frame Node adds on a line of its own.
function crashText(err) {
  const stack = err?.stack;
  if (typeof stack !== 'string' || !stack) return clean(err);
  return stack.split(/\n(?= {4}at )/).map(clean).join('\n');
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write(`blackbar: ${crashText(err)}\n`);
    process.exitCode = 2;
  },
);
