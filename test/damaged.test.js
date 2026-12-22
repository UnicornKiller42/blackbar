// Damaged files: pdf.js reads what it can of a broken file and says nothing
// about what it skipped, so the checks would pass on a page it could not
// decode or a file cut off at the end. Those now get a warning, and a
// file that can't be read gets a plain sentence, not pdf.js's own wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateRawSync, inflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { plainError, verdictFor } from '../src/app.js';
import { Pdf, text, box, caseFile, oldRevision, good } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const bin = (u8) => Buffer.from(u8).toString('latin1');
const u8 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const damaged = (r) => r.findings.filter((f) => /is damaged and could only be read in part/.test(f.title));
const cutOff = (r) => r.findings.filter((f) => /cut off or damaged at the end/.test(f.title));

const CONTENT = text(72, 700, 12, 'Account holder Quinn Arbor') + box(160, 695, 90, 18);

// One page whose content stream is Flate data changed by `edit`.
function flatePage(edit = (d) => d, content = CONTENT) {
  const data = bin(edit(new Uint8Array(deflateSync(Buffer.from(content, 'latin1')))));
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const c = pdf.add(`<< /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('an intact Flate page is read whole and gets no damage warning', async () => {
  const r = await run(flatePage());
  assert.equal(damaged(r).length, 0);
  assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 1);
});

for (const [name, edit] of [
  ['a broken header', (d) => Object.assign(d, { 0: 0x58, 1: 0x59 })],
  ['corrupt data', (d) => d.map((b, i) => (i > 2 && i < d.length - 4 ? b ^ 0x5a : b))],
  ['data cut short', (d) => d.subarray(0, Math.floor(d.length / 2))],
]) {
  test(`a page stream with ${name} is reported, not passed`, async () => {
    const r = await run(flatePage(edit));
    const f = damaged(r);
    assert.equal(f.length, 1);
    assert.equal(f[0].page, 1);
    assert.equal(f[0].severity, 'warn');
    assert.notEqual(verdictFor(r).tone, 'pass');
  });
}

// What pdf.js reads fine is not damage: no checksum, a wrong checksum, or
// line ends counted in /Length.
for (const [name, edit] of [
  ['no checksum', (d) => d.subarray(0, d.length - 4)],
  ['a wrong checksum', (d) => Object.assign(d, { [d.length - 1]: d[d.length - 1] ^ 0xff })],
  ['line ends after the data', (d) => Uint8Array.from([...d, 13, 10])],
]) {
  test(`a page stream with ${name} gets no damage warning`, async () => {
    const r = await run(flatePage(edit));
    assert.equal(damaged(r).length, 0);
    assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 1);
  });
}

// Browsers' DecompressionStream refuses bytes after the end of the data,
// raw deflate too; Node's lets them pass. Run as a browser would.
class StrictDecompressionStream {
  constructor(format) {
    const parts = [];
    return new TransformStream({
      transform: (c) => void parts.push(Buffer.from(c)),
      flush(out) {
        const all = Buffer.concat(parts);
        const { buffer, engine } = (format === 'deflate-raw' ? inflateRawSync : inflateSync)(all, { info: true });
        if (engine.bytesWritten < all.length) throw new TypeError('Junk found after end of compressed data.');
        out.enqueue(new Uint8Array(buffer));
      },
    });
  }
}
async function asBrowser(fn) {
  const before = globalThis.DecompressionStream;
  globalThis.DecompressionStream = StrictDecompressionStream;
  try {
    return await fn();
  } finally {
    globalThis.DecompressionStream = before;
  }
}

test('in a browser, a checksum ending in a line-end byte before counted line ends is not damage', async () => {
  // About 1 stream in 40 has a checksum whose last byte is \n, \r, a space
  // or the like; with line ends counted in /Length it is read whole.
  let content = CONTENT;
  while (deflateSync(Buffer.from(content, 'latin1')).at(-1) !== 0x0a) content += ' ';
  const crlf = (d) => Uint8Array.from([...d, 13, 10]);
  for (const bytes of [flatePage(crlf, content), flatePage((d) => crlf(Object.assign(d, { [d.length - 1]: 0x20 })))]) {
    const r = await asBrowser(() => run(bytes));
    assert.equal(damaged(r).length, 0);
    assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 1);
  }
  // Damage is still found there.
  for (const edit of [(d) => crlf(d.subarray(0, Math.floor(d.length / 2))), (d) => crlf(d.map((b, i) => (i > 2 && i < d.length - 4 ? b ^ 0x5a : b)))]) {
    assert.equal(damaged(await asBrowser(() => run(flatePage(edit, content)))).length, 1);
  }
});

test('an empty Flate page stream is not damage', async () => {
  for (const edit of [() => new Uint8Array(0), () => Uint8Array.of(13, 10)]) {
    assert.equal(damaged(await run(flatePage(edit))).length, 0);
  }
});

test('a file cut off after an earlier save is reported, not passed', async () => {
  const s = bin(oldRevision());
  const whole = await run(u8(s));
  assert.equal(cutOff(whole).length, 0);
  // Drop the last save's index and trailer: its objects are still there.
  const cut = await run(u8(s.slice(0, s.lastIndexOf('xref'))));
  assert.equal(cutOff(cut).length, 1);
  assert.equal(cutOff(cut)[0].severity, 'warn');
  assert.notEqual(verdictFor(cut).tone, 'pass');
});

test('an intact file is not reported as cut off', async () => {
  assert.equal(cutOff(await run(good())).length, 0);
  assert.equal(cutOff(await run(caseFile())).length, 0);
});

test("a file pdf.js fails on part way gets a plain sentence, with pdf.js's words kept as the cause", async () => {
  // Every offset in the last index points 3 bytes too far.
  const s = bin(caseFile());
  const at = s.lastIndexOf('\nxref');
  const end = s.indexOf('trailer', at);
  const bad = s.slice(0, at) + s.slice(at, end).replace(/(\d{10}) (\d{5}) n/g, (m, o, g) => `${String(+o + 3).padStart(10, '0')} ${g} n`) + s.slice(end);
  const err = await run(u8(bad)).then(() => null, (e) => e);
  assert.ok(err, 'expected the audit to stop');
  assert.match(err.message, /^This PDF could not be read\. It may be damaged/);
  assert.doesNotMatch(plainError(err), /XRef|entry|\d+R\b/);
  assert.ok(err.cause);
});

// ASCII85 or ASCIIHex over Flate (ReportLab writes the first): the Flate
// step is read as pdf.js reads it, so a wrong checksum or line ends after
// the data are not damage, in a browser too.
function chainPage(encode, filter, edit) {
  const data = encode(Buffer.from(edit(new Uint8Array(deflateSync(Buffer.from(CONTENT, 'latin1'))))));
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const c = pdf.add(`<< /Filter [${filter} /FlateDecode] /Length ${data.length} >>\nstream\n${data}\nendstream`);
  const pageN = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}
function a85(b) {
  let s = '';
  for (let i = 0; i < b.length; i += 4) {
    const n = Math.min(4, b.length - i);
    const p = Buffer.alloc(4);
    b.copy(p, 0, i, i + n);
    let v = p.readUInt32BE(0);
    const g = [];
    for (let k = 0; k < 5; k++, v = Math.floor(v / 85)) g.unshift(String.fromCharCode(33 + (v % 85)));
    s += g.join('').slice(0, n + 1);
  }
  return s + '~>';
}
const CHAINS = [['ASCII85', a85, '/ASCII85Decode'], ['ASCIIHex', (b) => b.toString('hex') + '>', '/ASCIIHexDecode']];

for (const [cname, encode, filter] of CHAINS) {
  test(`in a browser, ${cname} over Flate with a wrong checksum or line ends after the data is not damage`, async () => {
    for (const edit of [
      (d) => d,
      (d) => Object.assign(d, { [d.length - 1]: d[d.length - 1] ^ 0xff }),
      (d) => Uint8Array.from([...d, 13, 10, 32, 10]),
    ]) {
      const r = await asBrowser(() => run(chainPage(encode, filter, edit)));
      assert.equal(damaged(r).length, 0);
      assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 1);
    }
  });

  test(`in a browser, ${cname} over Flate data cut short is reported`, async () => {
    const r = await asBrowser(() => run(chainPage(encode, filter, (d) => d.subarray(0, Math.floor(d.length / 2)))));
    assert.equal(damaged(r).length, 1);
    assert.equal(damaged(r)[0].page, 1);
  });
}

test('a damaged or cut-off file with no leak is called incomplete, never "No leaks"', async () => {
  const page = await run(flatePage((d) => d.subarray(0, Math.floor(d.length / 2)), text(72, 700, 12, 'Ordinary words on a page that breaks off part way through')));
  const s = bin(oldRevision());
  const cut = await run(u8(s.slice(0, s.lastIndexOf('xref'))));
  for (const [r, n] of [[page, damaged(page).length], [cut, cutOff(cut).length]]) {
    assert.equal(n, 1);
    assert.equal(r.findings.filter((f) => f.severity === 'leak').length, 0);
    const v = verdictFor(r);
    assert.equal(v.tone, 'warn');
    assert.match(v.line, /^Check incomplete, \d+ warnings? to review$/);
    assert.match(v.sub, /couldn't be read/);
    assert.doesNotMatch(v.line, /No leaks/);
    assert.doesNotMatch(v.sub, /\bsafe\b/i);
  }
  // Other warnings alone keep the usual wording.
  assert.equal(verdictFor({ findings: [{ check: 'widths', severity: 'warn', page: 1, title: 'Box on page 1 fits about 11 characters' }] }).line, 'No leaks, 1 warning to review');
});
