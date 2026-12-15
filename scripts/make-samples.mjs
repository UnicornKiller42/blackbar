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

// A solid black image pasted over each secret, the way a screenshot tool or
// a "stamp" of a black rectangle does it. The text stays underneath.
export function imageOverText() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const black = '\x00'.repeat(2 * 2 * 3);
  const img = pdf.add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8', black));
  const r = reportPage('keep');
  let content = r.content;
  for (const [x, y, w, h] of r.boxes) content += `q ${f2(w)} 0 0 ${f2(h)} ${f2(x)} ${f2(y)} cm /Im1 Do Q\n`;
  const p = page(pdf, b, content, { resources: `/XObject << /Im1 ${img} 0 R >> ` });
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

// RunLength-encode a latin1 string (the PDF RunLengthDecode filter). The
// scan below is mostly flat paper, so this keeps the sample small without
// depending on a zlib build.
function runLength(data) {
  let out = '';
  let i = 0;
  while (i < data.length) {
    let run = 1;
    while (run < 128 && i + run < data.length && data[i + run] === data[i]) run++;
    if (run > 1) {
      out += String.fromCharCode(257 - run) + data[i];
      i += run;
      continue;
    }
    let j = i + 1;
    while (j < data.length && j - i < 128 && !(j + 1 < data.length && data[j] === data[j + 1])) j++;
    out += String.fromCharCode(j - i - 1) + data.slice(i, j);
    i = j;
  }
  return out + String.fromCharCode(128);
}

// A scanned page: one page-sized grey image with the printed lines and two
// black bars burnt into its pixels, and an invisible OCR text layer on top.
// Under one bar the OCR layer holds only stray characters (it read the bar
// itself); under the other it still holds the name that was blacked out.
export const SCAN_NAME = 'Jane Doe';
export function scanned() {
  const PT = 2; // page points per image pixel
  const iw = W / PT;
  const ih = H / PT;
  const px = new Uint8Array(iw * ih).fill(228);
  const paint = (x0, y0, x1, y1, v) => {
    for (let y = Math.round((H - y1) / PT); y < Math.round((H - y0) / PT); y++) {
      for (let x = Math.round(x0 / PT); x < Math.round(x1 / PT); x++) px[y * iw + x] = v;
    }
  };
  let ocr = '';
  const bars = [];
  // One printed line: grey blobs for the letters in the image, the same words
  // as invisible text on top. {bar} parts are painted over with a black bar,
  // and the OCR layer keeps `under` there.
  const printed = (y, size, parts) => {
    let x = 72;
    for (const p of parts) {
      if (typeof p === 'string') {
        ocr += text(x, y, size, p, '3 Tr ');
        for (const ch of p) {
          const w = textWidth(ch, size);
          if (ch !== ' ') paint(x + 0.5, y, x + w - 0.5, y + size * 0.7, 70);
          x += w;
        }
      } else {
        ocr += text(x + 4, y, size, p.under, '3 Tr ');
        bars.push([x, y - 4, x + p.width, y + size + 2]);
        x += p.width;
      }
    }
  };
  printed(712, 16, ['Statement of the hearing']);
  printed(676, 10, ['The hearing opened at nine and the clerk read the charges.']);
  printed(658, 10, ['Reference number: ', { width: 120, under: '..1=1=' }]);
  printed(640, 10, ['Both parties were present with their counsel.']);
  printed(604, 10, ['The witness, ', { width: 90, under: SCAN_NAME }, ', confirmed the times.']);
  printed(586, 10, ['The court adjourned until the following week.']);
  for (const [x0, y0, x1, y1] of bars) paint(x0, y0, x1, y1, 12);

  const pdf = new Pdf();
  const b = basics(pdf, { producer: 'blackbar sample scanner' });
  const data = runLength(Buffer.from(px).toString('latin1'));
  const img = pdf.add(stream(`/Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /RunLengthDecode`, data));
  const content = `q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q\n${ocr}`;
  const p = page(pdf, b, content, { resources: `/XObject << /Im1 ${img} 0 R >> ` });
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

// A case memo where the name is redacted properly on the page (the text
// is gone, only the box is left), but the name is still in a bookmark title
// and in a sticky-note comment. Nothing on the page leaks, so the bookmark
// and the comment are warnings under Text outside the page.
export const OUTSIDE_NAME = 'Tamsin Hale';
export function outsideText() {
  const pdf = new Pdf();
  const b = basics(pdf);
  let c = text(72, 720, 16, 'Case memo 31-C');
  const l1 = line(72, 680, 11, ['Statement taken from ', { secret: OUTSIDE_NAME }, ' on 9 April.'], 'remove');
  c += l1.content;
  c += text(72, 662, 11, 'The statement confirms the depot gate was open after 22:00.');
  c += text(72, 644, 11, 'Interview notes are kept on the case file.');
  const note = pdf.add(
    `<< /Type /Annot /Subtype /Text /Rect [520 676 540 696] /Name /Comment /T (Reviewer) /Contents ${pdfString(`Check the dates with ${OUTSIDE_NAME} before release.`)} >>`,
  );
  const p = page(pdf, b, c, { annots: `/Annots [${note} 0 R] ` });
  const outlines = pdf.reserve();
  const item = pdf.add(`<< /Title ${pdfString(`Statement of ${OUTSIDE_NAME}`)} /Parent ${outlines} 0 R /Dest [${p.page} 0 R /XYZ 0 792 0] >>`);
  pdf.set(outlines, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  finish(pdf, b, [p.page], `/Outlines ${outlines} 0 R /PageMode /UseOutlines `);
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

// ---------------------------------------------------------------- test-only builders
//
// Files shaped the way real tools write them. Used by test/real-world.test.js;
// none of these are published in examples/.

// One page with the given content. opts.page adds keys to the page dict
// (MediaBox, CropBox, Rotate ...); opts.objects(pdf) returns extra resources.
function single(content, { pageKeys = '', mediaBox = `[0 0 ${W} ${H}]`, resources = () => '' } = {}) {
  const pdf = new Pdf();
  const b = basics(pdf);
  const res = resources(pdf);
  const c = pdf.add(stream('', content));
  const n = pdf.add(
    `<< /Type /Page /Parent ${b.pages} 0 R /MediaBox ${mediaBox} ${pageKeys}` +
      `/Resources << /Font << /F1 ${b.font} 0 R >> ${res}>> /Contents ${c} 0 R >>`,
  );
  finish(pdf, b, [n]);
  return pdf.bytes(trailerFor(b));
}

const form = (pdf, b, content, { bbox = `[0 0 ${W} ${H}]`, matrix = '', resources = '' } = {}) =>
  pdf.add(stream(`/Type /XObject /Subtype /Form /BBox ${bbox} ${matrix}/Resources << /Font << /F1 ${b.font} 0 R >> ${resources}>>`, content));

// Text in the page and in a second form, both covered by a box that lives in
// a third form; the forms are placed with nested q/cm/Q.
export function xobjectBox() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const nameW = textWidth(NAME, 11);
  const prefixW = textWidth('Filed by ', 11);
  // Box form: draws a black box at the origin of its own space.
  const boxForm = form(pdf, b, `0 0 0 rg 0 0 ${f2(nameW + 2)} 14 re f\n`, { bbox: '[0 0 400 20]' });
  // Text form: the account number, drawn with its own /Matrix (translate).
  const textForm = form(pdf, b, text(0, 0, 11, ACCOUNT), { bbox: '[0 -5 400 20]', matrix: '/Matrix [1 0 0 1 50 0] ' });
  const accW = textWidth(ACCOUNT, 11);
  let c = text(72, 720, 16, 'Incident report 14-B');
  c += text(72, 680, 11, `Filed by ${NAME} on 3 May.`);
  // Box over the name: q (translate) q (identity scale) Do Q Q
  c += `q 1 0 0 1 ${f2(72 + prefixW - 1)} 0 cm q 1 0 0 1 0 ${f2(680 - 3)} cm /Bx Do Q Q\n`;
  // Account text placed via two nested cms: 0.5 scale then 2x back, plus translate.
  c += `q 0.5 0 0 0.5 0 0 cm q 2 0 0 2 ${72 * 2 - 100} ${662 * 2} cm /Tx Do Q Q\n`;
  // Box over the account text drawn by the box form again, scaled to width.
  const sx = (accW + 2) / (nameW + 2);
  c += `q ${f2(sx)} 0 0 1 ${f2(72 + 50 - 1 - 50)} ${f2(662 - 3)} cm /Bx Do Q\n`;
  c += text(72, 636, 11, 'No further action was taken by the review board.');
  const cn = pdf.add(stream('', c));
  const pn = pdf.add(
    `<< /Type /Page /Parent ${b.pages} 0 R /MediaBox [0 0 ${W} ${H}] ` +
      `/Resources << /Font << /F1 ${b.font} 0 R >> /XObject << /Bx ${boxForm} 0 R /Tx ${textForm} 0 R >> >> /Contents ${cn} 0 R >>`,
  );
  finish(pdf, b, [pn]);
  return pdf.bytes(trailerFor(b));
}

// A page rotated 90 degrees with a MediaBox that does not start at 0 0.
export function rotatedOffset() {
  const ox = 100, oy = 200;
  const l = line(ox + 72, oy + 680, 11, ['Filed by ', { secret: NAME }, ' on 3 May.'], 'cover');
  return single(text(ox + 72, oy + 720, 16, 'Incident report 14-B') + l.content, {
    mediaBox: `[${ox} ${oy} ${ox + W} ${oy + H}]`,
    pageKeys: '/Rotate 90 ',
  });
}

// CropBox smaller than the MediaBox: one covered name inside the crop, and a
// proper box inside the crop.
export function cropped() {
  const a = line(72, 600, 11, ['Filed by ', { secret: NAME }, ' on 3 May.'], 'cover');
  const g = line(72, 580, 11, ['Account ', { secret: ACCOUNT }, ' was closed.'], 'remove');
  return single(text(72, 640, 16, 'Incident report 14-B') + a.content + g.content, {
    pageKeys: '/CropBox [50 400 562 700] ',
  });
}

// Box drawn with a path (m l l l h f), a stroke-only box, near-black CMYK
// and gray fills. kind: 'path' | 'stroke' | 'cmyk' | 'gray' | 'alpha'
export function boxStyle(kind) {
  const y = 680;
  const x = 72 + textWidth('Filed by ', 11) - 1;
  const w = textWidth(NAME, 11) + 2;
  const y0 = y - 3, h = 14;
  let draw;
  if (kind === 'path') draw = `q 0 g ${f2(x)} ${y0} m ${f2(x + w)} ${y0} l ${f2(x + w)} ${y0 + h} l ${f2(x)} ${y0 + h} l h f Q\n`;
  else if (kind === 'stroke') draw = `q 0 G 1 w ${f2(x)} ${y0} ${f2(w)} ${h} re S Q\n`;
  else if (kind === 'cmyk') draw = `q 0 0 0 1 k ${f2(x)} ${y0} ${f2(w)} ${h} re f Q\n`;
  else if (kind === 'gray') draw = `q 0.1 g ${f2(x)} ${y0} ${f2(w)} ${h} re f Q\n`;
  else if (kind === 'alpha') draw = `q /GSa gs 0 g ${f2(x)} ${y0} ${f2(w)} ${h} re f Q\n`;
  else throw new Error(`unknown kind ${kind}`);
  const c = text(72, 720, 16, 'Incident report 14-B') + text(72, y, 11, `Filed by ${NAME} on 3 May.`) + draw;
  return single(c, { resources: () => (kind === 'alpha' ? '/ExtGState << /GSa << /Type /ExtGState /ca 0.5 >> >> ' : '') });
}

// Highlight-style redaction: a dark coloured box, then text in the same colour.
export function sameColour(rgb = '0.1 0.1 0.35') {
  const x = 70, y = 697;
  const c = text(72, 720, 16, 'Incident report 14-B') +
    `q ${rgb} rg ${x} ${y} 120 14 re f Q\n` +
    `q ${rgb} rg ${text(72, 700, 12, NAME).trim()} Q\n`;
  return single(c);
}

// A properly flattened redaction: the text is gone, the box is burned into
// the page, but the line keeps its glyph positions as TJ kerning gaps.
export function flattened() {
  const size = 11;
  const gap = Math.round((textWidth(NAME, size) / size) * 1000);
  const x = 72 + textWidth('Filed by ', size);
  const tj = `BT /F1 ${size} Tf 72 680 Td [(Filed by ) -${gap} ( on 3 May.)] TJ ET\n`;
  const c = text(72, 720, 16, 'Incident report 14-B') + tj +
    box(x - 1, 680 - size * 0.25, textWidth(NAME, size) + 2, size * 1.15) +
    text(72, 636, 11, 'No further action was taken by the review board.');
  return single(c);
}

// Incremental save that only adds a note annotation; no text changes.
export function annotationOnlyUpdate() {
  const pdf = new Pdf();
  const b = basics(pdf);
  const content = reportPage('remove').content;
  const c = pdf.add(stream('', content));
  const pageBody = (annots) =>
    `<< /Type /Page /Parent ${b.pages} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${b.font} 0 R >> >> /Contents ${c} 0 R ${annots}>>`;
  const pn = pdf.add(pageBody(''));
  finish(pdf, b, [pn]);
  pdf.newRevision();
  const note = pdf.add(`<< /Type /Annot /Subtype /Text /Rect [500 700 520 720] /Contents (Checked by the desk.) >>`);
  pdf.set(pn, pageBody(`/Annots [${note} 0 R] `));
  return pdf.bytes(trailerFor(b));
}

// oldRevision() with an earlier revision that cannot be read.
// variant 'xref': the first xref table is garbage. pdf.js rebuilds it from
//   the objects, so the earlier version is still readable (and reported).
// variant 'prefix': the first section is a truncated prefix: its catalog
//   and page tree point at a page object that only the second section
//   writes, so the earlier version opens but its page cannot be read.
export function brokenEarlierXref(variant = 'xref') {
  if (variant === 'prefix') {
    const pdf = new Pdf();
    const b = basics(pdf);
    const pageN = pdf.reserve();
    const contentN = pdf.reserve();
    finish(pdf, b, [pageN]);
    pdf.newRevision();
    pdf.set(contentN, stream('', reportPage('remove').content));
    pdf.set(pageN, `<< /Type /Page /Parent ${b.pages} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${b.font} 0 R >> >> /Contents ${contentN} 0 R >>`);
    return pdf.bytes(trailerFor(b));
  }
  let s = String.fromCharCode(...oldRevision());
  const at = s.indexOf('xref\n');
  const end = s.indexOf('trailer', at);
  s = s.slice(0, at) + 'xref\n0 9\n0000000000 65535 f \n00000XXXX 00000 n \n'.padEnd(end - at, '#') + s.slice(end);
  return enc(s);
}

// longReport with an incremental save that only adds an annotation on the
// last page. Used by the timing test.
export function longReportUpdated(pages = 200) {
  const pdf = new Pdf();
  const b = basics(pdf);
  const nums = [];
  const contents = [];
  for (let i = 0; i < pages; i++) {
    let c = reportPage('remove', `Incident report 14-B, page ${i + 1}`).content;
    for (let l = 0; l < 40; l++) {
      c += text(72, 600 - l * 13, 10, `Line ${l + 1}: routine entry about the depot, the fence line and the weekly readings.`);
    }
    const cn = pdf.add(stream('', c));
    contents.push(cn);
    nums.push(pdf.add(`<< /Type /Page /Parent ${b.pages} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${b.font} 0 R >> >> /Contents ${cn} 0 R >>`));
  }
  finish(pdf, b, nums);
  pdf.newRevision();
  const note = pdf.add(`<< /Type /Annot /Subtype /Text /Rect [500 700 520 720] /Contents (Checked.) >>`);
  const last = nums.length - 1;
  pdf.set(nums[last], `<< /Type /Page /Parent ${b.pages} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${b.font} 0 R >> >> /Contents ${contents[last]} 0 R /Annots [${note} 0 R] >>`);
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
  'image-over-text.pdf': imageOverText,
  'scanned.pdf': scanned,
  'outside-text.pdf': outsideText,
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
