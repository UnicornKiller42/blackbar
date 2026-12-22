// Covers drawn as thick stroked lines, not filled boxes: a marker line
// (m l S, or a flat re S) with a large line width in black or grey over a name,
// or a thick stroked box whose border band hides text. A glyph counts as
// covered when a band hides at least 80% of its height. Underlines, table
// rules and borders, strikethroughs and a 3 pt line through 12 pt text leave
// the text readable and raise nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { MAX_PAGE_BANDS } from '../src/audit-ops.js';
import { Pdf, text, textWidth } from '../scripts/make-samples.mjs';
import { markRects } from '../src/viewer.js';
import { recoveredLabel } from '../src/app.js';

function onePage(content) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const gs = pdf.add('<< /Type /ExtGState /CA 0.4 >>');
  const dash = pdf.add('<< /Type /ExtGState /D [[3 3] 0] >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(
    `<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /ExtGState << /Half ${gs} 0 R /Dash ${dash} 0 R /Faint << /CA 0.05 >> /Solid << /CA 0.995 >> /Thin << /CA 0.98 >> /Mul << /BM /Multiply >> >> >> /Contents ${c} 0 R >>`,
  );
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 5 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

const run = (content) => audit(onePage(content), { pdfjs });
const under = (r) => r.findings.filter((f) => f.check === 'under-box');
const titles = (r) => r.findings.map((f) => f.title);
const f2 = (n) => +n.toFixed(2);

const NAME = 'Dana Whitlock';
const LINE = text(72, 700, 12, `Signed by ${NAME} today.`);
const X = f2(72 + textWidth('Signed by ', 12));
const XE = f2(X + textWidth(NAME, 12));
// A horizontal stroke through the middle of the line of text (its glyph
// boxes run from about 697.5 to 708.6).
const through = (w, extra = '') => `q 0 G ${extra} ${w} w ${X} 703 m ${XE} 703 l S Q\n`;

test('a thick black marker line over a name is a leak', async () => {
  const r = await run(LINE + through(14));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black line on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a marker drawn as a flat stroked rectangle (re S) is a leak', async () => {
  const r = await run(LINE + `q 0 0 0 RG 14 w ${X} 703 ${f2(XE - X)} 0 re S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].title, 'Text under a black line on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a marker line under a scaled CTM is measured on the page', async () => {
  const r = await run(LINE + `q 2 0 0 2 0 0 cm 0 G 7 w ${f2(X / 2)} 351.5 m ${f2(XE / 2)} 351.5 l S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, NAME);
});

test('square caps reach past the ends of the line, butt caps do not', async () => {
  // The line stops 5 pt short of each end of the name, so less than half of
  // the D and the k lie under it: a 14 pt square cap adds 7 pt at each end
  // and hides them too.
  const short = (cap) => LINE + `q 0 G 14 w ${cap} J ${f2(X + 5)} 703 m ${f2(XE - 5)} 703 l S Q\n`;
  const butt = under(await run(short(0)));
  assert.equal(butt.length, 1);
  assert.equal(butt[0].recovered, 'ana Whitloc');
  const square = under(await run(short(2)));
  assert.equal(square.length, 1);
  assert.equal(square[0].recovered, NAME);
});

test('a thick stroked box hides the text under its border band', async () => {
  // The bottom edge of the box runs through the line of text; the sides are
  // clear of it.
  const r = await run(LINE + `q 0 G 14 w 50 703 400 60 re S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black line on page 1');
  assert.equal(f[0].recovered, `Signed by ${NAME} today.`);
});

test('a thick stroked box hides only what lies under its side, not what is inside', async () => {
  // The left side's band (x 58 to 72) hides nothing and the bottom and top
  // edges are clear of the line; the right side's band runs through the
  // o and c of the name, and the letters inside the box are not counted.
  const r = await run(LINE + `q 0 G 14 w 65 680 ${f2(XE - 65 - 12)} 50 re S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, 'oc');
});

test('controls: underlines, strikethroughs and a 3 pt line through 12 pt text stay clean', async () => {
  const cases = {
    underline: `q 0 G 1 w ${X} 698 m ${XE} 698 l S Q\n`,
    'thick underline': `q 0 G 2 w ${X} 696 m ${XE} 696 l S Q\n`,
    'strikethrough 1 pt': through(1),
    'strikethrough 2 pt': through(2),
    '3 pt line': through(3),
    '6 pt line': through(6),
  };
  for (const [what, c] of Object.entries(cases)) {
    const r = await run(LINE + c);
    assert.deepEqual(under(r), [], `${what}: ${titles(r).join('; ')}`);
  }
});

test('controls: table rules and borders stay clean', async () => {
  const rows = [
    ['Name', 'Role', 'Since'],
    [NAME, 'Witness', '2019'],
    ['Quinn Arbor', 'Clerk', '2021'],
  ];
  let c = '';
  rows.forEach((row, i) => row.forEach((cell, j) => (c += text(80 + j * 150, 700 - i * 20, 12, cell))));
  // Cell rules, a 2 pt outer border and a 3 pt rule under the header row.
  c += 'q 0 G 0.5 w';
  for (let i = 0; i <= 3; i++) c += ` 72 ${716 - i * 20} m 522 ${716 - i * 20} l`;
  for (let j = 0; j <= 3; j++) c += ` ${72 + j * 150} 656 m ${72 + j * 150} 716 l`;
  c += ' S 2 w 72 656 450 60 re S 3 w 72 695.5 m 522 695.5 l S Q\n';
  const r = await run(c);
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('controls: a frame around a word, a dashed or see-through marker, and white text on a marker stay clean', async () => {
  const cases = {
    'frame around the line': `q 0 G 14 w 50 680 450 40 re S Q\n`,
    'dashed marker': through(14, '[6 3] 0 d'),
    'marker dashed through ExtGState /D': through(14, '/Dash gs'),
    'see-through marker': through(14, '/Half gs'),
  };
  for (const [what, c] of Object.entries(cases)) {
    const r = await run(LINE + c);
    assert.deepEqual(under(r), [], `${what}: ${titles(r).join('; ')}`);
  }
  // White text printed on top of a black marker can be read.
  const r = await run(through(14) + text(72, 700, 12, `Signed by ${NAME} today.`, '1 g '));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('controls: thin diagonal lines across text (diagram arrows) stay clean', async () => {
  // A thin slanted line's band has its corners next to the corners of its
  // own bounding box: it must not be taken for a box as thick as that box
  // is tall. Drawn plain and as in the hwloc manual's tree diagrams (a
  // figure scaled by 0.063, line width 4.72 in its units, 0.3 pt on the
  // page, arrows running from one label down to another).
  const k = 0.062993;
  const u = (v) => f2(v / k);
  const cases = {
    plain: `q 0 G 0.3 w ${X} 690 m ${f2(X + 54)} 726 l S Q\n`,
    scaled: `q 0.62993 0 0 0.62993 0 0 cm q 0.1 0 0 0.1 0 0 cm 4.72425 w q 0 0 ${u(612)} ${u(792)} re W* n 0 G ${u(X + 54)} ${u(726)} m ${u(X)} ${u(690)} l S Q Q Q\n`,
    arrowhead: `q 0 G 0.3 w ${f2(X + 2)} 701 m ${f2(X + 4)} 705 l ${f2(X + 6)} 701 l h S Q\n`,
  };
  for (const [what, c] of Object.entries(cases)) {
    const r = await run(LINE + c);
    assert.deepEqual(under(r), [], `${what}: ${titles(r).join('; ')}`);
  }
});

test('a marker dashed through ExtGState /D reaches the walker as a dash', async () => {
  // /D [[3 3] 0] in an ExtGState used with gs, not the d operator. The same
  // line undashed is a leak, so a clean result means the dash was seen.
  assert.equal(under(await run(LINE + through(14))).length, 1);
  const r = await run(LINE + through(14, '/Dash gs'));
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

// Grey markers count on the same terms as grey filled boxes: an opaque fill
// of any tone drawn over text hides it, and text drawn on top of it after
// it is in plain view.
test('a dark grey marker line over a name is a leak, as a box of that grey is', async () => {
  const box = await run(LINE + `q 0.3 g ${X} 696 ${f2(XE - X)} 14 re f Q\n`);
  assert.equal(under(box).length, 1, titles(box).join('; '));
  const r = await run(LINE + through(14, '0.3 G'));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a filled line on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a mid grey marker line over a name is a leak', async () => {
  const r = await run(LINE + through(14, '0.5 G'));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, NAME);
});

test('controls: a light grey line behind text and white text on a grey line stay clean', async () => {
  // Drawn first, like a highlight: the black text on top of it reads.
  const behind = await run(through(14, '0.85 G') + LINE);
  assert.deepEqual(under(behind), [], titles(behind).join('; '));
  for (const grey of ['0.3', '0.5']) {
    const r = await run(through(14, `${grey} G`) + text(72, 700, 12, `Signed by ${NAME} today.`, '1 g '));
    assert.deepEqual(under(r), [], `${grey}: ${titles(r).join('; ')}`);
  }
});

test('a thick stroked box is outlined at the band that hides the text, not the whole frame', async () => {
  // Frame from x 50 to 450 and y 703 to 763: only its bottom band (y 696 to
  // 710) runs over the line, so that band is outlined and the frame is not.
  const r = await run(LINE + `q 0 G 14 w 50 703 400 60 re S Q\n`);
  const [f] = under(r);
  const marks = markRects(f);
  assert.equal(marks.length, 1);
  const [x0, y0, x1, y1] = marks[0];
  assert.ok(y0 >= 695 && y1 <= 711, `band ${marks[0]}`);
  assert.ok(x0 <= 72 && x1 >= XE, `band ${marks[0]} spans the text`);
  assert.ok(f.rect[3] > 760, 'rect is still the whole path');
  assert.equal(recoveredLabel(f), 'Text found under the line:');
});

test('a marker line is outlined at its band', async () => {
  const r = await run(LINE + through(14));
  const [f] = under(r);
  const marks = markRects(f);
  assert.equal(marks.length, 1);
  assert.ok(marks[0][1] >= 695 && marks[0][3] <= 711, `band ${marks[0]}`);
  assert.equal(recoveredLabel(f), 'Text found under the line:');
});

// Slanted markers: a stroke that runs at a slant on the page paints an
// oriented band, and a glyph counts when that band is at least 0.6 of the
// font size thick and holds 80% of a 5 x 5 grid of points over the glyph's
// own box, in the glyph's own direction.
const turned = (deg, body, ox = 150, oy = -150) => {
  const a = (deg * Math.PI) / 180, c = f2(Math.cos(a)), s = f2(Math.sin(a));
  return `q ${c} ${s} ${f2(-s)} ${c} ${ox} ${oy} cm\n${body}Q\n`;
};

test('a marker line turned 90 degrees with the text it covers is a leak', async () => {
  const r = await run(turned(90, LINE + through(14), 800, 0));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].recovered, NAME);
});

test('a 14 pt marker line at 20 degrees over text turned 20 degrees is a leak', async () => {
  const r = await run(turned(20, LINE + through(14), 150, -150));
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Text under a black line on page 1');
  assert.equal(f[0].recovered, NAME);
});

test('a 30 pt line at 45 degrees over level text hides the letters it crosses', async () => {
  const cx = f2((X + XE) / 2);
  const r = await run(LINE + `q 0 G 30 w ${f2(cx - 20)} 683 m ${f2(cx + 20)} 723 l S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  const got = f[0].recovered.trim();
  assert.ok(got.length >= 2 && NAME.includes(got) && got !== NAME, `recovered ${JSON.stringify(got)}`);
  // Outlined at the slanted band's box, not the whole page.
  const [m] = markRects(f[0]);
  assert.ok(m[0] < cx && m[2] > cx && m[1] < 703 && m[3] > 703, `band ${m}`);
});

test('controls: thin or grazing slanted lines across text stay clean', async () => {
  const cases = {
    '0.5 pt diagonal arrow': `q 0 G 0.5 w ${X} 690 m ${f2(X + 54)} 726 l S Q\n`,
    '3 pt diagonal line': `q 0 G 3 w ${X} 690 m ${f2(X + 54)} 726 l S Q\n`,
    '3 pt line at 20 degrees over text turned with it': null,
    '14 pt line skimming the tops of letters at 10 degrees': `q 0 G 14 w ${X} 712.1 m ${XE} ${f2(712.1 + Math.tan(Math.PI / 18) * (XE - X))} l S Q\n`,
    '14 pt line at 45 degrees nicking a corner': `q 0 G 14 w ${f2(XE - 2)} 707 m ${f2(XE + 35)} 744 l S Q\n`,
  };
  for (const [what, c] of Object.entries(cases)) {
    const body = c === null ? turned(20, LINE + through(3)) : LINE + c;
    const r = await run(body);
    assert.deepEqual(under(r), [], `${what}: ${titles(r).join('; ')}`);
  }
});

// ---- review fixes

test('s closes only the last subpath: no phantom band across an open first one', async () => {
  // The first subpath is an open L; s must not close it from (300,750) back
  // to (100,600). The label sits under where that phantom diagonal would run.
  const path = '10 w 0 G 100 600 m 300 600 l 300 750 l 400 500 m 500 500 l 500 520 l';
  const label = text(196, 672.5, 8, 'ID');
  assert.deepEqual(under(await run(label + `q ${path} s Q\n`)).map((f) => f.title), []);
  // The same diagonal drawn for real hides the label.
  const real = under(await run(label + `q 10 w 0 G 300 750 m 100 600 l S Q\n`));
  assert.equal(real.length, 1, 'control: a real diagonal band is caught');
});

test('a thin line that climbs a little is as thin as it is drawn', async () => {
  // 0.8 pt line rising 2.5 pt over 500 pt, after a 4 pt label it crosses.
  const r = await run(text(60, 100.4, 4, 'Label') + 'q 0.8 w 0 G 50 100 m 550 102.5 l S Q\n');
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('black text printed on a black marker line is reported', async () => {
  const r = await run('q 14 w 0 G 100 704 m 200 704 l S Q BT /F1 10 Tf 0 g 105 700 Td (J. Smith) Tj ET\n');
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].title, 'Black text on a black line on page 1');
  assert.equal(f[0].recovered, 'J. Smith');
});

test('white text on a black line, black text on a thin rule or inside a thick frame are not', async () => {
  const controls = {
    'white text on a marker': 'q 14 w 0 G 100 704 m 200 704 l S Q BT /F1 10 Tf 1 g 105 700 Td (J. Smith) Tj ET\n',
    'black text on a 1 pt rule': 'q 1 w 0 G 100 704 m 200 704 l S Q BT /F1 10 Tf 0 g 105 700 Td (J. Smith) Tj ET\n',
    'black text on a 2 pt rule': 'q 2 w 0 G 100 704 m 200 704 l S Q BT /F1 10 Tf 0 g 105 700 Td (J. Smith) Tj ET\n',
    // The frame's box spans the text, its bands do not.
    'black text inside a thick frame': 'q 14 w 0 G 80 670 160 70 re S Q BT /F1 10 Tf 0 g 105 700 Td (J. Smith) Tj ET\n',
  };
  for (const [name, c] of Object.entries(controls)) {
    const r = await run(c);
    assert.deepEqual(under(r), [], `${name}: ${titles(r).join('; ')}`);
  }
});

test('W in the same path as the stroke clips only after the stroke is painted', async () => {
  // re W S: the clip is the flat rectangle, set after the marker is drawn.
  const r = await run(LINE + `q 0 G 14 w ${X} 703 ${f2(XE - X)} 0 re W S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, NAME);
});

// ---- freehand strokes: coverage over the union of a stroke's bands

// A polyline with a point every 1 pt from x0 to x1 around height y,
// wobbling by up to 0.3 pt, as a freehand marker tool draws it.
const freehand = (x0, x1, y) => {
  const pts = [];
  for (let x = x0, k = 0; x <= x1; x += 1, k++) pts.push(`${f2(x)} ${f2(y + [0, 0.3, -0.2, 0.1][k % 4])}`);
  return pts.map((p, k) => `${p} ${k ? 'l' : 'm'}`).join(' ');
};

test('a freehand polyline marker over a name is a leak, with the name recovered', async () => {
  const r = await run(LINE + `q 12 w 1 J 0 G ${freehand(X, XE, 703)} S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].recovered, NAME);
});

test('a glyph split between segments of a marker, none covering more than half, is a leak', async () => {
  // Helvetica M at 12 pt runs from x 145 to 154.996. Split at its centre
  // (each band 0.5 of it, up to rounding) and in three (0.3, 0.4, 0.3).
  const mid = f2(145 + textWidth('M', 12) / 2);
  for (const path of [`100 703 m ${mid} 703 l 200 703 l`, '100 703 m 148 703 l 152 703 l 200 703 l']) {
    const r = await run(text(145, 700, 12, 'M') + `q 14 w 0 G ${path} S Q\n`);
    const f = under(r);
    assert.equal(f.length, 1, `${path}: ${titles(r).join('; ')}`);
    assert.equal(f[0].recovered, 'M');
  }
});

test('a thick marker drawn with curves (c) over a name is a leak', async () => {
  const c = `q 14 w 1 J 0 G ${X} 703 m ${f2(X + 25)} 705 ${f2(XE - 25)} 701 ${XE} 703 c S Q\n`;
  const r = await run(LINE + c);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, NAME);
});

test('a scribble of more than 2000 segments whose tail covers text is a leak', async () => {
  // 2400 zigzag segments well below the text, then up and along the name.
  const zig = ['50 300 m'];
  for (let k = 1; k <= 2400; k++) zig.push(`${f2(50 + (k % 400) * 1.2)} ${k % 2 ? 320 : 300} l`);
  zig.push(`${XE} 320 l ${XE} 703 l ${X} 703 l`);
  const r = await run(text(X, 700, 12, NAME) + `q 14 w 0 G ${zig.join(' ')} S Q\n`);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].recovered, NAME);
});

test('controls: thin or skimming freehand lines and thin curves stay clean', async () => {
  const cases = {
    '3 pt freehand line through the text': `q 3 w 1 J 0 G ${freehand(X, XE, 703)} S Q\n`,
    '6 pt freehand line through the text': `q 6 w 1 J 0 G ${freehand(X, XE, 703)} S Q\n`,
    '12 pt freehand line skimming the letter tops': `q 12 w 1 J 0 G ${freehand(X, XE, 715)} S Q\n`,
    '12 pt freehand line under the baseline': `q 12 w 1 J 0 G ${freehand(X, XE, 692)} S Q\n`,
    '2 pt curve through the text': `q 2 w 0 G ${X} 703 m ${f2(X + 25)} 705 ${f2(XE - 25)} 701 ${XE} 703 c S Q\n`,
  };
  for (const [what, c] of Object.entries(cases)) {
    const r = await run(LINE + c);
    assert.deepEqual(under(r), [], `${what}: ${titles(r).join('; ')}`);
  }
});

test('perf: 3000 glyphs under 30 thick 500-segment polylines are checked within 3 s', async () => {
  let body = '';
  for (let l = 0; l < 50; l++) body += text(40, 770 - l * 15, 9, 'abcdefghij'.repeat(6));
  for (let s = 0; s < 30; s++) {
    const y = 773 - s * 25;
    const pts = [];
    for (let k = 0; k <= 500; k++) pts.push(`${f2(40 + k * 1.06)} ${f2(y + [0, 0.4, -0.3, 0.2][k % 4])} ${k ? 'l' : 'm'}`);
    body += `q 10 w 1 J 0 G ${pts.join(' ')} S Q\n`;
  }
  const bytes = onePage(body);
  const t0 = performance.now();
  const r = await audit(bytes, { pdfjs });
  const ms = performance.now() - t0;
  console.log(`perf: ${Math.round(ms)} ms`);
  assert.ok(under(r).length > 0, 'the polylines over text are found');
  assert.ok(ms < 3000, `took ${Math.round(ms)} ms`);
});

// ---- review 2: paint between a line and the text on it, band budgets

test('a dark map label on a light inner line over a dark road casing is not reported', async () => {
  // QGIS / Mapnik: 14 pt black casing, 7 pt light yellow inner line, then
  // a black 8 pt label along the road. The label sits on the light line.
  const road = 'q 14 w 0 G 100 704 m 300 704 l S Q q 7 w 1 1 0.6 RG 100 704 m 300 704 l S Q\n';
  const r = await run(road + 'BT /F1 8 Tf 0 g 110 702 Td (Main Street) Tj ET\n');
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('a black label with a white halo on a black line is not reported', async () => {
  // Render mode 2: filled black, stroked white round each letter.
  const r = await run('q 14 w 0 G 100 704 m 200 704 l S Q BT /F1 10 Tf 2 Tr 0 g 1 G 1.5 w 105 700 Td (J. Smith) Tj ET\n');
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('black text on a white inset of a black box is not reported', async () => {
  const r = await run('0 g 100 690 200 30 re f 1 g 104 694 192 22 re f BT /F1 10 Tf 0 g 110 700 Td (J. Smith) Tj ET\n');
  assert.deepEqual(under(r), [], titles(r).join('; '));
});

test('black text on a black marker is still a leak when the light paint between lies elsewhere', async () => {
  const c = 'q 14 w 0 G 100 704 m 200 704 l S Q q 7 w 1 G 300 600 m 400 600 l S Q BT /F1 10 Tf 0 g 105 700 Td (J. Smith) Tj ET\n';
  const r = await run(c);
  const f = under(r);
  assert.equal(f.length, 1, titles(r).join('; '));
  assert.equal(f[0].title, 'Black text on a black line on page 1');
  assert.equal(f[0].recovered, 'J. Smith');
});

const TOO_MANY = (r) => under(r).filter((f) => f.title === 'Too many stroked lines to check on page 1');

test('a page with tens of thousands of thick strokes finishes quickly, with the warning', async () => {
  // 26000 small thick corners (3 bands each with the mitre disc): past the
  // page's band budget.
  const parts = ['q 4 w 0 G'];
  for (let k = 0; k < 26000; k++) {
    const x = 40 + (k % 500), y = 40 + Math.floor(k / 500) * 6;
    parts.push(`${x} ${y} m ${x + 1} ${y} l ${x + 1} ${y + 1} l S`);
  }
  const bytes = onePage(parts.join('\n') + ' Q\n');
  const t0 = performance.now();
  const r = await audit(bytes, { pdfjs });
  const ms = performance.now() - t0;
  assert.equal(TOO_MANY(r).length, 1, titles(r).join('; '));
  assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
});

// One level line of n segments 0.01 pt long, 4 pt wide: n bands.
const flatLine = (n) => {
  const pts = ['50 100 m'];
  for (let k = 1; k <= n; k++) pts.push(`${(50 + k * 0.01).toFixed(2)} 100 l`);
  return `q 4 w 0 G ${pts.join(' ')} S Q\n`;
};

test('a page that lands exactly on the band budget gives no warning; one band more does', async () => {
  const exact = await run(LINE + flatLine(MAX_PAGE_BANDS));
  assert.deepEqual(TOO_MANY(exact), [], titles(exact).join('; '));
  const over = await run(LINE + flatLine(MAX_PAGE_BANDS + 1));
  assert.equal(TOO_MANY(over).length, 1, titles(over).join('; '));
});

// ---- review 3: clipped paint between, thin paints, halo opacity

const SMITH = 'BT /F1 10 Tf 0 g 110 700 Td (J. Smith) Tj ET\n';
const BOX = '0 g 100 690 200 30 re f\n';
const smithLeak = (r, what) => {
  const f = under(r);
  assert.equal(f.length, 1, `${what}: ${titles(r).join('; ')}`);
  assert.equal(f[0].severity, 'leak', what);
  assert.equal(f[0].recovered, 'J. Smith', what);
};

test('a white page fill clipped to a logo elsewhere does not clear black text on a black box', async () => {
  // Skia / Quartz: a full-page fill through a small clip paints only the clip.
  const clipped = 'q 450 100 50 50 re W n 1 g 0 0 612 792 re f Q\n';
  smithLeak(await run(BOX + clipped + SMITH), 'rect clip');
  // The same through a round clip (an ellipse) away from the text.
  const round = 'q 450 125 m 450 139 461 150 475 150 c 489 150 500 139 500 125 c 500 111 489 100 475 100 c 461 100 450 111 450 125 c W n 1 g 0 0 612 792 re f Q\n';
  smithLeak(await run(BOX + round + SMITH), 'round clip');
  // A clip over the text itself still lets the white paint count.
  const over = 'q 104 694 192 22 re W n 1 g 0 0 612 792 re f Q\n';
  assert.deepEqual(under(await run(BOX + over + SMITH)), []);
});

test('thin light bars between a black box and black text do not clear it', async () => {
  let bars = '1 g';
  for (let y = 690; y < 720; y += 2) bars += ` 100 ${y} 200 1 re`;
  smithLeak(await run(BOX + bars + ' f\n' + SMITH), 'hatching');
});

test('a faint or Multiply white outline on black-on-black text does not make it readable', async () => {
  smithLeak(await run(BOX + 'BT /F1 10 Tf 2 Tr 0 g 1 G 1.5 w /Faint gs 110 700 Td (J. Smith) Tj ET\n'), '5% outline');
  smithLeak(await run(BOX + 'BT /F1 10 Tf 2 Tr 0 g 1 G 1.5 w /Mul gs 110 700 Td (J. Smith) Tj ET\n'), 'Multiply outline');
  // An opaque white outline still does.
  assert.deepEqual(under(await run(BOX + 'BT /F1 10 Tf 2 Tr 0 g 1 G 1.5 w 110 700 Td (J. Smith) Tj ET\n')), []);
});

// ---- boundaries: share of a glyph a single band must hide

test('a marker line hiding just over 80% of the glyph height is a leak, one hiding 75% is not', async () => {
  // The glyph boxes are about 12 pt tall: a 10 pt line through their middle
  // hides about 83% of each, a 9 pt line 75%.
  const thick = await run(LINE + through(10));
  const f = under(thick);
  assert.equal(f.length, 1, titles(thick).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].recovered, NAME);
  assert.deepEqual(under(await run(LINE + through(9))), []);
});

test('a marker line over 60% of the width of the last letter hides it, one over 40% does not', async () => {
  // The k is 6 pt wide: the line stops 2.4 pt or 3.6 pt short of its right edge.
  const end = (short) => LINE + `q 0 G 14 w ${X} 703 m ${f2(XE - short)} 703 l S Q\n`;
  assert.deepEqual(under(await run(end(2.4))).map((f) => f.recovered), [NAME]);
  assert.deepEqual(under(await run(end(3.6))).map((f) => f.recovered), ['Dana Whitloc']);
});

// ---- boundary: how thick a band must be against the font size

test('a vertical line through the narrow l hides it from 0.6 of the font size thick', async () => {
  // The l is under 3 pt wide, so any upright line over it covers its whole
  // width; only one at least 7.2 pt thick (0.6 x 12 pt) hides it.
  const lx = f2(X + textWidth('Dana Whit', 12) + textWidth('l', 12) / 2);
  const rule = (w) => LINE + `q 0 G ${w} w ${lx} 694 m ${lx} 712 l S Q\n`;
  const thick = await run(rule(7.5));
  const f = under(thick);
  assert.equal(f.length, 1, titles(thick).join('; '));
  assert.equal(f[0].severity, 'leak');
  assert.equal(f[0].recovered, 'l');
  assert.deepEqual(under(await run(rule(6.9))), []);
  assert.deepEqual(under(await run(rule(4))), []);
});

test('light bars between a black box and black text clear it from 0.4 of the text height thick', async () => {
  // Two white bars over the lower and upper parts of the 10 pt line (whose
  // glyphs are 10 pt tall) together hide more than half of each letter;
  // they count only when each is at least 4 pt thick.
  const bars = (t) => `1 g 100 ${f2(699.8 - t / 2)} 200 ${t} re 100 ${f2(705.3 - t / 2)} 200 ${t} re f\n`;
  smithLeak(await run(BOX + bars(3.6) + SMITH), '3.6 pt bars');
  assert.deepEqual(under(await run(BOX + bars(4.4) + SMITH)), []);
});

// ---- a stroke painted through a clip

test('a thick line through a clip is as thick as the clip lets through', async () => {
  // A 14 pt upright line over the l, through a clip that keeps a strip of it
  // centred on the l: 8 pt of it hides the l, 5 pt (under 0.6 x 12 pt) does
  // not, and a clip beside the name lets none of it over the text.
  const lx = f2(X + textWidth('Dana Whit', 12) + textWidth('l', 12) / 2);
  const clipped = (x, w) => LINE + `q ${f2(x - w / 2)} 680 ${w} 40 re W n 0 G 14 w ${lx} 694 m ${lx} 712 l S Q\n`;
  const wide = await run(clipped(lx, 8));
  const f = under(wide);
  assert.equal(f.length, 1, titles(wide).join('; '));
  assert.equal(f[0].recovered, 'l');
  assert.deepEqual(under(await run(clipped(lx, 5))), []);
  assert.deepEqual(under(await run(clipped(f2(XE + 20), 8))), []);
});

// ---- boundary: how opaque a line must be to hide the text under it

test('a marker line at 99.5% opacity hides the name, one at 98% does not', async () => {
  const solid = await run(LINE + through(14, '/Solid gs'));
  const f = under(solid);
  assert.equal(f.length, 1, titles(solid).join('; '));
  assert.equal(f[0].title, 'Text under a black line on page 1');
  assert.equal(f[0].recovered, NAME);
  assert.deepEqual(under(await run(LINE + through(14, '/Thin gs'))), []);
});
