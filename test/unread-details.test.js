// Details a file keeps outside its pages that blackbar did not read: those
// of a digital signature, layer names, button captions, the export values
// of check boxes and radio buttons, attachment descriptions, comment
// subjects, the titles of article threads and of structure elements, the
// data of an XFA form, and the metadata of a page or an image.
// Each is read only for a word it repeats from under a box, as a field's
// name or tooltip is, so an ordinary file raises nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { audit } from '../src/audit.js';
import { Pdf, text, textWidth, box, hidden } from '../scripts/make-samples.mjs';

const run = (bytes) => audit(bytes, { pdfjs });
const outside = (r) => r.findings.filter((f) => f.check === 'outside');
const found = (r) => outside(r).map((f) => [f.severity, f.title, f.recovered]);

const NAME = 'Quinn Arbor';
const md5 = (...parts) => createHash('md5').update(Buffer.concat(parts)).digest();
const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const ID = Buffer.alloc(16, 7);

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

// The standard security handler, RC4 with an empty user password.
function sealer() {
  const P = Buffer.alloc(4);
  P.writeInt32LE(-4);
  const O = Buffer.alloc(32, 0x41);
  let key = md5(PAD, O, P, ID);
  for (let i = 0; i < 50; i++) key = md5(key);
  let U = rc4(key, md5(PAD, ID));
  for (let i = 1; i <= 19; i++) U = rc4(key.map((b) => b ^ i), U);
  U = Buffer.concat([U, Buffer.alloc(16)]);
  return {
    dict: `<< /Filter /Standard /V 2 /R 3 /Length 128 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P -4 >>`,
    seal: (num, s) => rc4(md5(key, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0])).subarray(0, 16), Buffer.from(s, 'latin1')).toString('latin1'),
  };
}

// One page reading "Witness statement" with `line` under a black box when
// boxed, or in the open. objs(add, pageNum) adds objects and returns
// { annots, catalog, page }: object numbers for /Annots, and entries of the
// catalog and the page.
// add(dict) or add((str) => dict): str() writes a string, encrypted in a
// sealed file.
function build(objs, { line = NAME, boxed = true, open = '', sealed = false } = {}) {
  const pdf = new Pdf();
  const sec = sealed ? sealer() : null;
  const add = (d) => {
    const num = pdf.next;
    const str = (s) => (sec ? `<${Buffer.from(sec.seal(num, s), 'latin1').toString('hex')}>` : `(${s})`);
    return pdf.add(typeof d === 'function' ? d(str) : d);
  };
  const stream = (dict, data) => {
    const d = sec ? sec.seal(pdf.next, data) : data;
    return pdf.add(`<< ${dict} /Length ${d.length} >>\nstream\n${d}\nendstream`);
  };
  const font = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const content = text(72, 720, 12, 'Witness statement') + text(72, 700, 12, line) + (boxed ? box(70, 696, textWidth(line, 12) + 4, 15) : '') + (open ? text(72, 650, 12, open) : '');
  const c = stream('', content);
  const pagesN = pdf.reserve();
  const pg = pdf.reserve();
  const { annots = [], catalog = '', page = '' } = objs(add, pg, stream);
  pdf.set(pg, `<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R /Annots [${annots.map((n) => `${n} 0 R`).join(' ')}] ${page} >>`);
  pdf.set(pagesN, `<< /Type /Pages /Kids [${pg} 0 R] /Count 1 >>`);
  const cat = pdf.add(`<< /Type /Catalog /Pages ${pagesN} 0 R ${catalog} >>`);
  if (!sec) return pdf.bytes(`/Root ${cat} 0 R`);
  const enc = pdf.add(sec.dict);
  return pdf.bytes(`/Root ${cat} 0 R /Encrypt ${enc} 0 R /ID [<${ID.toString('hex')}> <${ID.toString('hex')}>]`);
}

const form = (add, extra, val = null) => {
  const n = add((s) => `<< /Type /Annot /Subtype /Widget /T ${s('f1')} /Rect [300 600 450 620] /F 4 ${typeof extra === 'function' ? extra(s) : extra}${val ? ` /V ${val} 0 R` : ''} >>`);
  return { annots: [n], catalog: `/AcroForm << /SigFlags 3 /Fields [${n} 0 R] >>` };
};
const signature = (details) => (add) => form(add, '/FT /Sig', add((s) => `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 10] /Contents <3082> ${details(s)} >>`));
const layer = (name) => (add) => {
  const n = add((s) => `<< /Type /OCG /Name ${s(name)} >>`);
  return { catalog: `/OCProperties << /OCGs [${n} 0 R] /D << /Order [${n} 0 R] >> >>` };
};
const button = (mk) => (add) => form(add, (s) => `/FT /Btn /Ff 65536 /MK << ${mk(s)} >>`);
const state = (add) => add('<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length 0 >>\nstream\n\nendstream');
const check = (name) => (add) => {
  const ap = state(add);
  return form(add, `/FT /Btn /AS /Off /AP << /N << /${name} ${ap} 0 R /Off ${ap} 0 R >> >>`);
};
const radioOpt = (label) => (add) => {
  const ap = state(add);
  return form(add, (s) => `/FT /Btn /Ff 32768 /Opt [${s(label)}] /AS /Off /AP << /N << /0 ${ap} 0 R /Off ${ap} 0 R >> >>`);
};
const attached = (desc) => (add, pg, stream) => {
  const f = stream('/Type /EmbeddedFile', 'data');
  const spec = add((s) => `<< /Type /Filespec /F ${s('notes.txt')} /UF ${s('notes.txt')} /Desc ${s(desc)} /EF << /F ${f} 0 R >> >>`);
  const names = add((s) => `<< /EmbeddedFiles << /Names [${s('notes.txt')} ${spec} 0 R] >> >>`);
  return { catalog: `/Names ${names} 0 R` };
};
const subject = (subj, more = '') => (add) => ({ annots: [add((s) => `<< /Type /Annot /Subtype /Text /Subj ${s(subj)} ${more} /Contents ${s('Witness statement')} /Rect [300 500 320 520] >>`)] });
const thread = (title) => (add, pg) => {
  const info = add((s) => `<< /Title ${s(title)} >>`);
  const t = add(`<< /Type /Thread /F ${info + 2} 0 R /I ${info} 0 R >>`);
  add(`<< /Type /Bead /T ${t} 0 R /N ${t + 1} 0 R /V ${t + 1} 0 R /P ${pg} 0 R /R [72 600 272 720] >>`);
  return { catalog: `/Threads [${t} 0 R]` };
};
const tagTitle = (title) => (add, pg) => {
  const root = add(`<< /Type /StructTreeRoot >>`);
  add((s) => `<< /Type /StructElem /S /Sect /P ${root} 0 R /Pg ${pg} 0 R /T ${s(title)} >>`);
  return { catalog: `/StructTreeRoot ${root} 0 R` };
};

const LEAKS = {
  "a signature's reason": [signature((s) => `/Reason ${s(`Approved for ${NAME}`)}`), 'Digital signature detail repeats hidden text on page 1', `Reason: Approved for ${NAME}`],
  "a signature's name": [signature((s) => `/Name ${s(NAME)}`), 'Digital signature detail repeats hidden text on page 1', `Name: ${NAME}`],
  "a signature's location": [signature((s) => `/Location ${s(`Office of ${NAME}`)}`), 'Digital signature detail repeats hidden text on page 1', `Location: Office of ${NAME}`],
  "a signature's contact details": [signature((s) => `/ContactInfo ${s('arbor@example.org')}`), 'Digital signature detail repeats hidden text on page 1', 'Contact: arbor@example.org'],
  'a layer name': [layer(`Notes ${NAME}`), 'Layer name repeats hidden text', `Notes ${NAME}`],
  'a button caption': [button((s) => `/CA ${s(`Call ${NAME}`)}`), 'Button caption repeats hidden text on page 1', `Call ${NAME}`],
  "a button's rollover caption": [button((s) => `/CA ${s('Go')} /RC ${s(NAME)}`), 'Button caption repeats hidden text on page 1', NAME],
  "a button's alternate caption": [button((s) => `/AC ${s(NAME)}`), 'Button caption repeats hidden text on page 1', NAME],
  "a check box's export value": [check('QuinnArbor'), 'Check box or radio button value repeats hidden text on page 1', 'Quinn Arbor'],
  "an export value with an escaped name": [check('Quinn#20Arbor'), 'Check box or radio button value repeats hidden text on page 1', NAME],
  "a radio button's export value in /Opt": [radioOpt(NAME), 'Check box or radio button value repeats hidden text on page 1', NAME],
  "an attachment's description": [attached(`Letter from ${NAME}`), 'Attachment description repeats hidden text', `Letter from ${NAME}`],
  "a comment's subject": [subject(NAME), 'Comment repeats hidden text on page 1', `Subject: ${NAME}`],
  "an article thread's title": [thread(NAME), 'Article thread title repeats hidden text', NAME],
  "a structure element's title": [tagTitle(`Statement of ${NAME}`), 'Tag title repeats hidden text on page 1', `Statement of ${NAME}`],
};
for (const [what, [objs, title, recovered]] of Object.entries(LEAKS)) {
  test(`${what} that names the boxed person is a leak`, async () => {
    assert.deepEqual(found(await run(build(objs))), [['leak', title, recovered]]);
  });
  test(`${what} raises nothing with nothing hidden, or when the name also shows in the open`, async () => {
    assert.deepEqual(found(await run(build(objs, { line: 'Rowan Pell', boxed: false }))), []);
    assert.deepEqual(found(await run(build(objs, { line: 'Rowan Pell' }))), []);
    assert.deepEqual(found(await run(build(objs, { open: `Signed by ${NAME}` }))), []);
  });
}

test('the finding keeps the name out of its title, detail and fix', async () => {
  for (const [objs] of Object.values(LEAKS)) {
    for (const f of outside(await run(build(objs)))) assert.doesNotMatch(f.title + f.detail + f.fix, /quinn|arbor/i);
  }
});

test('words a form uses as labels, and the covered text\'s own labels, raise nothing', async () => {
  const line = 'Name Signature Date Text: Jonah Vexley';
  const objs = [
    signature((s) => `/Reason ${s('Signature')} /Name ${s('Name')} /Location ${s('City')}`),
    layer('Text'), layer('Signature'), button((s) => `/CA ${s('Date')} /RC ${s('Name')}`), check('Name'), radioOpt('Signature'),
    attached('Signature'), subject('Text'), thread('Name'), tagTitle('Signature'),
  ];
  for (const o of objs) assert.deepEqual(found(await run(build(o, { line }))), []);
  // The label of the covered text itself.
  for (const o of [button((s) => `/CA ${s('Beneficiary')}`), layer('Beneficiary')]) assert.deepEqual(found(await run(build(o, { line: 'Beneficiary: Jonah Vexley' }))), []);
  // Label words that are surnames too, in lower case.
  assert.deepEqual(found(await run(build(check('day'), { line: 'Doris Day' }))), []);
  assert.equal(found(await run(build(check('Day'), { line: 'Doris Day' }))).length, 1);
});

test('texts tools write by default, and small words, raise nothing', async () => {
  const line = 'the author of this document had a background note with highlight and rectangle for them';
  const objs = [
    signature((s) => `/Reason ${s('I am the author of this document')}`), layer('Background'), subject('Highlight'), subject('Rectangle'), subject('Sticky Note'),
    signature((s) => `/Reason ${s('Approved for the board with thanks')}`), tagTitle('Notice for them and this'),
  ];
  for (const o of objs) assert.deepEqual(found(await run(build(o, { line }))), []);
  // The same words in a text of someone's own still count.
  assert.equal(found(await run(build(subject('Highlight about Arbor'), { line: 'Quinn Arbor' }))).length, 1);
});

test('the names and values tools give by default raise nothing; one with a name in it still does', async () => {
  const usage = (add) => {
    const s = add('<< /Type /Sig /Filter /Adobe.PPKLite /ByteRange [0 10 20 10] /Name (ARE Acrobat Product v8.0 P23 0002337) /Reference [<< /Type /SigRef /TransformMethod /UR3 >>] >>');
    return { catalog: `/Perms << /UR3 ${s} 0 R >>` };
  };
  const reason = (r) => signature((s) => `/Reason ${s(r)}`);
  for (const [o, line] of [
    [usage, 'The product failed the Acrobat test'],
    [reason('I am approving this document with my legally binding signature'), 'a binding promise'],
    [reason('Certified by Adobe Acrobat Sign'), 'a certified letter'],
    [subject('Typewritten Text'), 'a typewritten letter'], [subject('Area Measurement'), 'the area'], [subject('Length Measurement'), 'the length of the knife'], [subject('Image'), 'an image'],
    [layer('Images'), 'images of the scene'], [layer('Page 12'), 'see page 12'], [layer('Dimensions'), 'dimensions 40 x 60'], [layer('Printer Marks'), 'marks on the arm'], [layer('Header'), 'header'],
    [button((s) => `/CA ${s('Print Form')}`), 'in print'], [button((s) => `/CA ${s('Submit')}`), 'they submit it'],
    [check('Nein'), 'Nein, danke'], [check('Checked'), 'I checked it'], [check('True'), 'a true story'],
    [thread('Untitled'), 'untitled'], [tagTitle('Heading 1'), 'the heading'], [tagTitle('Table 3'), 'the table'],
    [attached('Attachment'), 'see attachment'], [attached('ZUGFeRD Rechnung'), 'Rechnung 4711'],
  ]) assert.deepEqual(found(await run(build(o, { line }))), [], line);
  for (const o of [layer(`Page ${NAME}`), button((s) => `/CA ${s(`Print ${NAME}`)}`), tagTitle(`Table ${NAME}`), attached(`Attachment ${NAME}`), subject(`Image ${NAME}`), reason(`Certified by ${NAME}`)]) assert.equal(found(await run(build(o))).length, 1);
});

test('a layer named after its own switched-off text raises nothing; one that names a boxed person does', async () => {
  assert.equal(found(await run(build(layer(`Draft ${NAME}`)))).length, 1);
  assert.deepEqual(found(await run(hidden())), []);
});

test('a button that shows its caption in the open gives nothing away', async () => {
  const objs = (add) => {
    const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    const draw = `BT /F1 12 Tf 2 5 Td (${NAME}) Tj ET`;
    const ap = add(`<< /Type /XObject /Subtype /Form /BBox [0 0 150 20] /Resources << /Font << /F1 ${font} 0 R >> >> /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    return form(add, `/FT /Btn /Ff 65536 /MK << /CA (${NAME}) >> /AP << /N ${ap} 0 R >>`);
  };
  assert.deepEqual(found(await run(build(objs))), []);
});

test('a signature written into its field, and one no field names, are read', async () => {
  const inline = (add) => form(add, `/FT /Sig /V << /Type /Sig /Filter /Adobe.PPKLite /Reason (${NAME}) >>`);
  const loose = (add) => (add(`<< /Type /Sig /Filter /Adobe.PPKLite /Reason (${NAME}) >>`), {});
  assert.equal(found(await run(build(inline)))[0]?.[1], 'Digital signature detail repeats hidden text on page 1');
  assert.equal(found(await run(build(loose)))[0]?.[1], 'Digital signature detail repeats hidden text');
});

test('thousands of field tooltips do not crowd out a signature', async () => {
  const objs = (add) => {
    const sig = signature((s) => `/Reason ${s(NAME)}`)(add);
    const more = [];
    for (let i = 0; i < 5200; i++) more.push(add(`<< /FT /Tx /TU (Entry number ${1000 + i}) /T (n${i}) >>`));
    return { annots: sig.annots, catalog: `/AcroForm << /Fields [${[...sig.annots, ...more].map((n) => `${n} 0 R`).join(' ')}] >>` };
  };
  assert.ok(found(await run(build(objs))).some(([, t]) => /^Digital signature detail/.test(t)));
});

test('in an encrypted file, layer names, attachment descriptions, export values and signatures are read', async () => {
  const sealed = true;
  const signed = (add) => signature((s) => `/Reason ${s(NAME)}`)(add);
  for (const [o, title] of [
    [layer(NAME), 'Layer name repeats hidden text'],
    [attached(NAME), 'Attachment description repeats hidden text'],
    [check('QuinnArbor'), 'Check box or radio button value repeats hidden text on page 1'],
    [signed, 'Digital signature detail repeats hidden text'],
  ]) {
    assert.deepEqual(found(await run(build(o, { sealed }))).map((f) => f[1]), [title]);
    assert.deepEqual(found(await run(build(o, { sealed, line: 'Rowan Pell' }))), []);
  }
});

// The data of an XFA form (/XFA in the /AcroForm): one stream, or an array
// of part names and streams.
const xfa = (data, { split = true, dict = '' } = {}) => (add, pg, stream) => {
  const parts = ['<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">', '<template><field name="Whitlock"><text>Whitlock template</text></field></template>', data, '</xdp:xdp>'];
  if (!split) return { catalog: `/AcroForm << /Fields [] /XFA ${stream(dict, parts.join(''))} 0 R >>` };
  const nums = parts.map((d) => stream(dict, d));
  const str = (s) => `(${s})`;
  const names = ['preamble', 'template', 'datasets', 'postamble'].map((n, i) => `${str(n)} ${nums[i]} 0 R`);
  return { catalog: `/AcroForm << /Fields [] /XFA [${names.join(' ')}] >>` };
};
const datasets = (inner) => `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><form1>${inner}</form1></xfa:data></xfa:datasets>`;
const XFA_TITLE = 'XFA form data repeats hidden text';

test('XFA form data that names the boxed person is a leak, as an array and as one stream', async () => {
  const data = datasets('<first>Quinn</first><last>Arbor</last><when>2024</when>');
  for (const split of [true, false]) assert.deepEqual(found(await run(build(xfa(data, { split })))), [['leak', XFA_TITLE, 'Quinn Arbor 2024']], `split: ${split}`);
});

test('XFA data is read with its references, CDATA and rich text', async () => {
  const cases = {
    '<n>M&#252;ller &amp; Sons</n>': 'M\xfcller',
    '<n>M\xc3\xbcller</n>': 'M\xfcller',
    '<n><![CDATA[Quinn <Arbor>]]></n>': 'Quinn Arbor',
    '<n><body xmlns="http://www.w3.org/1999/xhtml"><p><b>Q</b>uinn <span>Arb</span>or</p></body></n>': 'Quinn Arbor',
  };
  for (const [xml, line] of Object.entries(cases)) assert.deepEqual(found(await run(build(xfa(datasets(xml)), { line }))).map((f) => f[1]), [XFA_TITLE], xml);
});

test('XFA data raises nothing without a hidden word, for label words, and for its template', async () => {
  const data = datasets('<Arbor kind="Arbor">Rowan Pell</Arbor><n>Signature</n><d>Name</d><t>for the</t>');
  assert.deepEqual(found(await run(build(xfa(data)))), []);
  assert.deepEqual(found(await run(build(xfa(data), { line: 'Whitlock' }))), []);
  assert.deepEqual(found(await run(build(xfa(data), { line: 'Signature Name for the: Vexley' }))), []);
  assert.deepEqual(found(await run(build(xfa(datasets(`<n>${NAME}</n>`)), { open: NAME }))), []);
  assert.deepEqual(found(await run(build(xfa(datasets(`<n>${NAME}</n>`)), { boxed: false }))), []);
});

test('the true and false of an XFA form raise nothing', async () => {
  assert.deepEqual(found(await run(build(xfa(datasets('<a>true</a><b>false</b>')), { line: 'a true story and a false one' }))), []);
});

test('XFA data of an encrypted file is read', async () => {
  for (const split of [true, false]) {
    const o = (add, pg, stream) => {
      const { catalog } = xfa(datasets(`<n>${NAME}</n>`), { split })(add, pg, stream);
      return { catalog: `/AcroForm ${add(catalog.replace('/AcroForm ', ''))} 0 R` };
    };
    assert.deepEqual(found(await run(build(o, { sealed: true }))).map((f) => f[1]), [XFA_TITLE], `split: ${split}`);
  }
});

test('broken and very long XFA data ends quickly', async () => {
  const t = performance.now();
  for (const junk of ['<![CDATA['.repeat(200000), '<'.repeat(2000000), '<xfa:datasets>'.repeat(150000), '&#'.repeat(1000000), '<a>'.repeat(500000)]) {
    await run(build(xfa(datasets(junk), { split: false })));
    await run(build(xfa(junk)));
  }
  assert.ok(performance.now() - t < 20000, `took ${Math.round(performance.now() - t)} ms`);
});

// XMP metadata attached to a page, an image or the document.
const xmp = (inner, attrs = '') =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdfx="http://ns.adobe.com/pdfx/1.3/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"${attrs}>${inner}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
const title = (s) => `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${s}</rdf:li></rdf:Alt></dc:title>`;
const META = '/Type /Metadata /Subtype /XML';
const imageMeta = (data) => (add, pg, stream) => {
  stream(`/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Metadata ${stream(META, data)} 0 R`, 'x');
  return {};
};
const pageMeta = (data) => (add, pg, stream) => ({ page: `/Metadata ${stream(META, data)} 0 R` });
const PAGE_TITLE = 'Metadata of a page or image repeats hidden text';

test('metadata of a page or an image that names the boxed person is a leak', async () => {
  assert.deepEqual(found(await run(build(pageMeta(xmp(title(NAME)))))), [['leak', `${PAGE_TITLE} on page 1`, `Page XMP title: ${NAME}`]]);
  assert.deepEqual(found(await run(build(imageMeta(xmp(title(`Portrait of ${NAME}`)))))), [['leak', PAGE_TITLE, `Image XMP title: Portrait of ${NAME}`]]);
  for (const data of [xmp('', ` dc:creator="${NAME}"`), xmp(`<pdfx:Client>${NAME}</pdfx:Client>`), xmp(`<dc:subject><rdf:Bag><rdf:li>Quinn</rdf:li><rdf:li>Arbor</rdf:li></rdf:Bag></dc:subject>`)]) {
    assert.deepEqual(found(await run(build(imageMeta(data)))).map((f) => f[1]), [PAGE_TITLE]);
  }
});

test('metadata of a page or an image raises nothing otherwise', async () => {
  for (const o of [pageMeta, imageMeta]) {
    assert.deepEqual(found(await run(build(o(xmp(title(NAME))), { line: 'Rowan Pell' }))), []);
    assert.deepEqual(found(await run(build(o(xmp(title(NAME))), { boxed: false }))), []);
    assert.deepEqual(found(await run(build(o(xmp(title(NAME))), { open: NAME }))), []);
    // The tool that made it, a tool's own property, and label words.
    const tool = xmp(`<xmp:CreatorTool>Arbor Studio</xmp:CreatorTool><pdfx:ArborVersion>Arbor</pdfx:ArborVersion>${title('Signature')}`);
    assert.deepEqual(found(await run(build(o(tool), { line: 'Quinn Arbor Signature' }))), []);
  }
});

test('the titles drawing programs give a new picture raise nothing', async () => {
  for (const [t, line] of [['Print', 'in print'], ['Web', 'on the web'], ['Basic RGB', 'a basic need']]) assert.deepEqual(found(await run(build(imageMeta(xmp(title(t))), { line }))), []);
  assert.equal(found(await run(build(imageMeta(xmp(title(`Print ${NAME}`)))))).length, 1);
});

test("the document's own metadata is reported once, as a document property", async () => {
  const objs = (add, pg, stream) => {
    const m = stream(META, xmp(title(NAME)));
    return { catalog: `/Metadata ${m} 0 R`, page: `/Metadata ${m} 0 R` };
  };
  assert.deepEqual(found(await run(build(objs))).map((f) => f[1]), ['Document property repeats hidden text']);
});

test('metadata of a page or an image in an encrypted file is read', async () => {
  for (const o of [pageMeta, imageMeta]) {
    const f = found(await run(build(o(xmp(title(NAME))), { sealed: true })));
    assert.equal(f.length, 1);
    assert.ok(f[0][1].startsWith(PAGE_TITLE));
  }
});

test('broken metadata ends quickly', async () => {
  const t = performance.now();
  for (const junk of ['<dc:title>'.repeat(100000), '<rdf:Description '.repeat(60000), '<'.repeat(1000000)]) await run(build(imageMeta(junk)));
  assert.ok(performance.now() - t < 10000, `took ${Math.round(performance.now() - t)} ms`);
});

test('hundreds of images with very long metadata end quickly, and the first are read', async () => {
  const objs = (add, pg, stream) => {
    imageMeta(xmp(title(NAME)))(add, pg, stream);
    const long = deflateSync(Buffer.from(xmp(title('x '.repeat(500000))))).toString('latin1');
    for (let i = 0; i < 400; i++) stream(`/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Metadata ${stream(`${META} /Filter /FlateDecode`, long)} 0 R`, 'x');
    stream('', randomBytes(5e6).toString('latin1')); // keeps the file under the limit on what it may unpack to
    return {};
  };
  const t = performance.now();
  assert.deepEqual(found(await run(build(objs))).map((f) => f[1]), [PAGE_TITLE]);
  assert.ok(performance.now() - t < 20000, `took ${Math.round(performance.now() - t)} ms`);
});

test('image metadata with elements nested in each other ends quickly', async () => {
  // The words were read again for each of the 200 elements around them: half a minute for a file of 3 KB.
  const nested = `${Array.from({ length: 200 }, (_, i) => `<dc:title>w${i} `).join('')}${'x '.repeat(450000)}</dc:title>`;
  const deflated = (add, pg, stream) => ({ page: `/Metadata ${stream(`${META} /Filter /FlateDecode`, deflateSync(Buffer.from(nested)).toString('latin1'))} 0 R` });
  const t = performance.now();
  await run(build(deflated));
  assert.ok(performance.now() - t < 10000, `took ${Math.round(performance.now() - t)} ms`);
});

test('image metadata is still read beside nested and repeated elements, attributes and a personal creator tool', async () => {
  const read = async (inner, attrs) => found(await run(build(imageMeta(xmp(inner, attrs))))).map((f) => f[2]);
  assert.deepEqual(await read(`<dc:title>Plan <dc:creator>${NAME}</dc:creator></dc:title>`), [`Image XMP title: Plan ${NAME}`, `Image XMP creator: ${NAME}`]);
  assert.deepEqual(await read(title('Plan').repeat(50) + title(NAME)), [`Image XMP title: ${NAME}`]);
  assert.deepEqual(await read('', ` pdf:Keywords="${NAME}"`), [`Image XMP keywords: ${NAME}`]);
  assert.deepEqual(await read('<xmp:CreatorTool>Quinn quinn@arbor.example</xmp:CreatorTool>'), ['Image XMP creator tool: Quinn quinn@arbor.example']);
});

test('the service worker cache is renewed for these details', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v = Number(sw.match(/const CACHE_VERSION = 'v(\d+)';/)[1]);
  assert.ok(v >= 255, 'cache version bumped for the details');
});
