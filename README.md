# blackbar

**Check a redacted PDF for leaks before you publish it.** Drop the file in, and blackbar lists every way the blacked-out text can still get out: text left under the black boxes, redactions that were marked but never applied, earlier versions saved inside the file, hidden text, words left in bookmarks, comments and form fields, metadata and attachments. Everything runs in your browser. The file is never uploaded.

**Try it:** https://unicornkiller42.github.io/blackbar/ · **Read:** [How redactions leak](https://unicornkiller42.github.io/blackbar/how-it-works.html)

![blackbar checking a sample case file: 5 leaks on 3 pages, with each leak outlined on the page](docs/screenshot.jpg)

## How to use

### In the browser

1. Open https://unicornkiller42.github.io/blackbar/. Nothing to install, and the file never leaves your computer.
2. Drop your redacted PDF on the page, or click the drop area to choose a file. To see what a result looks like first, press **Try a sample** or one of the sample buttons under the drop area.
3. Read the verdict at the top, for example "2 leaks on 1 page". The sentence under it says what the result means and what to do next.
4. Open a check in the list and click one of its findings. blackbar outlines it on the page, so you can see exactly where the problem is.
5. To see what leaked, turn on **Show recovered text**, or press **Show it** next to a single finding. The text appears under a label such as "Text found under the box:".
6. Fix the source document (the finding's **How to fix** note says how), save it as a new PDF, and drop that new file in to check it again.

### On the command line

With Node 22 or later, run:

```bash
npx github:UnicornKiller42/blackbar file.pdf
```

You can pass a folder instead of a file. The exit code is 0 when nothing at or above `--fail-on` (default `leak`) was found, 1 when something was, and 2 when a file couldn't be read, no PDF was found or the command line was wrong. All options and output formats are in [Command line](#command-line).

### In GitHub Actions

Add the `UnicornKiller42/blackbar@v0.2.0` step to a workflow to check PDFs on every push or pull request. The setup is in [GitHub Action](#github-action). `@main` follows the latest code and may change, so pin a release tag such as `@v0.2.0`.

### Reading the result

| Result | What it means | What to do |
| --- | --- | --- |
| Leak ("N leaks on N pages") | Text you meant to hide can still be copied out of the file. | Don't publish this file. Open each finding, fix the source document, save a new PDF and check it again. |
| Warning ("No leaks, N warnings to review") | No leak was found, but some spots need a person to judge them, such as metadata, attachments or box widths. | Open each warning, decide whether it matters for this document, and fix it if it does. |
| Clean ("No leaks found by these checks") | None of the checks found leftover text. | Publish this exact file. The checks can't judge what the visible words give away, so read [What it can't catch](#what-it-cant-catch). |

## Why

A black rectangle drawn over text hides it from the eye, not from the file. The words stay in the PDF, and anyone can select them and copy them out. This keeps happening to courts, governments, law firms and newsrooms, because most PDF tools make it easy to draw a box and hard to see that nothing was removed. blackbar is the check you run in the last two minutes before a document goes out.

For the steps to redact properly in Acrobat, Preview, LibreOffice and Word, see [Redacting properly in common tools](https://unicornkiller42.github.io/blackbar/how-it-works.html#tools).

What changed between versions is listed in [CHANGELOG.md](CHANGELOG.md).

## What it checks

| Check | What it looks for | Result if found |
| --- | --- | --- |
| Text under boxes | Text still in the page under a filled rectangle, rounded box, ellipse or other filled shape, a thick stroked line, or a pasted image, drawn after it | Leak, or warning when coverage can't be proven |
| Unapplied redactions | Redaction marks never applied, and dark annotations sitting over live text, including thick black annotation borders and lines | Leak, or warning for a mark with no text under it |
| Earlier versions | Older copies of the file kept by incremental saves, with words or comments the final version removed, images from before black bars were painted into them, old page content left in the file that no page draws, and page thumbnails drawn before the boxes went on | Leak, or warning for a thumbnail or image that can't be compared |
| Hidden text | White, invisible, faint, tiny, squeezed, off-page or clipped-out text, text drawn with empty glyphs, text in switched-off layers, and form field values drawn in white | Leak, or warning for OCR text on a scan |
| Text outside the page | Bookmarks, comments, form field values, tag text (alternate, actual and expansion text), link addresses and descriptions, page labels and named destinations with words no page shows, form field names and tooltips and the JavaScript of the document, its pages, fields and links | Leak when they repeat a word hidden under a box or as hidden text, otherwise warning (named destinations, redaction mark notes, document properties, field names, tooltips and scripts: leak only) |
| Metadata | Author, title, subject, keywords, custom document properties and XMP fields | Warning, or a leak under Text outside the page when they repeat a hidden word |
| Attachments | Files embedded in the PDF or pinned to a page, also ones the attachment list leaves out | Warning |
| Box widths | How many characters each proper redaction box fits | Warning |

In more detail:

- **Text under boxes.** A character counts as covered when more than half of it lies inside a box drawn after it. Boxes are filled rectangles in any colour, including ones placed through form XObjects or rotated pages. A box drawn through a clipping path, a form XObject's bounding box included, counts only for the part the clip lets show. Text in vertical writing (Chinese or Japanese set in columns) is placed down its column. A box in the colour of the page around it (white paper, or the solid fill behind it) is reported as white-out, "Text under a white box"; light boxes over a form field, boxes with a blend mode such as a Multiply highlight, and boxes whose words are printed again on top in a colour that shows are not counted. Filled shapes that are not rectangles (rounded boxes, ellipses, tilted boxes, polygons) count too, as "Text under a black shape": each character is tested at a 5 x 5 grid of points against the shape's true outline, with curves flattened and the fill rule (nonzero or even-odd) applied, so text beside a rounded corner, in the hole of a ring, or next to a bullet circle or logo letters drawn as outlines is not covered. Shapes with a contrasting mark drawn on them (badges, logo tiles), shapes on icon-sized pages and shapes filled through a curved clip are skipped. A box filled with a dark gradient instead of a flat colour counts too, "Text under a dark gradient box": a gradient fill (a shading pattern) or a gradient painted through a box-shaped clip (`sh`), when it is an axial gradient extended at both ends, so it paints the whole box, fully opaque, and every colour in it is dark. Light and mid-tone gradients (banners, buttons) and radial or unextended gradients are left out. A box filled with a dark tiling pattern counts the same way, "Text under a dark pattern box", when each tile fills its whole cell with flat colour, the tiles leave no gaps, and every colour in the tile is dark; hatching, dots and patterns with a light colour in them are left out. It also catches dark boxes that are not fully opaque, black text on a black box, and text in the same colour as the box it sits on (white on white is reported here once, as a cover-up, not again as hidden text). Text in the cover's own colour counts only when nothing lighter is painted between the cover and the text, so a map label on a road with a light inner line, black text on a white inset in a black box, or letters with a white halo are not reported. A thick stroked line is a cover too, "Text under a black line" (or a filled or white line): straight, slanted, curved or freehand, it is followed piece by piece with its caps, joins and miter limit, and a character counts when the line's bands hide at least 80% of a 5 x 5 grid of points over it and the band is at least 0.6 of the font size thick, so underlines, rules, strikethroughs and thin arrows are not reported. Thin dark lines laid edge to edge, such as 16 black lines 1 pt wide stacked one under the other, are joined into one block and count the same way, "Text under a black block of lines": the lines must be the same colour, fully opaque, run side by side and touch or overlap (a gap of at most 0.1 pt), so table rules, double underlines and hatching with gaps between its lines stay apart. At most 50,000 line pieces per page and 400,000 per file are checked; a page past that gets a "Too many stroked lines to check" warning. At most 20,000 thin line pieces per page are joined into blocks; annotation borders are checked within 5,000 pieces per page. An image pasted over text counts as a box: an opaque one is a leak, and it is called a black box when all its pixels are dark. An image that is partly transparent or soft-masked, or whose pixels could not be read, gives a warning instead. A stencil mask (an image mask, which paints the fill colour through its pixels) counts as a filled box of that colour when every one of its pixels paints and it is placed upright, so a black bar written as an image mask is "Text under a black box"; a mask with any gap in it, such as a logo or lettering, is not a cover. A scanned page (an image covering at least three quarters of the page, mostly not dark) is never itself a box: blackbar finds the solid black bars painted into its pixels (connected dark regions at least 5 x 12 pt that fill 85% of their outline, tilted up to 3° for scanner skew; a dark banner with white lettering inside is not a bar) and flat grey bars (one even tone at least 0.2 darker than the page's paper, at least 8 x 24 pt, with paper around it and no letters inside, so photos, halftone and shaded table headers with text are skipped), and checks the OCR text under each bar. Real words under a bar (three or more letters with a vowel, or four or more digits) are a leak, since the page was recognised before the bar went on; stray OCR characters like `..1=1=` give one warning, "nothing readable under N black bars" (or grey bars). Two or more real OCR words over a patch of the scan with no ink at all, within the word or a margin of 30% of its height, are a leak too, "Words in the text layer over a blank area of the scan": the image was edited (white-out, an eraser tool) after text recognition ran. This is skipped when over a quarter of the page's OCR words look blank, since then the text layer does not line up with the image. A scan with no bars found gives the old warning if text sits under it. So does a dark box drawn under a soft mask. Content that only defines a soft mask is never painted, so it is not counted as a box or as text. A filled-in form field (text or choice), sticky note or text-box comment that sits under a black box or an unapplied redaction mark is a leak too, even when the field is hidden; its value or comment text is shown as recovered. Light boxes are skipped here, since forms often draw them as field backgrounds.
- **Unapplied redactions.** Every Redact annotation is reported: a leak if there is text under it, a warning if not. Square, circle, polygon, ink, highlight, free-text and stamp annotations are reported as leaks when they are dark and sit over text. A watermark annotation counts when its own appearance paints a dark fill over most of its box, "Black watermark annotation over text"; a grey "DRAFT" or lettering of any colour does not. A filled circle or polygon counts only the characters inside its shape, a frame with a light opaque fill counts as a white or filled annotation, and a frame with no fill counts only the characters at least 80% under a thick border in any opaque dark or mid tone, measured from the lines its appearance draws. Line and polyline annotations count the same way as a border: only the characters at least 80% under the line's band, which stops square at the line's two ends, so a thick black line drawn through a name is a leak, "Black line annotation over text", while a thin strikethrough or an arrow pointing at a word is not. A form field (a button or text box) whose own appearance paints a dark fill over most of its box is a cover too, "Black form field over text"; a field's colour settings alone never count. A square, circle, polygon or line made see-through by its own opacity (a 30% yellow box) is not a cover. Annotations flagged hidden are ignored, and so are shapes, stamps and form fields in a layer that is switched off (`/OC`), which viewers do not draw; a redaction mark there is still reported. A stamp or text box with no stored appearance draws nothing to tell its layer by, so its `/OC` is read from the raw file and tested against the layer settings.
- **Earlier versions.** The file is cut at each end-of-file marker and the twelve most recent earlier versions are compared, page by page, with the final text. Comments and form field values are compared too: words a later save removed from a comment are a leak, "Earlier version of page N still has a removed comment". Popup notes, which repeat their parent's text, are skipped. A save that only added annotations (a comment, a stamp, a signature) is recognised from the cross-reference data and skipped without being re-read. This works for classic xref tables, xref streams, object streams and hybrid files; anything it can't prove is re-read in full. Old page content that no page draws any more is checked too. A tool that rewrites a page without the redacted words (pdf-lib and other writers that keep unused objects) can leave the old content stream in the file, where no viewer shows it but any PDF tool or text editor reads it. blackbar follows the file's objects from every trailer and cross-reference stream, through every saved copy of each object, and reads each stream nothing reaches that looks like page content (text operators, no image, font or other stream type; raw, or behind Flate, LZW, RunLength, ASCII85 or ASCIIHex in any order). Its words are compared with the words the pages show now and with the raw text of the content they draw; words in neither are a leak, "Unused page content still has removed text". Content an earlier version still draws is left to the comparison of versions, a leftover whose words all still show raises nothing, and text in a font with its own byte encoding (two-byte glyph numbers) is skipped. Encrypted files are not read for this. At most 200 unused streams are read per file and 20 are listed. Page thumbnails are checked here too. A page can carry a small picture of itself (`/Thumb`), drawn by the tool that saved the file, and one drawn before the redaction still shows what the boxes cover. On each page with text (a scan's OCR layer counts) and solid dark boxes in its content (filled boxes, dark pasted images, black bars in a scan), the thumbnail is read from the raw bytes, including object streams, and compared with the page at the thumbnail's own size, with the page's rotation applied. Where the page shows a solid box but the thumbnail shows lighter pixels with marks in them, that is a leak, "Page thumbnail shows the page before redaction". A thumbnail that is dark there too is fine, and anything drawn on top of a box in another colour (a white label) is left out of the comparison. A thumbnail that can't be compared (plain paper where a box now is, boxes too small at its size, a shape that does not match the page, or a format blackbar does not decode) gives a warning, "Page thumbnail stored in the file". Raw, Flate, LZW, RunLength and JPEG thumbnails are read, also behind ASCII85 or ASCIIHex and with a PNG predictor after Flate or LZW, in grey, RGB, CMYK, ICC-based and indexed colours with 1 to 16 bits per component; JPEG is decoded by pdf.js. At most 40 thumbnails are compared per file, each at most 1200 pixels on its longest side and 8 MB stored; the rest give one warning. Thumbnails on pages without boxes, or with dark shapes but no text (artwork, icons), are not reported. Images are compared too, for a scan redacted by painting black bars into its image and then saved incrementally: the earlier version keeps the image from before the bars, and with no text layer there are no words to compare. For each earlier version, the image streams written after it are hashed and looked up among the images it already had, so a save that rewrote an image with the same bytes costs nothing. Pages that draw a changed image are compared with the same page of the earlier version: images are paired by placement (boxes that share at least 80%), black and grey bars are found in the current image with the scan bar detector, and both images are compared at 512 pixels on their longest side. Where the current image has a bar and the earlier one shows lighter pixels with marks in them, that is a leak, "Earlier version of page N has the image before the black bars". A changed image with no such bar raises nothing, since images are recompressed or edited for many other reasons. An image that can't be decoded in one of the two versions is a warning when the current page has bars. At most 40 image pairs are compared per file, within 250 million decoded pixels and 20 seconds; the rest give one warning.
- **Hidden text.** Text drawn in white or near-white with nothing under it, text set to draw nothing, text so faint (at a low opacity) that it does not show on white paper, text in a Type3 font whose letters draw nothing ("Text drawn with empty glyphs"), text smaller than 2 points (a font size of 0 included), text squeezed to no width by a horizontal scaling of 0, text mostly outside the visible page (after cropping, for example), text drawn fully outside its clipping path (a form XObject's bounding box counts as one, text in the gap of a clip made of several rectangles counts as outside, and so does text in a hole cut out of a clip, such as a page-sized clip with the box of a name taken out), and text in an optional-content layer that is switched off. Letters are judged by what shows of their fill and their outline, each at its opacity, so white text drawn only as an outline is white text, while hollow lettering with a white fill and a dark outline raises nothing. A blend mode counts too: black text drawn in Screen, Lighten, Overlay or Soft light leaves white paper white and is reported as invisible text, while white text in Difference prints black and raises nothing. A gradient painted over the whole page with no clip counts as something under the text only when none of its colours is white or near-white. A box, image or stencil mask in a switched-off layer, a white or near-white image, and the empty part of a stencil logo do not count as something under white text, so white text over them is hidden text too; when only part of a white line sits on white, just those words are reported. A form field value drawn in white or near white, on a white field background or none at all, is reported as "Hidden text in a form field", since anyone can click into the field or read the value from the form data. Invisible text on top of an image is treated as OCR and given as a warning, since it holds every word the scanner read, including ones blacked out later. On a scan with black bars painted in, the text under the bars is checked under Text under boxes instead, and this warning is left out.
- **Text outside the page.** Bookmark titles and their web addresses, comment text (plain and rich text), the note of a redaction mark (what lies under the mark is left to Unapplied redactions), form field values, default values and rich-text values (`/RV`, with its XHTML tags left out) (also of fields with no widget on any page: one whose widget was taken out of the page's `/Annots` but is still listed in `/AcroForm /Fields`, or one written with no widget at all, which is read from the raw file: from the form of the catalog the file opens with, then from the form of every other catalog in the file, since an earlier revision's form keeps its values in the file after a later save drops it, following `/Fields` and `/Kids` of up to 5,000 entries), form field names (`/T` with the names of its parents, camel case split into words, reported only when they repeat a hidden word, since most are made up, such as `Text1`), form field tooltips (`/TU`, of the widget or of the parent field that holds it, reported only when they repeat a hidden word, since most tell how to fill the field in), the stored appearance of hidden form fields and of stamps, text boxes and other annotations that are flagged hidden or no-view or sit in a layer that is switched off, `/Alt`, `/ActualText` and `/E` in the tags and in marked content on the page or in the form XObjects it draws (nested forms are followed up to 12 levels deep, and a form drawn on several pages is read once, for the first page), link addresses and link descriptions (a link's `/Contents`, which PDF/UA asks for and screen readers read aloud; one that only repeats the link's own address is skipped, and one that is an address itself is read as a link address), page labels, named destinations, and JavaScript: the document's (the `/JavaScript` name tree and an `/OpenAction` script) and the scripts a page, form field or link runs (a page's or field's `/AA`, a field's or link's `/A` with `/S /JavaScript`, and the actions a link's action or the `/OpenAction` names after it with `/Next`; the name, tooltip and scripts of a field with no widget on a page are read from the raw file too), reported only when they repeat a hidden word and read by their string literals only (single, double or back quotes, with comments and regular expressions left out first, with their escapes read, such as `\x41` or `\u0041`, and strings joined with `+` read joined, and leaving out the field name a script looks up with `getField("...")`), so code such as `new Date()` or `var total` does not count. Field names, tooltips and scripts are read within a budget of their own, so a form with thousands of fields does not stop the bookmarks and the rest from being read, and a word a form uses as a label ("name", "date", "address", "total", "social security", "passport", "spouse" and the like) does not count as repeating a hidden word for them, nor does a word the covered text uses as a label directly before a colon ("Spouse" in a boxed "Spouse: Quinn Arbor", "WITNESS" in "WITNESS: Quinn Arbor"), or two or three words there when one is a form label word and none after the first is a capitalised name ("Name of beneficiary:"); a name before the colon ("Quinn Arbor: witness", "Dear Quinn Arbor:", "Signed Quinn Arbor:"), a word in capitals that opens a transcript line before a sentence ("ARBOR: I was there") and a colon in a time ("10:30") do not make a label. Label words that are also surnames ("Price", "Day", "Street") count as labels only before a colon in the covered text, or where a field name or tooltip writes them in lower case (`dayOfBirth`). Text strings are decoded from UTF-16BE, UTF-8 and PDFDocEncoding. Both sides are compared after Unicode NFKC normalisation and case folding, so ligatures, Kangxi radicals, Arabic presentation forms and headings in capitals match their plain form. A text whose words all appear on the pages is skipped, since it adds nothing new. Words are also looked for inside the page text with spaces and punctuation removed, which finds words split across text runs or lines and words in scripts written without spaces, such as Chinese, Japanese and Thai. Tag text that only spells out one glyph (a ligature such as "ffi", or a Devanagari conjunct) is skipped, and so is a bookmark title whose missing words match tag text on the same page, which is how a heading drawn as a picture is tagged. A text that shares a word with text found hidden under a box or a redaction mark, or reported as hidden text (white, tiny, clipped or cropped away), where that word shows nowhere else in the open, is a leak. Tag text on the marked content that draws a black box over a line of text (in the BDC dict, or in a structure element that names it by MCID) is a leak too when it holds words no page shows, "Tag text on a black box spells out covered words"; words such as "redacted" or "withheld" do not count, and neither does marked content that draws other shapes as well, such as a chart. The note of a redaction mark (its `/Contents`) is a leak on the same terms, "Redaction mark note spells out what it covers": a tool can copy the marked text into the note, and the note stays in the comments list after the mark is applied and kept, as PDFKit does. Words of a reason such as "per FOIA (b)(6)" or "personal information" do not count, and words the mark still has under it are left to Unapplied redactions, so a note that repeats them raises nothing new. Any other text with words no page shows is a warning, grouped with the others of its kind. Named destinations are anchors, mostly named by the tool (Word's `_Toc` bookmarks, LaTeX's `section.2`, Doxygen's hashes), so they are reported only when they repeat a hidden word, and for a web link only the part after the site name is read. At most 200 texts are listed per file, each cut to 300 characters; a longer one that repeats a hidden word is cut around that word.
- **Metadata.** Author, title, subject and keywords whenever they are filled in; creator and producer only when they look like they name a person (a user folder, an e-mail address, a "by" credit). Custom document properties that tools add, such as Company, Client or Department, are listed with their values; tool versions, dates and keys such as SourceModified are left out. The same for the XMP block. A property that repeats a word found hidden under a box or as hidden text, where that word shows nowhere else in the open, is a leak, "Document property repeats hidden text", reported under Text outside the page.
- **Attachments.** Lists each embedded file by name, including files pinned to a page by a comment flagged hidden. Embedded files the attachment list leaves out are reported too, as "Embedded file not in the attachment list": a file linked only as an associated file of the document or a page (`/AF`, as PDF/A-3 and PDF 2.0 write it), or one left in the file after its attachment was removed. At most 20 of those are named; the rest are counted. In an encrypted file only their number is compared. It does not open any of them.
- **Box widths.** For each dark, opaque box with no text under it, it divides the box width by the typical character width on the same line. It never guesses words; it only says how many characters fit, so you can decide whether to make the boxes a uniform size.

You can drop several PDFs at once; they are listed worst first. Each result can be downloaded as a Markdown report with the file's SHA-256, for your records. Recovered text is left out of the report unless you switch it on.

## What it can't catch

- **Scanned pages with no text layer.** If a page is only a picture, there is no text to leak, and also nothing to compare against: a box painted into the image itself is just more pixels. If no page in the file has any text, the two text checks show as not applicable. Boxes drawn on top of a scan and the invisible OCR text that scanners add are still found, and so are solid black bars and flat grey bars painted into a scan that has a text layer, and white-out where that text layer still holds words over blank paper. Blurring, pixelation, grainy or small grey bars, and white-out on a scan with no text layer (or one made after the edit) are not.
- **Pictures and drawings under a box.** The checks look for text. Text that was turned into vector outlines or rasterised before being covered is no longer text, so copy and search can't get it and blackbar does not report it. But the shapes or pixels can still sit under the box, and anyone who deletes the box in an editor sees them. The same goes for photos, signatures and charts under a box.
- **Annotations as boxes.** Boxes that are annotations are judged only by the Unapplied redactions check, from their colour or appearance. Viewers draw, print and flatten annotations differently (some hide them when printing, some ignore the stored appearance), and blackbar does not try to predict what a given viewer shows. Links are not treated as covers. A form field counts only when its own appearance paints a dark fill over most of its box.
- **Odd box shapes.** Rectangles and other filled shapes count as covers, and so do boxes filled with a dark axial gradient or a solid dark tiling pattern. Boxes filled with a light, hatched or dotted tiling pattern, a radial or mesh gradient, a gradient that is not extended at both ends, or one with a light colour in it, shapes other than rectangles filled with a gradient, text inside a box drawn only as an outline (only text under the outline's thick band counts), shapes filled through a curved or slanted clip, shapes with a mark in another colour drawn on them, stencil masks with gaps in them or placed at a slant, and repeated images are not treated as covers.
- **Other places text can hide.** Bookmarks, comments, form fields, tags, links, page labels and named destinations are compared by their words only, so a text that names someone in other words (initials, a nickname) is a warning at most. In an encrypted file, tag text, the appearance of a hidden field and page thumbnails are not read, and neither is the script of a link or the value of a form field written with no widget at all. Light grey text on white is not reported. Text hidden by a clipping path is reported only when it lies fully outside the clip's bounding box, between the rectangles of a clip made of several, or inside a rectangular hole cut out of one, so text cut away by a curved or slanted clip that still falls inside that box is not. Text printed in the same colour as an image under it is not reported.
- **Older versions beyond the text.** Earlier versions are compared by their words, comments, form field values and images, up to the twelve most recent. Images that changed between versions are compared only where the current image has black or grey bars painted into it: an image whose words were whited out, blurred or cut away, an inline image (stored in the page content rather than as its own object), or an image that moved on the page is not compared. Metadata and attachments that changed between versions are not compared, and an earlier version that is too damaged to open is skipped. A page thumbnail is compared only where the page has a solid dark box: a thumbnail that shows something a white box, a shape or a stroked line now hides is not reported, and at a typical thumbnail size the words in it are a smudge, so blackbar reports that something was there, not what it said. Linearised ("fast web view") files are not checked for annotation-only saves and are always re-read. Unused page content is found only when nothing refers to it: a form XObject still listed in a page's resources but never drawn, content in a font with its own byte encoding, content behind an image codec (DCT, CCITT, JBIG2, JPX), and content in an encrypted file are not read.
- **Encrypted files.** A file that needs a password to open is refused with a plain message. Remove the password and check it again. Files that open without a password but carry owner restrictions are checked normally.
- **Glyph positions.** The box-width check does not read the fine character spacing that research has shown can still identify a removed name.
- **What the remaining words give away.** Context can reveal a redacted name. That needs a human reader.

"No leaks found by these checks" is the strongest result it gives, and it never promises more than that.

## How it works

blackbar reads the PDF with [pdf.js](https://github.com/mozilla/pdf.js), the library Firefox uses to show PDFs. It walks each page's drawing commands to find filled rectangles and placed images, reads the pixels of images that are drawn over text, and compares all of them with the position of every character. It reads annotations, optional-content layers, metadata and attachments through pdf.js. For earlier versions it cuts the file at each end-of-file marker, first checks from the raw bytes whether the newer part only added annotations, and otherwise opens the older version and compares its words with the final one.

There is no server. The page works offline once loaded.

## Command line

The same checks run in Node 22 or later, for scripts and CI. Nothing to install beyond the repo itself:

```bash
npx github:UnicornKiller42/blackbar file.pdf
```

```bash
npx github:UnicornKiller42/blackbar --fail-on warn ./outgoing/
```

```bash
npx github:UnicornKiller42/blackbar --json --quiet ./outgoing/ > blackbar.jsonl
```

```bash
npx github:UnicornKiller42/blackbar --format sarif ./outgoing/ > blackbar.sarif
```

Folders are searched recursively for PDFs, following symbolic links. Everything after `--` is read as a path, even when it starts with `-`. The exit code is 0 when nothing at or above `--fail-on` (default `leak`) was found, 1 when something was, and 2 when a file couldn't be read, no PDF files were found in the given paths, the `--sarif` file couldn't be written, or the command line was wrong. Recovered text is left out unless you pass `--show-recovered`. Run with `--help` for all options.

| Option | What it does |
| --- | --- |
| `--json` | One JSON object per file, one per line: the engine report plus `file` and `sha256`. A file that can't be read gives `{"file": ..., "error": ...}`. |
| `--format text\|json\|sarif` | `text` (default), `json` (same as `--json`) or `sarif`. |
| `--sarif <file>` | Also write a SARIF log to `<file>`, next to the normal output. |
| `--show-recovered` | Include the recovered text in the plain, JSON and SARIF output. Handle that output like the unredacted document. |
| `--fail-on leak\|warn\|none` | Lowest severity that makes the exit code 1. Default `leak`. |
| `-q`, `--quiet` | Only print files that have findings, and read errors. |
| `-h`, `--help` / `-v`, `--version` | Show the help or the version. |

`--format sarif` prints one [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html) log for all files (`--format json` is the same as `--json`), and `--sarif <file>` writes that log to a file next to the normal output. There is one rule per check, linked to its section of [How redactions leak](https://unicornkiller42.github.io/blackbar/how-it-works.html), and one result per finding: `error` for a leak, `warning` for a warning, with the page number and the finding's box on the page in the result's properties. Each result has a `blackbarFinding/v2` partial fingerprint, made from the file, check, page, title and box, so code scanning can match an alert from one run to the next. Recovered text is never in the SARIF log unless you pass `--show-recovered`. When no PDF files are found, the log is still written, with no results and an error notification that says so, and the exit code is 2.

Inside GitHub Actions (`GITHUB_ACTIONS=true`), each finding is also printed as an `::error` or `::warning` workflow command, so it shows up as an annotation on the run and the pull request. They are left out when `--json` or `--format sarif` writes to stdout.

### GitHub Action

```yaml
- uses: actions/checkout@v4
- uses: UnicornKiller42/blackbar@v0.2.0
  with:
    path: outgoing/
    fail-on: leak
```

| Input | Default | What it does |
| --- | --- | --- |
| `path` | (required) | PDF files or folders to check, separated by spaces. Globs work; every word is a path, never an option. |
| `fail-on` | `leak` | Lowest severity that fails the step: `leak`, `warn` or `none`. |
| `sarif` | none | File to write a SARIF 2.1.0 log to, for `github/codeql-action/upload-sarif`. Recovered text is never included. The file is written even when no PDF is found, so the upload step still has a log to read. |

The action sets up Node 22 and runs the command line above, so findings also show as annotations. It has no outputs; the step's exit code is the CLI's.

To see the findings in the repository's Security tab, write a SARIF log and upload it to code scanning. The upload step runs even when blackbar fails the build:

```yaml
jobs:
  redactions:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v4
      - uses: UnicornKiller42/blackbar@v0.2.0
        with:
          path: outgoing/
          sarif: blackbar.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: success() || failure()
        with:
          sarif_file: blackbar.sarif
          category: blackbar
```

## Run it locally

Any static file server works, for example:

```bash
npx serve .
```

Tests (Node 22 or later):

```bash
npm test
```

The sample PDFs in `examples/` are made by `npm run samples` and contain made-up text only.

## Prior art

- [Free Law Project x-ray](https://github.com/freelawproject/x-ray) finds text under rectangles (Python).
- Bland, Iyer and Levchenko, [Story Beyond the Eye: Glyph Positions Break PDF Text Redaction](https://petsymposium.org/popets/2023/popets-2023-0069.php) (PoPETs 2023), on what box widths and glyph positions leak.
- [pdfresurrect](https://github.com/enferex/pdfresurrect) recovers earlier versions from incremental saves (command line).

blackbar puts these checks together in one private page, for the person publishing the document.

## Licence

MIT. pdf.js is Apache-2.0 (see `vendor/pdfjs/LICENSE`).
