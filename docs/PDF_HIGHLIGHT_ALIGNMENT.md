# PDF highlight alignment

`npm run test:pdf-highlight-alignment` measures where a highlight in Onhand's PDF viewer lands against the words it quotes, and saves a picture of every case for review.

```sh
npm run test:pdf-highlight-alignment
npm run test:pdf-highlight-alignment -- --case justified,line --zoom in --density 2
open tmp/pdf-highlight-alignment/index.html
```

It needs a Chromium-family browser (`ONHAND_TEST_BROWSER` to name one), runs headless, takes about two minutes, and reaches only this computer. Run `npm run build:extension` first: it loads the unpacked extension. CI runs it in the `browser-workflows` job and keeps the pictures with that job's saved evidence.

## How it measures

A highlight is drawn from the page's text layer. The words a reader sees are painted on a canvas. The two can disagree, so the test compares them without asking the text layer where the words are.

Each test document comes in two copies that are set identically:

- **Ink copy.** The quoted words are printed in red, one quote to a page. A screenshot gives the red ink's box.
- **Plain copy.** All black, as a real document is. The viewer is asked to highlight the quote here, the way Onhand does for an answer, and the highlight's boxes are read from the page.

Both are measured from the top left corner of their page, so the copies can be compared wherever each has scrolled. The plain copy matters: a browser prints a coloured phrase as a text run of its own, which would spare the viewer the harder job of placing a highlight inside a longer run.

## The matrix

| | |
|---|---|
| Documents | **Standard**: built by hand with Helvetica, Times and Courier named but not embedded, so PDF.js draws them from its own fonts. **Printed**: an HTML page printed to PDF by the test browser, with embedded fonts. |
| Quotes | one word; several words in a line; a full line with its full stop; across a line break; serif; fixed-pitch; 7 pt; 26 pt; a justified line; ligatures (printed only); at the right edge, the bottom edge and the top corner of the page |
| Zoom | fit (the default, 100%), zoomed in (160%), zoomed out (55%) |
| Screen density | 1 and 2 |

That is 150 cells. Each gets these figures, in ems of the quoted text so they mean the same at every zoom:

- **cut**: how far the highlight starts or ends inside the quoted words. Limit 0.25 em.
- **past**: how far it runs onto the neighbouring words. Limit 0.45 em.
- **up/down**: how far it cuts into the letters (limit 0.12 em) or reaches towards the next line (limit 0.55 em).
- **pieces**: a break in the highlight between two quoted words on one line. Limit 0.15 em.
- **covers**: the share of the quoted words' ink under the highlight. At least 90%.

Each limit is at least 1.5 px, so a rounding step at small sizes does not fail a cell. The limits are in `LIMITS` at the top of `scripts/run-pdf-highlight-alignment-matrix.mjs`.

## What it found (2026-12-10)

Measured on macOS with Helium. Before the two fixes below, 27 of the 150 cells failed.

1. **A quote's own end marks were left out.** A quote is matched on its letters and digits, so a highlighted sentence stopped short of its full stop (0.28 to 0.33 em), and a quote in brackets lost both. The range now takes in the opening and closing marks the quote has, when the page has the same marks right there.
2. **One box per word.** Where a PDF sets each word as its own text run (justified text, and headings and fixed-pitch text a browser printed), the highlight was drawn as one box per word with the spaces between them bare, up to 0.73 em apart. Boxes that follow one another on a line, no further apart than a wide word space, are now drawn as one.

After the fixes all 150 cells pass. The worst figures across the matrix:

| | all zooms | at 100% and above |
|---|---|---|
| cut | 0.17 em | 0.17 em (3 px at 160%) |
| past | 0.31 em (1.9 px, at 55%) | 0.18 em |
| cutting into letters | 0.16 em (1 px, at 55%) | 0.09 em |
| towards the next line | 0.28 em | 0.28 em |
| ink covered | 95% | |

Both fixes also have checks in `npm run test:pdf-viewer-review`, which needs no browser.

## What is left

- **A quote inside a longer run is placed by estimate.** The viewer measures the run's text in the text layer's stand-in font and takes the quote's share of the run's width. With the document's real font the letters have slightly different widths, so an edge can be off by a fraction of a letter. The worst seen is the 0.17 em above: the last letter of a quote near the end of a 70-letter line stuck out by 3 px at 160%. Exact edges would need each letter's position from PDF.js.
- **Not in the matrix:** documents set by LaTeX with Type 1 fonts (no tool on the test machine builds one; `test:pdf-toolkit-sweep` checks that their quotes are found, not where the highlight lands), rotated pages, right-to-left scripts, scanned pages (they have no text to highlight), and the browser's own PDF viewer.
