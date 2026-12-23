// A name written with `#` escapes (`/Fl#61teDecode` is /FlateDecode) is
// read by pdf.js as the plain name, and a /Filter written as a reference is
// followed. blackbar compared the raw text, so a deflate bomb with such a
// /Filter passed the 256 MB limit and pdf.js unpacked all of it, and a
// damaged form whose /Subtype, /Filter or name in the page content was
// escaped passed as "No leaks found".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync, deflateRawSync, constants } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const bin = (u8) => Buffer.from(u8).toString('latin1');
const titles = (r) => r.findings.map((f) => f.title);
const damaged = (r) => r.findings.filter((f) => /is damaged and could only be read in part/.test(f.title));
const busy = (r) => r.findings.filter((f) => /has too many drawing instructions to read/.test(f.title));
const leaks = (r) => r.findings.filter((f) => f.severity === 'leak');
const cut = (d) => d.subarray(0, Math.floor(d.length / 2));
const flate = (s, edit = (d) => d) => bin(edit(new Uint8Array(deflateSync(Buffer.from(s, 'latin1')))));
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const NAME = text(72, 700, 12, 'Account holder Quinn Arbor');

// One page drawing form /Fm0 (`times` times) under a black box. `key` is
// the form's name in the resources, `drawn` the name the content draws.
function page({ data = NAME, edit = (d) => d, subtype = '/Form', filter = '/FlateDecode', key = 'Fm0', drawn = 'Fm0', times = 1 } = {}) {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const z = flate(data, edit);
  const fm = pdf.add(`<< /Type /XObject /Subtype ${subtype} /BBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Filter ${filter} /Length ${z.length} >>\nstream\n${z}\nendstream`);
  const pc = `q /${drawn} Do Q\n`.repeat(times) + box(160, 695, 90, 18);
  const c = pdf.add(`<< /Length ${pc.length} >>\nstream\n${pc}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /${key} ${fm} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const ESCAPED = {
  'the name drawn': { drawn: 'F#6d0' },
  'the name in the resources': { key: 'F#6d0' },
  '/Subtype': { subtype: '/F#6frm' },
  '/Filter': { filter: '/Fl#61teDecode' },
};

for (const [what, opts] of Object.entries(ESCAPED)) {
  test(`a damaged form with ${what} escaped is reported, and an intact one leaks`, async () => {
    const r = await run(page({ edit: cut, ...opts }));
    assert.equal(damaged(r).length, 1, JSON.stringify(titles(r)));
    assert.match(damaged(r)[0].detail, /^Content this page draws inside it \(a form XObject\) is damaged/);
    assert.equal(verdictFor(r).line, 'Check incomplete, 1 warning to review');
    const ok = await run(page(opts));
    assert.equal(damaged(ok).length, 0);
    assert.equal(leaks(ok).length, 1);
  });
}

test('a form drawn by an escaped name, or with an escaped /Subtype, counts toward a busy page', async () => {
  for (const opts of [ESCAPED['the name drawn'], ESCAPED['/Subtype']]) {
    const r = await run(page({ data: '0 0 1 1 re f\n'.repeat(10000), times: 201, ...opts }));
    assert.equal(busy(r).length, 1, JSON.stringify(opts));
  }
});

test('an image with an escaped /Subtype is still not read as a form', async () => {
  const r = await run(page({ subtype: '/Im#61ge', edit: cut }));
  assert.equal(damaged(r).length, 0);
});

// zlib data for `mb` MB of spaces (see size-limits.test.js).
function spacesBomb(mb) {
  const chunk = deflateRawSync(Buffer.alloc(1 << 20, 0x20), { level: 9, finishFlush: constants.Z_SYNC_FLUSH });
  const n = BigInt(mb) << 20n;
  const a = (1n + 32n * n) % 65521n;
  const b = (n + (32n * n * (n + 1n)) / 2n) % 65521n;
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(Number((b << 16n) | a));
  return Buffer.concat([Buffer.from([0x78, 0xda]), ...Array(mb).fill(chunk), Buffer.from([0x03, 0x00]), adler]);
}

test('page content that unpacks to over 256 MB is turned away with its /Filter escaped or a reference', async () => {
  const z = bin(spacesBomb(300));
  for (const filter of ['escaped', 'ref', 'ref array']) {
    const pdf = new Pdf();
    const pagesN = pdf.reserve();
    const fl = { escaped: () => '/Fl#61teDecode', ref: () => `${pdf.add('/FlateDecode')} 0 R`, 'ref array': () => `[${pdf.add('/FlateDecode')} 0 R]` }[filter]();
    const c = pdf.add(`<< /Filter ${fl} /Length ${z.length} >>\nstream\n${z}\nendstream`);
    const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Contents ${c} 0 R >>`);
    pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
    const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
    const t = performance.now();
    await assert.rejects(run(pdf.bytes(`/Root ${cat} 0 R`)), /compressed data that unpacks to more than 256 MB/, filter);
    assert.ok(performance.now() - t < 10000, `${filter} took ${Math.round(performance.now() - t)} ms`);
  }
});

// The unused old copy of a page: a form no page draws, with the name in it.
test('an unused form whose /Filter is escaped or a reference is still read', async () => {
  const WHO = 'Dana Whitlock';
  const body = text(72, 600, 12, 'The witness arrived at noon.');
  const before = text(72, 700, 12, `Witness: ${WHO}`) + body;
  const after = text(72, 700, 12, 'Witness:') + box(72 + textWidth('Witness: ', 12), 696, textWidth(WHO, 12), 16) + body;
  const z = bin(deflateSync(Buffer.from(before, 'latin1')));
  for (const filter of ['escaped', 'ref']) {
    const pdf = new Pdf();
    const font = pdf.add(FONT);
    const pagesN = pdf.reserve();
    const fl = filter === 'escaped' ? '/Fl#61teDecode' : `${pdf.add('/FlateDecode')} 0 R`;
    pdf.add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Filter ${fl}`, z));
    const c = pdf.add(stream('', after));
    const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
    pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
    const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
    const r = await run(pdf.bytes(`/Root ${cat} 0 R`));
    const f = r.findings.filter((x) => x.title.startsWith('Unused page content'));
    assert.deepEqual(f.map((x) => x.recovered), [WHO], filter);
  }
});

test('the service worker cache is renewed for escaped names', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 195, 'cache version bumped for escaped names');
});
