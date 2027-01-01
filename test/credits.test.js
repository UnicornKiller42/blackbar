// CREDITS.md names the licences of the code inside the two pdf.js files. Their
// texts must be in the repository, since these licences ask for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const credits = read('CREDITS.md');
const linked = [...credits.matchAll(/\]\((?!https?:)([^)#]+)\)/g)].map((m) => m[1]);

test('every file CREDITS.md links to is there and holds a licence text', () => {
  assert.ok(linked.length >= 7, `only ${linked.length} files linked`);
  for (const p of linked) {
    const text = read(p).trim();
    // A saved error page is a few words or HTML.
    assert.ok(text.length > 200 && !text.startsWith('<'), `${p} holds no licence text`);
  }
});

test('every file in vendor/pdfjs/licenses is named in CREDITS.md', () => {
  const files = readdirSync(new URL('vendor/pdfjs/licenses/', root)).filter((f) => !f.startsWith('.'));
  for (const f of files) assert.ok(linked.includes(`vendor/pdfjs/licenses/${f}`), f);
});

test('CREDITS.md names the versions of pdf.js and core-js that are in vendor', () => {
  const version = /^pdf\.js ([\d.]+) /.exec(read('vendor/pdfjs/VERSION'))[1];
  assert.ok(credits.includes(`(https://github.com/mozilla/pdf.js) ${version},`), `pdf.js ${version}`);
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
    const coreJs = /core-js\/blob\/v([\d.]+)\/LICENSE/.exec(read(`vendor/pdfjs/${f}`))[1];
    assert.ok(credits.includes(`core-js ${coreJs},`), `core-js ${coreJs} in ${f}`);
  }
});

test('the README links CREDITS.md, and the offline copy leaves the texts out', () => {
  assert.match(read('README.md'), /\]\(CREDITS\.md\)/);
  const list = /const PRECACHE = \[([\s\S]*?)\];/.exec(read('sw.js'))[1];
  assert.doesNotMatch(list, /CREDITS|LICENSE|licenses/);
});

test('the package carries CREDITS.md and the vendor folder', () => {
  const { files } = JSON.parse(read('package.json'));
  for (const f of ['CREDITS.md', 'vendor/']) assert.ok(files.includes(f), f);
});
