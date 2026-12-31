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

test('README names pages left out of the page count among the causes of "Check incomplete"', () => {
  // checkPageCount in src/audit.js reports "Pages left out of the page count", which isUnread counts.
  const full = readme.match(/^Folders are searched recursively.*$/m)[0];
  assert.match(full, /read only in part \([^)]*pages left out of the page count\)/);
  const row = readme.match(/^\| Incomplete .*$/m)[0];
  assert.match(row, /pages are left out of the page count/);
});

test('README names the fields of a --json line and of SARIF result properties', () => {
  // The JSON line is the report from audit() in src/audit.js plus file and
  // sha256; sarifResult in bin/blackbar.mjs fills the SARIF properties.
  const json = readme.match(/^Each `--json` line has.*$/m)?.[0];
  assert.ok(json, 'README does not describe the fields of a --json line');
  for (const field of ['pageCount', 'pages', 'checks', 'findings', 'stats', 'skipped', 'status', 'na', 'severity', 'page', 'rect', 'rects', 'chars', 'recovered']) {
    assert.ok(json.includes(`\`${field}`), `--json fields leave out ${field}`);
  }
  assert.match(json, /no verdict field/);
  // checkWidths in src/audit.js adds chars to each Box widths finding.
  assert.match(json, /A Box widths finding also has `chars`, the number of characters the box fits/);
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

test('docs say a redaction mark in a gap cut out of a line raises nothing', () => {
  // checkUnapplied in src/audit.js skips a Redact mark with no text under it
  // when cutOut finds the line running into it from both sides (PDFKit).
  assert.match(read('src/audit.js'), /if \(!hasText && cutOut\(p, boxes\)\) continue;/, 'update the docs: kept marks are reported again');
  const readmeText = readme.match(/\*\*Unapplied redactions\.\*\*.*/)[0];
  const page = html.match(/<section[^>]*\bid="unapplied"[\s\S]*?<\/section>/)[0];
  for (const [name, text] of [['README.md', readmeText], ['how-it-works.html', page]]) {
    assert.match(text, /gap cut out of a line[^.]*raises nothing|raises nothing[^.]*gap cut out of a line/, `${name} says every mark with no text under it is a warning`);
  }
});

test('the Preview section does not say blackbar skips bookmarks', () => {
  // checkOutside in src/audit.js reads bookmark titles (source "outline").
  assert.ok(!/blackbar does not read them/.test(html), 'how-it-works.html says blackbar does not read bookmarks');
});

test('docs list what is not read in an encrypted file', () => {
  // checkOutside skips rawText and rawFields in an encrypted file, and
  // checkUnreadableContent returns before looking at its pages.
  const readmeText = readme.match(/\*\*Other places text can hide\.\*\*.*/)[0];
  const page = html.replace(/<[^>]*>/g, '');
  for (const [name, text] of [['README.md', readmeText], ['how-it-works.html', page]]) {
    for (const part of [/hidden annotations?/, /rich-text/, /tooltip of a parent field/, /open action/, /name, tooltip and scripts of a form field with no widget/]) {
      assert.match(text, new RegExp(`encrypted file[^.]*${part.source}`), `${name} leaves ${part.source} out of what an encrypted file hides`);
    }
  }
  const damaged = readme.match(/\*\*Damaged files\.\*\*.*/)[0];
  assert.match(damaged, /own content streams[^.]*form XObject[^.]*encrypted file damaged pages are not looked for/);
  assert.match(page, /does not look for damaged pages in an encrypted file/);
});

test('README says short Latin words must match a whole word', () => {
  // squashMatch in src/audit.js: LONG_KEY letters for Latin words.
  assert.equal(Number(read('src/audit.js').match(/const LONG_KEY = (\d+);/)[1]), 6, 'update the docs: the squashed-text word length changed');
  assert.match(readme, /Latin words of six letters or more, are also looked for inside the page text/);
});

test('docs say choice fields are read by the text they show and comb fields by their cells', () => {
  for (const [name, text] of [['README.md', readme], ['how-it-works.html', html]]) {
    assert.match(text, /read by the text it shows, not the (?:export value|code) it stores/, `${name} does not say a choice field is read by its display text`);
    assert.match(text, /comb field, which draws its value one character per cell/, `${name} does not say a comb field counts as shown`);
  }
});

test('README gives JSON rects in PDF user space, before /Rotate', () => {
  // readPage in src/audit.js starts every box at the identity matrix: no
  // viewport, no CropBox shift and no /Rotate, so rect is in user space.
  assert.doesNotMatch(readme, /from the bottom-left corner of the page/);
  assert.match(readme, /each `\[x0, y0, x1, y1\]` in PDF user space: points from the page's own 0,0, before any `\/Rotate` is applied/);
  assert.match(readme, /only when its MediaBox and CropBox start at 0,0 and it isn't rotated, and the JSON doesn't say whether a page is rotated/);
});

test('README says a JSON finding with rects has rect too, and rect can be null or missing', () => {
  // Every finding with rects in src/audit.js sets rect as well; whole-file
  // findings set rect: null, and checkUnderBox's stroke-limit warning and
  // checkThumbnails' warning for a thumbnail it can't decode set none.
  const json = readme.match(/^Each `--json` line has.*$/m)[0];
  assert.doesNotMatch(json, /as `rect`, or `rects` for several pieces/);
  assert.match(json, /as `rect`, with `rects` as well, one box per piece, for a finding in several pieces/);
  assert.match(json, /`rect` is `null` when a finding has no one place on the page, and a "Too many stroked lines to check" warning, or a page thumbnail warning that marks no box, has no `rect` at all/);
});

test('docs name the limits on texts read outside the page and on XMP custom properties', () => {
  // src/audit.js reads at most OUTSIDE_SCAN texts outside the page, and as
  // many field names, tooltips and scripts on a budget of their own; texts
  // past them are not read and raise nothing. XMP_CUSTOM_MAX custom
  // properties from XMP are named, the rest counted.
  const audit = read('src/audit.js');
  assert.match(audit, /const OUTSIDE_SCAN = 5000;/);
  assert.match(audit, /const XMP_CUSTOM_MAX = 40;/);
  for (const [name, text] of [['README.md', readme], ['how-it-works.html', html]]) {
    assert.match(text, /5,000 texts per file/, `${name} does not name the 5,000 texts read outside the page`);
    assert.match(text, /past (?:either limit|those limits) are not read/, `${name} does not say texts past the limit are not read`);
    assert.match(text, /most 40 custom properties/, `${name} does not name the 40 XMP custom properties`);
  }
  assert.match(html, /against the typical character width/);
});

test('docs say what a colour that paints nothing does in a form field and an annotation', () => {
  // noInk in src/audit.js marks a field value drawn in a /None colour, and
  // clears fills in that colour in annotations' appearances as well as in
  // the page's own content, so a field background or an annotation box
  // filled so paints nothing.
  assert.match(read('src/audit.js'), /match\(p\.annotShows\.get\(id\), p\.annotFills\.get\(id\),/);
  assert.match(read('src/audit.js'), /if \(blank\.has\(r\.idx\)\) Object\.assign/);
  const readmeText = readme.match(/\*\*Hidden text\.\*\*.*/)[0] + readme.match(/\*\*Annotations as boxes\.\*\*.*/)[0];
  const page = html.replace(/<[^>]*>/g, '');
  for (const [name, text] of [['README.md', readmeText], ['how-it-works.html', page]]) {
    assert.match(text, /or drawn in a colour that paints nothing \([^)]*\/None[^)]*\), is reported as "Hidden text in a form field"/, `${name} does not say a value in a /None colour is hidden text in a form field`);
    assert.match(text, /A background the field's own appearance fills in a colour that paints nothing counts as no background[^.]*so a white value on it is reported too/, `${name} does not say a white value on a /None background is reported`);
    assert.match(text, /A fill in an annotation's appearance in a colour that paints nothing \(`?\/None`?\), which viewers draw as nothing, does not count as a cover/, `${name} does not say an annotation fill in a /None colour is no cover`);
  }
});

test('docs name pop-ups, authors, overlay text and options, and the limits of glyphs read as spaces and /None text in annotations', () => {
  const audit = read('src/audit.js');
  // Text outside the page reads a pop-up (after the rest of the page, so
  // one beside its comment is read once), the author of an annotation that
  // is not a widget, a redaction mark's /OverlayText as its note and /T as
  // its author, and a choice field's options; authors and options only for
  // a hidden word they repeat.
  assert.match(audit, /\.sort\(\(x, y\) => \(x\.subtype === 'Popup'\) - \(y\.subtype === 'Popup'\)\)/);
  assert.match(audit, /\} else if \(a\.subtype === 'Popup'\) \{\n\s*add\('comment', p\.n, a\.contentsObj\?\.str, rect\);/);
  assert.match(audit, /if \(a\.subtype !== 'Widget'\) add\('author', p\.n, a\.titleObj\?\.str, rect, 'Author'\);/);
  assert.match(audit, /add\('redact', m\.page, str\('OverlayText'\)/);
  assert.match(audit, /if \(a\.fieldType === 'Ch'\) add\('option', p\.n, otherOptions\(/);
  assert.match(audit, /const LEAK_ONLY = new Set\(\[[^\]]*'author', 'option'\]\);/);
  // A glyph read as a space counts as text only for a Type3 glyph that
  // paints or a fontChar that draws a letter, which an embedded font's
  // private-use fontChar never is.
  assert.match(read('src/audit-ops.js'), /const ink = fi\.type3 \? [^;]*: DRAWN\.test\(gl\.fontChar \?\? ''\) \? gl\.fontChar : '';/);
  // Text an annotation draws in a /None colour (run.noInk) is reported only
  // for text fields and list and combo boxes; the invisible text finding
  // names /None colours.
  assert.match(audit, /const fields = new Map\(\(p\.annotations \|\| \[\]\)\.filter\(\(a\) => \(a\.fieldType === 'Tx' \|\| a\.fieldType === 'Ch'\) && a\.id\)/);
  assert.equal(audit.match(/run\.noInk(?! =)/g).length, 1, 'run.noInk is read outside form field values');
  assert.match(audit, /invisible: \{\n\s*title: [^\n]*\n\s*detail: [^\n]*set to draw nothing, shown in a colour that paints nothing, or drawn so faint/);

  const section = (name) => readme.match(new RegExp(`\\*\\*${name}\\.\\*\\*.*`))[0];
  const readmeText = ['Hidden text', 'Text outside the page', 'Other places text can hide', 'Letters read as spaces'].map(section).join('\n');
  const page = html.replace(/<[^>]*>/g, '');
  for (const [name, text] of [['README.md', readmeText], ['how-it-works.html', page]]) {
    assert.match(text, /the text of a comment's pop-up \(a tool that takes a comment off the page[^)]*\/Parent[^)]*a pop-up with no parent keeps text of its own; a pop-up beside its comment is read once, with it\)/, `${name} does not name pop-up text`);
    assert.match(text, /the author of a comment or other annotation that is not a form field \([^)]*\/T[^)]*reported only when it repeats a hidden word\)/, `${name} does not name comment authors`);
    assert.match(text, /overlay text \((?:its )?`?\/OverlayText`?, read as its note\)/, `${name} does not name redaction overlay text`);
    assert.match(text, /the options of a list or combo box [^.]*\/Opt[^.]*reported only when they repeat a hidden word/, `${name} does not name choice field options`);
    assert.match(text, /shown in a colour that paints nothing \(a Separation (?:colour whose colorant is `\/None`, or a DeviceN colour whose colorants are all `\/None`|or DeviceN colour whose colorants are \/None)/, `${name} does not say text in a /None colour is invisible text`);
    assert.match(text, /Text an annotation draws in a colour that paints nothing \(`?\/None`?\) is reported only for the value of a text field, list box or combo box/, `${name} does not say /None text in other annotations is not reported`);
    assert.match(text, /Type3 glyph whose procedure paints or a glyph of a font that is not embedded\. An embedded font does not say which glyph it draws, so glyphs of an embedded font that pdf\.js reads as spaces are still read as spaces/, `${name} does not say embedded-font glyphs read as spaces stay spaces`);
  }
});

test('docs name the places blackbar does not read and the sources it reports only for a hidden word', () => {
  // src/audit.js reads no XFA template and no EXIF; LEAK_ONLY, STORED, named destinations and
  // a redaction mark's overlay text need a hidden word to compare with.
  const audit = read('src/audit.js');
  assert.doesNotMatch(audit, /EXIF/i, 'update the docs: a place they call unread is read');
  assert.match(audit, /<\(\(\?:\[\\w\.-\]\+:\)\?datasets\)/, 'update the docs: the part of an XFA form read changed');
  assert.match(audit, /const STORED = new Set\(\['signature', 'layer', 'caption', 'exportValue', 'fileDesc', 'subject', 'thread', 'tagTitle', 'xfa', 'partMeta'\]\);/, 'update the docs: the stored details read changed');
  assert.match(audit, /const BAR_MAX = 0\.4;/, 'update the docs: the largest bar changed');
  assert.match(audit, /const narrowShape = [^\n]*=> x1 - x0 < 0\.35 \* \(y1 - y0\);/, 'update the docs: the narrow shape rule changed');
  assert.match(audit, /if \(p\.tooBusy\) return how;[\s\S]*const own = run\.blend \|\| run\.fillPattern/, 'update the docs: the unseen text of annotations changed');
  assert.match(audit, /const page = coverage\(view, im\.box\) >= 0\.9 /, 'update the docs: the page-sized image rule changed');
  const page = html.replace(/<[^>]*>/g, '');
  for (const [name, text] of [['README.md', readme], ['how-it-works.html', page]]) {
    for (const part of ['are not read at all, so a name there raises nothing, even when blackbar finds the same name under a box: what an XFA form (', ') holds besides its data, such as its template, and what a picture\'s own data says about it, such as the EXIF details of a photo. In an encrypted file', 'the details of signatures, layers, buttons, attachments, article threads and tags, the data of an XFA form, and metadata attached to a page or an image are reported only when they repeat', 'digital signature', 'layer names', 'captions of buttons', "attachment's description", 'a name left in one of them raises nothing', 'more than 40% of the image', 'only the warning about invisible OCR text, which says so', '(less than 0.35 as wide as they are tall) over text that runs across the page', 'at least 90% of the page', 'white text on an image the annotation draws itself', 'Annotation text under a black box', 'strikethroughs count only by the solid dark paint in their appearance']) {
      assert.ok(text.includes(part), `${name} leaves out: ${part}`);
    }
  }
});
