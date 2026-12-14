// Earlier versions in files that use cross-reference streams (PDF 1.5+),
// object streams and hybrid tables. Files are built here with node:zlib.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';

// Counts how many documents the audit opens: 1 means every earlier
// revision was settled from the bytes, more means a full re-read.
function counted() {
  const api = { ...pdfjs, opened: 0 };
  api.getDocument = (...a) => {
    api.opened++;
    return pdfjs.getDocument(...a);
  };
  return api;
}
const run = async (bytes) => {
  const api = counted();
  const r = await audit(bytes, { pdfjs: api });
  return { r, opened: api.opened };
};
const status = (r) => r.checks.find((c) => c.id === 'revisions').status;
const recovered = (r) => r.findings.filter((f) => f.check === 'revisions').map((f) => f.recovered);

const bin = (u8) => String.fromCharCode(...u8);
const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const streamObj = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
const isStream = (body) => body.includes('stream\n');

// PNG "up" predictor rows (filter type 2).
function predictUp(raw, cols) {
  const out = [];
  for (let r = 0; r < raw.length; r += cols) {
    out.push(2);
    for (let i = 0; i < cols; i++) out.push((raw[r + i] - (r ? raw[r - cols + i] : 0)) & 0xff);
  }
  return Uint8Array.from(out);
}

// Writes revisions (arrays of [num, body]) with xref streams.
// opts.objStm: non-stream objects go into an object stream.
// opts.predictor: PNG up predictor on the xref stream.
// opts.hybrid: a plain table plus /XRefStm for the compressed objects.
// opts.corrupt(rev, data): edit the deflated xref stream bytes of a revision.
function build(revs, root, opts = {}) {
  let text = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  let next = 1 + Math.max(...revs.flatMap((r) => r.map(([n]) => n)));
  let prev = null;
  revs.forEach((objs, ri) => {
    if (ri) text += '\n';
    const loc = new Map(); // num -> [type, a, b]
    const writeObj = (num, body) => {
      loc.set(num, [1, text.length, 0]);
      text += `${num} 0 obj\n${body}\nendobj\n`;
    };
    const packed = opts.objStm || opts.hybrid ? objs.filter(([, b]) => !isStream(b)) : [];
    const plain = objs.filter((o) => !packed.includes(o));
    for (const [n, b] of plain) writeObj(n, b);
    let stmNum = null;
    if (packed.length) {
      stmNum = next++;
      let head = '';
      let body = '';
      packed.forEach(([n, b], i) => {
        head += `${n} ${body.length} `;
        body += b + '\n';
        loc.set(n, [2, stmNum, i]);
      });
      const data = bin(deflateSync(Buffer.from(head + body, 'latin1')));
      writeObj(stmNum, streamObj(`/Type /ObjStm /N ${packed.length} /First ${head.length} /Filter /FlateDecode`, data));
    }
    const xnum = next++;
    const size = next;
    const xrefStream = (entries, extra) => {
      const nums = [...entries.keys()].sort((a, b) => a - b);
      const raw = [];
      for (const n of nums) {
        const [t, a, b] = entries.get(n);
        raw.push(t, (a >>> 24) & 255, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, (b >> 8) & 255, b & 255);
      }
      let data = Uint8Array.from(raw);
      let parms = '';
      if (opts.predictor) {
        data = predictUp(data, 7);
        parms = ' /DecodeParms << /Columns 7 /Predictor 12 >>';
      }
      data = new Uint8Array(deflateSync(data));
      if (opts.corrupt) data = opts.corrupt(ri, data) ?? data;
      const index = nums.map((n) => `${n} 1`).join(' ');
      return streamObj(`/Type /XRef /Size ${size} /W [1 4 2] /Index [${index}]${extra}${parms} /Filter /FlateDecode`, bin(data));
    };
    const tail = `/Root ${root} 0 R${prev != null ? ` /Prev ${prev}` : ''}`;
    if (opts.hybrid) {
      // Compressed objects only in the stream; everything else in the table.
      const compressed = new Map([...loc].filter(([, v]) => v[0] === 2));
      const stmAt = text.length;
      text += `${xnum} 0 obj\n${xrefStream(compressed, '')}\nendobj\n`;
      loc.set(xnum, [1, stmAt, 0]);
      const at = text.length;
      text += 'xref\n';
      if (!ri) text += '0 1\n0000000000 65535 f \n';
      for (const [n, [t, a]] of [...loc].sort((x, y) => x[0] - y[0])) {
        if (t === 1) text += `${n} 1\n${String(a).padStart(10, '0')} 00000 n \n`;
      }
      text += `trailer\n<< /Size ${size} ${tail} /XRefStm ${stmAt} >>\nstartxref\n${at}\n%%EOF\n`;
      prev = at;
    } else {
      const at = text.length;
      loc.set(xnum, [1, at, 0]);
      if (!ri) loc.set(0, [0, 0, 65535]);
      text += `${xnum} 0 obj\n${xrefStream(loc, ` ${tail}`)}\nendobj\nstartxref\n${at}\n%%EOF\n`;
      prev = at;
    }
  });
  return enc(text);
}

// One page with a sentence; later revisions edit it.
const FONT = [1, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];
const content = (s) => streamObj('', `BT /F1 12 Tf 72 700 Td (${s}) Tj ET`);
const pageBody = (c, extra = '') => `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 1 0 R >> >> /Contents ${c} 0 R ${extra}>>`;
const base = (s) => [FONT, [2, content(s)], [3, pageBody(2)], [4, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'], [5, '<< /Type /Catalog /Pages 4 0 R >>']];
const note = (n) => [n, '<< /Type /Annot /Subtype /Text /Rect [500 700 520 720] /Contents (Checked.) >>'];

// Revision 2 adds a note. Revision 2 of `edited` swaps the text.
const annotated = (opts) => build([base('Filed by Quinn Arbor today.'), [note(6), [3, pageBody(2, '/Annots [6 0 R] ')]]], 5, opts);
const edited = (opts) => build([base('Filed by Quinn Arbor today.'), [[6, content('Filed by today.')], [3, pageBody(6)]]], 5, opts);

const VARIANTS = {
  'xref stream': {},
  'xref stream + object stream': { objStm: true },
  'predictor 12': { predictor: true },
  'predictor 12 + object stream': { predictor: true, objStm: true },
  'hybrid /XRefStm': { hybrid: true },
};

test('single revision with an xref stream passes and opens once', async () => {
  for (const opts of Object.values(VARIANTS)) {
    const { r, opened } = await run(build([base('Filed by Quinn Arbor today.')], 5, opts));
    assert.equal(r.pageCount, 1);
    assert.equal(status(r), 'pass');
    assert.equal(r.stats.revisions, 1);
    assert.equal(opened, 1);
  }
});

for (const [name, opts] of Object.entries(VARIANTS)) {
  test(`${name}: an annotation-only update is settled from the bytes`, async () => {
    const { r, opened } = await run(annotated(opts));
    assert.equal(status(r), 'pass');
    assert.equal(r.stats.revisions, 2);
    assert.equal(opened, 1, 'earlier revision should not be re-read');
  });

  test(`${name}: removed text in the earlier revision is recovered`, async () => {
    const { r, opened } = await run(edited(opts));
    assert.deepEqual(recovered(r), ['Quinn Arbor']);
    assert.equal(r.stats.revisions, 2);
    assert.equal(opened, 2);
  });
}

test('three revisions with xref streams: two annotation-only saves stay fast', async () => {
  const bytes = build(
    [base('Filed by Quinn Arbor today.'), [note(6), [3, pageBody(2, '/Annots [6 0 R] ')]], [note(8), [3, pageBody(2, '/Annots [6 0 R 8 0 R] ')]]],
    5,
    { objStm: true, predictor: true },
  );
  const { r, opened } = await run(bytes);
  assert.equal(status(r), 'pass');
  assert.equal(r.stats.revisions, 3);
  assert.equal(opened, 1);
});

test('an update that rewrites an object stream without listing its objects is re-read', async () => {
  // Revision 2 rewrites the object stream under its old number so page 3
  // points at new text, but lists only the stream, not page 3.
  let s = bin(build([base('Filed by Quinn Arbor today.')], 5, { objStm: true }));
  const stmNum = +/(\d+) 0 obj\n<< \/Type \/ObjStm/.exec(s)[1];
  const prevAt = +/startxref\n(\d+)\n%%EOF\n$/.exec(s)[1];
  const objs = [FONT, [3, pageBody(9)], [4, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'], [5, '<< /Type /Catalog /Pages 4 0 R >>']];
  let head = '';
  let body = '';
  for (const [n, b] of objs) {
    head += `${n} ${body.length} `;
    body += b + '\n';
  }
  s += '\n';
  const at9 = s.length;
  s += `9 0 obj\n${content('Filed by today.')}\nendobj\n`;
  const atStm = s.length;
  const data = bin(deflateSync(Buffer.from(head + body, 'latin1')));
  s += `${stmNum} 0 obj\n${streamObj(`/Type /ObjStm /N ${objs.length} /First ${head.length} /Filter /FlateDecode`, data)}\nendobj\n`;
  const atX = s.length;
  const row = (n, off) => [1, (off >>> 24) & 255, (off >>> 16) & 255, (off >>> 8) & 255, off & 255, 0, 0];
  const rows = [9, at9, stmNum, atStm, 10, atX];
  const raw = [];
  for (let i = 0; i < rows.length; i += 2) raw.push(...row(rows[i], rows[i + 1]));
  const x = bin(deflateSync(Uint8Array.from(raw)));
  assert.ok(stmNum < 9);
  s += `10 0 obj\n${streamObj(`/Type /XRef /Size 11 /W [1 4 2] /Index [9 1 ${stmNum} 1 10 1] /Root 5 0 R /Prev ${prevAt} /Filter /FlateDecode`, x)}\nendobj\nstartxref\n${atX}\n%%EOF\n`;
  const { r, opened } = await run(enc(s));
  assert.deepEqual(recovered(r), ['Quinn Arbor']);
  assert.equal(opened, 2);
});

// Corrupt the earlier revision's xref stream: the fast path must give up
// and fall back to a full read, with the same answer.
const flip = (ri, data) => {
  if (ri !== 0) return null;
  const d = new Uint8Array(data);
  for (let i = 4; i < d.length - 4; i++) d[i] ^= 0x5a;
  return d;
};
// Wrong zlib checksum: pdf.js ignores it, DecompressionStream rejects it.
const badChecksum = (ri, data) => {
  if (ri !== 0) return null;
  const d = new Uint8Array(data);
  d[d.length - 1] ^= 0xff;
  return d;
};
const badPredictor = (ri, data) => {
  if (ri !== 0) return null;
  // Re-deflate rows with an unknown PNG filter type.
  const rows = new Uint8Array(inflateSync(data));
  rows[0] = 9;
  return new Uint8Array(deflateSync(rows));
};

for (const [name, corrupt, extra] of [
  ['corrupted deflate data', flip, {}],
  ['bad zlib checksum', badChecksum, {}],
  ['bad zlib checksum, hybrid', badChecksum, { hybrid: true }],
  ['unknown predictor row type', badPredictor, { predictor: true }],
]) {
  test(`${name}: annotation-only update falls back to a full read and passes`, async () => {
    const { r, opened } = await run(annotated({ ...extra, corrupt }));
    assert.equal(status(r), 'pass');
    assert.ok(opened >= 2, `opened ${opened}`);
    assert.equal(r.findings.filter((f) => f.check === 'revisions').length, 0);
  });

  test(`${name}: removed text is still recovered on the slow path`, async () => {
    const { r } = await run(edited({ ...extra, corrupt }));
    assert.deepEqual(recovered(r), ['Quinn Arbor']);
  });
}

test('an object stream with a bad checksum in the earlier revision falls back', async () => {
  let s = bin(annotated({ objStm: true }));
  const at = s.indexOf('/Type /ObjStm');
  const end = s.indexOf('\nendstream', at);
  s = s.slice(0, end - 1) + String.fromCharCode(s.charCodeAt(end - 1) ^ 0xff) + s.slice(end);
  const { r, opened } = await run(enc(s));
  assert.equal(status(r), 'pass');
  assert.equal(r.stats.revisions, 2);
  assert.equal(opened, 2);
});
