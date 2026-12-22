// Static checks of the "How redactions leak" explainer page: local-only
// resources, one section per engine check in the app's order, links back to
// the tool, and offline caching.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { CHECKS } from '../src/audit.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const html = read('how-it-works.html');
const css = read('doc.css');

// The only outside addresses the page may mention: plain links to the paper
// the box-width section cites and to the vendors' own help pages in the
// tools section. They are links the reader can follow, never resources the
// page loads.
const ALLOWED_LINKS = [
  'https://petsymposium.org/popets/2023/popets-2023-0069.php',
  'https://experienceleague.adobe.com/en/docs/document-cloud-learn/acrobat-learning/advanced-tasks/redact',
  'https://support.apple.com/guide/preview/prvw11580/mac',
  'https://help.libreoffice.org/latest/en-US/text/shared/guide/redaction.html',
  'https://help.libreoffice.org/latest/en-US/text/shared/guide/auto_redact.html',
  'https://support.microsoft.com/en-us/office/remove-hidden-data-and-personal-information-by-inspecting-documents-presentations-or-workbooks-356b7b5d-77af-44fe-a07f-9aa4d085966f',
];

test('explainer files exist', () => {
  for (const f of ['how-it-works.html', 'doc.css']) assert.ok(existsSync(join(root, f)), `${f} is missing`);
});

test('the page loads only local files that exist', () => {
  const tags = [...html.matchAll(/<(link|script|img|iframe|source|video|audio|object|embed)\b[^>]*>/gi)].map((m) => m[0]);
  assert.ok(tags.some((t) => /href="style\.css"/.test(t)) && tags.some((t) => /href="doc\.css"/.test(t)), 'stylesheets missing');
  for (const t of tags) {
    for (const m of t.matchAll(/\b(?:src|href)\s*=\s*"([^"]+)"/g)) {
      const ref = m[1];
      assert.ok(!/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith('//'), `non-local resource: ${ref}`);
      assert.ok(!ref.startsWith('/'), `root-absolute reference: ${ref}`);
      assert.ok(existsSync(join(root, ref.split(/[?#]/)[0])), `referenced file missing: ${ref}`);
    }
  }
  assert.ok(!/\bstyle\s*=\s*"[^"]*url\(/i.test(html), 'inline style loads a URL');
  assert.ok(!/<script\b/i.test(html), 'the explainer needs no script');
});

test('links are local, in-page, or allowed outside links', () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const m of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
    const ref = m[1];
    if (ref.startsWith('#')) {
      assert.ok(ids.has(ref.slice(1)), `broken in-page link: ${ref}`);
    } else if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(ref)) {
      assert.ok(ALLOWED_LINKS.includes(ref), `unexpected outside link: ${ref}`);
    } else {
      assert.ok(!ref.startsWith('/'), `root-absolute link: ${ref}`);
      assert.ok(existsSync(join(root, ref.split(/[?#]/)[0])), `linked file missing: ${ref}`);
    }
  }
  // No other outside address anywhere in the page or its stylesheet.
  // Link-preview meta tags must use absolute URLs; only this site's own are allowed.
  const rest = html.replaceAll('http://www.w3.org/2000/svg', '')
    .replace(/<meta\s+(?:property|name)="(?:og|twitter):[^"]+"\s+content="https:\/\/unicornkiller42\.github\.io\/blackbar\/[^"]*"\s*\/?>/g, '');
  for (const m of rest.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) {
    assert.ok(ALLOWED_LINKS.includes(m[0]), `outside address in page: ${m[0]}`);
  }
  assert.ok(!/https?:\/\//i.test(css), 'doc.css contains an http(s) URL');
  for (const f of ['how-it-works.html', 'doc.css']) {
    assert.ok(!/\/Users\/|\/home\//.test(read(f)), `${f} contains an absolute home path`);
  }
});

test('no web fonts or remote CSS in doc.css', () => {
  assert.ok(!/@import/i.test(css), 'doc.css uses @import');
  assert.ok(!/@font-face/i.test(css), 'doc.css declares a web font');
  for (const m of css.matchAll(/url\(([^)]*)\)/g)) assert.match(m[1].trim(), /^["']?data:/, `doc.css loads ${m[1]}`);
});

test('CSP matches the app', () => {
  const csp = (s) => s.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
  assert.ok(csp(html), 'CSP meta missing');
  assert.equal(csp(html), csp(read('index.html')));
});

test('every check id has a section, in the app order, with a diagram and a fix', () => {
  const positions = CHECKS.map(([id, name]) => {
    const open = html.match(new RegExp(`<section[^>]*\\bid="${id}"[^>]*>`));
    assert.ok(open, `no section for check ${id}`);
    const start = open.index;
    const end = html.indexOf('</section>', start);
    const body = html.slice(start, end);
    assert.ok(body.includes(`>${name}</h2>`), `section ${id} is not titled "${name}"`);
    assert.match(body, /<svg\b[^>]*role="img"/, `section ${id} has no diagram`);
    assert.match(body, /<title\b/, `diagram in ${id} has no accessible title`);
    assert.ok(/How blackbar finds it/.test(body), `section ${id} does not say how blackbar finds it`);
    assert.ok(/How to fix it/.test(body), `section ${id} does not say how to fix it`);
    return start;
  });
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'sections are not in the app order');
  for (const [id] of CHECKS) assert.ok(html.includes(`href="#${id}"`), `table of contents misses ${id}`);
});

test('page covers the basics, the limits and the workflow', () => {
  for (const id of ['page', 'limits', 'workflow']) assert.match(html, new RegExp(`<section[^>]*\\bid="${id}"`), `#${id} missing`);
  assert.match(html, /<ol class="steps">[\s\S]*?Save as a new file[\s\S]*?Check the new file with blackbar[\s\S]*?Publish/);
  assert.ok(html.includes('No leaks found by these checks'));
  assert.ok(/never guesses/i.test(html), 'box-width section must say blackbar never guesses');
  assert.ok(!/\bis safe\b|\bsafe to publish\b/i.test(html), 'page calls a file safe');
});

test('the page links back to the tool, and the tool links to the page', () => {
  assert.ok((html.match(/href="index\.html"/g) || []).length >= 2, 'expected at least two links back to the tool');
  const index = read('index.html');
  const topbar = index.match(/<header class="topbar">([\s\S]*?)<\/header>/)[1];
  const doc = topbar.indexOf('href="how-it-works.html"');
  assert.ok(doc >= 0, 'top bar has no How it works link');
  assert.ok(doc < topbar.indexOf('id="try-sample"'), 'How it works should sit left of Try a sample');
  const empty = index.match(/<section class="empty"[\s\S]*?<\/section>/)[0];
  assert.ok(empty.indexOf('href="how-it-works.html"') > empty.indexOf('class="samples"'), 'empty state has no link under the samples');
});

test('the explainer is precached for offline use', () => {
  const sw = read('sw.js');
  const block = sw.match(/const PRECACHE = \[([\s\S]*?)\];/)[1];
  for (const f of ['how-it-works.html', 'doc.css']) assert.ok(block.includes(`'${f}'`), `${f} is not precached`);
});

// The README and this page describe the same checks; these lines pin the
// details that changed in the engine and are easy to leave behind in either.
const readme = read('README.md');

test('docs say a placeholder title such as Untitled is not reported', () => {
  for (const [name, text] of [['README.md', readme], ['how-it-works.html', html]]) {
    assert.ok(/"Untitled"/.test(text), `${name} says every filled-in title is reported`);
  }
});

test('README lists little-endian UTF-16 among the text string encodings', () => {
  assert.ok(/little-endian/.test(readme), 'README says text strings are decoded from UTF-16BE only');
});

test('README says how control characters in recovered text are shown', () => {
  assert.ok(/`\[U\+0001\]`/.test(readme), 'README names only bidi controls, not control characters shown as [U+0001]');
});
