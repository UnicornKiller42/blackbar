// Browsers decode the 'latin1' label as windows-1252, so bytes 0x80-0x9F
// come out as other characters (0x80 as the euro sign). Node decodes it as
// ISO-8859-1, so this file makes TextDecoder behave as a browser's does
// before the engine loads, and checks that text read straight from the
// file's bytes still has the right characters.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const CP1252 = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];
const LATIN1_LABELS = new Set(['latin1', 'iso-8859-1', 'iso8859-1', 'l1', 'ascii', 'us-ascii', 'windows-1252', 'cp1252']);
const NodeDecoder = globalThis.TextDecoder;
globalThis.TextDecoder = class extends NodeDecoder {
  constructor(label = 'utf-8', opts) {
    super(label, opts);
    this.browser1252 = LATIN1_LABELS.has(String(label).trim().toLowerCase());
  }
  decode(input, opts) {
    const s = super.decode(input, opts);
    if (!this.browser1252) return s;
    return s.replace(/[\x80-\x9f]/g, (c) => String.fromCharCode(CP1252[c.charCodeAt(0) - 0x80]));
  }
};

const pdfjs = await import('../vendor/pdfjs/pdf.min.mjs');
const { audit } = await import('../src/audit.js');
const { Pdf, text } = await import('../scripts/make-samples.mjs');

const VISIBLE = text(72, 720, 12, 'Quarterly summary for the board.');

function withAssociatedFile(nameString) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${VISIBLE.length} >>\nstream\n${VISIBLE}\nendstream`);
  const ef = pdf.add('<< /Type /EmbeddedFile /Length 4 >>\nstream\ndata\nendstream');
  const fs = pdf.add(`<< /Type /Filespec /UF ${nameString} /AFRelationship /Data /EF << /F ${ef} 0 R >> >>`);
  const pg = pdf.reserve();
  const pages = pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pages} 0 R /AF [${fs} 0 R] >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('the stand-in decodes latin1 as a browser does', () => {
  assert.equal(new TextDecoder('latin1').decode(Uint8Array.of(0x80, 0x85)), '€…');
});

test('a PDFDocEncoding name with a byte in 0x80-0x9F reads as in a PDF reader', async () => {
  // 0x85 is an en dash in PDFDocEncoding.
  const r = await audit(withAssociatedFile('(draft\x85final.xlsx)'), { pdfjs });
  const found = r.findings.filter((f) => f.check === 'attachments');
  assert.equal(found.length, 1);
  assert.equal(found[0].recovered, 'draft–final.xlsx');
});

test('a UTF-16 name with a byte in 0x80-0x9F reads as in a PDF reader', async () => {
  // "ΜΑ.txt": capital mu is 03 9C, capital alpha 03 91.
  const r = await audit(withAssociatedFile('(\xfe\xff\x03\x9c\x03\x91\x00.\x00t\x00x\x00t)'), { pdfjs });
  const found = r.findings.filter((f) => f.check === 'attachments');
  assert.equal(found.length, 1);
  assert.equal(found[0].recovered, 'ΜΑ.txt');
});
