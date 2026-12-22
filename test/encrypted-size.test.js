// An encrypted file that opens without a password still has its compressed
// data measured: a deflate bomb is turned away whether it is sealed with
// RC4, AES-128 or AES-256, the same as in a file that is not encrypted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, deflateSync, constants } from 'node:zlib';
import { createHash, createCipheriv, randomBytes } from 'node:crypto';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { plainError } from '../src/app.js';
import { Pdf, text, box } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const bin = (u8) => Buffer.from(u8).toString('latin1');
const raw = (s) => Buffer.from(s, 'latin1');
const md5 = (...parts) => createHash('md5').update(Buffer.concat(parts)).digest();
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const ID = Buffer.alloc(16, 7);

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

const aes = (bits, key, iv, data, pad = true) => {
  const c = createCipheriv(`aes-${bits}-cbc`, key, iv);
  c.setAutoPadding(pad);
  return Buffer.concat([c.update(data), c.final()]);
};

// The standard security handler with an empty user password, as `kind`:
// 'rc4' (revision 3, 128-bit), 'aes128' (revision 4, AESV2) or 'aes256'
// (revision 6, AESV3). { dict, seal(num, bytes) }. With `locked`, the
// file needs a password nobody knows.
function security(kind, { locked = false } = {}) {
  const P = Buffer.alloc(4);
  P.writeInt32LE(-4);
  if (kind === 'aes256') {
    const key = randomBytes(32);
    const hash = (pwd, salt, udata) => {
      let k = createHash('sha256').update(Buffer.concat([pwd, salt, udata])).digest();
      let e = Buffer.alloc(1);
      for (let i = 0; i < 64 || e[e.length - 1] > i - 32; i++) {
        const k1 = Buffer.concat(Array(64).fill(Buffer.concat([pwd, k, udata])));
        e = aes(128, k.subarray(0, 16), k.subarray(16, 32), k1, false);
        let sum = 0;
        for (let j = 0; j < 16; j++) sum += e[j];
        k = createHash(['sha256', 'sha384', 'sha512'][sum % 3]).update(e).digest();
      }
      return k.subarray(0, 32);
    };
    const pwd = Buffer.from(locked ? 'nobody knows' : '');
    const vsalt = randomBytes(8), ksalt = randomBytes(8);
    const U = Buffer.concat([hash(pwd, vsalt, Buffer.alloc(0)), vsalt, ksalt]);
    const UE = aes(256, hash(pwd, ksalt, Buffer.alloc(0)), Buffer.alloc(16), key, false);
    const hex = (b) => `<${b.toString('hex')}>`;
    return {
      dict: `<< /Filter /Standard /V 5 /R 6 /Length 256 /CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >> /StmF /StdCF /StrF /StdCF /O ${hex(randomBytes(48))} /U ${hex(U)} /OE ${hex(randomBytes(32))} /UE ${hex(UE)} /Perms ${hex(randomBytes(16))} /P -4 >>`,
      seal: (num, data) => {
        const iv = randomBytes(16);
        return Buffer.concat([iv, aes(256, key, iv, data)]);
      },
    };
  }
  const O = Buffer.alloc(32, 0x41);
  const R = kind === 'rc4' ? 3 : 4;
  const pwd = locked ? Buffer.concat([Buffer.from('nobody knows'), PAD]).subarray(0, 32) : PAD;
  let key = md5(pwd, O, P, ID);
  for (let i = 0; i < 50; i++) key = md5(key);
  let U = rc4(key, md5(PAD, ID));
  for (let i = 1; i <= 19; i++) U = rc4(key.map((b) => b ^ i), U);
  U = Buffer.concat([U, Buffer.alloc(16)]);
  const objKey = (num, salt) => md5(key, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0]), salt).subarray(0, 16);
  const hex = (b) => `<${b.toString('hex')}>`;
  if (kind === 'rc4') {
    return {
      dict: `<< /Filter /Standard /V 2 /R 3 /Length 128 /O ${hex(O)} /U ${hex(U)} /P -4 >>`,
      seal: (num, data) => rc4(objKey(num, Buffer.alloc(0)), data),
    };
  }
  return {
    dict: `<< /Filter /Standard /V 4 /R 4 /Length 128 /CF << /StdCF << /CFM /AESV2 /AuthEvent /DocOpen /Length 16 >> >> /StmF /StdCF /StrF /StdCF /O ${hex(O)} /U ${hex(U)} /P -4 >>`,
    seal: (num, data) => {
      const iv = randomBytes(16);
      return Buffer.concat([iv, aes(128, objKey(num, Buffer.from('sAlT')), iv, data)]);
    },
  };
}

// One page whose content is `zlib` data, sealed with `sec`.
function sealedPage(sec, zlib) {
  const pdf = new Pdf();
  const font = pdf.add(FONT);
  const pagesN = pdf.reserve();
  const cNum = pdf.next;
  const c = bin(sec.seal(cNum, zlib));
  pdf.add(`<< /Filter /FlateDecode /Length ${c.length} >>\nstream\n${c}\nendstream`);
  const page = pdf.add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${cNum} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
  const enc = pdf.add(sec.dict);
  return pdf.bytes(`/Root ${cat} 0 R /Encrypt ${enc} 0 R /ID [<${ID.toString('hex')}> <${ID.toString('hex')}>]`);
}

const CONTENT = text(72, 700, 12, 'Account holder Quinn Arbor') + box(160, 695, 90, 18);
// The page's text and box followed by a comment of 400 kB of random bytes,
// in one Flate stream: big enough compressed that it could unpack to over
// 256 MB, so it is unsealed and measured.
const padded = () => {
  const noise = randomBytes(400 << 10).map((b) => (b === 10 || b === 13 ? 32 : b));
  return deflateSync(Buffer.concat([raw(CONTENT), raw('%'), noise, raw('\n')]));
};

async function refused(bytes, pattern) {
  const t = performance.now();
  await assert.rejects(run(bytes), (err) => {
    assert.match(err.message, pattern);
    assert.equal(plainError(err), err.message, 'shown as is in the app');
    return true;
  });
  assert.ok(performance.now() - t < 10000, `took ${Math.round(performance.now() - t)} ms`);
}

for (const kind of ['rc4', 'aes128', 'aes256']) {
  test(`${kind}: sealed page content that unpacks to over 256 MB is turned away`, async () => {
    await refused(sealedPage(security(kind), spacesBomb(300)), /compressed data that unpacks to more than 256 MB \(object 3\)/);
  });
}

test('sealed content under 256 MB unpacked is read as before', async () => {
  for (const kind of ['rc4', 'aes128', 'aes256']) {
    const r = await run(sealedPage(security(kind), padded()));
    assert.equal(r.pageCount, 1, kind);
    assert.ok(r.findings.some((f) => f.severity === 'leak' && f.page === 1), kind);
  }
});

test('a file that needs a password is still refused for the password, not its size', async () => {
  for (const kind of ['rc4', 'aes256']) {
    await assert.rejects(run(sealedPage(security(kind, { locked: true }), spacesBomb(300))), /password-protected/, kind);
  }
});
