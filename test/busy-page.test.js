// A page with millions of drawing instructions makes pdf.js run for a long
// time and use gigabytes, until the tab freezes or crashes. blackbar counts
// the instructions itself first, skips such a page with a warning, and the
// verdict becomes "Check incomplete" instead of a clean pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { verdictFor } from '../src/app.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const bin = (u8) => Buffer.from(u8).toString('latin1');
const busy = (r) => r.findings.filter((f) => /has too many drawing instructions to read/.test(f.title));
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const NAME = text(72, 700, 12, 'Quinn Arbor') + box(70, 696, 80, 15);

// Content stream `s` as a Flate stream object body (with `extra` in its dict).
const flate = (s, extra = '') => {
  const z = bin(deflateSync(Buffer.from(s, 'latin1')));
  return `<< ${extra} /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream`;
};

// `n` filled 1 pt squares: 2n drawing instructions.
const squares = (n) => '0 0 1 1 re f\n'.repeat(n);

// Pages drawing each content in `contents` (a string, or { body, forms }
// with forms as a map of name -> form content), each with `NAME` first.
function doc(contents, { seal = null, encrypt = null } = {}) {
  const pdf = new Pdf();
  const add = (body) => {
    const num = pdf.next;
    return pdf.add(typeof body === 'function' ? body(num) : body);
  };
  const stm = (s, extra = '') => (seal ? (num) => sealed(seal, num, s, extra) : flate(s, extra));
  const font = add(FONT);
  const pagesN = pdf.reserve();
  const kids = [];
  for (const c of contents) {
    const { body, forms = {} } = typeof c === 'string' ? { body: c } : c;
    const xobjs = Object.entries(forms).map(([name, s]) => `/${name} ${add(stm(s, '/Type /XObject /Subtype /Form /BBox [0 0 612 792]'))} 0 R`);
    const cNum = add(stm(NAME + body));
    kids.push(add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << ${xobjs.join(' ')} >> >> /Contents ${cNum} 0 R >>`));
  }
  pdf.set(pagesN, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const cat = add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const enc = encrypt ? ` /Encrypt ${add(encrypt)} 0 R /ID [<${ID.toString('hex')}> <${ID.toString('hex')}>]` : '';
  return pdf.bytes(`/Root ${cat} 0 R${enc}`);
}

// RC4 with a 40-bit key (standard security handler, revision 2), empty
// user password.
const ID = Buffer.alloc(16, 7);
function rc4(key, data) {
  const s = [...Array(256).keys()];
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}
function rc4Security() {
  const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
  const O = Buffer.alloc(32, 0x41);
  const P = Buffer.alloc(4);
  P.writeInt32LE(-4);
  const key = createHash('md5').update(Buffer.concat([PAD, O, P, ID])).digest().subarray(0, 5);
  const U = rc4(key, PAD);
  return { key, dict: `<< /Filter /Standard /V 1 /R 2 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P -4 >>` };
}
function sealed(sec, num, s, extra) {
  const objKey = createHash('md5').update(Buffer.concat([sec.key, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0])])).digest().subarray(0, 10);
  const z = bin(rc4(objKey, deflateSync(Buffer.from(s, 'latin1'))));
  return `<< ${extra} /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z}\nendstream`;
}

async function timed(bytes, ms = 3000) {
  const t = performance.now();
  const r = await run(bytes);
  assert.ok(performance.now() - t < ms, `took ${Math.round(performance.now() - t)} ms`);
  return r;
}

test('a busy but real page is read as before', async () => {
  const r = await timed(doc([squares(20000)]));
  assert.equal(busy(r).length, 0);
  assert.ok(r.findings.some((f) => f.severity === 'leak' && f.recovered === 'Quinn Arbor'));
});

test('a page with millions of drawing instructions is skipped with a warning', async () => {
  const r = await timed(doc([squares(1_000_001)]));
  const [f] = busy(r);
  assert.ok(f, JSON.stringify(r.findings.map((x) => x.title)));
  assert.equal(busy(r).length, 1);
  assert.equal(f.title, 'Page 1 has too many drawing instructions to read');
  assert.equal(f.check, 'under-box');
  assert.equal(f.severity, 'warn');
  assert.equal(f.page, 1);
  assert.match(f.detail, /more than 2,000,000/);
  assert.equal(r.pages[0].skipped, true);
  const v = verdictFor(r);
  assert.equal(v.tone, 'warn');
  assert.match(v.line, /^Check incomplete/);
});

test('only the busy page is skipped; the others are checked', async () => {
  const r = await timed(doc(['', squares(1_000_001)]));
  assert.deepEqual(busy(r).map((f) => f.page), [2]);
  assert.ok(r.findings.some((f) => f.severity === 'leak' && f.page === 1 && f.recovered === 'Quinn Arbor'));
  assert.ok(!r.pages[0].skipped);
  assert.equal(verdictFor(r).tone, 'leak');
});

test('a small form drawn many times counts each time it is drawn', async () => {
  // 20,000 instructions, drawn 101 times.
  const r = await timed(doc([{ body: '/Fm Do\n'.repeat(101), forms: { Fm: squares(10000) } }]));
  assert.deepEqual(busy(r).map((f) => f.page), [1]);
});

test('the same form drawn a few times is read as before', async () => {
  const r = await timed(doc([{ body: '/Fm Do\n'.repeat(5), forms: { Fm: squares(10000) } }]));
  assert.equal(busy(r).length, 0);
});

test('instructions inside strings, comments and inline images are not counted', async () => {
  const words = `BT /F1 1 Tf 0 0 Td (${'f f '.repeat(70000)}) Tj ET\n%${' f'.repeat(2_100_000)}\nBI /W 1 /H 1 /CS /G /BPC 8 ID ${'f '.repeat(2_100_000)}EI\n`;
  const r = await timed(doc([words]), 6000);
  assert.equal(busy(r).length, 0);
});

test('a busy page in an encrypted file is skipped too', async () => {
  const sec = rc4Security();
  const r = await timed(doc([squares(1_000_001)], { seal: sec, encrypt: sec.dict }));
  assert.deepEqual(busy(r).map((f) => f.page), [1]);
});

test('a busy earlier version of a page is skipped, not read', async () => {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const c = pdf.add(flate(text(72, 700, 12, 'Quinn Arbor') + squares(1_000_001)));
  const pg = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  pdf.newRevision();
  pdf.set(c, flate(text(72, 700, 12, 'Nothing here')));
  const r = await timed(pdf.bytes(`/Root ${cat} 0 R`));
  const [f] = busy(r);
  assert.ok(f, JSON.stringify(r.findings.map((x) => x.title)));
  assert.equal(f.check, 'revisions');
  assert.equal(f.page, 1);
  assert.match(f.detail, /earlier version/);
  assert.match(verdictFor(r).line, /^Check incomplete/);
});
