// Crafted files where the raw reader behind the two revision shortcuts (a
// save that only adds annotations; pages drawn from unchanged objects)
// could read the bytes differently from pdf.js and so hide a real leak.
// Page 1 of the earlier version says SECRET and the current one does not.
// A "skip" file also rewrites page 2's content to the same text, so the
// save is not taken for annotations only and the per-page skip decides; a
// "shortcut" file makes the one change the annotation shortcut looks at.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

const stream = (data, extra = '') => `<< /Length ${data.length}${extra} >>\nstream\n${data}\nendstream`;
const text = (words) => stream(`BT /F1 12 Tf 72 700 Td (${words}) Tj ET`);
const form = (words) => stream(`BT /F1 12 Tf 72 600 Td (${words}) Tj ET`, ' /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >>');
const page = (contents, res = '<< /Font << /F1 3 0 R >> >>', extra = '') =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contents} /Resources ${res}${extra} >>`;
// Page 2's content rewritten to the same text.
const p2 = [7, stream('BT /F1 12 Tf 72 700 Td (Delta Echo Foxtrot) Tj ET ')];
const note = [9, '<< /Type /Annot /Subtype /Text /Rect [500 700 520 720] /Contents (Checked.) >>'];

const first = (p1 = '6 0 R') => [
  [1, '<< /Type /Catalog /Pages 2 0 R >>'],
  [2, '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>'],
  [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
  [4, page(p1)],
  [5, page('7 0 R')],
  [6, text('Alpha Bravo Charlie')],
  [7, text('Delta Echo Foxtrot')],
];

// A file written in revisions (arrays of [num, body, { orphan }]: an orphan
// is written but left out of the table), each with its own table.
// opts.xref[r](at): the table of revision r in place of the usual one.
function build(revs, opts = {}) {
  let src = '%PDF-1.4\n';
  let prev = null;
  let size = 0;
  revs.forEach((objs, r) => {
    const at = [];
    for (const [num, body, o = {}] of objs) {
      if (!o.orphan) at.push([num, src.length]);
      src += `${num} 0 obj\n${body}\nendobj\n`;
      size = Math.max(size, num + 1);
    }
    const xref = src.length;
    if (opts.xref?.[r]) src += opts.xref[r](at);
    else {
      src += 'xref\n';
      if (prev == null) src += '0 1\n0000000000 65535 f \n';
      for (const [num, off] of at) src += `${num} 1\n${String(off).padStart(10, '0')} 00000 n \n`;
    }
    src += `trailer\n<< /Size ${size} /Root 1 0 R${prev == null ? '' : ` /Prev ${prev}`} >>\nstartxref\n${xref}\n%%EOF\n`;
    prev = xref;
  });
  return Uint8Array.from(src, (c) => c.charCodeAt(0));
}
const bytesOf = (src) => Uint8Array.from(src, (c) => c.charCodeAt(0));
const row = (off) => `${String(off).padStart(10, '0')} 00000 n \n`;

// The leak must be found: SECRET on page 1, from the second (earlier) version.
async function assertLeak(bytes) {
  const r = await audit(bytes, { pdfjs });
  assert.equal(r.stats.revisions, 2);
  const found = r.findings.filter((f) => f.check === 'revisions').map((f) => [f.page, f.recovered]);
  assert.ok(found.some(([n, words]) => n === 1 && /\bSECRET\b/.test(words)), `no leak found: ${JSON.stringify(found)}`);
}

// 1. A resource named /Kids or /Annots: only a page's own /Annots and a
// tree node's own /Kids are left out of the comparison.
test('skip: a form XObject named /Kids is still followed', async () => {
  const r1 = first();
  r1[3] = [4, page('6 0 R', '<< /Font << /F1 3 0 R >> /XObject << /Kids 8 0 R >> >>')];
  r1[5] = [6, stream('/Kids Do')];
  r1.push([8, form('SECRET')]);
  await assertLeak(build([r1, [[8, form('PUBLIC')]]]));
});

const annotsResource = () => {
  const r1 = first();
  r1[3] = [4, page('6 0 R', '10 0 R')];
  r1[5] = [6, stream('/Annots Do')];
  r1.push([8, form('SECRET')], [9, form('PUBLIC')], [10, '<< /Font << /F1 3 0 R >> /XObject << /Annots 8 0 R >> >>']);
  return r1;
};
const swapped = [10, '<< /Font << /F1 3 0 R >> /XObject << /Annots 9 0 R >> >>'];
test('skip: a resource dictionary that renames its /Annots form is compared in full', async () => {
  await assertLeak(build([annotsResource(), [swapped, p2]]));
});
test('shortcut: a resource dictionary that renames its /Annots form is compared in full', async () => {
  await assertLeak(build([annotsResource(), [swapped]]));
});

test('shortcut: a page dictionary used as a map of named forms keeps its /Annots', async () => {
  // The page is its own /XObject map: `/Annots Do` draws what /Annots names.
  const r1 = first();
  r1[3] = [4, page('6 0 R', '<< /Font << /F1 3 0 R >> /XObject 4 0 R >>', ' /Annots 8 0 R')];
  r1[5] = [6, stream('/Annots Do')];
  r1.push([8, form('SECRET')], [9, form('PUBLIC')]);
  await assertLeak(build([r1, [[4, page('6 0 R', '<< /Font << /F1 3 0 R >> /XObject 4 0 R >>', ' /Annots 9 0 R')]]]));
});

// 2. `endobj` inside stream data: streams end by their /Length.
const endobjText = (w) => stream(`BT /F1 12 Tf 72 700 Td (endobj) Tj 0 -20 Td (${w}) Tj ET`);
const endobjFirst = () => {
  const r1 = first();
  r1[5] = [6, endobjText('SECRET')];
  return r1;
};
test('skip: "endobj" inside a content stream does not cut the comparison short', async () => {
  await assertLeak(build([endobjFirst(), [[6, endobjText('PUBLIC')], p2]]));
});
test('shortcut: "endobj" inside a content stream does not cut the comparison short', async () => {
  await assertLeak(build([endobjFirst(), [[6, endobjText('PUBLIC')]]]));
});

test('skip: a stream whose indirect /Length is read through each version', async () => {
  // The length object is the same in both; the data differs past `endobj`.
  const data = (w) => `BT /F1 12 Tf 72 700 Td (endobj) Tj 0 -20 Td (${w}) Tj ET`;
  const r1 = first();
  r1[5] = [6, `<< /Length 8 0 R >>\nstream\n${data('SECRET')}\nendstream`];
  r1.push([8, String(data('SECRET').length)]);
  await assertLeak(build([r1, [[6, `<< /Length 8 0 R >>\nstream\n${data('PUBLIC')}\nendstream`], p2]]));
});

// 3. The same number twice in one table: pdf.js keeps the first.
const duplicateFirst = () => {
  const r1 = first();
  r1[5] = [6, text('SECRET Bravo Charlie')];
  r1.push([6, text('PUBLIC Bravo Charlie')]);
  return r1;
};
const plainTable = (at) => `xref\n0 1\n0000000000 65535 f \n${at.map(([num, off]) => `${num} 1\n${row(off)}`).join('')}`;
test('skip: an object listed twice in one table is not trusted', async () => {
  await assertLeak(build([duplicateFirst(), [[6, text('PUBLIC Bravo Charlie')], p2]], { xref: [plainTable] }));
});
test('shortcut: an object listed twice in one table is not trusted', async () => {
  await assertLeak(build([duplicateFirst(), [[6, text('PUBLIC Bravo Charlie')]]], { xref: [plainTable] }));
});

// 4. References written the way pdf.js still reads them.
for (const [name, ref] of [
  ['"6 0R"', '6 0R'],
  ['NUL as white space', '6\u00000\u0000R'],
  ['"6.0 0 R"', '6.0 0 R'],
]) {
  test(`skip: a reference written ${name} is followed`, async () => {
    const r1 = first(ref);
    r1[5] = [6, text('SECRET Bravo Charlie')];
    await assertLeak(build([r1, [[6, text('PUBLIC Bravo Charlie')]]]));
  });
}

test('skip: a comment inside an object reads as unknown', async () => {
  const r1 = first('6 0 %x\nR');
  r1[5] = [6, text('SECRET Bravo Charlie')];
  await assertLeak(build([r1, [[6, text('PUBLIC Bravo Charlie')], p2]]));
});

// 5. A bad entry makes pdf.js rebuild the earlier version's table by
// scanning, and a stray copy of object 6 later in that version then wins.
const offBy3 = (at) => `xref\n0 1\n0000000000 65535 f \n${at.map(([num, off]) => `${num} 1\n${row(num === 5 ? off + 3 : off)}`).join('')}`;
const strayFirst = () => [...first(), [6, text('SECRET Bravo Charlie'), { orphan: true }]];
test('skip: an earlier version with a bad entry is not trusted', async () => {
  await assertLeak(build([strayFirst(), [first()[4], p2]], { xref: [offBy3] }));
});
test('shortcut: an earlier version with a bad entry is not trusted', async () => {
  await assertLeak(build([strayFirst(), [[5, page('7 0 R', undefined, ' /Annots [9 0 R]')], note]], { xref: [offBy3] }));
});

// 6. A linearized earlier version: pdf.js starts at the table after the
// first object, which points object 6 at SECRET; the trailing startxref
// names the main table, which points it at the current text.
test('skip: a linearized earlier version is not trusted', async () => {
  let src = '%PDF-1.4\n';
  const offs = {};
  const obj = (n, b) => {
    offs[n] = src.length;
    src += `${n} 0 obj\n${b}\nendobj\n`;
  };
  obj(9, '<< /Linearized 1 /L LLLLLLLLLL /H [100 10] /O 4 /E 900 /N 2 /T 902 >>');
  src += 'xref\n6 1\nSSSSSSSSSS 00000 n \ntrailer\n<< /Size 10 /Root 1 0 R /Prev MMMMMMMMMM >>\n';
  for (const [n, b] of first()) obj(n, b);
  const secret = src.length;
  src += `6 0 obj\n${text('SECRET Bravo Charlie')}\nendobj\n`;
  const main = src.length;
  src += 'xref\n0 10\n0000000000 65535 f \n';
  for (let n = 1; n <= 9; n++) src += n === 8 ? '0000000000 00000 f \n' : row(offs[n]);
  src += `trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${main}\n%%EOF\n`;
  src = src
    .replace('LLLLLLLLLL', String(src.length).padStart(10, ' '))
    .replace('SSSSSSSSSS', String(secret).padStart(10, '0'))
    .replace('MMMMMMMMMM', String(main).padStart(10, ' '));
  const at = src.length;
  src += `7 0 obj\n${p2[1]}\nendobj\n`;
  const xref = src.length;
  src += `xref\n7 1\n${row(at)}trailer\n<< /Size 10 /Root 1 0 R /Prev ${main} >>\nstartxref\n${xref}\n%%EOF\n`;
  await assertLeak(bytesOf(src));
});

// 7. A /Prev inside a string of the trailer: only top-level keys count.
function prevInString(rewritePage2) {
  let src = '%PDF-1.4\n';
  const off = {};
  const obj = (n, b) => {
    const o = src.length;
    src += `${n} 0 obj\n${b}\nendobj\n`;
    return o;
  };
  for (const [n, b] of first()) off[n] = obj(n, b);
  const secret = obj(6, text('SECRET Bravo Charlie'));
  const pub = obj(6, text('PUBLIC Bravo Charlie'));
  const table = (six) => `xref\n0 8\n0000000000 65535 f \n${[1, 2, 3, 4, 5, 6, 7].map((n) => row(n === 6 ? six : off[n])).join('')}`;
  const ta = src.length;
  src += `${table(secret)}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n0\n`;
  const tb = src.length;
  src += `${table(pub)}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n0\n`;
  const tc = src.length;
  src += `xref\n1 1\n${row(off[1])}trailer\n<< /Size 8 /Root 1 0 R /Note (/Prev ${tb}) /Prev ${ta} >>\nstartxref\n${tc}\n%%EOF\n`;
  const six = obj(6, text('PUBLIC Bravo Charlie'));
  const rows = [row(six)];
  if (rewritePage2) rows.push(row(obj(7, p2[1])));
  const x = src.length;
  src += `xref\n6 ${rows.length}\n${rows.join('')}trailer\n<< /Size 8 /Root 1 0 R /Prev ${tc} >>\nstartxref\n${x}\n%%EOF\n`;
  return bytesOf(src);
}
test('skip: a /Prev inside a trailer string is not followed', async () => {
  await assertLeak(prevInString(true));
});
test('shortcut: a /Prev inside a trailer string is not followed', async () => {
  await assertLeak(prevInString(false));
});

// 8. The loose reference scan reads the whole file: a number or a name
// followed by a run of percent signs (a comment, or text in a string) must
// not make its pattern backtrack for ever.
test('shortcut: a long run of percent signs after a number reads quickly', async () => {
  const r1 = first();
  r1[6] = [7, stream(`BT /F1 12 Tf 72 700 Td (Growth 12 ${'%'.repeat(30)}) Tj 0 -20 Td (/Rate ${' %'.repeat(19)}) Tj ET`)];
  const t = Date.now();
  const r = await audit(build([r1, [[5, page('7 0 R', undefined, ' /Annots [9 0 R]')], note]]), { pdfjs });
  assert.equal(r.stats.revisions, 2);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
});
