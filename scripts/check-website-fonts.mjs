#!/usr/bin/env node
// GOOD TEST: failed on six broken copies of the website and three wrong font splits made on purpose, 2026-12.

// Checks the website's font setup, so a page does not flash a stand-in font:
// every font the stylesheet names exists, every preload on a page points at
// one of them in the form a browser reuses (not fetches twice), a face split
// over two files gives each character to one of them, and the host is told to
// cache font files for a long time.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const WEBSITE_DIR = join(process.cwd(), "website");

const css = await readFile(join(WEBSITE_DIR, "style.css"), "utf8");
const faces = [...css.matchAll(/@font-face\{[^}]*\}/g)].map(([rule]) => rule);
const fontFiles = new Set(faces.map((rule) => rule.match(/src:url\("\.\/(fonts\/[^"]+)"\)/)?.[1]));
assert.ok(faces.length > 0 && !fontFiles.has(undefined), "every @font-face in style.css should name a file in ./fonts/");
for (const file of fontFiles) assert.ok(existsSync(join(WEBSITE_DIR, file)), `style.css names ${file}, which does not exist`);
for (const rule of faces) assert.match(rule, /font-display:swap/, "every @font-face should keep font-display:swap, so text is never invisible");

// A face split over two files (the small Latin file and the whole font) must hand
// every character to exactly one of them: a gap sends that character to another
// family, an overlap fetches the whole font for text the small file covers.
const ranges = (rule) => (rule.match(/unicode-range:([^;}]+)/)?.[1] || "U+0-10FFFF").split(",").map((range) => {
	const [from, to = from] = range.trim().replace(/^U\+/i, "").split("-");
	return [parseInt(from, 16), parseInt(to, 16)];
});
const byFace = new Map();
for (const rule of faces) {
	const face = ["font-family", "font-style", "font-weight"].map((property) => rule.match(new RegExp(`${property}:([^;}]+)`))?.[1]).join(" ");
	byFace.set(face, [...(byFace.get(face) || []), ...ranges(rule)]);
}
for (const [face, list] of byFace) {
	let next = 0;
	for (const [from, to] of list.sort((a, b) => a[0] - b[0])) {
		assert.equal(from, next, `${face}: the unicode-range lists should cover every character once (gap or overlap at U+${next.toString(16).toUpperCase().padStart(4, "0")})`);
		next = to + 1;
	}
	assert.equal(next, 0x110000, `${face}: the unicode-range lists should reach U+10FFFF`);
}

const pages = (await readdir(WEBSITE_DIR)).filter((name) => name.endsWith(".html"));
let preloads = 0;
for (const fileName of pages) {
	const { document } = new JSDOM(await readFile(join(WEBSITE_DIR, fileName), "utf8")).window;
	const links = [...document.querySelectorAll('link[rel="preload"][as="font"]')];
	assert.ok(links.length > 0, `${fileName} should preload the fonts of its first screen`);
	for (const link of links) {
		const href = link.getAttribute("href") || "";
		assert.ok(fontFiles.has(href.replace(/^\.\//, "")), `${fileName} preloads ${href}, which style.css does not use`);
		// A font preload without crossorigin is fetched a second time by the stylesheet.
		assert.ok(link.hasAttribute("crossorigin"), `${fileName}: the preload of ${href} needs the crossorigin attribute`);
		assert.equal(link.getAttribute("type"), "font/woff2", `${fileName}: the preload of ${href} needs type="font/woff2"`);
		preloads++;
	}
	const stylesheet = document.querySelector('link[rel="stylesheet"][href="./style.css"]');
	assert.ok(stylesheet && links.every((link) => link.compareDocumentPosition(stylesheet) & 4), `${fileName}: font preloads belong before the stylesheet`);
}

const { headers = [] } = JSON.parse(await readFile(join(WEBSITE_DIR, "vercel.json"), "utf8"));
const cached = headers.some((rule) => new RegExp(`^${rule.source}$`).test("/fonts/NewYork.woff2") && rule.headers.some((header) => header.key.toLowerCase() === "cache-control" && /max-age=31536000/.test(header.value) && /immutable/.test(header.value)));
assert.ok(cached, "vercel.json should cache /fonts/ for a year: without it every refresh asks the server about each font and paints a stand-in font meanwhile");

console.log(`website fonts ok: ${fontFiles.size} font files, ${preloads} preloads on ${pages.length} pages`);
