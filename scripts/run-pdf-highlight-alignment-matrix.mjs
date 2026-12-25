#!/usr/bin/env node
// GOOD TEST: caught, 2026-12: highlights left out a quote's last full stop and fell into pieces on justified lines (27 of 150 cells).
// PDF highlight alignment matrix.
//
// A highlight in Onhand's PDF viewer is drawn from the page's text layer, and
// the words a reader sees are painted on a canvas. This measures the one
// against the other: for each kind of quote below, in two documents, at three
// zoom levels and two screen densities, it asks the viewer to highlight the
// quote and compares the highlight's box with the ink of the quoted words.
//
// Each document comes in three copies that are set identically, one quote to
// a page. "plain" is all black, as a real document is, and is the copy the
// highlight is measured and pictured on. "ink" has the quoted words in red,
// and "bare" is the ink copy with those words black. Pictured at the same
// place on screen, ink and bare differ only where the quoted words are, which
// finds their ink without asking the text layer where it is. The highlight is
// not measured on the ink copy because a browser prints a coloured phrase as
// a text run of its own, which would spare the viewer the harder job of
// placing a highlight inside a longer run.
//
// Documents:
//   standard  built here by hand; Helvetica, Times and Courier named but not
//             embedded, so PDF.js draws them from its own standard fonts
//   printed   an HTML page printed to PDF by the test browser, with embedded
//             fonts, justified text and ligatures
//
// On the standard document's first page it also selects text with the mouse,
// down past the ends of the lines and back: the selection must stay with the
// pointer. (The printed document holds its ligatures out of reading order,
// which a selection follows.)
//
// Every cell's picture is saved for review, with a page that lists them:
//   tmp/pdf-highlight-alignment/index.html   (or --out <folder>)
//
//   npm run test:pdf-highlight-alignment
//   npm run test:pdf-highlight-alignment -- --case justified --zoom in --density 2
//
// Each document, density and zoom is measured in a browser of its own, up to
// three at a time. `--jobs 1` measures everything in turn, in one browser per
// density.
//
// The browser runs headless and can reach only this computer. Set
// ONHAND_TEST_HEADFUL=1 for a window (the printed document is then skipped
// where the browser cannot print without one).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import WebSocket from "ws";
import { removeTestProfile, startTestBrowser, stopTestBrowser } from "./lib/test-browser.mjs";

// ONHAND_TEST_EXTENSION_DIR measures another build of the extension, such as a released one.
const EXT_DIR = process.env.ONHAND_TEST_EXTENSION_DIR || fileURLToPath(new URL("../packages/browser-extension", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const OVERALL_TIMEOUT_MS = 900_000;
const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;
const VERBOSE = Boolean(process.env.ONHAND_TEST_VERBOSE);

// How far a highlight's edge may sit from the ink of the words it marks, in
// ems of the quoted text (so the limit means the same at every zoom), with a
// floor in pixels for small type. See docs/PDF_HIGHLIGHT_ALIGNMENT.md for the
// measurements these were set from.
const LIMITS = {
	// The highlight starts or ends inside the quoted words (a letter is left out).
	cutEm: 0.25,
	// The highlight runs past the quoted words onto their neighbours.
	spillEm: 0.45,
	// Above and below: the box may be taller than the ink (it is a line box)
	// and may leave the tips of descenders out, but it must not sit a third of
	// a line off the words, nor reach the next line.
	verticalCutEm: 0.25,
	verticalSpillEm: 0.55,
	// No limit is tighter than this many CSS pixels. Where the canvas and the
	// text layer round differently, a box can sit a pixel or two off its words
	// whatever the zoom, and zoomed out that is a large part of an em. A fault
	// in placement grows with the zoom, so the larger zooms still catch it.
	floorPx: 2.5,
	// A break in the highlight between two of the quoted words on one line.
	gapEm: 0.15,
	// Share of the quoted words' ink that the highlight covers. In small type
	// one row of pixels is a tenth of the ink.
	coverage: 0.8,
};

const BROWSER_CANDIDATES = [
	process.env.ONHAND_TEST_BROWSER,
	"/Applications/Helium.app/Contents/MacOS/Helium",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
].filter(Boolean);

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const log = (...args) => VERBOSE && console.log(...args);

// ---------------------------------------------------------------------------
// The quotes. `[[...]]` marks the quoted words; `|` inside them is a line break.
// ---------------------------------------------------------------------------

const CASES = [
	{ id: "short", label: "Short phrase (one word)", quote: "zephyr" },
	{ id: "phrase", label: "Several words in a line", quote: "quietly jumping lanterns" },
	// Ends in a question mark: a highlight that leaves the quote's last mark
	// out is then short by half an em, which no rounding explains away. A full
	// stop is a quarter of an em wide, at the limit itself.
	{ id: "line", label: "A full line", quote: "Does every highlight sit squarely on the words that it quotes?" },
	{ id: "wrap", label: "Across a line break", quote: "bright copper kettles hang by the open doorway" },
	{ id: "serif", label: "Serif type", quote: "typography juggles weight" },
	{ id: "mono", label: "Fixed-pitch type", quote: "fixed pitch glyph grid" },
	{ id: "small", label: "Small type (7 pt)", quote: "tiny footnote typeset" },
	{ id: "large", label: "Large type (26 pt)", quote: "Big Display Type" },
	{ id: "justified", label: "Justified line", quote: "evenly stretched spacing" },
	{ id: "ligature", label: "Ligatures (ffi, ffl, fl)", quote: "efficient offline workflow", documents: ["printed"] },
	{ id: "edge-right", label: "At the right edge", quote: "by the right edge" },
	{ id: "edge-bottom", label: "At the bottom edge", quote: "along the bottom edge" },
	{ id: "edge-top", label: "At the top corner", quote: "up in the top corner" },
];

const COPIES = ["plain", "ink", "bare"];

const ZOOMS = [
	{ id: "fit", label: "Fit (default)", steps: 0 },
	{ id: "in", label: "Zoomed in", steps: 4 },
	{ id: "out", label: "Zoomed out", steps: -3 },
];

const BODY = [
	"The reading room opens at eight, and the first visitors ask for the same three atlases.",
	"A clerk keeps the ledger by the window, where the light is good until late afternoon.",
	"Nothing in the catalogue says who bound the older volumes or where the paper came from.",
	"By spring the shelves along the north wall had been emptied, dusted and filled again.",
	"Each request slip is stamped twice, once at the desk and once when the book comes back.",
	"The longest loan on record lasted a full year and ended with a polite letter of apology.",
];

function withTarget(line) {
	const parts = [];
	const pattern = /\[\[(.+?)\]\]/g;
	let last = 0;
	for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
		if (match.index > last) parts.push({ text: line.slice(last, match.index), target: false });
		parts.push({ text: match[1], target: true });
		last = match.index + match[0].length;
	}
	if (last < line.length) parts.push({ text: line.slice(last), target: false });
	return parts;
}

// ---------------------------------------------------------------------------
// Document 1: standard fonts, written out by hand.
// ---------------------------------------------------------------------------

const STANDARD_FONTS = { F1: "Helvetica", F2: "Times-Roman", F3: "Courier", F4: "Helvetica-Bold" };

function standardPages() {
	const body = (font, size, lines, { x = 72, top = 700, leading = size * 1.45, wordSpacing = 0 } = {}) =>
		lines.map((line, index) => ({ font, size, x, y: top - index * leading, wordSpacing, parts: withTarget(line) }));
	const courierLine = "The margin note ends here, set hard [[by the right edge]]";
	return {
		short: { sizePt: 11, lines: body("F1", 11, [BODY[0], BODY[1], "The night porter logs each [[zephyr]] that rattles the skylight above the stairs.", BODY[2], BODY[3]]) },
		phrase: { sizePt: 11, lines: body("F1", 11, [BODY[1], BODY[2], "On the landing a row of [[quietly jumping lanterns]] marks the way to the stacks.", BODY[4], BODY[5]]) },
		line: { sizePt: 11, lines: body("F1", 11, [BODY[0], BODY[3], "[[Does every highlight sit squarely on the words that it quotes?]]", BODY[4], BODY[5]]) },
		wrap: { sizePt: 12, lines: body("F2", 12, [BODY[2], "Past the cloakroom, where the floor dips, a line of [[bright copper kettles hang]]", "[[by the open doorway]] and catch whatever sun reaches the back of the building.", BODY[5]]) },
		serif: { sizePt: 12, lines: body("F2", 12, [BODY[3], BODY[0], "The printer's notebook says that good [[typography juggles weight]] against white space.", BODY[1]]) },
		mono: { sizePt: 10, lines: body("F3", 10, ["Shelf marks are typed, never written by hand, in one size.", "The old machine sets every [[fixed pitch glyph grid]] in even columns.", "A ribbon lasts about a month of ordinary catalogue work."]) },
		small: { sizePt: 7, lines: body("F1", 7, [BODY[4], "1. Set from the 1962 edition; the [[tiny footnote typeset]] here follows that printing line for line.", BODY[2]]) },
		large: { sizePt: 26, lines: [...body("F4", 26, ["Chapter 4: [[Big Display Type]]"], { top: 690 }), ...body("F1", 11, [BODY[0], BODY[1]], { top: 640 })] },
		justified: { sizePt: 11, lines: body("F1", 11, [BODY[5], "The compositor set the page with [[evenly stretched spacing]] to fill the measure.", BODY[3]], { wordSpacing: 5 }) },
		"edge-right": { sizePt: 10, lines: [...body("F1", 11, [BODY[1], BODY[2]]), ...body("F3", 10, [courierLine], { x: PAGE_WIDTH_PT - 5 - courierLine.replace(/\[\[|\]\]/g, "").length * 6, top: 640 })] },
		"edge-bottom": { sizePt: 11, lines: [...body("F1", 11, [BODY[3], BODY[4]]), ...body("F1", 11, ["A shelf mark runs [[along the bottom edge]] of every page in the register."], { x: 5, top: 7 })] },
		"edge-top": { sizePt: 11, lines: [...body("F1", 11, ["[[up in the top corner]] the binder stamped a date that nobody can read now."], { x: 4, top: PAGE_HEIGHT_PT - 12 }), ...body("F1", 11, [BODY[0], BODY[5]])] },
	};
}

function pdfEscape(text) {
	return text.replace(/([\\()])/g, "\\$1");
}

function buildStandardPdf(cases, { ink }) {
	const pages = standardPages();
	const objects = [];
	const add = (body) => { objects.push(body); return objects.length; };
	const catalogId = add(null);
	const pagesId = add(null);
	const fontIds = Object.fromEntries(Object.entries(STANDARD_FONTS).map(([name, base]) =>
		[name, add(`<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`)]));
	const fontResources = Object.entries(fontIds).map(([name, id]) => `/${name} ${id} 0 R`).join(" ");
	const pageIds = [];
	for (const entry of cases) {
		const page = pages[entry.id];
		assert.ok(page, `the standard document has no page for "${entry.id}"`);
		const stream = page.lines.map((line) => [
			"BT",
			`/${line.font} ${line.size} Tf`,
			`${line.wordSpacing || 0} Tw`,
			`1 0 0 1 ${line.x.toFixed(2)} ${line.y.toFixed(2)} Tm`,
			...line.parts.map((part) => `${part.target && ink ? "0.82 0 0 rg" : "0 g"} (${pdfEscape(part.text)}) Tj`),
			"ET",
		].join("\n")).join("\n");
		const contentId = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
		pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_WIDTH_PT} ${PAGE_HEIGHT_PT}] /Resources << /Font << ${fontResources} >> >> /Contents ${contentId} 0 R >>`));
	}
	objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
	objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
	const chunks = [Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "latin1")];
	const offsets = [];
	let length = chunks[0].length;
	objects.forEach((body, index) => {
		offsets.push(length);
		const chunk = Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`, "latin1");
		chunks.push(chunk);
		length += chunk.length;
	});
	let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
	xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${length}\n%%EOF\n`;
	chunks.push(Buffer.from(xref, "latin1"));
	return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// Document 2: an HTML page the test browser prints to PDF.
// ---------------------------------------------------------------------------

const PRINTED_SIZES = { short: 11, phrase: 11, line: 11, wrap: 12, serif: 12, mono: 10, small: 7, large: 26, justified: 11, ligature: 12, "edge-right": 11, "edge-bottom": 11, "edge-top": 11 };

function printedHtml(cases, { copy }) {
	// The plain copy has no element around the quoted words, so the browser
	// sets and prints them as part of the line. The ink and bare copies have
	// one, red in the first and black in the second: a browser prints such a
	// phrase as a text run of its own, and those two then differ in colour only.
	const mark = (line) => withTarget(line).map((part) => {
		const text = part.text.replace(/\|/g, "<br>");
		return part.target && copy !== "plain" ? `<span class="q">${text}</span>` : text;
	}).join("");
	const paragraph = (text, style = "") => `<p style="${style}">${mark(text)}</p>`;
	const filler = (from, count) => BODY.slice(from, from + count).join(" ");
	const sans = "font-family:'Helvetica Neue',Arial,'Liberation Sans',sans-serif;";
	const serif = "font-family:Georgia,'Times New Roman','Liberation Serif',serif;";
	const mono = "font-family:Menlo,'Courier New','Liberation Mono',monospace;";
	const pages = {
		short: paragraph(`${filler(0, 2)} The night porter logs each [[zephyr]] that rattles the skylight above the stairs. ${filler(2, 2)}`, `${sans}font-size:11pt`),
		phrase: paragraph(`${filler(1, 2)} On the landing a row of [[quietly jumping lanterns]] marks the way to the stacks. ${filler(4, 2)}`, `${sans}font-size:11pt`),
		line: `${paragraph(filler(0, 1), `${sans}font-size:11pt`)}<p style="${sans}font-size:11pt;white-space:nowrap">${mark("[[Does every highlight sit squarely on the words that it quotes?]]")}</p>${paragraph(filler(3, 2), `${sans}font-size:11pt`)}`,
		wrap: `${paragraph(filler(2, 1), `${serif}font-size:12pt`)}<p style="${serif}font-size:12pt">${mark("Past the cloakroom, where the floor dips, a line of [[bright copper kettles hang|by the open doorway]] and catch whatever sun reaches the back of the building.")}</p>`,
		serif: paragraph(`${filler(3, 1)} The printer's notebook says that good [[typography juggles weight]] against white space. ${filler(0, 2)}`, `${serif}font-size:12pt`),
		mono: paragraph(`Shelf marks are typed, never written by hand, in one size. The old machine sets every [[fixed pitch glyph grid]] in even columns. A ribbon lasts about a month of ordinary catalogue work.`, `${mono}font-size:10pt`),
		small: paragraph(`${filler(4, 1)} 1. Set from the 1962 edition; the [[tiny footnote typeset]] here follows that printing line for line. ${filler(2, 2)}`, `${sans}font-size:7pt`),
		large: `<h1 style="${sans}font-size:26pt;font-weight:700;margin:0 0 14pt">Chapter 4: ${mark("[[Big Display Type]]")}</h1>${paragraph(filler(0, 2), `${sans}font-size:11pt`)}`,
		justified: paragraph(`${filler(5, 1)} The compositor set the page with [[evenly stretched spacing]] to fill the measure, and nobody complained. ${filler(0, 3)}`, `${serif}font-size:11pt;text-align:justify;width:3.4in`),
		ligature: paragraph(`${filler(1, 1)} The new clerk built an [[efficient offline workflow]] for the affiliated offices. ${filler(3, 2)}`, `${serif}font-size:12pt`),
		"edge-right": `${paragraph(filler(1, 2), `${sans}font-size:11pt`)}<p style="${sans}font-size:11pt;position:absolute;right:5px;top:3in;margin:0;white-space:nowrap">${mark("The margin note ends here, set hard [[by the right edge]]")}</p>`,
		"edge-bottom": `${paragraph(filler(3, 2), `${sans}font-size:11pt`)}<p style="${sans}font-size:11pt;position:absolute;left:5px;bottom:4px;margin:0;white-space:nowrap">${mark("A shelf mark runs [[along the bottom edge]] of every page in the register.")}</p>`,
		"edge-top": `<p style="${sans}font-size:11pt;position:absolute;left:4px;top:3px;margin:0;white-space:nowrap">${mark("[[up in the top corner]] the binder stamped a date that nobody can read now.")}</p><div style="height:0.6in"></div>${paragraph(filler(0, 2), `${sans}font-size:11pt`)}`,
	};
	const sections = cases.map((entry) => {
		assert.ok(pages[entry.id], `the printed document has no page for "${entry.id}"`);
		return `<section class="pg">${pages[entry.id]}</section>`;
	}).join("\n");
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Alignment matrix (printed)</title><style>
@page { size: 8.5in 11in; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; color: #000; }
.pg { position: relative; box-sizing: border-box; width: 8.5in; height: 11in; padding: 1in; overflow: hidden; page-break-after: always; break-after: page; }
p { margin: 0 0 9pt; line-height: 1.45; }
.q { color: ${copy === "ink" ? "rgb(209, 0, 0)" : "#000"}; }
</style></head><body>
${sections}
</body></html>`;
}

// ---------------------------------------------------------------------------
// PNG in and out (screenshots are 8-bit RGB or RGBA, not interlaced).
// ---------------------------------------------------------------------------

function decodePng(buffer) {
	let offset = 8;
	let header = null;
	const data = [];
	while (offset < buffer.length) {
		const length = buffer.readUInt32BE(offset);
		const type = buffer.toString("latin1", offset + 4, offset + 8);
		const body = buffer.subarray(offset + 8, offset + 8 + length);
		if (type === "IHDR") header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), bitDepth: body[8], colorType: body[9], interlace: body[12] };
		else if (type === "IDAT") data.push(body);
		else if (type === "IEND") break;
		offset += 12 + length;
	}
	assert.ok(header && header.bitDepth === 8 && (header.colorType === 2 || header.colorType === 6) && header.interlace === 0, "unexpected screenshot format");
	const channels = header.colorType === 6 ? 4 : 3;
	const stride = header.width * channels;
	const raw = inflateSync(Buffer.concat(data));
	const pixels = Buffer.allocUnsafe(stride * header.height);
	let position = 0;
	for (let y = 0; y < header.height; y += 1) {
		const filter = raw[position];
		position += 1;
		const row = y * stride;
		const above = row - stride;
		for (let i = 0; i < stride; i += 1) {
			const left = i >= channels ? pixels[row + i - channels] : 0;
			const up = y > 0 ? pixels[above + i] : 0;
			const upLeft = y > 0 && i >= channels ? pixels[above + i - channels] : 0;
			let value = raw[position + i];
			if (filter === 1) value += left;
			else if (filter === 2) value += up;
			else if (filter === 3) value += (left + up) >> 1;
			else if (filter === 4) {
				const estimate = left + up - upLeft;
				const dl = Math.abs(estimate - left);
				const du = Math.abs(estimate - up);
				const dul = Math.abs(estimate - upLeft);
				value += dl <= du && dl <= dul ? left : du <= dul ? up : upLeft;
			}
			pixels[row + i] = value & 255;
		}
		position += stride;
	}
	return { width: header.width, height: header.height, channels, pixels };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

function pngChunk(type, body) {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(body.length, 0);
	head.write(type, 4, "latin1");
	let crc = 0xffffffff;
	for (const byte of head.subarray(4)) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
	for (const byte of body) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
	const tail = Buffer.alloc(4);
	tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
	return Buffer.concat([head, body, tail]);
}

function cropPng(image, box) {
	const left = Math.max(0, Math.floor(box.left));
	const top = Math.max(0, Math.floor(box.top));
	const width = Math.max(1, Math.min(image.width, Math.ceil(box.right)) - left);
	const height = Math.max(1, Math.min(image.height, Math.ceil(box.bottom)) - top);
	const rows = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			const from = ((top + y) * image.width + left + x) * image.channels;
			image.pixels.copy(rows, y * (width * 3 + 1) + 1 + x * 3, from, from + 3);
		}
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(rows, { level: 6 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

// ---------------------------------------------------------------------------
// Measuring.
// ---------------------------------------------------------------------------

// Where the quoted words are painted: the pixels that are redder in the copy
// with red words than in its all-black twin, both pictured at the same place.
// Colour alone does not say it. On Linux black text is smoothed one colour
// channel at a time and has reddish fringes, which read as red ink; those
// fringes are the same in both copies, so they cancel here.
const redness = (image, at) => image.pixels[at] - (image.pixels[at + 1] + image.pixels[at + 2]) / 2;

function inkMask(inkImage, bareImage) {
	const width = Math.min(inkImage.width, bareImage.width);
	const height = Math.min(inkImage.height, bareImage.height);
	const mask = new Uint8Array(width * height);
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			const redder = redness(inkImage, (y * inkImage.width + x) * inkImage.channels) - redness(bareImage, (y * bareImage.width + x) * bareImage.channels);
			if (redder >= 55) mask[y * width + x] = 1;
		}
	}
	return { width, height, mask };
}

const isInk = (image, x, y) => image.mask[y * image.width + x] === 1;

// The strongest colour cast on a page of black text, inside `area`. Grey
// smoothing gives none; smoothing by colour channel gives a great deal.
function colourCast(image, area) {
	let cast = 0;
	const right = Math.min(image.width, Math.ceil(area.right));
	const bottom = Math.min(image.height, Math.ceil(area.bottom));
	for (let y = Math.max(0, Math.floor(area.top)); y < bottom; y += 1) {
		for (let x = Math.max(0, Math.floor(area.left)); x < right; x += 1) {
			cast = Math.max(cast, Math.abs(redness(image, (y * image.width + x) * image.channels)));
		}
	}
	return cast;
}

// The ink of the quoted words inside `area`, as one box per line of text.
function inkLines(image, area, lineGap) {
	const left = Math.max(0, Math.floor(area.left));
	const right = Math.min(image.width, Math.ceil(area.right));
	const top = Math.max(0, Math.floor(area.top));
	const bottom = Math.min(image.height, Math.ceil(area.bottom));
	const rows = [];
	for (let y = top; y < bottom; y += 1) {
		let first = -1;
		let last = -1;
		let count = 0;
		for (let x = left; x < right; x += 1) {
			if (!isInk(image, x, y)) continue;
			if (first < 0) first = x;
			last = x;
			count += 1;
		}
		if (count) rows.push({ y, first, last, count });
	}
	const lines = [];
	for (const row of rows) {
		const current = lines.at(-1);
		if (current && row.y - current.bottom <= lineGap) {
			current.bottom = row.y + 1;
			current.left = Math.min(current.left, row.first);
			current.right = Math.max(current.right, row.last + 1);
			current.count += row.count;
		} else {
			lines.push({ top: row.y, bottom: row.y + 1, left: row.first, right: row.last + 1, count: row.count });
		}
	}
	// A stray pixel or two is not a line of text.
	return lines.filter((line) => line.count >= 12);
}

// Highlight segments that share a line of text, as one box per line, with the
// widest break between two segments of the line.
function highlightLines(segments) {
	const lines = [];
	for (const segment of [...segments].sort((a, b) => a.top - b.top || a.left - b.left)) {
		const current = lines.find((line) => Math.min(line.bottom, segment.bottom) - Math.max(line.top, segment.top) > 0.5 * Math.min(line.bottom - line.top, segment.bottom - segment.top));
		if (current) {
			current.pieces.push(segment);
			current.left = Math.min(current.left, segment.left);
			current.right = Math.max(current.right, segment.right);
			current.top = Math.min(current.top, segment.top);
			current.bottom = Math.max(current.bottom, segment.bottom);
		} else lines.push({ ...segment, pieces: [segment] });
	}
	for (const line of lines) {
		const pieces = line.pieces.sort((a, b) => a.left - b.left);
		line.gap = 0;
		line.count = 1;
		let reach = pieces[0].right;
		for (const piece of pieces.slice(1)) {
			if (piece.left - reach > 1) line.count += 1;
			line.gap = Math.max(line.gap, piece.left - reach);
			reach = Math.max(reach, piece.right);
		}
		delete line.pieces;
	}
	return lines.sort((a, b) => a.top - b.top);
}

function inkCoverage(image, lines, segments) {
	let inside = 0;
	let total = 0;
	for (const line of lines) {
		for (let y = line.top; y < line.bottom; y += 1) {
			for (let x = line.left; x < line.right; x += 1) {
				if (!isInk(image, x, y)) continue;
				total += 1;
				if (segments.some((segment) => x + 0.5 >= segment.left && x + 0.5 <= segment.right && y + 0.5 >= segment.top && y + 0.5 <= segment.bottom)) inside += 1;
			}
		}
	}
	return total ? inside / total : 0;
}

// All boxes here are in screenshot pixels. `em` is the quoted text's font size
// in the same unit.
function judge({ ink, marks, coverage, em, scale = 1 }) {
	const problems = [];
	const worst = { cut: 0, spill: 0, verticalCut: 0, verticalSpill: 0, gap: 0, pieces: 1 };
	if (!ink.length) problems.push("the quoted words were not found on screen");
	if (ink.length !== marks.length) problems.push(`${marks.length} highlighted line${marks.length === 1 ? "" : "s"} for ${ink.length} line${ink.length === 1 ? "" : "s"} of quoted words`);
	const pairs = Math.min(ink.length, marks.length);
	const edges = [];
	for (let index = 0; index < pairs; index += 1) {
		const words = ink[index];
		const box = marks[index];
		const edge = { left: box.left - words.left, right: box.right - words.right, top: box.top - words.top, bottom: box.bottom - words.bottom };
		edges.push(edge);
		worst.cut = Math.max(worst.cut, edge.left, -edge.right);
		worst.spill = Math.max(worst.spill, -edge.left, edge.right);
		worst.verticalCut = Math.max(worst.verticalCut, edge.top, -edge.bottom);
		worst.verticalSpill = Math.max(worst.verticalSpill, -edge.top, edge.bottom);
		worst.gap = Math.max(worst.gap, box.gap);
		worst.pieces = Math.max(worst.pieces, box.count);
	}
	const limit = (ems) => Math.max(LIMITS.floorPx * scale, ems * em);
	if (worst.cut > limit(LIMITS.cutEm)) problems.push(`starts or ends ${(worst.cut / em).toFixed(2)} em inside the quoted words`);
	if (worst.spill > limit(LIMITS.spillEm)) problems.push(`runs ${(worst.spill / em).toFixed(2)} em past the quoted words`);
	if (worst.verticalCut > limit(LIMITS.verticalCutEm)) problems.push(`sits ${(worst.verticalCut / em).toFixed(2)} em off the line, cutting into the letters`);
	if (worst.verticalSpill > limit(LIMITS.verticalSpillEm)) problems.push(`reaches ${(worst.verticalSpill / em).toFixed(2)} em above or below the line`);
	if (worst.gap > limit(LIMITS.gapEm)) problems.push(`is broken into ${worst.pieces} pieces on one line, ${(worst.gap / em).toFixed(2)} em apart`);
	if (pairs && coverage < LIMITS.coverage) problems.push(`covers ${(coverage * 100).toFixed(0)}% of the quoted words`);
	return { pass: problems.length === 0, problems, worst, edges };
}

// ---------------------------------------------------------------------------
// Browser.
// ---------------------------------------------------------------------------

function findBrowser() {
	for (const candidate of BROWSER_CANDIDATES) if (existsSync(candidate)) return candidate;
	return null;
}

function pickAvailablePort() {
	return new Promise((done, fail) => {
		const server = createServer();
		server.once("error", fail);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => (port > 0 ? done(port) : fail(new Error("Could not allocate a CDP port"))));
		});
	});
}

const HEADLESS = !process.env.ONHAND_TEST_HEADFUL;

// On Linux text is smoothed one colour channel at a time, which gives black
// letters coloured fringes. The quoted words are found by their colour, so the
// browser is asked for plain grey smoothing there, through the system's font
// settings: the browser takes its text smoothing from them, not from a switch.
function greySmoothing(profile) {
	if (process.platform !== "linux") return {};
	const file = join(profile, "alignment-matrix-fonts.conf");
	writeFileSync(file, `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
	<include ignore_missing="yes">/etc/fonts/fonts.conf</include>
	<match target="pattern"><edit name="rgba" mode="assign"><const>none</const></edit></match>
	<match target="font"><edit name="rgba" mode="assign"><const>none</const></edit><edit name="lcdfilter" mode="assign"><const>lcdnone</const></edit></match>
</fontconfig>
`);
	return { FONTCONFIG_FILE: file };
}

function launchBrowser(profile, port, density) {
	return startTestBrowser(findBrowser(), profile, [
		...(HEADLESS ? ["--headless=new"] : []),
		`--load-extension=${EXT_DIR}`,
		`--disable-extensions-except=${EXT_DIR}`,
		`--remote-debugging-port=${port}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--use-mock-keychain",
		`--force-device-scale-factor=${density}`,
		"--window-size=1280,1000",
		// A tab that is not the one in front still draws and keeps its timers.
		"--disable-renderer-backgrounding",
		"--disable-backgrounding-occluded-windows",
		// The same colours and letter shapes wherever this runs.
		"--force-color-profile=srgb",
		"--disable-lcd-text",
		"--font-render-hinting=none",
		// Nothing here needs the network, and a new profile must not reach Onhand's servers.
		"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
		"about:blank",
	], { env: { ...process.env, ...greySmoothing(profile) } });
}

class Cdp {
	constructor(ws) {
		this.ws = ws;
		this.nextId = 1;
		this.pending = new Map();
		ws.on("message", (raw) => {
			const message = JSON.parse(raw);
			const entry = message.id && this.pending.get(message.id);
			if (!entry) return;
			this.pending.delete(message.id);
			clearTimeout(entry.timeout);
			if (message.error) entry.fail(new Error(message.error.message + (message.error.data ? `: ${message.error.data}` : "")));
			else entry.done(message.result);
		});
		const failAll = (reason) => {
			for (const entry of this.pending.values()) { clearTimeout(entry.timeout); entry.fail(new Error(reason)); }
			this.pending.clear();
		};
		ws.on("close", () => failAll("CDP connection closed"));
		ws.on("error", (error) => failAll(`CDP connection failed: ${error?.message || error}`));
	}

	send(method, params = {}, sessionId) {
		return new Promise((done, fail) => {
			const id = this.nextId++;
			const timeout = setTimeout(() => { this.pending.delete(id); fail(new Error(`CDP ${method} timed out`)); }, 30_000);
			this.pending.set(id, { done, fail, timeout });
			this.ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
	}

	close() { this.ws.close(); }
}

async function connectBrowser(port) {
	const startedAt = Date.now();
	for (;;) {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/json/version`);
			if (response.ok) {
				const { webSocketDebuggerUrl } = await response.json();
				const ws = await new Promise((done, fail) => {
					const socket = new WebSocket(webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
					socket.on("open", () => done(socket));
					socket.on("error", fail);
				});
				return new Cdp(ws);
			}
		} catch {}
		if (Date.now() - startedAt > 20_000) throw new Error("Browser CDP endpoint did not come up");
		await delay(250);
	}
}

// An unpacked extension's id depends on the folder it was loaded from, and a
// browser's built-in extensions can have a /background.js worker of their own
// (Edge's do). So each such worker is asked for its manifest, and the one that
// is Onhand's gives the id.
async function discoverExtensionId(cdp) {
	for (let attempt = 0; attempt < 80; attempt += 1) {
		const targets = (await cdp.send("Target.getTargets")).targetInfos;
		for (const target of targets.filter((item) => item.type === "service_worker" && /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(String(item.url || "")))) {
			let sessionId = "";
			try {
				sessionId = (await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
				const manifest = (await cdp.send("Runtime.evaluate", { expression: "chrome.runtime.getManifest()", returnByValue: true }, sessionId)).result?.value;
				if (/^Onhand\b/.test(manifest?.name || "") && manifest.background?.service_worker === "background.js") return new URL(target.url).host;
			} catch {
				// The worker may be restarting while the extension loads.
			} finally {
				if (sessionId) await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
			}
		}
		await delay(250);
	}
	throw new Error("the browser did not load the Onhand extension (its service worker never appeared)");
}

// A tab that draws as it would for a reader. Headless, each tab gets a window
// of its own, so two viewers are both the tab in front of their window: a tab
// behind another one draws nothing on Linux, and a screenshot of it never
// comes. With a real window (ONHAND_TEST_HEADFUL) the tab stays in the
// background and is never brought to the front of the screen.
async function openTab(cdp, url) {
	const { targetId } = await cdp.send("Target.createTarget", HEADLESS ? { url, newWindow: true, width: 1280, height: 1000 } : { url, background: true });
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {});
	const evaluate = async (expression) => {
		const response = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
		if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || "evaluation failed");
		return response.result?.value;
	};
	return { cdp, targetId, sessionId, evaluate, close: () => cdp.send("Target.closeTarget", { targetId }).catch(() => {}) };
}

async function until(check, message, { tries = 200, every = 50 } = {}) {
	for (let attempt = 0; attempt < tries; attempt += 1) {
		const value = await check();
		if (value) return value;
		await delay(every);
	}
	throw new Error(message);
}

async function printToPdf(cdp, url) {
	const tab = await openTab(cdp, url);
	try {
		await until(() => tab.evaluate(`document.readyState === "complete" && document.fonts.status === "loaded" && document.querySelectorAll(".pg").length > 0`), "the page to print did not load");
		const { data } = await cdp.send("Page.printToPDF", {
			printBackground: true, preferCSSPageSize: true, paperWidth: 8.5, paperHeight: 11,
			marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0,
		}, tab.sessionId);
		return Buffer.from(data, "base64");
	} finally {
		await tab.close();
	}
}

// ---------------------------------------------------------------------------
// The viewer.
// ---------------------------------------------------------------------------

const VIEWER_SETTLED = `document.querySelector('#onhand-pdf-status')?.textContent === 'Ready' && !document.querySelector('[data-onhand-pdf-pending="true"]') && (document.querySelector('#viewer')?.style.transform || 'none') === 'none'`;

async function openViewer(cdp, extensionId, pdfUrl, pageCount) {
	const viewer = await openTab(cdp, `chrome-extension://${extensionId}/pdf-viewer.html?url=${encodeURIComponent(pdfUrl)}`);
	let state = null;
	try {
		await until(async () => {
			state = JSON.parse(await viewer.evaluate(`JSON.stringify({
				pages: document.querySelectorAll('.page[data-page-number]').length,
				canvas: document.querySelector('.page[data-page-number="1"] canvas')?.width || 0,
				error: document.querySelector('.onhand-pdf-error')?.textContent || '',
				status: document.querySelector('#onhand-pdf-status')?.textContent || '',
				address: location.origin + location.pathname,
				ready: document.readyState,
				visibility: document.visibilityState,
				size: innerWidth + 'x' + innerHeight
			})`));
			if (state.error) throw new Error(`PDF viewer error: ${state.error}`);
			return state.pages === pageCount && state.canvas > 0;
		}, "the PDF viewer did not show the document", { tries: 300 });
	} catch (error) {
		// What the viewer tab held when the wait gave up, so a failure on another machine can be read from its log.
		throw new Error(`${error?.message || error} (expected ${pageCount} pages; the tab had ${JSON.stringify(state)})`);
	}
	return viewer;
}

async function pdfToolkit(viewer, methodName, args = []) {
	return await viewer.evaluate(`(async () => {
		const sourceUrl = new URL(location.href).searchParams.get('url');
		const key = 'onhandInlinePdfViewerBridge:' + encodeURIComponent(sourceUrl);
		const stored = await chrome.storage.session.get(key);
		const token = stored[key] || crypto.randomUUID();
		if (!stored[key]) await chrome.storage.session.set({ [key]: token });
		return await new Promise((done, fail) => {
			const channel = new MessageChannel();
			const timeout = setTimeout(() => { channel.port1.close(); fail(new Error('PDF toolkit timed out')); }, 15000);
			channel.port1.onmessage = ({ data }) => {
				clearTimeout(timeout);
				channel.port1.close();
				if (data.ok) done(data.value);
				else fail(new Error(data.error));
			};
			window.postMessage({ type: 'onhand-pdf-viewer-bridge-command', token, sourceUrl,
				command: 'page-toolkit-method', methodName: ${JSON.stringify(methodName)}, args: ${JSON.stringify(args)}
			}, '*', [channel.port2]);
		});
	})()`);
}

async function settle(viewer) {
	await until(() => viewer.evaluate(VIEWER_SETTLED), "the PDF viewer did not finish drawing", { tries: 400 });
	await viewer.evaluate(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
}

async function setZoom(viewer, zoom) {
	await viewer.evaluate(`(() => { const input = document.querySelector('#onhand-pdf-page'); input.value = '1'; input.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#onhand-pdf-zoom-value').click(); })()`);
	await delay(400);
	await settle(viewer);
	const button = zoom.steps > 0 ? "#onhand-pdf-zoom-in" : "#onhand-pdf-zoom-out";
	for (let step = 0; step < Math.abs(zoom.steps); step += 1) {
		const before = await viewer.evaluate(`document.querySelector('#onhand-pdf-zoom-value').textContent`);
		await viewer.evaluate(`document.querySelector(${JSON.stringify(button)}).click()`);
		await until(() => viewer.evaluate(`document.querySelector('#onhand-pdf-zoom-value').textContent !== ${JSON.stringify(before)}`), "the zoom did not change");
		await delay(250);
		await settle(viewer);
	}
	return String(await viewer.evaluate(`document.querySelector('#onhand-pdf-zoom-value').textContent`));
}

async function screenshot(viewer) {
	// Headless there is no screen to come to the front of; this only makes the tab the one that draws.
	if (HEADLESS) await viewer.cdp.send("Page.bringToFront", {}, viewer.sessionId).catch(() => {});
	const { data } = await viewer.cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, viewer.sessionId);
	return decodePng(Buffer.from(data, "base64"));
}

// Drags from the first line to the last, down the blank margin beside them and
// back up over the text, and says where the selection was not level with the
// pointer. A page's blank space is where a browser left alone loses it.
async function selectionDragProblems(viewer) {
	if (HEADLESS) await viewer.cdp.send("Page.bringToFront", {}, viewer.sessionId).catch(() => {});
	const runs = `[...document.querySelectorAll('.page[data-page-number="1"] .textLayer span')].filter((run) => !run.childElementCount && run.textContent.trim())`;
	const lines = JSON.parse(await viewer.evaluate(`JSON.stringify(${runs}.map((run) => { const r = run.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }).filter((r) => r.top > 60 && r.bottom < innerHeight - 10))`));
	assert.ok(lines.length > 4, "the first page should have lines to select");
	const first = lines[0];
	const last = lines.reduce((low, line) => (line.bottom > low.bottom ? line : low));
	const middle = (line) => (line.top + line.bottom) / 2;
	const beside = Math.max(...lines.map((line) => line.right)) + 12;
	const start = { x: first.left + 20, y: middle(first) };
	const stops = [start, { x: beside, y: middle(first) }, { x: beside, y: middle(last) }, { x: last.left + 20, y: middle(last) }, start];
	const mouse = (type, point, buttons) => viewer.cdp.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", buttons, clickCount: 1 }, viewer.sessionId);
	const problems = [];
	await viewer.evaluate("getSelection().removeAllRanges()");
	await mouse("mousePressed", start, 1);
	for (let leg = 1; leg < stops.length; leg += 1) {
		for (let step = 1; step <= 10; step += 1) {
			const point = { x: stops[leg - 1].x + ((stops[leg].x - stops[leg - 1].x) * step) / 10, y: stops[leg - 1].y + ((stops[leg].y - stops[leg - 1].y) * step) / 10 };
			await mouse("mouseMoved", point, 1);
			const wrong = JSON.parse(await viewer.evaluate(`(() => {
				const selection = getSelection();
				const range = selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
				return JSON.stringify(${runs}.filter((run) => {
					const r = run.getBoundingClientRect();
					const selected = Boolean(range) && range.intersectsNode(run);
					const passed = r.top > ${start.y} && r.bottom < ${point.y} - r.height;
					return selected ? r.top > ${point.y} + r.height : passed;
				}).length);
			})()`));
			if (wrong) problems.push(`${wrong} lines wrong with the pointer at ${Math.round(point.x)}, ${Math.round(point.y)}`);
		}
	}
	await mouse("mouseReleased", start, 0);
	const left = await viewer.evaluate(`document.querySelectorAll('.onhand-pdf-selection-backdrop').length`);
	if (left) problems.push(`${left} helper boxes left behind`);
	await viewer.evaluate("getSelection().removeAllRanges()");
	return problems;
}

const NEXT_FRAME = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`;

// Asks the viewer to highlight a quote, as Onhand does for an answer, and
// reads where the highlight and its page are once the page has stopped moving.
async function highlightQuote(viewer, quote) {
	await pdfToolkit(viewer, "clearAnnotations").catch(() => {});
	const mark = await pdfToolkit(viewer, "highlightText", [quote, {}]);
	await delay(150);
	await settle(viewer);
	let geometry = null;
	await until(async () => {
		const next = await viewer.evaluate(`(() => {
			const id = ${JSON.stringify(String(mark.annotationId))};
			const mark = document.querySelector('[data-onhand-pdf-highlight-container][data-onhand-annotation-id="' + id + '"]') || document.querySelector('[data-onhand-annotation-id="' + id + '"]');
			if (!mark) return '';
			const page = mark.closest('.page');
			const box = (element) => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
			const segments = [...mark.querySelectorAll('[data-onhand-pdf-highlight-segment]')].map(box);
			const middle = segments[0] ? { x: (segments[0].left + segments[0].right) / 2, y: (segments[0].top + segments[0].bottom) / 2 } : null;
			const run = middle ? document.elementsFromPoint(middle.x, middle.y).find((element) => element.closest('.textLayer') && element.childElementCount === 0 && element.textContent.trim()) : null;
			return JSON.stringify({ segments, page: box(page), pageNumber: Number(page.dataset.pageNumber), width: innerWidth,
				runLength: run ? run.textContent.length : 0 });
		})()`);
		const same = next && next === geometry;
		geometry = next;
		return same;
	}, "the highlight did not come to rest", { tries: 80 });
	return { mark, state: JSON.parse(geometry) };
}

// Boxes measured from the top left corner of their page, in screenshot pixels,
// so the two copies of a document can be compared wherever each has scrolled.
const onPage = (box, page, scale) => ({ left: (box.left - page.left) * scale, top: (box.top - page.top) * scale, right: (box.right - page.left) * scale, bottom: (box.bottom - page.top) * scale });
const shifted = (box, dx, dy) => ({ ...box, left: box.left + dx, right: box.right + dx, top: box.top + dy, bottom: box.bottom + dy });

const HIDE_HIGHLIGHTS = `(() => {
	const style = document.createElement('style');
	style.id = 'alignment-matrix-hide';
	style.textContent = '[data-onhand-pdf-highlight-container], [data-onhand-note-for] { visibility: hidden !important; }';
	document.head.append(style);
})()`;

// Scrolls a viewer until its page is where `target` is in the other viewer.
// Returns the page's box, or null when it cannot be put there.
async function lineUp(viewer, pageNumber, target) {
	const read = (move) => viewer.evaluate(`(() => {
		const page = document.querySelector('.page[data-page-number="${pageNumber}"]');
		if (!page) return '';
		const move = ${JSON.stringify(move)};
		if (move) {
			let scroller = page.parentElement;
			while (scroller && scroller !== document.documentElement && !(/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight + 1)) scroller = scroller.parentElement;
			(scroller && scroller !== document.documentElement ? scroller : document.scrollingElement).scrollBy({ left: move.left, top: move.top, behavior: 'instant' });
		}
		const r = page.getBoundingClientRect();
		return JSON.stringify({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
	})()`);
	const drawn = () => until(() => viewer.evaluate(`(document.querySelector('.page[data-page-number="${pageNumber}"] canvas')?.width || 0) > 0 && ${VIEWER_SETTLED}`), "the page was not drawn after scrolling to it", { tries: 400 });
	let box = JSON.parse((await read(null)) || "null");
	for (let attempt = 0; box && attempt < 4; attempt += 1) {
		const off = { left: box.left - target.left, top: box.top - target.top };
		if (Math.abs(off.left) < 0.02 && Math.abs(off.top) < 0.02) {
			await drawn();
			return Math.abs(box.right - target.right) < 0.05 && Math.abs(box.bottom - target.bottom) < 0.05 ? box : null;
		}
		box = JSON.parse((await read(off)) || "null");
		await drawn();
		await viewer.evaluate(NEXT_FRAME);
		// Drawing a page that had only a placeholder can move the ones after it.
		box = JSON.parse((await read(null)) || "null");
	}
	return null;
}

async function measureCell(plainViewer, inkViewer, bareViewer, entry, sizePt, density) {
	// 1. Where the quoted words are painted. The copy with red words is asked
	// for the same highlight only to bring them into view; the highlights are
	// hidden before the two pictures are taken.
	let inked;
	let marked;
	try {
		[inked, marked] = await Promise.all([highlightQuote(inkViewer, entry.quote), highlightQuote(plainViewer, entry.quote)]);
	} catch (error) {
		return { pass: false, problems: [`the viewer could not highlight it: ${String(error?.message || error).slice(0, 140)}`] };
	}
	if (marked.state.pageNumber !== inked.state.pageNumber) {
		return { pass: false, problems: [`highlighted on page ${marked.state.pageNumber}; the quoted words are on page ${inked.state.pageNumber}`] };
	}
	// The ink and bare copies are pictured with their page where the plain
	// copy has it, so that one picture can be taken from the other and the
	// result compared with the highlight.
	const [inkPageBox, barePageBox] = await Promise.all([inkViewer, bareViewer].map((viewer) => lineUp(viewer, marked.state.pageNumber, marked.state.page)));
	if (!inkPageBox || !barePageBox) return { pass: false, problems: ["the copies of the page could not be brought to the same place on screen"] };
	await inkViewer.evaluate(HIDE_HIGHLIGHTS);
	await Promise.all([inkViewer.evaluate(NEXT_FRAME), bareViewer.evaluate(NEXT_FRAME)]);
	const inkImage = await screenshot(inkViewer);
	const bareImage = await screenshot(bareViewer);
	await inkViewer.evaluate(`document.querySelector('#alignment-matrix-hide')?.remove()`);
	// The screenshot's own scale, in case the browser ignored the density asked for.
	const scale = inkImage.width / inked.state.width;
	const inkPage = { left: inkPageBox.left * scale, top: inkPageBox.top * scale, right: inkPageBox.right * scale, bottom: inkPageBox.bottom * scale };
	const em = sizePt * ((inkPage.right - inkPage.left) / PAGE_WIDTH_PT);
	const inkPixels = inkMask(inkImage, bareImage);
	const cast = colourCast(bareImage, inkPage);
	// Rows of ink belong to one line unless empty rows part them. Small type
	// leaves a single empty row between two lines, so there one is enough;
	// larger type may have one inside a line, between a dot and its letter.
	const inkOnScreen = inkLines(inkPixels, inkPage, em < 8 ? 0 : Math.max(1, Math.round(em * 0.12)));
	const ink = inkOnScreen.map((line) => shifted(line, -inkPage.left, -inkPage.top));

	// 2. Where the highlight is drawn on the all-black copy.
	await plainViewer.evaluate(NEXT_FRAME);
	const markedImage = await screenshot(plainViewer);
	const segments = marked.state.segments.map((segment) => onPage(segment, marked.state.page, scale));
	const marks = highlightLines(segments);
	// Ink within the pixel floor of the highlight counts as covered, as it does for the edges.
	const reach = LIMITS.floorPx * scale;
	const coverage = inkCoverage(inkPixels, inkOnScreen, segments.map((segment) => shifted({ left: segment.left - reach, top: segment.top - reach, right: segment.right + reach, bottom: segment.bottom + reach }, inkPage.left, inkPage.top)));
	const verdict = judge({ ink, marks, coverage, em, scale });

	// 3. The picture: the highlight as a reader sees it, on black text.
	const all = [...ink, ...marks];
	const pad = Math.max(14 * scale, em * 1.2);
	const dx = marked.state.page.left * scale;
	const dy = marked.state.page.top * scale;
	const area = all.length ? {
		left: Math.min(...all.map((box) => box.left)) + dx - pad, top: Math.min(...all.map((box) => box.top)) + dy - pad,
		right: Math.max(...all.map((box) => box.right)) + dx + pad, bottom: Math.max(...all.map((box) => box.bottom)) + dy + pad,
	} : null;
	const crop = area ? cropPng(markedImage, area) : null;
	// For a cell that fails, what the test itself compared: the two pictures
	// the quoted words were found from, and how each copy's page was drawn.
	let seen = null;
	if (!verdict.pass && area) {
		const drawing = (viewer) => viewer.evaluate(`(() => {
			const page = document.querySelector('.page[data-page-number="${marked.state.pageNumber}"]');
			const canvas = page?.querySelector('canvas');
			return JSON.stringify({ raster: page?.getAttribute('data-onhand-pdf-raster-scale'), output: page?.getAttribute('data-onhand-pdf-output-scale'), pending: page?.getAttribute('data-onhand-pdf-pending') || '',
				canvas: canvas ? canvas.width + 'x' + canvas.height : '', shown: canvas ? canvas.style.width + ' ' + canvas.style.height : '', canvases: page ? page.querySelectorAll('canvas').length : 0,
				top: Math.round((page?.getBoundingClientRect().top || 0) * 100) / 100, view: innerWidth + 'x' + innerHeight });
		})()`).then(JSON.parse).catch(() => null);
		seen = { inkCrop: cropPng(inkImage, area), bareCrop: cropPng(bareImage, area), drawing: { plain: await drawing(plainViewer), ink: await drawing(inkViewer), bare: await drawing(bareViewer) } };
	}
	return { ...verdict, coverage, em, scale, density, ink, marks, crop, seen, cast, pageNumber: marked.state.pageNumber, runLength: marked.state.runLength,
		approximate: Boolean(marked.mark.approximate || marked.mark.fallback === "approximate"), matchedText: String(marked.mark.matchedText || marked.mark.text || "") };
}

// ---------------------------------------------------------------------------
// Report.
// ---------------------------------------------------------------------------

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function reportHtml(cells, meta) {
	const failed = cells.filter((cell) => !cell.pass).length;
	const groups = new Map();
	for (const cell of cells) {
		const key = `${cell.document} · screen density ${cell.density}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(cell);
	}
	const number = (value, em) => `${(value / em).toFixed(2)} em`;
	const sections = [...groups].map(([title, group]) => {
		const zooms = [...new Set(group.map((cell) => cell.zoomId))];
		const rows = [...new Set(group.map((cell) => cell.caseId))].map((caseId) => {
			const first = group.find((cell) => cell.caseId === caseId);
			const cellsHtml = zooms.map((zoomId) => {
				const cell = group.find((item) => item.caseId === caseId && item.zoomId === zoomId);
				if (!cell) return "<td></td>";
				const figures = cell.worst ? `cut ${number(cell.worst.cut, cell.em)} · past ${number(cell.worst.spill, cell.em)} · up/down ${number(Math.max(cell.worst.verticalCut, 0), cell.em)} / ${number(cell.worst.verticalSpill, cell.em)} · covers ${(cell.coverage * 100).toFixed(0)}%${cell.worst.pieces > 1 ? ` · ${cell.worst.pieces} pieces on a line` : ""}` : "";
				return `<td class="${cell.pass ? "pass" : "fail"}">
					${cell.file ? `<img src="${escapeHtml(cell.file)}" style="width:${Math.round(cell.cropWidth / cell.scale)}px" alt="">` : ""}
					${cell.seenFiles ? `<div class="figures">What the test compared, red words then black:</div><img src="${escapeHtml(cell.seenFiles.ink)}" style="width:${Math.round(cell.cropWidth / cell.scale)}px" alt=""><img src="${escapeHtml(cell.seenFiles.bare)}" style="width:${Math.round(cell.cropWidth / cell.scale)}px" alt="">` : ""}
					<div class="verdict">${cell.pass ? "Pass" : "Fail"} <span>${escapeHtml(cell.zoomText)}</span></div>
					<div class="figures">${figures}</div>
					${cell.problems.map((problem) => `<div class="problem">${escapeHtml(problem)}</div>`).join("")}
				</td>`;
			}).join("");
			return `<tr><th>${escapeHtml(first.caseLabel)}<small>“${escapeHtml(first.quote)}”</small></th>${cellsHtml}</tr>`;
		}).join("\n");
		return `<h2>${escapeHtml(title)}</h2><table><thead><tr><th></th>${zooms.map((zoomId) => `<th>${escapeHtml(group.find((cell) => cell.zoomId === zoomId).zoomLabel)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
	}).join("\n");
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PDF highlight alignment</title><style>
body { font: 14px/1.45 system-ui, sans-serif; margin: 24px; color: #222; background: #fafafa; }
h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 32px 0 8px; }
p.lede { margin: 0 0 4px; color: #555; max-width: 70em; }
table { border-collapse: collapse; } th, td { border: 1px solid #ddd; padding: 8px; vertical-align: top; text-align: left; background: #fff; }
th small { display: block; font-weight: 400; color: #666; max-width: 16em; }
td img { display: block; max-width: 520px; height: auto; border: 1px solid #eee; margin-bottom: 6px; }
td.fail { background: #fff1f0; } .verdict { font-weight: 600; } .verdict span { font-weight: 400; color: #666; }
td.fail .verdict { color: #b42318; } td.pass .verdict { color: #1a7f37; }
.figures { color: #555; font-size: 12px; } .problem { color: #b42318; font-size: 12px; }
</style></head><body>
<h1>PDF highlight alignment: ${failed ? `${failed} of ${cells.length} cells fail` : `all ${cells.length} cells pass`}</h1>
<p class="lede">Each picture is what a reader sees: the highlight Onhand drew for the quote. The figures compare it with the ink of the same words, found on a copy of the page that prints them in red. “Cut” is how far the highlight starts or ends inside the quoted words, “past” how far it runs onto their neighbours, both in ems of the quoted text.</p>
<p class="lede">${escapeHtml(meta)}</p>
${sections}
</body></html>`;
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
	const options = { out: resolve(REPO_ROOT, "tmp/pdf-highlight-alignment"), cases: null, zooms: null, densities: [1, 2], documents: null, jobs: HEADLESS ? Math.min(3, Math.max(1, Math.floor(availableParallelism() / 2))) : 1, sliceResult: "", selection: true };
	for (let index = 0; index < argv.length; index += 1) {
		const value = () => String(argv[++index] || "").split(",").map((item) => item.trim()).filter(Boolean);
		if (argv[index] === "--out") options.out = resolve(String(argv[++index] || ""));
		else if (argv[index] === "--case") options.cases = value();
		else if (argv[index] === "--zoom") options.zooms = value();
		else if (argv[index] === "--density") options.densities = value().map(Number);
		else if (argv[index] === "--document") options.documents = value();
		else if (argv[index] === "--jobs") options.jobs = Math.max(1, Number(argv[++index]) || 1);
		// Used by this script when it starts itself for one slice: where to leave
		// the result, and that another slice covers selecting text.
		else if (argv[index] === "--slice-result") options.sliceResult = resolve(String(argv[++index] || ""));
		else if (argv[index] === "--no-selection") options.selection = false;
		else throw new Error(`Unknown option: ${argv[index]}`);
	}
	return options;
}

// What there is to measure under these options.
function planned(options) {
	const cases = CASES.filter((entry) => !options.cases || options.cases.includes(entry.id));
	const zooms = ZOOMS.filter((zoom) => !options.zooms || options.zooms.includes(zoom.id));
	assert.ok(cases.length && zooms.length && options.densities.length, "nothing to run");
	const documents = [
		{ id: "standard", label: "Standard fonts (not embedded)", cases: cases.filter((entry) => !entry.documents || entry.documents.includes("standard")), sizes: Object.fromEntries(Object.entries(standardPages()).map(([id, page]) => [id, page.sizePt])) },
		{ id: "printed", label: "Printed from a web page (embedded fonts)", cases: cases.filter((entry) => !entry.documents || entry.documents.includes("printed")), sizes: PRINTED_SIZES },
	].filter((item) => item.cases.length && (!options.documents || options.documents.includes(item.id)));
	return { cases, zooms, documents };
}

// One slice in a process of its own: this script again, with one document, one
// density and one zoom. A process each, because reading the pictures is work
// for the processor and would otherwise queue up behind itself.
async function measureSlice(options, slice, folder) {
	const result = join(folder, "slice.json");
	const args = [fileURLToPath(import.meta.url), "--jobs", "1", "--document", slice.document, "--density", String(slice.density), "--zoom", slice.zoom, "--out", folder, "--slice-result", result];
	if (options.cases) args.push("--case", options.cases.join(","));
	if (!slice.selection) args.push("--no-selection");
	const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
	const stop = () => child.kill();
	process.once("exit", stop);
	let output = "";
	for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
	const [code] = await once(child, "close");
	process.off("exit", stop);
	const measured = await readFile(result, "utf8").then(JSON.parse).catch(() => null);
	if (!measured) throw new Error(`the slice ${slice.document} x${slice.density} ${slice.zoom} did not finish (exit ${code}):\n${output.trim()}`);
	process.stdout.write(output);
	return measured;
}

async function measureSideBySide(options, { zooms, documents }) {
	const slices = options.densities.flatMap((density) => documents.flatMap((item) => zooms.map((zoom, index) => ({ density, document: item.id, zoom: zoom.id, selection: index === 0 }))));
	const parts = await mkdtemp(join(tmpdir(), "onhand-pdf-alignment-slices-"));
	const results = [];
	let next = 0;
	let failure = null;
	const worker = async () => {
		while (next < slices.length) {
			const index = next++;
			const folder = join(parts, String(index));
			try {
				results[index] = await measureSlice(options, slices[index], folder);
				for (const name of await readdir(folder)) if (name.endsWith(".png")) await copyFile(join(folder, name), join(options.out, name));
			} catch (error) {
				failure ??= error;
				next = slices.length;
			}
		}
	};
	try {
		await rm(options.out, { recursive: true, force: true });
		await mkdir(options.out, { recursive: true });
		await Promise.all(Array.from({ length: Math.min(options.jobs, slices.length) }, worker));
		// Only now: the slices still under way at a failure write to this folder too.
		if (failure) throw failure;
	} finally {
		await rm(parts, { recursive: true, force: true }).catch(() => {});
	}
	return { cells: results.flatMap((result) => result.cells), dragProblems: results.flatMap((result) => result.dragProblems), skippedPrinted: results.map((result) => result.skippedPrinted).find(Boolean) || "" };
}

async function measureInTurn(options, { zooms, documents }) {
	const files = new Map();
	// Each document three times. "plain" is all black and gets the highlight.
	// "ink" has the quoted words in red, and "bare" is the ink copy with those
	// words black: the same text runs, so the two differ in colour and nothing
	// else. The hand-built document has the same runs in every copy.
	for (const copy of COPIES) {
		files.set(`/standard-${copy}.pdf`, { type: "application/pdf", body: buildStandardPdf(documents.find((item) => item.id === "standard")?.cases || [], { ink: copy === "ink" }) });
		files.set(`/printed-${copy}.html`, { type: "text/html; charset=utf-8", body: Buffer.from(printedHtml(documents.find((item) => item.id === "printed")?.cases || [], { copy })) });
	}
	const server = http.createServer((request, response) => {
		const file = files.get(String(request.url || "").split("?")[0]);
		if (!file) { response.writeHead(404); response.end(); return; }
		response.writeHead(200, { "Content-Type": file.type, "Content-Length": file.body.length, "Cache-Control": "no-store" });
		response.end(file.body);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const origin = `http://127.0.0.1:${server.address().port}`;

	await rm(options.out, { recursive: true, force: true });
	await mkdir(options.out, { recursive: true });
	const cells = [];
	let skippedPrinted = "";
	const dragProblems = [];
	try {
		for (const density of options.densities) {
			const profile = await mkdtemp(join(tmpdir(), "onhand-pdf-alignment-"));
			const port = await pickAvailablePort();
			const browser = launchBrowser(profile, port, density);
			let cdp = null;
			try {
				cdp = await connectBrowser(port);
				const extensionId = await discoverExtensionId(cdp);
				if (documents.some((item) => item.id === "printed") && !files.has("/printed-bare.pdf") && !skippedPrinted) {
					try {
						for (const copy of COPIES) files.set(`/printed-${copy}.pdf`, { type: "application/pdf", body: await printToPdf(cdp, `${origin}/printed-${copy}.html`) });
					} catch (error) {
						skippedPrinted = String(error?.message || error);
					}
				}
				for (const item of documents) {
					if (item.id === "printed" && !files.has("/printed-bare.pdf")) continue;
					const viewer = await openViewer(cdp, extensionId, `${origin}/${item.id}-plain.pdf`, item.cases.length);
					const inkViewer = await openViewer(cdp, extensionId, `${origin}/${item.id}-ink.pdf`, item.cases.length);
					const bareViewer = await openViewer(cdp, extensionId, `${origin}/${item.id}-bare.pdf`, item.cases.length);
					if (item.id === "standard" && options.selection) {
						const drag = await selectionDragProblems(bareViewer);
						console.log(`${drag.length ? "FAIL" : "pass"}  ${item.id.padEnd(8)} x${density}  selecting text with the mouse${drag.length ? `  — off at ${drag.length} of 40 steps, first: ${drag[0]}` : ""}`);
						dragProblems.push(...drag);
					}
					for (const zoom of zooms) {
						const [zoomText, ...others] = await Promise.all([viewer, inkViewer, bareViewer].map((each) => setZoom(each, zoom)));
						for (const other of others) assert.equal(other, zoomText, "the copies should be at the same zoom");
						for (const entry of item.cases) {
							const result = await measureCell(viewer, inkViewer, bareViewer, entry, item.sizes[entry.id], density);
							const cell = { document: item.label, documentId: item.id, density, zoomId: zoom.id, zoomLabel: zoom.label, zoomText, caseId: entry.id, caseLabel: entry.label, quote: entry.quote, ...result };
							if (result.crop) {
								cell.file = `${item.id}-x${density}-${zoom.id}-${entry.id}.png`;
								cell.cropWidth = result.crop.readUInt32BE(16);
								await writeFile(join(options.out, cell.file), result.crop);
							}
							if (result.seen) {
								cell.seenFiles = { ink: cell.file.replace(/\.png$/, "-ink.png"), bare: cell.file.replace(/\.png$/, "-bare.png") };
								await writeFile(join(options.out, cell.seenFiles.ink), result.seen.inkCrop);
								await writeFile(join(options.out, cell.seenFiles.bare), result.seen.bareCrop);
								cell.drawing = result.seen.drawing;
							}
							delete cell.crop;
							delete cell.seen;
							cells.push(cell);
							const figures = cell.worst ? `cut ${(cell.worst.cut / cell.em).toFixed(2)} em, past ${(cell.worst.spill / cell.em).toFixed(2)} em, covers ${(cell.coverage * 100).toFixed(0)}%${cell.worst.pieces > 1 ? `, ${cell.worst.pieces} pieces` : ""}` : "";
							console.log(`${cell.pass ? "pass" : "FAIL"}  ${item.id.padEnd(8)} x${density}  ${zoomText.padStart(4)}  ${entry.id.padEnd(11)}  ${figures}${cell.pass ? "" : `  — ${cell.problems.join("; ")}`}`);
						}
					}
					await viewer.close();
					await inkViewer.close();
					await bareViewer.close();
				}
			} finally {
				cdp?.close();
				await stopTestBrowser(browser);
				await removeTestProfile(profile);
			}
		}
	} finally {
		server.closeAllConnections?.();
		await new Promise((done) => server.close(done));
	}
	return { cells, dragProblems, skippedPrinted };
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (!findBrowser()) {
		console.log("PDF highlight alignment: SKIP (no Chromium/Helium binary found; set ONHAND_TEST_BROWSER)");
		return;
	}
	const plan = planned(options);
	const { cells, dragProblems, skippedPrinted } = await (options.jobs > 1 ? measureSideBySide : measureInTurn)(options, plan);
	if (options.sliceResult) {
		await writeFile(options.sliceResult, JSON.stringify({ cells, dragProblems, skippedPrinted }));
		return;
	}

	const failed = cells.filter((cell) => !cell.pass);
	const meta = `Limits: cut ${LIMITS.cutEm} em, past ${LIMITS.spillEm} em, vertical ${LIMITS.verticalCutEm} / ${LIMITS.verticalSpillEm} em, a break of ${LIMITS.gapEm} em, each at least ${LIMITS.floorPx} CSS px, coverage ${LIMITS.coverage * 100}%.${skippedPrinted ? ` The printed document was skipped: ${skippedPrinted}` : ""}`;
	await writeFile(join(options.out, "index.html"), reportHtml(cells, meta));
	await writeFile(join(options.out, "cells.json"), JSON.stringify(cells.map(({ ink, marks, ...cell }) => ({ ...cell, ink, marks })), null, "\t"));
	console.log(`\nPictures and table: ${join(options.out, "index.html")}`);
	if (skippedPrinted) console.log(`The printed document was skipped: ${skippedPrinted}`);
	// 0 to 255. Grey smoothing leaves black text without colour; a high figure
	// means coloured fringes, which this test can mistake for the red words.
	const cast = Math.max(0, ...cells.map((cell) => cell.cast || 0));
	console.log(`Strongest colour cast on black text: ${Math.round(cast)}${cast > 40 ? " (text is smoothed by colour channel here; the quoted words may be misread)" : ""}`);
	if (failed.length || dragProblems.length) {
		console.error(`PDF highlight alignment: FAIL — ${failed.length} of ${cells.length} cells${dragProblems.length ? "; selecting text with the mouse" : ""}`);
		process.exitCode = 1;
	} else {
		console.log(`PDF highlight alignment: PASS (${cells.length} cells)`);
	}
}

let overallTimeout = null;
await Promise.race([
	main(),
	new Promise((_, fail) => { overallTimeout = setTimeout(() => fail(new Error(`timed out after ${OVERALL_TIMEOUT_MS} ms`)), OVERALL_TIMEOUT_MS); }),
])
	.catch((error) => {
		console.error(`PDF highlight alignment: FAIL — ${error?.stack || error?.message || error}`);
		// main() may still be waiting on the browser after a timeout.
		process.exit(1);
	})
	.finally(() => {
		if (overallTimeout !== null) clearTimeout(overallTimeout);
	});
