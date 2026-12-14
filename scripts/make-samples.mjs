// Writes the sample PDFs in examples/ with a tiny hand-written PDF writer.
// No dependencies. Every name and number in these files is made up.
//
//   node scripts/make-samples.mjs
//
// The writer and builders are exported so tests can build one-off files.

import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- writer

const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

export function pdfString(s) {
  return '(' + s.replace(/[\\()]/g, (c) => '\\' + c) + ')';
}

export function stream(dict, data) {
  return `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
}

// One revision: a map of object number -> body string. The first revision
// gets a full xref; later ones are incremental updates with /Prev.
function writeSection(objects, { offset, prev, size, trailer }) {
  let out = offset === 0 ? '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n' : '\n';
  const offs = new Map();
  for (const [num, body] of objects) {
    offs.set(num, offset + out.length);
    out += `${num} 0 obj\n${body}\nendobj\n`;
  }
  const xrefAt = offset + out.length;
  out += 'xref\n';
  if (offset === 0) out += '0 1\n0000000000 65535 f \n';
  for (const [num] of objects) {
    out += `${num} 1\n${String(offs.get(num)).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${size} ${trailer}${prev != null ? ` /Prev ${prev}` : ''} >>\n`;
  out += `startxref\n${xrefAt}\n%%EOF\n`;
  return { text: out, xrefAt };
}

export class Pdf {
  constructor() {
    this.revisions = [new Map()];
    this.next = 1;
  }
  get current() {
    return this.revisions[this.revisions.length - 1];
  }
  add(body) {
    const n = this.next++;
    this.current.set(n, body);
    return n;
  }
  reserve() {
    return this.next++;
  }
  set(n, body) {
    this.current.set(n, body);
  }
  newRevision() {
    this.revisions.push(new Map());
  }
  bytes(trailer) {
    let text = '';
    let prev = null;
    for (const objs of this.revisions) {
      const sorted = new Map([...objs].sort((a, b) => a[0] - b[0]));
      const s = writeSection(sorted, { offset: text.length, prev, size: this.next, trailer });
      text += s.text;
      prev = s.xrefAt;
    }
    return enc(text);
  }
}

// ---------------------------------------------------------------- text helpers

// Helvetica advance widths for 32..126 (WinAnsi), in 1/1000 em.
const HELV = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
export const textWidth = (s, size) =>
  [...s].reduce((w, c) => w + (HELV[c.charCodeAt(0) - 32] ?? 556), 0) * size / 1000;

const f2 = (n) => +n.toFixed(2);
export const text = (x, y, size, s, extra = '') =>
  `BT /F1 ${size} Tf ${extra}${f2(x)} ${f2(y)} Td ${pdfString(s)} Tj ET\n`;
export const box = (x, y, w, h, gray = 0) =>
  `q ${gray} g ${f2(x)} ${f2(y)} ${f2(w)} ${f2(h)} re f Q\n`;

// A line of text with segments; segments marked {secret} are either kept
// as text, removed, or both. Returns content plus the secret boxes.
// mode: 'keep' (text only), 'remove' (box only), 'cover' (text, then box)
export function line(x, y, size, parts, mode) {
  let out = '';
  const boxes = [];
  let cx = x;
  for (const p of parts) {
    const s = typeof p === 'string' ? p : p.secret;
    const w = textWidth(s, size);
    if (typeof p === 'string' || mode !== 'remove') out += text(cx, y, size, s);
    if (typeof p !== 'string') boxes.push([cx - 1, y - size * 0.25, w + 2, size * 1.15]);
    cx += w;
  }
  if (mode !== 'keep') for (const b of boxes) out += box(...b);
  return { content: out, boxes };
}

// ---------------------------------------------------------------- page scaffolding

const W = 612;
const H = 792;

function basics(pdf, { producer = 'blackbar sample writer', info = '' } = {}) {
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const infoN = pdf.add(`<< /Producer ${pdfString(producer)} ${info} >>`);
  const pagesN = pdf.reserve();
  const catalogN = pdf.reserve();
  return { font, info: infoN, pages: pagesN, catalog: catalogN };
}

function page(pdf, b, content, { annots = '', resources = '', box = '' } = {}) {
  const c = pdf.add(stream('', content));
  const n = pdf.add(
    `<< /Type /Page /Parent ${b.pages} 0 R /MediaBox [0 0 ${W} ${H}] ${box}` +
      `/Resources << /Font << /F1 ${b.font} 0 R >> ${resources}>> /Contents ${c} 0 R ${annots}>>`,
  );
  return { page: n, content: c };
}

function finish(pdf, b, pageNums, catalogExtra = '') {
  pdf.set(b.pages, `<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageNums.length} >>`);
  pdf.set(b.catalog, `<< /Type /Catalog /Pages ${b.pages} 0 R ${catalogExtra}>>`);
}

const trailerFor = (b) => `/Root ${b.catalog} 0 R /Info ${b.info} 0 R`;

const NAME = 'Morgan Teller';
const ACCOUNT = '4417 2209 1183';

function reportPage(mode, title = 'Incident report 14-B') {
  let content = text(72, 720, 16, title);
  const l1 = line(72, 680, 11, ['The report was filed by ', { secret: NAME }, ' on 3 May.'], mode);
  const l2 = line(72, 662, 11, ['Account number ', { secret: ACCOUNT }, ' was closed the same week.'], mode);
  content += l1.content + l2.content;
  content += text(72, 636, 11, 'No further action was taken by the review board.');
  return { content, boxes: [...l1.boxes, ...l2.boxes] };
}

// ---------------------------------------------------------------- samples

export function good() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const p = page(pdf, b, reportPage('remove').content);
  finish(pdf, b, [p.page]);
  return pdf.bytes(trailerFor(b));
}

export function boxOverText() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const p = page(pdf, b, reportPage('cover').content);
  finish(pdf, b, [p.page]);
  return pdf.bytes(trailerFor(b));
}

const rectOf = ([x, y, w, h]) => `[${f2(x)} ${f2(y)} ${f2(x + w)} ${f2(y + h)}]`;
const quadOf = ([x, y, w, h]) =>
  `[${f2(x)} ${f2(y + h)} ${f2(x + w)} ${f2(y + h)} ${f2(x)} ${f2(y)} ${f2(x + w)} ${f2(y)}]`;

export function unapplied() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const r = reportPage('keep');
  const [b1, b2] = r.boxes;
  const redact = pdf.add(
    `<< /Type /Annot /Subtype /Redact /Rect ${rectOf(b1)} /QuadPoints ${quadOf(b1)} /IC [0 0 0] /OC [1 0 0] >>`,
  );
  const square = pdf.add(
    `<< /Type /Annot /Subtype /Square /Rect ${rectOf(b2)} /C [0 0 0] /IC [0 0 0] /BS << /W 0 >> >>`,
  );
  const p = page(pdf, b, r.content, { annots: `/Annots [${redact} 0 R ${square} 0 R] ` });
  finish(pdf, b, [p.page]);
  return pdf.bytes(trailerFor(b));
}

export function oldRevision() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const p = page(pdf, b, reportPage('keep').content);
  finish(pdf, b, [p.page]);
  pdf.newRevision();
  pdf.set(p.content, stream('', reportPage('remove').content));
  return pdf.bytes(trailerFor(b));
}

export function hidden() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const ocg = pdf.add('<< /Type /OCG /Name (Draft notes) >>');
  let c = text(72, 640, 12, 'Public notice: the meeting moves to Room 4 on Friday.');
  c += `q 1 1 1 rg ${text(72, 610, 12, 'Internal: budget cut to 40k, staff not told.').trim()} Q\n`;
  c += text(72, 590, 1, 'Contact the auditor on 0170 555 0199.');
  c += text(72, 760, 12, 'Above the crop box: case 88-QX.');
  c += text(650, 500, 12, 'Right of the page: file 2291.');
  c += `/OC /oc1 BDC ${text(72, 560, 12, 'Draft layer: settlement was 120k.').trim()} EMC\n`;
  c += text(72, 540, 12, 'Invisible: second witness Lane.', '3 Tr ');
  const p = page(pdf, b, c, {
    box: '/CropBox [0 0 612 700] ',
    resources: `/Properties << /oc1 ${ocg} 0 R >> `,
  });
  finish(pdf, b, [p.page], `/OCProperties << /OCGs [${ocg} 0 R] /D << /Order [${ocg} 0 R] /OFF [${ocg} 0 R] >> >> `);
  return pdf.bytes(trailerFor(b));
}

// A scan-like page: an image covering the page with invisible OCR text on top.
export function ocrScan() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const img = pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8', '\xf0\xe8\xe8\xf0'));
  let c = `q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q\n`;
  c += text(72, 700, 12, 'Scanned letter from the planning office.', '3 Tr ');
  const p = page(pdf, b, c, { resources: `/XObject << /Im1 ${img} 0 R >> ` });
  finish(pdf, b, [p.page]);
  return pdf.bytes(trailerFor(b));
}

const XMP = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
<dc:creator><rdf:Seq><rdf:li>Ada Fenwick</rdf:li></rdf:Seq></dc:creator>
<xmp:CreatorTool>Writer</xmp:CreatorTool>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

export function metadata() {
  const pdf = new Pdf();
  const b = basics(pdf, {
    info: '/Author (Ada Fenwick) /Creator (Writer) /Title (Draft memo for A. Fenwick)',
  });
  const xmp = pdf.add(stream('/Type /Metadata /Subtype /XML', XMP));
  const p = page(pdf, b, reportPage('remove').content);
  finish(pdf, b, [p.page], `/Metadata ${xmp} 0 R `);
  return pdf.bytes(trailerFor(b));
}

function embed(pdf, name, data) {
  const ef = pdf.add(stream('/Type /EmbeddedFile /Subtype /text#2Fplain', data));
  return pdf.add(`<< /Type /Filespec /F ${pdfString(name)} /UF ${pdfString(name)} /EF << /F ${ef} 0 R >> >>`);
}

export function attachment() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const fs = embed(pdf, 'unredacted-notes.txt', 'Notes: filed by Morgan Teller, account 4417 2209 1183.');
  const p = page(pdf, b, reportPage('remove').content);
  finish(pdf, b, [p.page], `/Names << /EmbeddedFiles << /Names [(unredacted-notes.txt) ${fs} 0 R] >> >> `);
  return pdf.bytes(trailerFor(b));
}

// Three pages mixing several issues, for the UI demo.
export function caseFile() {
  const pdf = new Pdf();
  const b = basics(pdf, { info: '/Author (Ada Fenwick) /Title (Case file 2291, redacted)' });

  // Page 1: one box covers live text, one box is a proper redaction.
  let c1 = text(72, 720, 16, 'Case file 2291');
  const a = line(72, 680, 11, ['Complainant: ', { secret: 'Rowan Ashby' }, ', resident of the north ward.'], 'cover');
  const bb = line(72, 662, 11, ['Phone on file: ', { secret: '0170 555 0142' }, ', confirmed by letter.'], 'remove');
  c1 += a.content + bb.content + text(72, 636, 11, 'The complaint concerns noise from the depot after 22:00.');
  const p1 = page(pdf, b, c1);

  // Page 2: an unapplied Redact annotation and white text.
  const r2 = line(72, 680, 11, ['Inspector ', { secret: 'Juno Pell' }, ' visited the depot twice.'], 'keep');
  let c2 = text(72, 720, 16, 'Inspection notes') + r2.content;
  c2 += `q 1 1 1 rg ${text(72, 640, 11, 'Note to self: the depot manager is a cousin.').trim()} Q\n`;
  c2 += text(72, 620, 11, 'Readings were taken at the fence line.');
  const redact = pdf.add(
    `<< /Type /Annot /Subtype /Redact /Rect ${rectOf(r2.boxes[0])} /QuadPoints ${quadOf(r2.boxes[0])} /IC [0 0 0] >>`,
  );
  const p2 = page(pdf, b, c2, { annots: `/Annots [${redact} 0 R] ` });

  // Page 3: tiny text plus a proper box; an earlier revision still holds the name.
  const keep3 = line(72, 680, 11, ['Decision signed by ', { secret: 'Elm Okafor' }, ' on 12 June.'], 'keep');
  const gone3 = line(72, 680, 11, ['Decision signed by ', { secret: 'Elm Okafor' }, ' on 12 June.'], 'remove');
  const head3 = text(72, 720, 16, 'Decision') + text(72, 600, 1.2, 'Internal ref: depot fund 7781.');
  const p3 = page(pdf, b, head3 + keep3.content);

  const fs = embed(pdf, 'readings.txt', 'Fence line readings, 3 visits.');
  finish(pdf, b, [p1.page, p2.page, p3.page], `/Names << /EmbeddedFiles << /Names [(readings.txt) ${fs} 0 R] >> >> `);

  pdf.newRevision();
  pdf.set(p3.content, stream('', head3 + gone3.content));
  return pdf.bytes(trailerFor(b));
}

// Encrypted with a password nobody knows (random /O and /U values): pdf.js
// asks for a password. Used by tests only.
export function encrypted() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const hex = (seed) => Array.from({ length: 32 }, (_, i) => ((i * 37 + seed) % 256).toString(16).padStart(2, '0')).join('');
  const e = pdf.add(`<< /Filter /Standard /V 1 /R 2 /O <${hex(11)}> /U <${hex(97)}> /P -4 >>`);
  const p = page(pdf, b, text(72, 720, 12, 'Locked.'));
  finish(pdf, b, [p.page]);
  return pdf.bytes(`${trailerFor(b)} /Encrypt ${e} 0 R /ID [<${hex(5).slice(0, 32)}> <${hex(5).slice(0, 32)}>]`);
}

// A long report with a proper box on every page and some dense text. Used
// by the timing test.
export function longReport(pages = 20) {
  const pdf = new Pdf();
  const b = basics(pdf);
  const nums = [];
  for (let i = 0; i < pages; i++) {
    let c = reportPage('remove', `Incident report 14-B, page ${i + 1}`).content;
    for (let l = 0; l < 40; l++) {
      c += text(72, 600 - l * 13, 10, `Line ${l + 1}: routine entry about the depot, the fence line and the weekly readings.`);
    }
    nums.push(page(pdf, b, c).page);
  }
  finish(pdf, b, nums);
  return pdf.bytes(trailerFor(b));
}

export const SAMPLES = {
  'good.pdf': good,
  'box-over-text.pdf': boxOverText,
  'unapplied.pdf': unapplied,
  'old-revision.pdf': oldRevision,
  'hidden.pdf': hidden,
  'metadata.pdf': metadata,
  'attachment.pdf': attachment,
  'case-file.pdf': caseFile,
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = new URL('../examples/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  for (const [name, make] of Object.entries(SAMPLES)) {
    const bytes = make();
    writeFileSync(new URL(name, dir), bytes);
    console.log(`${name.padEnd(20)} ${bytes.length} bytes`);
  }
}
