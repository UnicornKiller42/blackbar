// Static checks of the UI shell: no network references, offline cache list
// matches real files, and the check order matches the engine contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const CONTRACT_ORDER = ['under-box', 'unapplied', 'revisions', 'hidden', 'outside', 'metadata', 'attachments', 'widths'];
const UI_FILES = ['index.html', 'style.css', 'src/app.js', 'src/viewer.js', 'sw.js', 'favicon.svg', 'manifest.webmanifest'];

test('UI files exist', () => {
  for (const f of UI_FILES) assert.ok(existsSync(join(root, f)), `${f} is missing`);
});

test('index.html references only local files that exist', () => {
  const html = read('index.html');
  const refs = [...html.matchAll(/\b(?:src|href)\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 4, 'expected stylesheet, script, icon and manifest references');
  for (const ref of refs) {
    assert.ok(!/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith('//'), `non-local reference: ${ref}`);
    assert.ok(!ref.startsWith('/'), `root-absolute reference breaks subfolder hosting: ${ref}`);
    assert.ok(existsSync(join(root, ref.split(/[?#]/)[0])), `referenced file missing: ${ref}`);
  }
});

test('no http(s) URLs or absolute home paths in UI files', () => {
  for (const f of UI_FILES) {
    const text = read(f);
    // The SVG namespace is an identifier, not a request.
    // Link-preview tags must be absolute, but the page never fetches them.
    const stripped = text
      .replaceAll('http://www.w3.org/2000/svg', '')
      .replace(/<meta (?:property|name)="(?:og|twitter):[a-z:]+" content="https:\/\/unicornkiller42\.github\.io\/blackbar\/[^"]*">/g, '');
    assert.ok(!/https?:\/\//i.test(stripped), `${f} contains an http(s) URL`);
    assert.ok(!/\/Users\/|\/home\//.test(text), `${f} contains an absolute home path`);
  }
});

test('no web fonts, CDN imports or remote CSS', () => {
  const css = read('style.css');
  assert.ok(!/@import/i.test(css), 'style.css uses @import');
  assert.ok(!/@font-face/i.test(css), 'style.css declares a web font');
  for (const m of css.matchAll(/url\(([^)]*)\)/g)) {
    assert.match(m[1].trim(), /^["']?data:/, `style.css loads ${m[1]}`);
  }
  for (const f of ['src/app.js', 'src/viewer.js']) {
    for (const m of read(f).matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      assert.ok(m[1].startsWith('./') || m[1].startsWith('../'), `${f} imports non-local ${m[1]}`);
    }
  }
});

test('app imports the engine as ./audit.js and pdf.js from vendor', () => {
  const app = read('src/app.js');
  assert.match(app, /import\s*\{\s*audit\s*\}\s*from\s*'\.\/audit\.js'/);
  assert.match(app, /from\s*'\.\.\/vendor\/pdfjs\/pdf\.min\.mjs'/);
  assert.match(app, /vendor\/pdfjs\/pdf\.worker\.min\.mjs/);
});

test('UI never persists document content', () => {
  for (const f of ['src/app.js', 'src/viewer.js', 'sw.js']) {
    const text = read(f).replace(/\/\/.*$/gm, '');
    for (const api of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie']) {
      assert.ok(!text.includes(api), `${f} uses ${api}`);
    }
  }
  // The service worker must only ever cache GET requests to its own origin.
  const sw = read('sw.js');
  assert.match(sw, /req\.method !== 'GET'/);
  assert.match(sw, /url\.origin !== self\.location\.origin/);
});

test('sw.js precache list matches files that exist, with a versioned cache name', () => {
  const sw = read('sw.js');
  assert.match(sw, /const CACHE_VERSION = '[^']+'/);
  assert.match(sw, /blackbar-\$\{CACHE_VERSION\}/);
  const block = sw.match(/const PRECACHE = \[([\s\S]*?)\];/);
  assert.ok(block, 'PRECACHE list not found');
  const entries = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const e of entries) {
    const file = e === './' ? 'index.html' : e;
    assert.ok(existsSync(join(root, file)), `precached file missing: ${e}`);
  }
  for (const needed of ['./', 'index.html', 'style.css', 'src/app.js', 'src/viewer.js', 'src/audit.js',
    'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs', 'favicon.svg', 'manifest.webmanifest']) {
    assert.ok(entries.includes(needed), `${needed} is not precached`);
  }
});

test('every sample the page can open is precached, so samples work offline after the first load', () => {
  const sw = read('sw.js');
  const entries = [...sw.match(/const PRECACHE = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const caseFile = read('src/app.js').match(/export const SAMPLE_CASE_FILE = '([^']+)'/);
  assert.ok(caseFile, 'SAMPLE_CASE_FILE not found');
  const samples = [caseFile[1], ...[...read('index.html').matchAll(/data-sample="([^"]+)"/g)].map((m) => m[1])];
  assert.ok(samples.length >= 2, 'no sample buttons found');
  let bytes = 0;
  for (const s of samples) {
    assert.ok(entries.includes(s), `${s} is not precached`);
    bytes += statSync(join(root, s)).size;
  }
  // Precaching is only worth it while the samples stay small.
  assert.ok(bytes < 64 * 1024, `samples are ${bytes} bytes; too large to precache`);
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 164, 'cache version bumped for the precached samples');
});

test('app.js check order matches the contract ids', () => {
  const app = read('src/app.js');
  const m = app.match(/export const CHECK_ORDER = \[([^\]]*)\]/);
  assert.ok(m, 'CHECK_ORDER not found');
  const ids = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual(ids, CONTRACT_ORDER);
  for (const id of CONTRACT_ORDER) assert.ok(app.includes(`'${id}'`) || app.includes(`${id}:`), `no info for ${id}`);
});

test('copy follows the brief', () => {
  const html = read('index.html');
  assert.ok(html.includes('Drop a redacted PDF to check it before you publish.'));
  assert.ok(html.includes("It's checked on this device. Nothing is uploaded."));
  assert.ok(html.includes('Processed on this device'));
  assert.ok(html.includes('Show recovered text'));
  for (const s of ['examples/good.pdf', 'examples/box-over-text.pdf', 'examples/old-revision.pdf', 'examples/scanned.pdf', 'examples/outside-text.pdf']) {
    assert.ok(html.includes(`data-sample="${s}"`), `sample chip ${s} missing`);
  }
  assert.ok(read('src/app.js').includes("'examples/case-file.pdf'"));
  // Never call a file "safe".
  for (const f of ['index.html', 'src/app.js']) {
    assert.ok(!/\bsafe\b/i.test(read(f).replace(/\/\/.*$/gm, '')), `${f} says "safe"`);
  }
  // Recovered text is hidden until the toggle is on.
  const toggle = html.match(/<input[^>]*id="show-recovered"[^>]*>/)[0];
  assert.ok(!/checked/.test(toggle), 'recovered-text toggle must default to off');
  assert.match(read('style.css'), /\.recovered\s*\{[^}]*display:\s*none/);
});

test('file input accepts PDFs and the manifest is valid local JSON', () => {
  const html = read('index.html');
  assert.match(html, /<input[^>]*type="file"[^>]*accept="application\/pdf/);
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.name, 'blackbar');
  for (const icon of manifest.icons) assert.ok(existsSync(join(root, icon.src)), `icon missing: ${icon.src}`);
});

test('motion respects prefers-reduced-motion', () => {
  assert.match(read('style.css'), /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(read('src/viewer.js'), /prefers-reduced-motion: reduce/);
});

test('several files can be picked, and the report export stays on the device', () => {
  const html = read('index.html');
  assert.match(html, /<input[^>]*type="file"[^>]*\bmultiple\b/);
  for (const id of ['files', 'file-list', 'export', 'download-report', 'copy-report']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} missing`);
  }
  assert.ok(html.includes('>Download report<') && html.includes('>Copy as text<'));
  const app = read('src/app.js');
  assert.match(app, /URL\.createObjectURL\(new Blob\(/);
  assert.match(app, /\.download = reportFileName\(/);
  assert.match(app, /navigator\.clipboard/);
  // The copy is confirmed in the live region, not only on the button.
  assert.match(app, /'Report copied to the clipboard\.'/);
  assert.match(app, /el\.statusLive\.textContent = el\.statusLive\.textContent === said/);
  assert.match(app, /crypto\?\.subtle/);
});

test('CSP is unchanged and still blocks the network', () => {
  const csp = read('index.html').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  assert.equal(csp, "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'");
});

test('every engine module is precached for offline use', () => {
  const sw = read('sw.js');
  for (const m of read('src/audit.js').matchAll(/^import\s[^'"]*['"]\.\/([^'"]+)['"]/gm)) {
    assert.ok(sw.includes(`'src/${m[1]}'`), `src/${m[1]} is not precached`);
  }
});

test('the page chip of a finding gives screen readers its name as text, not an aria-label', () => {
  const app = read('src/app.js');
  const at = app.indexOf("const chip = span('page-chip'");
  assert.ok(at > 0, 'page chip not found');
  const block = app.slice(at, app.indexOf("head.append(chip", at));
  // An aria-label on a plain span is ignored by many screen readers.
  assert.doesNotMatch(block, /aria-label/);
  // The short "p.3" is hidden from them, and "Page 3" is said instead.
  assert.match(block, /short\.setAttribute\('aria-hidden', 'true'\)/);
  assert.match(block, /span\('visually-hidden', f\.page != null \? `Page \$\{f\.page\}: ` : 'Whole file: '\)/);
  const v = Number(read('sw.js').match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 158, 'cache version bumped for the page chip');
});

test('each finding in the list says whether it is a leak or a warning in words', () => {
  const app = read('src/app.js');
  const at = app.indexOf("const chip = span('page-chip'");
  assert.ok(at > 0, 'page chip not found');
  const block = app.slice(at, app.indexOf("head.append(chip", at));
  // On screen the chip shows the severity by its colour and border style, and
  // one check can hold both leaks and warnings, so screen readers get it as
  // text, as the outlines do.
  assert.match(block, /const severity = span\('visually-hidden', f\.severity === 'leak' \? 'Leak, ' : 'Warning, '\)/);
  assert.match(block, /chip\.append\(short, severity, /);
  assert.match(read('src/viewer.js'), /f\.severity === 'leak' \? 'Leak' : 'Warning'/);
  const v = Number(read('sw.js').match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 159, 'cache version bumped for the severity text');
});

test('the page has one level-one heading, visually hidden, at the start of main', () => {
  const html = read('index.html');
  // Screen reader users jump by heading; without one there is nothing to land on.
  const h1s = [...html.matchAll(/<h1\b[^>]*>([^<]*)<\/h1>/g)];
  assert.equal(h1s.length, 1, 'expected exactly one <h1>');
  assert.match(h1s[0][0], /class="visually-hidden"/);
  assert.ok(h1s[0][1].trim().length > 0, 'the heading has text');
  assert.match(html, /<main class="workspace">\s*<h1 /);
  const v = Number(read('sw.js').match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 160, 'cache version bumped for the heading');
});

test('file names set their own direction, so a right-to-left name is cut at its own end', () => {
  // The top bar and the list of files cut a long name with an ellipsis at the
  // end of the line. In the page's left-to-right direction that cut a Hebrew
  // or Arabic name at its start and put ".pdf" on the wrong side.
  const html = read('index.html');
  assert.match(html, /<span class="filename" id="filename" dir="auto"/);
  const app = read('src/app.js');
  const at = app.indexOf("const name = span('file-name', entry.name);");
  assert.ok(at > 0, 'file name in the list not found');
  assert.match(app.slice(at, app.indexOf('row.append(', at)), /name\.dir = 'auto';/);
  // The slash before the name stays next to the wordmark whatever the name's direction.
  const css = read('style.css');
  const rule = css.match(/\.filename:not\(:empty\)::before \{([^}]*)\}/);
  assert.ok(rule, 'slash before the file name not found');
  assert.match(rule[1], /float: left;/);
  assert.match(rule[1], /margin-right: 12px;/);
  const v = Number(read('sw.js').match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 187, 'cache version bumped for the file name direction');
});
