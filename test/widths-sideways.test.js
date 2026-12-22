// Box widths on a page whose text is drawn sideways (a landscape table
// turned a quarter with cm, shown upright by /Rotate): the box runs up or
// down the page with its line, and still gets its "fits about" warning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, line } from '../scripts/make-samples.mjs';

function onePage(content, keys) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${keys} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// The name is removed and a black box drawn where it was.
const l = line(72, 300, 12, ['The report was filed by ', { secret: 'Morgan Teller' }, ' on 3 May.'], 'remove');

const cases = [
  ['upright', '', ''],
  ['turned a quarter left', '0 1 -1 0 612 0 cm', '/Rotate 270'],
  ['turned a quarter right', '0 -1 1 0 0 792 cm', '/Rotate 90'],
];

for (const [name, cm, rotate] of cases) {
  test(`box widths: text ${name}`, async () => {
    const r = await audit(onePage(`q ${cm}\n${l.content}Q\n`, rotate), { pdfjs });
    const f = r.findings.filter((x) => x.check === 'widths');
    assert.deepEqual(f.map((x) => x.title), ['Box on page 1 fits about 11 characters']);
    assert.match(f[0].detail, cm ? /^The box is 76 pt long\./ : /^The box is 76 pt wide\./);
    assert.equal(r.findings.length, 1);
  });
}
