# PDF highlight alignment

`npm run test:pdf-highlight-alignment` measures where a highlight in Onhand's PDF viewer lands against the words it quotes, and saves a picture of every case for review.

```sh
npm run test:pdf-highlight-alignment
npm run test:pdf-highlight-alignment -- --case justified,line --zoom in --density 2
open tmp/pdf-highlight-alignment/index.html
```

It needs a Chromium-family browser that loads unpacked extensions (`ONHAND_TEST_BROWSER` to name one), runs headless with each viewer tab in a window of its own, takes about two minutes, and reaches only this computer. Run `npm run build:extension` first: it loads the unpacked extension. `ONHAND_TEST_EXTENSION_DIR` points it at another build, such as a released one, to compare. CI runs it in the `browser-workflows` job and keeps the pictures with that job's saved evidence.

## How it measures

A highlight is drawn from the page's text layer. The words a reader sees are painted on a canvas. The two can disagree, so the test compares them without asking the text layer where the words are.

Each test document comes in three copies that are set identically, one quote to a page:

- **Plain copy.** All black, as a real document is. The viewer is asked to highlight the quote here, the way Onhand does for an answer, and the highlight's boxes are read from the page.
- **Ink copy.** The quoted words are printed in red.
- **Bare copy.** The ink copy with the quoted words black.

The ink and bare copies are brought to where the plain copy has its page and pictured without highlights. The quoted words are the pixels that are redder in the ink copy than in the bare copy.

Finding words by their colour needs text smoothed in grey. Linux smooths text one colour channel at a time by default, which gives black letters reddish fringes, so on Linux the test starts the browser with a font settings file that turns that off. Each run prints the strongest colour cast it found on black text (about 15 of 255 with grey smoothing); a high figure means the quoted words may be misread on that machine.

The highlight is not measured on the ink copy because a browser prints a coloured phrase as a text run of its own, which would spare the viewer the harder job of placing a highlight inside a longer run. The bare copy exists for the same reason: it has the ink copy's text runs, so the two differ in colour and nothing else.

## The matrix

| | |
|---|---|
| Documents | **Standard**: built by hand with Helvetica, Times and Courier named but not embedded, so PDF.js draws them from its own fonts. **Printed**: an HTML page printed to PDF by the test browser, with embedded fonts. |
| Quotes | one word; several words in a line; a full line ending in a question mark; across a line break; serif; fixed-pitch; 7 pt; 26 pt; a justified line; ligatures (printed only); at the right edge, the bottom edge and the top corner of the page |
| Zoom | fit (the default, about 100%), zoomed in (about 160%), zoomed out (about 60%). The exact figures depend on the browser's window. |
| Screen density | 1 and 2 |

That is 150 cells. Each gets these figures, in ems of the quoted text so they mean the same at every zoom:

- **cut**: how far the highlight starts or ends inside the quoted words. Limit 0.25 em.
- **past**: how far it runs onto the neighbouring words. Limit 0.45 em.
- **up/down**: how far it cuts into the letters (limit 0.25 em, so the tips of descenders may show) or reaches towards the next line (limit 0.55 em).
- **pieces**: a break in the highlight between two quoted words on one line. Limit 0.15 em.
- **covers**: the share of the quoted words' ink under the highlight, or within the pixel floor of it. At least 80%.

No limit is tighter than 2.5 CSS pixels. Where the canvas and the text layer round differently, a box can sit a pixel or two off its words whatever the zoom, and zoomed out that is a large part of an em. A fault in placement grows with the zoom, so the larger zooms still catch it.

The limits are in `LIMITS` at the top of `scripts/run-pdf-highlight-alignment-matrix.mjs`. They were set from the figures below, measured in three places, with room for the differences between them. The viewer before the two fixes fails 36 cells against them: every full-line, justified, printed fixed-pitch and printed large-type cell.

## What it found (2026-12-10)

Measured on macOS in Helium and in Edge, and on Linux in Chrome for Testing (the CI job). Before the two fixes below, 36 of the 150 cells failed.

1. **A quote's own end marks were left out.** A quote is matched on its letters and digits, so a highlighted sentence stopped short of its closing mark, and a quote in brackets lost both. A full stop left out is about 0.3 em, which is close to what rounding alone can do, so the full-line quote ends in a question mark: 0.47 to 0.60 em. The range now takes in the opening and closing marks the quote has, when the page has the same marks right there.
2. **One box per word.** Where a PDF sets each word as its own text run (justified text, and headings and fixed-pitch text a browser printed), the highlight was drawn as one box per word with the spaces between them bare, up to 0.73 em apart. Boxes that follow one another on a line, no further apart than a wide word space, are now drawn as one.

After the fixes all 150 cells pass in all three. The worst figures across them:

| | at fit and zoomed in | zoomed out |
|---|---|---|
| cut | 0.16 em (at most 2.8 px) | 1.3 px |
| past | 0.17 em (at most 3.3 px) | 1.5 px |
| cutting into letters | 0.19 em (at most 1.8 px) | 2.0 px |
| towards the next line | 0.26 em (at most 4.0 px) | 2.4 px |

Zoomed out the figures are given in pixels: there a pixel is a fifth of an em of body text, and the offsets do not grow with the type.

A cell that fails also saves the two pictures the quoted words were found from, and the review page shows them under the highlight's picture.

Both fixes also have checks in `npm run test:pdf-viewer-review`, which needs no browser.

## What is left

- **Small type at the bottom edge of a page.** There the highlight sits up to 2 px above its words whatever the zoom, so the tips of descenders show below it. It is inside the limits and was left alone.
- **A quote inside a longer run is placed by estimate.** The viewer measures the run's text in the text layer's stand-in font and takes the quote's share of the run's width. With the document's real font the letters have slightly different widths, so an edge can be off by a fraction of a letter. The worst seen is the 0.16 em above: the last letter of a quote near the end of a 70-letter line stuck out by nearly 3 px when zoomed in. Exact edges would need each letter's position from PDF.js.
- **Not in the matrix:** documents set by LaTeX with Type 1 fonts (no tool on the test machine builds one; `test:pdf-toolkit-sweep` checks that their quotes are found, not where the highlight lands), rotated pages, right-to-left scripts, scanned pages (they have no text to highlight), and the browser's own PDF viewer.
