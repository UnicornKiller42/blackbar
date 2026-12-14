// Rotated and offset pages: finding rects (page user space) must land on the
// box in the rendered page, using the viewer's own transform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { toViewportRect } from '../src/viewer.js';
import { Pdf, text, box, textWidth } from '../scripts/make-samples.mjs';

// One page; pageKeys holds the box and /Rotate entries.
function onePage(content, pageKeys) {
  const pdf = new Pdf();
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const c = pdf.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const pg = pdf.add(`<< /Type /Page /Parent 4 0 R ${pageKeys} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`);
  pdf.add(`<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add('<< /Type /Catalog /Pages 4 0 R >>');
  return pdf.bytes(`/Root ${cat} 0 R`);
}

// Independent reference: where user-space point (x, y) is shown, in CSS px
// from the top-left, for view box [x0 y0 x1 y1] turned clockwise by rotate.
function expectedPoint([x0, y0, x1, y1], rotate, scale, x, y) {
  const u = x - x0, v = y1 - y; // unrotated, origin top-left
  const w = x1 - x0, h = y1 - y0;
  const [px, py] = { 0: [u, v], 90: [h - v, u], 180: [w - u, h - v], 270: [v, w - u] }[rotate];
  return [px * scale, py * scale];
}

function expectedRect(view, rotate, scale, [a, b, c, d]) {
  const p = expectedPoint(view, rotate, scale, a, b);
  const q = expectedPoint(view, rotate, scale, c, d);
  return { left: Math.min(p[0], q[0]), top: Math.min(p[1], q[1]), width: Math.abs(q[0] - p[0]), height: Math.abs(q[1] - p[1]) };
}

const close = (a, b, msg) => {
  for (const k of ['left', 'top', 'width', 'height']) assert.ok(Math.abs(a[k] - b[k]) < 0.6, `${msg} ${k}: ${a[k]} vs ${b[k]}`);
};

// Text and a black box over part of it, placed relative to (ox, oy).
function coveredLine(ox, oy) {
  const x = ox + 72 + textWidth('Filed by ', 12) - 1;
  const y = oy + 297;
  const w = textWidth('Quinn Arbor', 12) + 2;
  return { content: text(ox + 72, oy + 300, 12, 'Filed by Quinn Arbor today.') + box(x, y, w, 13), rect: [x, y, x + w, y + 13] };
}

const cases = [
  { name: 'Rotate 0', rotate: 0, ox: 0, oy: 0, keys: '/MediaBox [0 0 612 792]' },
  { name: 'Rotate 90', rotate: 90, ox: 0, oy: 0, keys: '/MediaBox [0 0 612 792] /Rotate 90' },
  { name: 'Rotate 180', rotate: 180, ox: 0, oy: 0, keys: '/MediaBox [0 0 612 792] /Rotate 180' },
  { name: 'Rotate 270', rotate: 270, ox: 0, oy: 0, keys: '/MediaBox [0 0 612 792] /Rotate 270' },
  { name: 'Rotate -90 (same as 270)', rotate: 270, ox: 0, oy: 0, keys: '/MediaBox [0 0 612 792] /Rotate -90' },
  { name: 'offset MediaBox', rotate: 0, ox: 100, oy: 200, keys: '/MediaBox [100 200 712 992]' },
  { name: 'negative MediaBox', rotate: 0, ox: -306, oy: -396, keys: '/MediaBox [-306 -396 306 396]' },
  { name: 'offset CropBox', rotate: 0, ox: 0, oy: 0, view: [50, 150, 562, 700], keys: '/MediaBox [0 0 612 792] /CropBox [50 150 562 700]' },
  { name: 'offset MediaBox, Rotate 90', rotate: 90, ox: 100, oy: 200, keys: '/MediaBox [100 200 712 992] /Rotate 90' },
  { name: 'offset CropBox, Rotate 180', rotate: 180, ox: 0, oy: 0, view: [50, 150, 562, 700], keys: '/MediaBox [0 0 612 792] /CropBox [50 150 562 700] /Rotate 180' },
  { name: 'offset CropBox, Rotate 270', rotate: 270, ox: 100, oy: 200, view: [150, 350, 662, 900], keys: '/MediaBox [100 200 712 992] /CropBox [150 350 662 900] /Rotate 270' },
];

for (const c of cases) {
  test(`${c.name}: finding rect lands on the box in the viewport`, async () => {
    const line = coveredLine(c.ox, c.oy);
    const bytes = onePage(line.content, c.keys);
    const r = await audit(bytes, { pdfjs });
    const f = r.findings.filter((x) => x.check === 'under-box');
    assert.equal(f.length, 1, 'one text-under-box finding');
    assert.equal(f[0].recovered, 'Quinn Arbor');
    // The rect stays in user space, whatever the page boxes or rotation.
    f[0].rect.forEach((v, i) => assert.ok(Math.abs(v - line.rect[i]) < 0.05, `rect[${i}] ${v} vs ${line.rect[i]}`));

    const view = c.view || [c.ox, c.oy, c.ox + 612, c.oy + 792];
    const task = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false });
    const doc = await task.promise;
    try {
      const page = await doc.getPage(1);
      for (const scale of [1, 1.5]) {
        const vp = page.getViewport({ scale });
        const got = toViewportRect(vp, f[0].rect);
        close(got, expectedRect(view, c.rotate, scale, f[0].rect), `scale ${scale}`);
        // Inside the shown page.
        assert.ok(got.left >= 0 && got.top >= 0 && got.left + got.width <= vp.width + 0.5 && got.top + got.height <= vp.height + 0.5);
      }
    } finally {
      await task.destroy();
    }
  });
}

test('toViewportRect without convertToViewportRectangle gives the same box', async () => {
  const line = coveredLine(0, 0);
  const bytes = onePage(line.content, '/MediaBox [0 0 612 792] /CropBox [50 150 562 700] /Rotate 90');
  const task = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false });
  const doc = await task.promise;
  try {
    const vp = (await doc.getPage(1)).getViewport({ scale: 1.25 });
    const pointOnly = { convertToViewportPoint: (x, y) => vp.convertToViewportPoint(x, y) };
    close(toViewportRect(pointOnly, line.rect), toViewportRect(vp, line.rect), 'point-only');
    close(toViewportRect(vp, line.rect), expectedRect([50, 150, 562, 700], 90, 1.25, line.rect), 'reference');
  } finally {
    await task.destroy();
  }
});
