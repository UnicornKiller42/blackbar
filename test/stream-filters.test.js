// Streams blackbar reads from the raw bytes behind filters other than Flate:
// ASCII85 over Flate (ReportLab's default for page content), LZW (older
// Acrobat and scanner software), RunLength, ASCII85 and ASCIIHex. Before
// this the raw reader gave up on anything but Flate, so a leftover page
// stream or the tag text in such a page was never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const status = (r, id) => r.checks.find((c) => c.id === id).status;
const unused = (r) => r.findings.filter((f) => f.title.startsWith('Unused page content'));
const bin = (u8) => Buffer.from(u8).toString('latin1');
const u8 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

// ---- encoders, as the PDF spec describes the filters

const flate = (s) => new Uint8Array(deflateSync(Buffer.from(s, 'latin1')));

function a85(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4) {
    const n = Math.min(4, bytes.length - i);
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + (k < n ? bytes[i + k] : 0);
    if (n === 4 && v === 0) {
      out += 'z';
      continue;
    }
    let g = '';
    for (let k = 0; k < 5; k++) {
      g = String.fromCharCode(33 + (v % 85)) + g;
      v = Math.floor(v / 85);
    }
    out += g.slice(0, n + 1);
  }
  return out.replace(/(.{72})/g, '$1\n') + '~>';
}

const hex = (bytes) => Buffer.from(bytes).toString('hex').replace(/(.{64})/g, '$1\n') + '>';

function runLength(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; ) {
    let j = i;
    while (j < bytes.length && j - i < 128 && bytes[j] === bytes[i]) j++;
    if (j - i >= 2) {
      out.push(257 - (j - i), bytes[i]);
      i = j;
      continue;
    }
    let k = i + 1;
    while (k < bytes.length && k - i < 128 && !(k + 1 < bytes.length && bytes[k] === bytes[k + 1])) k++;
    out.push(k - i - 1, ...bytes.slice(i, k));
    i = k;
  }
  out.push(128);
  return Uint8Array.from(out);
}

// LZW with 9 to 12 bit codes, a clear code when the table fills up.
function lzw(bytes, early = 1) {
  const out = [];
  let acc = 0, nb = 0;
  const put = (code, w) => {
    acc = (acc << w) | code;
    nb += w;
    while (nb >= 8) {
      out.push((acc >>> (nb - 8)) & 255);
      nb -= 8;
    }
    acc &= (1 << nb) - 1;
  };
  let dict, next, width;
  const reset = () => {
    dict = new Map();
    for (let i = 0; i < 256; i++) dict.set(String.fromCharCode(i), i);
    next = 258;
    width = 9;
  };
  reset();
  put(256, 9);
  let w = '';
  for (const b of bytes) {
    const wc = w + String.fromCharCode(b);
    if (dict.has(wc)) {
      w = wc;
      continue;
    }
    put(dict.get(w), width);
    dict.set(wc, next++);
    if (next + early > 1 << width && width < 12) width++;
    if (next >= 4094) {
      put(256, width);
      reset();
    }
    w = String.fromCharCode(b);
  }
  if (w) put(dict.get(w), width);
  put(257, width);
  if (nb) put(0, 8 - nb);
  return Uint8Array.from(out);
}

// ---- documents

const NAME = 'Dana Whitlock';
const BODY = text(72, 600, 12, 'The witness arrived at noon.');
const BEFORE = text(72, 700, 12, `Witness: ${NAME}`) + BODY;
const AFTER = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + BODY;

// A comment of pseudo-random letters, long enough that LZW runs through
// every code width and clears its table.
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const NOISE = '% ' + Array.from({ length: 30000 }, () => String.fromCharCode(97 + Math.floor(rnd() * 26))).join('') + '\n';

const ENCODED = {
  'ASCII85 over Flate': (s) => ['/Filter [/ASCII85Decode /FlateDecode]', a85(flate(s))],
  LZW: (s) => ['/Filter /LZWDecode', bin(lzw(u8(s)))],
  'LZW with EarlyChange 0': (s) => ['/Filter /LZWDecode /DecodeParms << /EarlyChange 0 >>', bin(lzw(u8(s), 0))],
  RunLength: (s) => ['/Filter /RunLengthDecode', bin(runLength(u8(s)))],
  ASCII85: (s) => ['/Filter /A85', a85(u8(s))],
  'ASCIIHex over Flate': (s) => ['/Filter [/AHx /Fl]', hex(flate(s))],
};

// One page drawing `content` (stored as `[dict, data]`); `extra(pdf)` adds
// objects nothing refers to.
function build({ content = ['', AFTER], extra = () => {}, catalog = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  extra(pdf);
  const pageN = pdf.reserve();
  const c = pdf.add(stream(...content));
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R ${catalog}>>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('the encoders write what pdf.js reads', async () => {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  for (const [name, encode] of Object.entries(ENCODED)) {
    const task = pdfjs.getDocument({ data: build({ content: encode(NOISE + BEFORE) }), verbosity: 0 });
    const doc = await task.promise;
    const t = await (await doc.getPage(1)).getTextContent();
    assert.match(t.items.map((i) => i.str).join(' '), /Dana Whitlock/, name);
    await task.destroy();
  }
});

for (const [name, encode] of Object.entries(ENCODED)) {
  test(`leftover page content behind ${name} is a leak`, async () => {
    const r = await run(build({ extra: (pdf) => pdf.add(stream(...encode(NOISE + BEFORE))) }));
    assert.deepEqual(unused(r).map((f) => [f.severity, f.recovered]), [['leak', NAME]]);
    assert.equal(status(r, 'revisions'), 'leak');
  });
}

test('tag text in page content behind ASCII85 over Flate is read', async () => {
  // The glyphs of the name are gone; the span's actual text kept it.
  const page = BODY + text(72, 700, 12, 'Witness:') + `/Span << /ActualText (${NAME}) >> BDC\n` + box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16) + 'EMC\n';
  const r = await run(build({ content: ENCODED['ASCII85 over Flate'](page), catalog: '/MarkInfo << /Marked true >> ' }));
  const f = r.findings.filter((x) => x.check === 'outside');
  assert.equal(f.length, 1);
  assert.match(f[0].recovered, /Dana Whitlock/);
});

test('a page drawn through these filters, with no leftovers, raises nothing new', async () => {
  for (const [name, encode] of Object.entries(ENCODED)) {
    const r = await run(build({ content: encode(BEFORE) }));
    assert.equal(unused(r).length, 0, name);
    assert.equal(status(r, 'revisions'), 'pass', name);
    assert.equal(status(r, 'outside'), 'pass', name);
  }
});

test('an encoded leftover whose words all still show raises nothing', async () => {
  const shown = text(72, 700, 12, 'Witness:') + BODY;
  for (const [name, encode] of Object.entries(ENCODED)) {
    const r = await run(build({ extra: (pdf) => pdf.add(stream(...encode(shown))) }));
    assert.equal(unused(r).length, 0, name);
    assert.equal(status(r, 'revisions'), 'pass', name);
  }
});

test('image codecs, unknown filters and broken data are skipped quietly', async () => {
  const r = await run(
    build({
      extra: (pdf) => {
        pdf.add(stream('/Filter /DCTDecode', BEFORE));
        pdf.add(stream('/Filter /Unknown', BEFORE));
        pdf.add(stream('/Filter /LZWDecode', '\xff\xff\xff\xff\xff\xff'));
        pdf.add(stream('/Filter /RunLengthDecode', '\x7fabc'));
        pdf.add(stream('/Filter [/ASCII85Decode /FlateDecode]', a85(u8('not deflate data at all'))));
      },
    }),
  );
  assert.equal(unused(r).length, 0);
  assert.equal(status(r, 'revisions'), 'pass');
});
