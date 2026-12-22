// Text outside the page: bookmarks, comments, form fields, tag text, link
// addresses, page labels and named destinations that still carry words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit, decodeTextString, readPdfString } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const of = (r) => r.findings.filter((f) => f.check === 'outside');

const BODY = text(72, 700, 12, 'Witness statement') + text(72, 680, 12, 'The witness arrived at noon.');

// A document whose parts can refer to its pages: each option may be a
// function of { pdf, pages } (the page object numbers).
function build({ content = BODY, annots = [], catalog = '', fields = null, pageCount = 1, contents = null, fonts = '', resources = '' } = {}) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pages = Array.from({ length: pageCount }, () => pdf.reserve());
  const ctx = { pdf, pages };
  const val = (x) => (typeof x === 'function' ? x(ctx) : x);
  const ids = annots.map((a) => pdf.add(val(a)));
  const res = val(resources);
  pages.forEach((pn, i) => {
    const data = i === 0 ? content : text(72, 700, 12, `Page ${i + 1} body.`);
    const c = contents && i === 0 ? val(contents) : `${pdf.add(stream('', data))} 0 R`;
    const annotsKey = i === 0 && ids.length ? ` /Annots [${ids.map((n) => `${n} 0 R`).join(' ')}]` : '';
    pdf.set(pn, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R ${val(fonts)} >> ${res} >> /Contents ${c}${annotsKey} >>`);
  });
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pages.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageCount} >>`);
  const form = fields ? ` /AcroForm << /Fields [${val(fields)(ids)}] >>` : '';
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R${form} ${val(catalog)} >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// An outline with one item per title, all pointing at the first page.
const outline = (titles) => ({ pdf, pages }) => {
  const root = pdf.reserve();
  const items = titles.map(() => pdf.reserve());
  items.forEach((n, i) => {
    const prev = i ? ` /Prev ${items[i - 1]} 0 R` : '';
    const next = i < items.length - 1 ? ` /Next ${items[i + 1]} 0 R` : '';
    pdf.set(n, `<< /Title ${titles[i]} /Parent ${root} 0 R /Dest [${pages[0]} 0 R /XYZ 0 792 0]${prev}${next} >>`);
  });
  pdf.set(root, `<< /Type /Outlines /First ${items[0]} 0 R /Last ${items[items.length - 1]} 0 R /Count ${items.length} >>`);
  return `/Outlines ${root} 0 R`;
};

const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';

test('PDF text strings decode as UTF-16BE, PDFDocEncoding and with escapes', () => {
  assert.equal(decodeTextString('\xfe\xff\x00D\x00a\x00n\x00a'), 'Dana');
  assert.equal(decodeTextString('\x93le \x84 \xa0'), 'ﬁle — €');
  assert.equal(decodeTextString('\xef\xbb\xbfJos\xc3\xa9'), 'José');
  assert.equal(readPdfString('(a\\(b\\) \\101\\nc (d))', 0).raw, 'a(b) A\nc (d)');
  assert.equal(readPdfString('<48 69 7>', 0).raw, 'Hip');
  assert.equal(readPdfString('<< /A 1 >>', 0), null);
});

test('a clean document has no text outside the page', async () => {
  const r = await run(build());
  assert.equal(of(r).length, 0);
  assert.equal(statuses(r).outside, 'pass');
  assert.equal(r.checks.find((c) => c.id === 'outside').name, 'Text outside the page');
});

test('a bookmark that repeats a page heading is skipped', async () => {
  const r = await run(build({ catalog: outline(['(Witness statement)']) }));
  assert.equal(of(r).length, 0);
});

test('a bookmark title with words not on the page is a warning', async () => {
  const r = await run(build({ catalog: outline(['(Statement of Dana Whitlock)', utf16('Ørsted interview')]) }));
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].page, 1);
  assert.equal(f[0].title, '2 bookmark titles on page 1 with words not printed on any page');
  assert.equal(f[0].recovered, 'Statement of Dana Whitlock\nØrsted interview');
  assert.match(f[0].fix, /Bookmarks panel/);
  assert.equal(statuses(r).outside, 'warn');
});

test('comments and rich-text comments are read; popups are not counted twice', async () => {
  const r = await run(
    build({
      annots: [
        '<< /Type /Annot /Subtype /Text /Contents (Call Dana Whitlock first) /Rect [300 300 320 320] /Popup 5 0 R >>',
        '<< /Type /Annot /Subtype /Popup /Contents (Call Dana Whitlock first) /Rect [320 300 420 360] >>',
        '<< /Type /Annot /Subtype /Square /Rect [300 100 400 150] /C [1 0 0] /RC (<body><p>Ask Brandt</p></body>) >>',
        '<< /Type /Annot /Subtype /Redact /Rect [300 500 400 520] /Contents (Redaction reason Kestrel) >>',
      ],
    }),
  );
  const f = of(r).filter((x) => x.severity === 'warn');
  assert.equal(f.length, 1);
  assert.equal(f[0].title, '2 comments on page 1 with words not printed on any page');
  assert.deepEqual(f[0].recovered.split('\n'), ['Call Dana Whitlock first', 'Ask Brandt']);
  // The redaction mark's note is not a comment: see redact-note.test.js.
  assert.deepEqual(
    of(r).filter((x) => x.severity === 'leak').map((x) => [x.title, x.recovered]),
    [['Redaction mark note spells out what it covers on page 1', 'Redaction reason Kestrel']],
  );
});

test('comments and links flagged hidden are read too', async () => {
  const r = await run(
    build({
      annots: [
        '<< /Type /Annot /Subtype /FreeText /F 32 /Contents (Call Dana Whitlock first) /DA (/Helv 10 Tf 0 g) /Rect [300 300 500 320] >>',
        '<< /Type /Annot /Subtype /Link /F 2 /Rect [72 650 200 664] /A << /S /URI /URI (https://example.org/people/kestrel-brandt) >> >>',
      ],
    }),
  );
  const f = of(r);
  assert.deepEqual(f.map((x) => x.title).sort(), ['Comment on page 1 with words not printed on any page', 'Link address on page 1 with words not printed on any page']);
  assert.deepEqual(f.map((x) => x.recovered).sort(), ['Call Dana Whitlock first', 'https://example.org/people/kestrel-brandt']);
});

test('form field values, default values and stale appearances are read', async () => {
  const r = await run(
    build({
      annots: [
        ({ pdf }) => {
          const ap = pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 150 20] /Resources << /Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>', 'BT /Helv 10 Tf 2 5 Td (Ola Brandt) Tj ET'));
          return `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Dana Whitlock) /DV (Kestrel Holdings) /Rect [72 400 222 420] /F 2 /AP << /N ${ap} 0 R >> >>`;
        },
      ],
      fields: () => (ids) => ids.map((n) => `${n} 0 R`).join(' '),
    }),
  );
  const f = of(r);
  const field = f.find((x) => /form field value/i.test(x.title));
  assert.ok(field, 'field value finding');
  assert.equal(field.recovered, 'Dana Whitlock\nKestrel Holdings');
  assert.deepEqual(field.rect, [72, 400, 222, 420]);
  const look = f.find((x) => /form field appearance/i.test(x.title));
  assert.ok(look, 'appearance finding');
  assert.equal(look.recovered, 'Ola Brandt');
});

test('a visible field whose value is drawn on the page is skipped', async () => {
  const r = await run(
    build({
      annots: [
        ({ pdf }) => {
          const ap = pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 150 20] /Resources << /Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>', 'BT /Helv 10 Tf 2 5 Td (Dana Whitlock) Tj ET'));
          return `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Dana Whitlock) /Rect [72 400 222 420] /F 4 /AP << /N ${ap} 0 R >> >>`;
        },
      ],
      fields: () => (ids) => ids.map((n) => `${n} 0 R`).join(' '),
    }),
  );
  assert.equal(of(r).length, 0);
});

test('tag text is read from structure elements and inline marked content', async () => {
  const r = await run(
    build({
      content: '/Span << /ActualText (\\223le Kestrel) >> BDC\n' + BODY + 'EMC\n',
      catalog: ({ pdf, pages }) => {
        const root = pdf.reserve();
        const fig = pdf.add(`<< /Type /StructElem /S /Figure /P ${root} 0 R /Pg ${pages[0]} 0 R /Alt ${utf16('Photo of Dana Whitlock')} /E (Brandt Ola) >>`);
        pdf.set(root, `<< /Type /StructTreeRoot /K [${fig} 0 R] >>`);
        return `/StructTreeRoot ${root} 0 R /MarkInfo << /Marked true >>`;
      },
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].title, '3 tag text entries on page 1 with words not printed on any page');
  assert.deepEqual(f[0].recovered.split('\n').sort(), ['Brandt Ola', 'Photo of Dana Whitlock', 'ﬁle Kestrel']);
});

// UTF-16 with a little-endian byte order mark, as some tools write it.
const utf16le = (s) => '<FFFE' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0').replace(/(..)(..)/, '$2$1')).join('') + '>';

test('PDF text strings with a little-endian UTF-16 mark decode as pdf.js reads them', () => {
  assert.equal(decodeTextString('\xff\xfeD\x00a\x00n\x00a\x00'), 'Dana');
  assert.equal(decodeTextString('\xff\xfe\xd8\x00'), '\u00d8');
});

test('UTF-16 text strings with a lone surrogate fall back to PDFDocEncoding, as pdf.js does', () => {
  // pdf.js decodes UTF-16 strictly and reads the whole raw string as
  // PDFDocEncoding when that fails, so no lone surrogate reaches page text.
  assert.equal(decodeTextString('\xfe\xff\xdc\x41'), '\u00fe\u00ff\u00dcA');
  assert.equal(decodeTextString('\xff\xfe\x41\xdc'), '\u00ff\u00feA\u00dc');
  assert.equal(decodeTextString('\xfe\xff\x00D\xd8\x3d'), '\u00fe\u00ff\u0000D\u00d8=');
  // Valid surrogate pairs still decode, in both byte orders.
  assert.equal(decodeTextString('\xfe\xff\xd8\x3d\xde\x00\x00!'), '\u{1f600}!');
  assert.equal(decodeTextString('\xff\xfe\x3d\xd8\x00\xde!\x00'), '\u{1f600}!');
});

test('PDFDocEncoding text strings drop escape runs and keep byte 9F, as pdf.js does', () => {
  // pdf.js skips everything from an ESC through the next ESC (or the end)
  // and keeps bytes its table leaves unmapped, 0x9F among them.
  assert.equal(decodeTextString('Dana\x1benUS\x1b Whitlock'), 'Dana Whitlock');
  assert.equal(decodeTextString('Dana\x1bWhitlock'), 'Dana');
  assert.equal(decodeTextString('a\x9fb'), 'a\u009fb');
  // A UTF-16 string that falls back to PDFDocEncoding skips them too.
  assert.equal(decodeTextString('\xfe\xff\xdc\x41\x1bxx\x1bZ'), '\u00fe\u00ff\u00dcAZ');
});

test('UTF-8 text strings decode strictly and fall back to PDFDocEncoding, as pdf.js does', () => {
  // Invalid UTF-8 is read as PDFDocEncoding, mark and all, not with U+FFFD.
  assert.equal(decodeTextString('\xef\xbb\xbfJos\xe9'), '\u00ef\u00bb\u00bfJos\u00e9');
  assert.equal(decodeTextString('\xef\xbb\xbf\x93le'), '\u00ef\u00bb\u00bf\ufb01le');
  // Valid UTF-8 still decodes, with language escapes dropped.
  assert.equal(decodeTextString('\xef\xbb\xbfJos\xc3\xa9\x1bde\x1b!'), 'José!');
});

test('tag text written as little-endian UTF-16 is read', async () => {
  const r = await run(build({ content: `/Span << /ActualText ${utf16le('Dana Whitlock')} >> BDC\n` + BODY + 'EMC\n' }));
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Tag text entry on page 1 with words not printed on any page');
  assert.equal(f[0].recovered, 'Dana Whitlock');
});

test('link addresses are read from links and bookmarks', async () => {
  const r = await run(
    build({
      annots: ['<< /Type /Annot /Subtype /Link /Rect [72 676 200 692] /A << /S /URI /URI (mailto:dana.whitlock@example.org) >> >>'],
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Link address on page 1 with words not printed on any page');
  assert.equal(f[0].recovered, 'mailto:dana.whitlock@example.org');
  assert.deepEqual(f[0].rect, [72, 676, 200, 692]);
});

test('page labels with words are read; plain numbers are not', async () => {
  const r = await run(build({ pageCount: 3, catalog: '/PageLabels << /Nums [0 << /S /r >> 1 << /S /D /P (Whitlock exhibit ) >>] >>' }));
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].title, '2 page labels with words not printed on any page');
  assert.equal(f[0].page, null);
  assert.equal(f[0].recovered, 'p. 2: Whitlock exhibit 1\np. 3: Whitlock exhibit 2');
});

test('named destinations are reported only when they repeat a hidden word', async () => {
  const name = 'Dana Whitlock';
  const x = 72 + textWidth('Witness: ', 12);
  const content = text(72, 700, 12, `Witness: ${name}`) + box(x - 1, 696, textWidth(name, 12) + 2, 16);
  const r = await run(
    build({
      content,
      catalog: ({ pages }) => {
        const d = `[${pages[0]} 0 R /Fit]`;
        return `/Names << /Dests << /Names [(Whitlock_testimony) ${d} (a00171_ga8f4dfb8eef138af55dd1a0fa802e5476) ${d} (index_upgrade) ${d} (_Toc123456) ${d}] >> >>`;
      },
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Named destination repeats hidden text on page 1');
  assert.equal(f[0].recovered, 'Whitlock testimony');
});

test('a bookmark that repeats a word hidden under a box is a leak', async () => {
  const name = 'Dana Whitlock';
  const x = 72 + textWidth('Witness: ', 12);
  const content = text(72, 700, 12, `Witness: ${name}`) + box(x - 1, 696, textWidth(name, 12) + 2, 16) + text(72, 600, 12, 'The witness arrived at noon.');
  const r = await run(build({ content, catalog: outline(['(Interview with Whitlock)', '(Arrival at noon)']) }));
  assert.equal(statuses(r)['under-box'], 'leak');
  const f = of(r);
  assert.equal(f.length, 2);
  const leak = f.find((x) => x.severity === 'leak');
  assert.equal(leak.title, 'Bookmark title repeats hidden text on page 1');
  assert.equal(leak.recovered, 'Interview with Whitlock');
  assert.doesNotMatch(leak.detail, /whitlock/i);
  const warn = f.find((x) => x.severity === 'warn');
  assert.equal(warn.recovered, 'Arrival at noon');
  assert.equal(statuses(r).outside, 'leak');
});

test('a bookmark that repeats a word printed in white is a leak', async () => {
  const content = text(72, 700, 12, 'Witness: ') + text(72 + textWidth('Witness: ', 12), 700, 12, 'Dana Whitlock', '1 g ') + text(72, 600, 12, 'The witness arrived at noon.');
  const r = await run(build({ content, catalog: outline(['(Interview with Whitlock)']) }));
  assert.equal(statuses(r).hidden, 'leak');
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Bookmark title repeats hidden text on page 1');
});

test('a hidden word that is also printed in the open does not make a leak', async () => {
  const name = 'Whitlock';
  const content = text(72, 700, 12, name) + box(71, 696, textWidth(name, 12) + 2, 16) + text(72, 600, 12, 'Whitlock signed below.');
  const r = await run(build({ content, catalog: outline(['(Interview with Whitlock)']) }));
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
});

test('the list is capped and long strings are cut', async () => {
  const titles = Array.from({ length: 260 }, (_, i) => `(Witness ${1000 + i})`);
  titles[0] = `(${'Kestrel '.repeat(60)})`;
  const r = await run(build({ catalog: outline(titles) }));
  const f = of(r);
  assert.equal(f.length, 2);
  assert.equal(f[0].title, '200 bookmark titles on page 1 with words not printed on any page');
  const lines = f[0].recovered.split('\n');
  assert.equal(lines.length, 200);
  assert.equal(lines[0].length, 300);
  assert.ok(lines[0].endsWith('…'));
  assert.equal(f[1].title, '60 more texts outside the page not listed');
  assert.equal(f[1].severity, 'warn');
});

test('a text of 300 characters is kept whole and one of 301 is cut', async () => {
  const long = 'Kestrel '.repeat(40);
  const recovered = async (s) => of(await run(build({ catalog: outline([`(${s})`]) })))[0].recovered;
  assert.equal(await recovered(long.slice(0, 300)), long.slice(0, 300));
  assert.equal(await recovered(long.slice(0, 301)), `${long.slice(0, 299)}…`);
});

test('200 texts outside the page are all listed and the 201st is counted', async () => {
  const titles = (n) => Array.from({ length: n }, (_, i) => `(Witness ${1000 + i})`);
  const all = of(await run(build({ catalog: outline(titles(200)) })));
  assert.equal(all.length, 1);
  assert.equal(all[0].title, '200 bookmark titles on page 1 with words not printed on any page');
  assert.equal(all[0].recovered.split('\n').length, 200);
  const over = of(await run(build({ catalog: outline(titles(201)) })));
  assert.equal(over.length, 2);
  assert.equal(over[0].title, '200 bookmark titles on page 1 with words not printed on any page');
  assert.equal(over[1].title, '1 more text outside the page not listed');
});

// ---- regressions from a sweep over macOS and app PDFs

// A Type0 font with no glyphs but a ToUnicode map, so any Unicode text can
// be put on a page: chars[i] is CID i + 1.
function unicodeFont(chars) {
  return ({ pdf }) => {
    const hex = (n) => n.toString(16).padStart(4, '0');
    const map = chars.map((c, i) => `<${hex(i + 1)}> <${[...c].map((u) => hex(u.charCodeAt(0))).join('')}>`).join('\n');
    const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /U def 1 begincodespacerange <0000> <FFFF> endcodespacerange ${chars.length} beginbfchar\n${map}\nendbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
    const tu = pdf.add(stream('', cmap));
    const desc = pdf.add('<< /Type /FontDescriptor /FontName /Uni /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>');
    const cid = pdf.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Uni /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${desc} 0 R /DW 1000 >>`);
    const f = pdf.add(`<< /Type /Font /Subtype /Type0 /BaseFont /Uni /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
    return `/U1 ${f} 0 R`;
  };
}
const uniText = (chars, x, y, s) => `BT /U1 12 Tf ${x} ${y} Td <${[...s].map((c) => (chars.indexOf(c) + 1).toString(16).padStart(4, '0')).join('')}> Tj ET\n`;

test('ActualText that only spells out a ligature or a conjunct is skipped', async () => {
  const lig = '/Span << /ActualText (ffi) >> BDC ' + text(72, 640, 12, 'o') + 'EMC\n';
  // A Devanagari conjunct, drawn in visual order, with its letters as ActualText.
  const conjunct = `/Span << /ActualText ${utf16('\u0930\u094d\u0924\u094b\u0902')} >> BDC ` + text(72, 620, 12, 'x') + 'EMC\n';
  const r = await run(build({ content: BODY + lig + conjunct, catalog: '/MarkInfo << /Marked true >>' }));
  assert.equal(of(r).length, 0);
});

test('bookmarks are compared after NFKC and case folding, across split text runs', async () => {
  const chars = [...new Set('文件ČESKY')];
  const content = BODY + uniText(chars, 72, 600, '文件') + uniText(chars, 72, 580, 'Č') + uniText(chars, 80, 580, 'ESKY');
  // U+2F42 is the Kangxi radical that NFKC folds to 文; the title is in a
  // different case from the heading.
  const r = await run(build({ content, fonts: unicodeFont(chars), catalog: outline([utf16('\u2F42件'), utf16('Česky'), '(WITNESS STATEMENT)']) }));
  assert.deepEqual(of(r), []);
});

test('text in scripts without spaces is found inside the printed line', async () => {
  const line = '本协议由阁下与苹果公司签订สัญญาอนุญาตให้ใช้สิทธิ';
  const chars = [...new Set(line)];
  const content = BODY + uniText(chars, 72, 600, line);
  const r = await run(build({ content, fonts: unicodeFont(chars), catalog: outline([utf16('苹果公司'), utf16('อนุญาต'), utf16('王小明')]) }));
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, '王小明');
});

test('a heading drawn as a picture, with matching bookmark and alternate text, is skipped', async () => {
  const r = await run(
    build({
      catalog: (ctx) => {
        const { pdf, pages } = ctx;
        const root = pdf.reserve();
        const fig = pdf.add(`<< /Type /StructElem /S /Figure /P ${root} 0 R /Pg ${pages[0]} 0 R /Alt (Release history) >>`);
        pdf.set(root, `<< /Type /StructTreeRoot /K [${fig} 0 R] >>`);
        return `/StructTreeRoot ${root} 0 R ${outline(['(Release history)'])(ctx)}`;
      },
    }),
  );
  assert.deepEqual(of(r), []);
});

test('two link addresses are counted in plain English', async () => {
  const link = (u, y) => `<< /Type /Annot /Subtype /Link /Rect [72 ${y} 200 ${y + 16}] /A << /S /URI /URI (${u}) >> >>`;
  const r = await run(build({ annots: [link('mailto:dana.whitlock@example.org', 500), link('https://example.org/people/brandt', 450)] }));
  assert.equal(of(r)[0].title, '2 link addresses on page 1 with words not printed on any page');
});

// ---- tag text inside form XObjects

// A form XObject whose content is data, with optional resources.
const formX = (pdf, data, res = '') => pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792]${res ? ` /Resources ${res}` : ''}`, data));

test('tag text inside a form XObject drawn by the page is read', async () => {
  const r = await run(
    build({
      content: BODY + '/Fx1 Do\n',
      resources: ({ pdf }) => `/XObject << /Fx1 ${formX(pdf, '/Figure << /Alt (Signature of Dana Whitlock) >> BDC EMC')} 0 R >>`,
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Tag text entry on page 1 with words not printed on any page');
  assert.equal(f[0].recovered, 'Signature of Dana Whitlock');
});

test('nested forms are followed, with resources by reference or inherited', async () => {
  const r = await run(
    build({
      content: BODY + 'q /Outer Do Q\n',
      resources: ({ pdf }) => {
        const deep = formX(pdf, '/Span << /ActualText <FEFF004B00650073007400720065006C> >> BDC EMC');
        // The middle form has no resources and draws Deep through the
        // resources of the form that drew it, as pdf.js does.
        const middle = formX(pdf, '/Deep Do /Span << /E (Ola Brandt) >> BDC EMC');
        const res = pdf.add(`<< /XObject << /Mid ${middle} 0 R /Deep ${deep} 0 R >> >>`);
        const outer = formX(pdf, '/Mid Do', `${res} 0 R`);
        const xo = pdf.add(`<< /Outer ${outer} 0 R >>`);
        return `/XObject ${xo} 0 R`;
      },
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].recovered.split('\n').sort(), ['Kestrel', 'Ola Brandt']);
});

test('a form that draws itself, or one never drawn, does not hang or report', async () => {
  const r = await run(
    build({
      content: BODY + '/Loop Do\n',
      resources: ({ pdf }) => {
        const loop = pdf.reserve();
        pdf.set(loop, stream(`/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /Loop ${loop} 0 R >> >>`, '/Loop Do /Span << /Alt (Loop Whitlock) >> BDC EMC'));
        const unused = formX(pdf, '/Span << /Alt (Unused Brandt) >> BDC EMC');
        return `/XObject << /Loop ${loop} 0 R /Spare ${unused} 0 R >>`;
      },
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Loop Whitlock');
});

test('a form drawn on two pages is reported once, for the first page', async () => {
  const r = await run(
    build({
      pageCount: 2,
      contents: ({ pdf }) => `${pdf.add(stream('', BODY + '/Fx1 Do\n'))} 0 R`,
      resources: ({ pdf }) => `/XObject << /Fx1 ${formX(pdf, '/Figure << /Alt (Logo of Kestrel Holdings) >> BDC EMC')} 0 R >>`,
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].page, 1);
  assert.equal(f[0].recovered, 'Logo of Kestrel Holdings');
});

test('tag text in a form repeating a word hidden under a box is a leak', async () => {
  const name = 'Dana Whitlock';
  const x = 72 + textWidth('Witness: ', 12);
  const content = text(72, 700, 12, `Witness: ${name}`) + box(x - 1, 696, textWidth(name, 12) + 2, 16) + '/Fx1 Do\n';
  const r = await run(
    build({
      content,
      resources: ({ pdf }) => `/XObject << /Fx1 ${formX(pdf, '/Figure << /Alt (Photo of Whitlock) >> BDC EMC')} 0 R >>`,
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Tag text entry repeats hidden text on page 1');
});

test('forms nested deeper than 12 levels are not read', async () => {
  const r = await run(
    build({
      content: BODY + '/F1 Do\n',
      resources: ({ pdf }) => {
        let next = null;
        for (let level = 14; level >= 1; level--) {
          const alt = level === 3 || level === 14 ? `/Span << /Alt (Level ${level} Whitlock) >> BDC EMC ` : '';
          const draw = next ? `/F${level + 1} Do` : '';
          next = formX(pdf, alt + draw, next ? `<< /XObject << /F${level + 1} ${next} 0 R >> >>` : '');
        }
        return `/XObject << /F1 ${next} 0 R >>`;
      },
    }),
  );
  assert.equal(of(r)[0].recovered, 'Level 3 Whitlock');
});

// ---- review fixes: word breaks, substrings, OCR, possessives, embedded files

// A TJ line whose words are spaced by kerning, with no space glyphs
// (pdfTeX does this).
const tj = (x, y, words) => `BT /F1 12 Tf ${x} ${y} Td [${words.map((w) => `(${w})`).join(' -333 ')}] TJ ET\n`;

test('words spaced by TJ kerning are split: a bookmark repeating them is a leak', async () => {
  const content = tj(72, 700, ['The', 'statement', 'was', 'given', 'by']) + tj(300, 700, ['Dorian', 'Vexley']) + box(299, 697, textWidth('DorianVexley', 12) + 8, 14);
  const r = await run(build({ content, catalog: outline(['(Dorian Vexley)']) }));
  const under = r.findings.find((f) => f.check === 'under-box');
  assert.equal(under.recovered, 'Dorian Vexley');
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Bookmark title repeats hidden text on page 1');
});

test('a word printed in the open inside a kerned line is not a leak', async () => {
  const content = tj(72, 700, ['Report', 'by', 'Vexley', 'follows']) + text(300, 650, 12, 'Vexley') + box(299, 647, textWidth('Vexley', 12) + 2, 14);
  const r = await run(build({ content, catalog: outline(['(Vexley)']) }));
  assert.equal(r.checks.find((c) => c.id === 'under-box').status, 'leak');
  assert.deepEqual(of(r), []);
});

test('short words are not found inside other words on the page', async () => {
  const r = await run(build({ content: text(72, 700, 12, 'Planning and sleep schedules for the depot.'), catalog: outline(['(Ann Lee)']) }));
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warn');
  assert.equal(f[0].recovered, 'Ann Lee');
});

test('OCR text over a scanned page counts as printed', async () => {
  const content = 'q 612 0 0 792 0 0 cm /Im1 Do Q\n' + text(72, 700, 12, 'Exhibit seventeen: planning office letter', '3 Tr ');
  const r = await run(
    build({
      content,
      resources: ({ pdf }) => `/XObject << /Im1 ${pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8', '\xf0\xe8\xe8\xf0'))} 0 R >>`,
      catalog: outline(['(Exhibit seventeen)', '(Kestrel memo)']),
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].recovered, 'Kestrel memo');
  // Invisible text with no image under it still does not count.
  const bare = await run(build({ content: BODY + text(72, 500, 12, 'Kestrel memo', '3 Tr '), catalog: outline(['(Kestrel memo)']) }));
  assert.equal(of(bare).length, 1);
});

test('possessive and hyphenated forms of a hidden word are a leak', async () => {
  const x = 72 + textWidth('The statement was given by ', 12);
  const content = text(72, 700, 12, 'The statement was given by Vexley') + box(x - 1, 697, textWidth('Vexley', 12) + 2, 14);
  const r = await run(
    build({
      content,
      annots: ['<< /Type /Annot /Subtype /Text /Rect [520 676 540 696] /Contents (Check Vexley\'s dates) >>', `<< /Type /Annot /Subtype /Text /Rect [520 646 540 666] /Contents ${utf16('Call Vexley\u2019s office')} >>`],
      catalog: outline(['(Vexley-Smith file)']),
    }),
  );
  const f = of(r);
  assert.ok(f.length >= 2);
  assert.ok(f.every((x) => x.severity === 'leak'), JSON.stringify(f.map((x) => [x.severity, x.title])));
  assert.ok(f.some((x) => x.title === 'Bookmark title repeats hidden text on page 1'));
  // A possessive of a word printed in the open is not missing from the page.
  const open = await run(build({ content: BODY, annots: ['<< /Type /Annot /Subtype /Text /Rect [520 676 540 696] /Contents (The witness\'s statement) >>'] }));
  assert.deepEqual(of(open), []);
});

test('objects inside an embedded file do not replace the page that holds tag text', async () => {
  const name = 'Dana Whitlock';
  const x = 72 + textWidth('Witness: ', 12);
  const content = text(72, 700, 12, `Witness: ${name}`) + box(x - 1, 696, textWidth(name, 12) + 2, 16) + '/Fx1 Do\n';
  const r = await run(
    build({
      content,
      resources: ({ pdf }) => `/XObject << /Fx1 ${formX(pdf, '/Figure << /Alt (Photo of Whitlock) >> BDC EMC')} 0 R >>`,
      catalog: ({ pdf, pages }) => {
        pdf.add(stream('/Type /EmbeddedFile', `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${pages[0]} 0 obj\n<< /Type /Page /MediaBox [0 0 612 792] >>\nendobj\n`));
        return '';
      },
    }),
  );
  const f = of(r);
  assert.equal(f.length, 1);
  assert.equal(f[0].title, 'Tag text entry repeats hidden text on page 1');
});

test('a hidden field appearance is read with /AP by reference or /D before /N', async () => {
  const look = (apOf) =>
    run(
      build({
        annots: [
          ({ pdf }) => {
            const ap = pdf.add(stream('/Type /XObject /Subtype /Form /BBox [0 0 150 20] /Resources << /Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>', 'BT /Helv 10 Tf 2 5 Td (Ola Brandt) Tj ET'));
            return `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Witness) /Rect [72 400 222 420] /F 2 /AP ${apOf(pdf, ap)} >>`;
          },
        ],
        fields: () => (ids) => ids.map((n) => `${n} 0 R`).join(' '),
      }),
    ).then((r) => of(r).find((x) => /form field appearance/i.test(x.title))?.recovered);
  assert.equal(await look((pdf, ap) => `${pdf.add(`<< /N ${ap} 0 R >>`)} 0 R`), 'Ola Brandt');
  assert.equal(await look((pdf, ap) => `<< /D << /Off ${ap} 0 R >> /N ${ap} 0 R >>`), 'Ola Brandt');
});

test('a word kerned apart inside, or continued by the next run, still counts as printed', async () => {
  // "Fil" + a wide TJ shift + "es": read as "files" and as "fil es".
  const kerned = BODY + 'BT /F1 12 Tf 72 600 Td [(Program) -333 (Fil) -400 (es)] TJ ET\n';
  const a = await run(build({ content: kerned, catalog: outline(['(Program Files)', '(Program Fil)']) }));
  assert.deepEqual(of(a), []);
  // A run that ends "Fil" and one flush after it with "es": both readings.
  const split = BODY + text(72, 600, 12, 'Programs Fil') + text(72 + textWidth('Programs Fil', 12), 600, 12, 'es');
  const b = await run(build({ content: split, catalog: outline(['(Programs Fil)', '(Programs Files)']) }));
  assert.deepEqual(of(b), []);
  // Devanagari positioned with TJ shifts inside a word is not split.
  const chars = [...new Set('यदि')];
  const deva = BODY + `BT /U1 12 Tf 72 560 Td [<0001> -300 <0002> <0003>] TJ ET\n` + box(70, 555, 50, 16);
  const c = await run(build({ content: deva, fonts: unicodeFont(chars) }));
  assert.equal(c.findings.find((f) => f.check === 'under-box')?.recovered, 'यदि');
});
