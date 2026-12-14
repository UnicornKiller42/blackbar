#!/usr/bin/env node
// blackbar on the command line: audit redacted PDFs in scripts and CI.
//
//   blackbar file.pdf [more.pdf | folder ...] [--json] [--fail-on leak|warn|none]
//
// Exit codes: 0 nothing at or above --fail-on, 1 findings at or above it,
// 2 a file could not be read (or bad usage).

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

const HELP = `blackbar - check redacted PDFs for leaks before you publish them

Usage:
  blackbar [options] <file.pdf | folder> ...

Folders are searched recursively for *.pdf files.

Options:
  --json             One JSON object per file (one per line): the engine report
                     plus "file" and "sha256". Recovered text is left out.
  --show-recovered   Include the recovered text (in JSON and in the plain
                     output). Handle the output like the unredacted document.
  --fail-on <level>  leak (default), warn or none. Exit 1 if any finding is at
                     or above this level.
  --quiet            Only print files that have findings (and read errors).
  --help             Show this help.
  --version          Show the version.

Exit codes:
  0  no findings at or above --fail-on
  1  findings at or above --fail-on
  2  a file could not be read, or the command line was wrong

"No leaks found by these checks" is the strongest result, never "safe".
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

const LEVELS = { none: Infinity, warn: 1, leak: 2 };
const RANK = { warn: 1, leak: 2 };

function usageError(msg) {
  process.stderr.write(`blackbar: ${msg}\nRun blackbar --help for usage.\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { json: false, showRecovered: false, failOn: 'leak', quiet: false, paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { opts.paths.push(...argv.slice(i + 1)); break; }
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version' || a === '-v') opts.version = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--show-recovered') opts.showRecovered = true;
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--fail-on' || a.startsWith('--fail-on=')) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      if (!(v in LEVELS)) usageError(`--fail-on must be leak, warn or none (got ${v === undefined ? 'nothing' : JSON.stringify(v)})`);
      opts.failOn = v;
    } else if (a.startsWith('-') && a !== '-') usageError(`unknown option ${a}`);
    else opts.paths.push(a);
  }
  return opts;
}

// Expand folders into their *.pdf files (sorted, recursive). Paths that
// cannot be listed are returned as-is so reading them reports the error.
function expand(paths) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      out.push(dir);
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && /\.pdf$/i.test(e.name)) out.push(p);
    }
  };
  for (const p of paths) {
    let st = null;
    try { st = statSync(p); } catch { /* reported when read */ }
    if (st?.isDirectory()) walk(p);
    else out.push(p);
  }
  return out;
}

const useColour = process.stdout.isTTY && !('NO_COLOR' in process.env && process.env.NO_COLOR !== '');
const paint = (code) => (s) => (useColour ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = paint('31;1'), yellow = paint('33;1'), green = paint('32;1'), dim = paint('2');
const TONE = { leak: red, warn: yellow, pass: green };

function plainSummary(file, report, verdict, showRecovered) {
  const lines = [`${TONE[verdict.tone](verdict.line)}  ${file}`];
  for (const f of report.findings) {
    const where = (f.page != null ? `p.${f.page}` : 'file').padEnd(5);
    const sev = (f.severity === 'leak' ? red : yellow)(f.severity.padEnd(4));
    // "on page N" in a title repeats the first column.
    const title = f.title.replace(/ on page \d+\b/, '');
    lines.push(`  ${where}  ${sev}  ${title}  ${dim(`(fix: ${f.fix})`)}`);
    if (showRecovered && typeof f.recovered === 'string' && f.recovered) {
      for (const l of f.recovered.split('\n')) lines.push(`         ${dim('|')} ${l}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (opts.version) { process.stdout.write(`${pkg.version ?? '0.0.0'}\n`); return 0; }
  if (!opts.paths.length) usageError('no files given');

  // The engine first, so its polyfills are in place before pdf.js evaluates.
  const { audit } = await import('../src/audit.js');
  const pdfjs = await import('../vendor/pdfjs/pdf.min.mjs');
  const { verdictFor } = await import('../src/app.js');

  const threshold = LEVELS[opts.failOn];
  let failed = false;
  let unreadable = false;
  let printed = 0;

  for (const path of expand(opts.paths)) {
    const file = relative(process.cwd(), path).startsWith('..') ? path : relative(process.cwd(), path) || path;
    let bytes, report;
    try {
      bytes = new Uint8Array(readFileSync(path));
      report = await audit(bytes, { pdfjs });
    } catch (err) {
      unreadable = true;
      const message = err?.code === 'ENOENT' ? 'No such file.' : err?.code === 'EISDIR' ? 'Is a directory.' : err?.message || String(err);
      if (opts.json) process.stdout.write(JSON.stringify({ file, error: message }) + '\n');
      else process.stderr.write(`${red('error')}  ${file}: ${message}\n`);
      continue;
    }
    if (report.findings.some((f) => RANK[f.severity] >= threshold)) failed = true;
    if (opts.quiet && !report.findings.length) continue;

    if (opts.json) {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const findings = opts.showRecovered ? report.findings : report.findings.map(({ recovered, ...f }) => f);
      process.stdout.write(JSON.stringify({ file, sha256, ...report, findings }) + '\n');
    } else {
      if (printed++) process.stdout.write('\n');
      process.stdout.write(plainSummary(file, report, verdictFor(report), opts.showRecovered) + '\n');
    }
  }
  return unreadable ? 2 : failed ? 1 : 0;
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write(`blackbar: ${err?.stack || err}\n`);
    process.exitCode = 2;
  },
);
