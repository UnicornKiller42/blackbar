# blackbar

**Check a redacted PDF for leaks before you publish it.** Drop the file in, and blackbar lists every way the blacked-out text can still get out: text left under the black boxes, redactions that were marked but never applied, earlier versions saved inside the file, hidden text, metadata and attachments. Everything runs in your browser. The file is never uploaded.

**Try it:** https://unicornkiller42.github.io/blackbar/ · **Read:** [How redactions leak](https://unicornkiller42.github.io/blackbar/how-it-works.html)

![blackbar checking a sample case file: 5 leaks on 3 pages, with each leak outlined on the page](docs/screenshot.jpg)

## Why

A black rectangle drawn over text hides it from the eye, not from the file. The words stay in the PDF, and anyone can select them and copy them out. This keeps happening to courts, governments, law firms and newsrooms, because most PDF tools make it easy to draw a box and hard to see that nothing was removed. blackbar is the check you run in the last two minutes before a document goes out.

## What it checks

| Check | What it looks for | Result if found |
| --- | --- | --- |
| Text under boxes | Text that is still in the page under a dark filled rectangle or a solid image pasted over it | Leak |
| Unapplied redactions | Redaction marks and black annotations drawn over live text, never applied | Leak |
| Earlier versions | Older copies of the file saved inside it by incremental saves, with text that the final version removed | Leak |
| Hidden text | White text, tiny text, text off the page, text in hidden layers | Leak or warning |
| Metadata | Author, title, subject, keywords and XMP fields | Warning |
| Attachments | Files embedded in the PDF | Warning |
| Box widths | How many characters each proper redaction box fits. A short box over a name can narrow down who it is | Warning |

You can drop several PDFs at once; they are listed worst first. Each result can be downloaded as a Markdown report with the file's SHA-256, for your records. Recovered text is left out of the report unless you switch it on.

The box-width check never guesses words. It only says how many characters a box fits, so you can decide whether to make the boxes a uniform size.

## What it doesn't check

- **Scanned pages.** If the page is a picture, blackbar can't see what's under a box that was drawn into the picture itself. It will still find boxes drawn on top of a scan, and the invisible OCR text that many scanners add.
- **What the remaining words give away.** Context can reveal a redacted name. That needs a human reader.

"No leaks found by these checks" is the strongest result it gives, never "safe".

## How it works

blackbar reads the PDF with [pdf.js](https://github.com/mozilla/pdf.js), the library Firefox uses to show PDFs. It walks each page's drawing commands to find dark filled rectangles and compares them with the positions of every piece of text. It reads annotations, optional-content layers, metadata and attachments through pdf.js. For earlier versions it cuts the file at each end-of-file marker, opens each older version, and compares its text with the final one.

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

Folders are searched for PDFs. The exit code is 0 when nothing at or above `--fail-on` (default `leak`) was found, 1 when something was, and 2 when a file couldn't be read. Recovered text is left out unless you pass `--show-recovered`. Run with `--help` for all options.

### GitHub Action

```yaml
- uses: actions/checkout@v4
- uses: UnicornKiller42/blackbar@main
  with:
    path: outgoing/
    fail-on: leak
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
