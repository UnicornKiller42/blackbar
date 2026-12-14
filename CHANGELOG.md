# Changelog

All notable changes to blackbar are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Thick marker lines drawn at a slant now count under Text under boxes: a stroke that runs slanted on the page is tested as the band it really paints, turned with the line, so a 14 pt marker at 20 degrees over text turned with it, or a wide 45 degree line over level text, is reported for the characters it hides. A character counts when the band is at least 0.6 of the font size thick and holds 80% of a 5 x 5 grid of points over the character's own box, laid out in the text's own direction. Thin diagonal arrows, a 3 pt slanted line through 12 pt text and thick lines that only graze the tops or corners of letters raise nothing.
- Findings for stroked lines and thick annotation borders now outline only what hides the text on the page: the band of the line that covers it, or the hidden characters under an annotation's border, instead of the box around the whole path or frame. Their recovered text is labelled "Text found under the line:" or "Text found under the annotation:", and How it works and the README describe both kinds of cover.
- Covers drawn as thick stroked lines now count under Text under boxes: a near-black, opaque marker line (`m l S`, or a flat `re S`) with a large line width over a name, or a thick stroked box whose border band runs over text, is reported as "Text under a black line". Each straight segment paints a band as wide as the line, with square caps and mitred corners included, and a character counts only when a band hides at least 80% of its height and is at least 0.6 of the font size thick. Underlines, table rules and borders, 1 to 2 pt strikethroughs, a 3 pt line through 12 pt text, dashed or see-through strokes, thin slanted lines such as diagram arrows, and text inside a thick frame but clear of its border raise nothing. Opaque grey and coloured lines count on the same terms as filled boxes of that tone ("Text under a filled line"): a dark or mid grey 14 pt marker over a name is a leak, while a light grey line drawn behind text, white text printed on a grey line and a light line over a form field raise nothing. A dash pattern set through an ExtGState `/D` entry (used with `gs`) is honoured the same as one set with the `d` operator.
- A Square, Circle or Polygon annotation with no fill but a near-black border thick enough to hide text now counts as a cover: characters with at least 80% of their box under the border's stroke band are reported as "Black square annotation over text" (or circle, polygon), with only those characters recovered. Thin 1 to 2 pt frames around a word, dashed borders and text inside a thick frame but clear of its border raise nothing.
- Filled shapes that are not rectangles now count as covers under Text under boxes: rounded black boxes, ellipses, tilted boxes and other polygons drawn over text are reported as "Text under a black shape" (or white, see-through, soft-masked). Each character is tested against the shape's true outline at a 5 x 5 grid of points, with curves flattened and the fill rule respected, so only characters more than half inside the shape count. Text beside a rounded corner or inside a ring, bullet circles, logo letters drawn as outlines, badges with a symbol on them and shapes on icon-sized pages raise nothing. A rectangle whose path also holds a round hole is tested against its whole outline too, so text in the hole is no longer counted as covered.
- Digital white-out in ordinary (not scanned) PDFs is reported in its own words: text under an opaque box in the same colour as the page around it is "Text under a white box" (or "in the page colour" for a grey or coloured page). Light boxes over form fields, boxes with a blend mode such as a Multiply highlight, and boxes with the same words printed again on top of them in a colour that shows are no longer counted as covers, so they raise no false alarms.
- Earlier versions are now settled from the raw bytes for files that use xref streams, object streams or a hybrid layout, so a save that only added a comment or signature is skipped without being re-read. Revisions in these files are checked faster.
- A dark box drawn under a soft mask is reported as a warning, since it may not cover the text fully.
- Text in the same colour as the box it sits on, such as white text under a white box, is reported once as a cover-up under Text under boxes.
- An image pasted over text now counts as a box. An opaque one is a leak; one that is partly transparent, soft-masked, unreadable or fills the whole page gives a warning. A new sample file shows a black image pasted over a name and an account number.
- Filled-in form fields, sticky notes and text-box comments that sit under a black box or an unapplied redaction mark are reported as leaks, with their text shown as recovered. A black square annotation over a field is caught too.
- Text drawn fully outside its clipping path is reported as hidden text.
- Text squeezed too narrow to read is reported as hidden text: letters drawn on top of each other by a large negative letter spacing or kerning (CSS `letter-spacing: -0.6em`, RTF condensed spacing), or text squashed sideways to a sliver (`transform: scaleX(0.04)`). Found by running fake redactions through WebKit's PDF export, AppKit text printing and the CUPS print pipeline on macOS. Tight tracking, kerning, condensed fonts and narrow letters are not reported.
- The command line can print a SARIF 2.1.0 log with `--format sarif` or write one with `--sarif <file>`, and the GitHub Action can pass it to code scanning. Inside GitHub Actions each finding also shows as an annotation on the run and the pull request.
- How it works has a new section, Redacting properly in common tools, with the steps and the most common mistake for Adobe Acrobat, macOS Preview, LibreOffice and Microsoft Word.
- Scanned pages with a text layer are checked for black bars painted into the image. Each bar is outlined on its own, and only the OCR words under a bar are reported: real words are a leak, stray OCR characters give a "nothing readable under N black bars" warning.
- Black bar detection on scans copes with real scanner output: bars with JPEG noise and ragged edges, and bars tilted up to 3 degrees by scanner skew, are found. A black heading banner with white letters in it is no longer taken for a bar. A 300 dpi page with 30 bars is still checked in well under half a second.
- Black bar detection is now tested on 1-bit black-and-white scans (what fax-style CCITT and JBIG2 scans decode to), including ones stored inverted, and on JPEG scans, with pages built in code.
- Scanned pages are checked for grey bars too: flat fills of one tone clearly darker than the page's paper (such as mid-grey bars of luminance 0.3 to 0.6), at least 8 x 24 pt, with paper around them and no letters inside. They are reported like black bars, as "grey bar". Photos, halftone areas and shaded table headers with text in them are not taken for bars.
- White-out on scanned pages is reported when the OCR text layer holds two or more real words over a part of the scan with no ink at all: "Words in the text layer over a blank area of the scan". The image was edited after text recognition ran, so the words are still in the file. OCR a couple of points off the printed text, and a text layer that does not line up with the image at all, are not reported.
- Each verdict now has one plain sentence saying what it means and what to do, clicking a finding jumps to its outline(s), recovered text is labelled, and a "Scanned page" sample shows how scans are read.

### Changed

- Large documents are checked up to twice as fast. A 300-page file went from 2.5 to 1.3 seconds, with the same results.
- Long scans use far less memory and are checked faster. Each page's decoded image is let go as soon as the page is read, so a 120-page scan (850x1100 grey pages with a text layer) went from about 365 MB of memory held at the end of reading to about 45 MB, and its check time from about 5 to 3.3 seconds.
- The How it works link stays reachable on narrow phone screens as a small ? button.
- README and How it works describe what each check catches today and list plainly what blackbar can't catch.
- A redaction mark with no text under it no longer says it was never applied, since some tools apply marks and keep them.

### Fixed

- A thin black outline drawn around text with a square, circle or polygon annotation is no longer reported as a black annotation over text. For these the annotation colour is the outline's, so only a dark fill counts. A thick black marker stroke (ink annotation) whose box is only as tall as the stroke is now caught; pdf.js reported it as a 1 pt pen.
- A scanned page is no longer treated as one big box: blackbar used to outline the whole page and list all of its OCR text, and an image covering most but not all of the page read as a leak.
- Black text in one black on a box in another, such as CMYK 100% K text on an RGB black box, is now reported as black text on a black box.
- Fewer false alarms on ordinary PDFs made by macOS and WebKit: paragraphs printed across page breaks, white text on rounded, gradient or half-transparent dark fills, transparent signatures over text, and the "Untitled" title macOS writes.
- Fewer false alarms on forms and comments saved with macOS PDFKit: fields that draw their own text over a dark band, blue pen lines counted as black ink, and redaction marks that had already been applied.
- A thin black pen line through a word is no longer reported as a redaction, since the word stays readable.
- A scan stored as several images, such as two half-page images or a stack of strips, is now read as a scan, so black bars painted into it are found and the OCR words under them are reported. Before, such pages only got the general OCR warning.
- Black text printed on top of a black bar in a scanned page, which cannot be seen but is still in the file, is now reported as a leak.
- Fewer false alarms on ordinary PDFs that ship with macOS and its apps, found by checking 136 of them: a box outline drawn as a rectangle with a hole (a bordered label on a regulatory sheet) is no longer taken for a filled box, so the text inside it is not reported as under a black box or as text in the same colour as its box. Letters drawn as outlines, key caps and logo tiles with a symbol on them, and icons filled through a shaped clip no longer get box width warnings. Labels on an icon-sized page, and a tiny trademark sign such as MR on a logo, are no longer reported as text too small to read.
- White text inside a thin dark frame is now reported as white text. The frame used to count as a dark background behind it.
- An image whose decoded pixels come back in a shape blackbar does not expect now gives a warning for that image instead of failing the whole check.
- Fewer false alarms found by checking a second set of 136 PDFs that ship with macOS and its apps: a line too long for its page, such as a long link in a LaTeX manual, that runs off the right edge of a page that was never cropped is no longer reported as text outside the visible page. Text on a cropped page, and lines set wholly off the page, are still reported. Text on the display of a device drawn on an icon-sized page is no longer reported as too small to read, and the stem of an exclamation mark drawn as a shape (in a warning sign, say) no longer gets a box width warning.
- Fewer false alarms found by checking a third set of 140 PDFs, half of them iOS simulator artwork: a white check mark, star or exclamation mark on an icon-sized page is no longer reported as white text (white letters or digits still are), and a glyph next to a box filled through an icon-shaped clip, such as a music note, is no longer reported as black text on a black box. A box filled through a rounded clip still counts. Words in an earlier saved version that only changed case, or that the current version splits by switching font mid-word, are no longer reported as removed text.

## [0.1.0] - 2026-12-14

### Added

- A web page that checks a redacted PDF in the browser, without uploading it, and outlines each finding on the page.
- Seven checks: text under boxes, unapplied redactions, earlier versions, hidden text, metadata, attachments and box widths.
- See-through dark boxes and text printed in its box's own colour are caught, and a damaged earlier version is skipped instead of stopping the check.
- Several PDFs can be checked at once, listed worst first, and each result can be downloaded as a Markdown report with the file's SHA-256.
- A command-line check for scripts and CI (Node 22 or later), and a GitHub Action.
- How it works, an explainer with one section per check.
- Sample PDFs with made-up text in `examples/`.
