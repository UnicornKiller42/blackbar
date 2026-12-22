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

test('every README sentence about exit code 2 names a --sarif file that could not be written', () => {
  // bin/blackbar.mjs returns 2 when writing the --sarif log fails.
  const lines = readme.split('\n').filter((l) => /\b2 when\b/.test(l));
  assert.ok(lines.length >= 2, 'expected the short and the full exit code sentences');
  for (const l of lines) assert.match(l, /`--sarif` file couldn't be written/, l);
});

test('README lists little-endian UTF-16 among the text string encodings', () => {
  assert.ok(/little-endian/.test(readme), 'README says text strings are decoded from UTF-16BE only');
});

test('README says how control characters in recovered text are shown', () => {
  assert.ok(/`\[U\+0001\]`/.test(readme), 'README names only bidi controls, not control characters shown as [U+0001]');
});

test('docs say which letters of clip text count as painted, and how 4 Tr and self-coloured Type3 text are judged', () => {
  for (const [name, text] of [['README.md', readme], ['how-it-works.html', html]]) {
    assert.ok(/letters (?:of it )?that nothing paints through/i.test(text), `${name} says clip text is judged as a whole line`);
    assert.ok(/stroke paints only along its path/.test(text), `${name} does not say a stroke paints only along its path`);
    assert.ok(/4 Tr/.test(text), `${name} does not say how fill-and-clip (4 Tr) text is judged`);
    assert.ok(/Type3 font[^.]*(?:own dark colour|colour of their own)/.test(text), `${name} does not say self-coloured Type3 glyphs are not white text`);
  }
});

test('docs say an image drawn at opacity 0 is not a cover', () => {
  for (const [name, text] of [['README.md', readme], ['how-it-works.html', html]]) {
    assert.ok(/drawn at opacity 0 paints nothing/.test(text), `${name} says every see-through image over text gives a warning`);
  }
});

test('docs say box widths count stroked bars and measure along sideways lines', () => {
  const sections = [
    ['README.md', readme.match(/\*\*Box widths\.\*\*.*/)[0]],
    ['how-it-works.html', html.match(/<section[^>]*\bid="widths"[\s\S]*?<\/section>/)[0]],
  ];
  for (const [name, text] of sections) {
    assert.ok(/thick (?:straight )?line/.test(text), `${name} says only filled boxes get a width`);
    assert.ok(/runs up or down/.test(text), `${name} does not say sideways text is measured along its line`);
  }
});

test('README says a "Check incomplete" result exits 0 unless --fail-on warn', () => {
  // A file read only in part gets warn findings, and bin/blackbar.mjs fails
  // only on findings at or above --fail-on, whose default is leak.
  const full = readme.match(/^Folders are searched recursively.*$/m)[0];
  assert.match(full, /Check incomplete"[^.]*exits 0 under the default `--fail-on leak`/);
  assert.match(full, /`--fail-on warn`/);
  assert.match(full, /both unreadable and have findings, the exit code is 2/);
  const input = readme.match(/^\| `fail-on` \|.*$/m)[0];
  assert.match(input, /Check incomplete[^|]*only `warn` fails the step/);
});

test('README names the fields of a --json line and of SARIF result properties', () => {
  // The JSON line is the report from audit() in src/audit.js plus file and
  // sha256; sarifResult in bin/blackbar.mjs fills the SARIF properties.
  const json = readme.match(/^Each `--json` line has.*$/m)?.[0];
  assert.ok(json, 'README does not describe the fields of a --json line');
  for (const field of ['pageCount', 'pages', 'checks', 'findings', 'stats', 'skipped', 'status', 'na', 'severity', 'page', 'rect', 'rects', 'recovered']) {
    assert.ok(json.includes(`\`${field}`), `--json fields leave out ${field}`);
  }
  assert.match(json, /no verdict field/);
  const sarif = readme.match(/^`--format sarif` prints one.*$/m)[0];
  for (const prop of ['severity', 'fix', 'page', 'rect', 'recovered']) {
    assert.ok(sarif.includes(`\`${prop}\``), `SARIF properties leave out ${prop}`);
  }
});

test('docs say a straight stroke needs only half a character along it', () => {
  // bandCovers in src/audit.js: a level or upright band hides a glyph when it
  // covers STROKE_SHARE (80%) of it across the band and more than half of it
  // along the band; the 5 x 5 grid is for slanted, freehand and joined bands.
  const readmeText = readme.match(/\*\*Text under boxes\.\*\*.*/)[0];
  assert.match(readmeText, /one straight piece[^.]*at least 80% of the character across the piece and more than half of it along the piece/);
  assert.match(readmeText, /pieces together hide at least 80% of a 5 x 5 grid/);
  const page = html.replace(/<[^>]*>/g, '');
  assert.match(page, /80% of their height and more than half of their width/);
  assert.match(page, /pieces together hide at least 80% of a grid of 25 points/);
});

test('docs say an image pdf.js decodes in over 3 seconds counts as unread', () => {
  // imagePixels in src/audit.js gives up after IMAGE_WAIT_MS; the image is
  // then unread (a warning, not a leak) and scanOf never looks for bars.
  const wait = Number(read('src/audit.js').match(/const IMAGE_WAIT_MS = (\d+);/)[1]);
  assert.equal(wait, 3000, 'update the docs: the image decode wait changed');
  const readmeText = readme.match(/\*\*Text under boxes\.\*\*.*/)[0];
  const page = html.replace(/<[^>]*>/g, '');
  for (const [name, text] of [['README.md', readmeText], ['how-it-works.html', page]]) {
    assert.match(text, /3 seconds to decode each image[^.]*counts as unread/, `${name} leaves out the image decode wait`);
    assert.match(text, /instead of a leak, and no black or grey bars are looked for in it/, `${name} does not say a slow scan loses its bar check`);
  }
});
