// A black bar on a page whose text is drawn sideways (turned a quarter with
// cm, shown upright with /Rotate) is matched with its own line, not with
// another line that only shares a stretch of height with it: the bar's tag
// text and its width are still reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, stream, textWidth } from '../scripts/make-samples.mjs';

const NAME = 'Dana Whitlock';
const BODY = text(72, 740, 12, 'Witness statement') + text(72, 680, 12, 'The witness arrived at noon.');
const LINE = text(72, 700, 12, 'Witness:');
const BAR = box(72 + textWidth('Witness: ', 12), 696, textWidth(NAME, 12), 16);
const TAGGED = BODY + LINE + `/Span << /ActualText (${NAME}) >> BDC\n` + BAR + 'EMC\n';

function build(content, sideways) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesN = pdf.reserve();
  const pageN = pdf.reserve();
  const body = sideways ? `q 0 1 -1 0 792 0 cm\n${content}Q\n` : content;
  const keys = sideways ? '/MediaBox [0 0 792 612] /Rotate 270' : '/MediaBox [0 0 612 792]';
  pdf.set(pageN, `<< /Type /Page /Parent ${pagesN} 0 R ${keys} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${pdf.add(stream('', body))} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pageN} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /MarkInfo << /Marked true >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

for (const sideways of [false, true]) {
  const how = sideways ? 'sideways' : 'upright';

  test(`${how}: actual text on the span that draws the bar is a leak`, async () => {
    const r = await audit(build(TAGGED, sideways), { pdfjs });
    const f = r.findings.filter((x) => x.check === 'outside');
    assert.deepEqual(f.map((x) => [x.severity, x.title, x.recovered]), [['leak', 'Tag text on a black box spells out covered words on page 1', NAME]]);
  });

  test(`${how}: the bar's width is reported with other lines beside it`, async () => {
    const r = await audit(build(BODY + LINE + BAR, sideways), { pdfjs });
    const f = r.findings.filter((x) => x.check === 'widths');
    assert.deepEqual(f.map((x) => x.title), ['Box on page 1 fits about 13 characters']);
  });
}
