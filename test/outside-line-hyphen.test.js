// A name hyphenated across two lines under boxes, "Whit-" at the end of
// one line and "lock" at the start of the next, compared with the name
// written whole under Text outside the page. Before, the hidden words were
// only "whit" and "lock", so a bookmark or tooltip naming "Whitlock" was
// a warning at most. The joined word is added besides the two halves, only
// at a line break the runs show; a hyphen inside a line is not joined.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const of = (r) => r.findings.filter((f) => f.check === 'outside');
const leaks = (r) => of(r).filter((f) => f.severity === 'leak');
const utf16 = (s) => '<FEFF' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';

// One page with the lines in lines (each [text, boxed part or null]), a
// text field whose tooltip is tip, and a bookmark titled title. A boxed
// part is covered where it stands in its line.
function onePage(lines, tip, title) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  let content = '';
  lines.forEach(([s, part], i) => {
    const y = 700 - 14 * i;
    content += text(72, y, 12, s);
    if (part != null) {
      const x = 72 + textWidth(s.slice(0, s.indexOf(part)), 12);
      content += box(x - 1, y - 4, textWidth(part, 12) + 2, 16);
    }
  });
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const field = pdf.add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (field1) /TU ${utf16(tip)} /Rect [72 400 272 420] /P ${pg} 0 R /F 4 >>`);
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16(title)} /Parent ${root} 0 R /Dest [${pg} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${field} 0 R] >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R /AcroForm << /Fields [${field} 0 R] >> >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const BOTH = [
  ['leak', 'Bookmark title repeats hidden text on page 1'],
  ['leak', 'Form field tooltip repeats hidden text on page 1'],
];

// The soft hyphen is byte 0xAD in WinAnsi.
for (const [name, hyphen] of [
  ['a hyphen', '-'],
  ['a soft hyphen', '\xad'],
]) {
  test(`a name split by ${name} at a line end under two boxes matches it written whole`, async () => {
    const r = await run(
      onePage(
        [
          [`Witness: Dana Whit${hyphen}`, `Whit${hyphen}`],
          ['lock arrived at noon.', 'lock'],
        ],
        'Statement by Whitlock',
        'Interview with Whitlock',
      ),
    );
    const f = of(r);
    assert.deepEqual(f.map((x) => [x.severity, x.title]).sort(), BOTH);
    // What is reported is the text as the file has it.
    assert.deepEqual(f.map((x) => x.recovered).sort(), ['Interview with Whitlock', 'Statement by Whitlock']);
  });
}

// The same two lines under one box over both halves.
function oneBox(title) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  let content = text(72, 700, 12, 'Whit-') + text(72, 686, 12, 'lock, who arrived at noon.');
  content += box(71, 682, textWidth('Whit-', 12) + 2, 30);
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const root = pdf.reserve();
  const item = pdf.add(`<< /Title ${utf16(title)} /Parent ${root} 0 R /Dest [${pg} 0 R /XYZ 0 792 0] >>`);
  pdf.set(root, `<< /Type /Outlines /First ${item} 0 R /Last ${item} 0 R /Count 1 >>`);
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R /Outlines ${root} 0 R >>`);
  return pdf.bytes(`/Root ${cat} 0 R`);
}

test('one box over both halves of a split name is a leak too', async () => {
  const r = await run(oneBox('Interview with Whitlock'));
  assert.deepEqual(leaks(r).map((x) => [x.title, x.recovered]), [['Bookmark title repeats hidden text on page 1', 'Interview with Whitlock']]);
});

// The halves still count as words of their own.
test('a text repeating one half of the split name is still a leak', async () => {
  const r = await run(
    onePage(
      [
        ['Witness: Dana Whit-', 'Whit-'],
        ['lock arrived at noon.', 'lock'],
      ],
      'Enter the date',
      'Interview with Lock',
    ),
  );
  assert.deepEqual(leaks(r).map((x) => x.title), ['Bookmark title repeats hidden text on page 1']);
});

test('a hyphen inside a line is not joined', async () => {
  const r = await run(
    onePage(
      [
        ['Witness: Dana Whit-lock arrived at noon.', 'Whit-lock'],
        ['The clerk took notes.', null],
      ],
      'Enter the date',
      'Interview with Whitlock',
    ),
  );
  assert.deepEqual(leaks(r), []);
});

test('a split name whose second half shows in the open is not joined', async () => {
  const r = await run(
    onePage(
      [
        ['Witness: Dana Whit-', 'Whit-'],
        ['lock arrived at noon.', null],
      ],
      'Enter the date',
      'Interview with Whitlock',
    ),
  );
  assert.deepEqual(leaks(r), []);
});

test('a split name also printed whole in the open gives nothing away', async () => {
  const r = await run(
    onePage(
      [
        ['Witness: Dana Whit-', 'Whit-'],
        ['lock arrived at noon.', 'lock'],
        ['Whitlock signed the statement.', null],
      ],
      'Statement by Whitlock',
      'Interview with Whitlock',
    ),
  );
  assert.deepEqual(leaks(r), []);
});

// The other way round: a name printed in the open split across lines, and
// whole under a box, shows on the page.
test('a hidden name printed in the open split across lines gives nothing away', async () => {
  const r = await run(
    onePage(
      [
        ['Witness: Dana Whitlock', 'Whitlock'],
        ['The statement of Dana Whit-', null],
        ['lock was read out.', null],
      ],
      'Statement by Whitlock',
      'Interview with Whitlock',
    ),
  );
  assert.deepEqual(leaks(r), []);
});
