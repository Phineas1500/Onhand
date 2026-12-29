// Behavior checks for PDF extraction failures and annotations edited during zoom.
// Exercises production functions with controlled PDF.js failures/render timing;
// real canvas geometry is covered by run-real-pdf-zoom-regressions.mjs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";
import { JSDOM } from "jsdom";

const source = await readFile(new URL("../packages/browser-extension/src/pdf-viewer.ts", import.meta.url), "utf8");
const { code } = await transform(source, { loader: "ts", target: "es2022" });
const viewerPage = await readFile(new URL("../packages/browser-extension/pdf-viewer.html", import.meta.url), "utf8");

function declaration(name, sourceCode = code) {
	const match = [...sourceCode.matchAll(/^[ \t]*(?:async )?function ([\w$]+)\(/gm)].find((entry) => entry[1] === name);
	assert.ok(match, `Missing production function: ${name}`);
	const bodyStart = sourceCode.indexOf("{", sourceCode.indexOf(")", match.index));
	let depth = 0;
	for (let index = bodyStart; index < sourceCode.length; index += 1) {
		if (sourceCode[index] === "{") depth += 1;
		if (sourceCode[index] === "}" && --depth === 0) return sourceCode.slice(match.index, index + 1);
	}
	assert.fail(`Unterminated production function: ${name}`);
}

function loadFunctions(names, dependencies) {
	return new Function(...Object.keys(dependencies), `${names.map((name) => declaration(name)).join("\n")}\nreturn { ${names.join(", ")} };`)(...Object.values(dependencies));
}

function constant(name) {
	const match = code.match(new RegExp(`^const ${name} = ([^;]+);`, "m"));
	assert.ok(match, `Missing production constant: ${name}`);
	return new Function(`return (${match[1]});`)();
}

// Text selected in the browser's own viewer stays selected for Onhand's viewer
// over it, until the reader clicks there or a new conversation clears the marks.
async function assertHandedOverSelectionStaysUntilTheReaderClicks() {
	const PASSAGE = "Flash caches wear out by being written";
	const { window } = new JSDOM("<body></body>");
	const live = { text: "", rangeCount: 0, isCollapsed: true, toString() { return this.text; } };
	window.getSelection = () => live;
	const markup = code.slice(code.indexOf("let handedOverSelection"), code.indexOf("function decidePageMove"));
	const names = ["normalizeText", "pdfAnchorPageNumber", "pdfGetSelectionInfo", "runPdfToolkitMethod"];
	let mark = async () => ({ annotationId: "a1", pdfAnchor: { surface: "pdf", pageNumber: 3 } });
	const viewer = new Function("window", "document", "sourceUrl", "pdfHighlightText", "pdfClearAnnotations", `${markup}\n${names.map((name) => declaration(name)).join("\n")}\nreturn runPdfToolkitMethod;`)(
		window, window.document, "https://papers.example.test/paper.pdf", (...args) => mark(...args), () => ({ cleared: 1 }));
	const background = await readFile(new URL("../packages/browser-extension/background.js", import.meta.url), "utf8");
	const handOver = new Function("normalizePdfSelectionForViewerHandoff", "executePageToolkitMethodViaOnhandPdfViewerFrame", `${declaration("transferPdfSelectionToOnhandViewer", background)}\nreturn transferPdfSelectionToOnhandViewer;`)(
		(selection) => selection, (tabId, method, args) => viewer(method, args));
	const selected = async () => { const info = await viewer("getSelectionInfo"); return [info.hasSelection, info.text, info.pageNumber ?? null]; };
	const none = [false, "", null];

	await viewer("highlightText", [PASSAGE, {}]);
	assert.deepEqual(await selected(), none, "a mark of an answer is not a selection");
	await handOver(7, { text: PASSAGE, pdfAnchor: { surface: "pdf" } });
	assert.deepEqual(await selected(), [true, PASSAGE, 3], "the passage, with the page its mark is on");
	await viewer("highlightText", ["endurance", {}]);
	assert.deepEqual(await selected(), [true, PASSAGE, 3], "a second question, after the answer has marked something");
	window.dispatchEvent(new window.Event("pointerdown"));
	assert.deepEqual(await selected(), none, "the reader has clicked in the viewer");

	await handOver(7, { text: PASSAGE, pdfAnchor: { surface: "pdf" } });
	await viewer("clearAnnotations");
	assert.deepEqual(await selected(), none, "a new conversation");

	mark = async () => { throw new Error("No visible text matched"); };
	assert.equal((await handOver(7, { text: PASSAGE, pdfAnchor: { surface: "pdf" } })).ok, false);
	assert.deepEqual(await selected(), [true, PASSAGE, null], "a passage that could not be marked is still what the reader selected");
	mark = async () => { window.dispatchEvent(new window.Event("pointerdown")); return { pdfAnchor: { surface: "pdf", pageNumber: 3 } }; };
	await handOver(7, { text: PASSAGE, pdfAnchor: { surface: "pdf" } });
	assert.deepEqual(await selected(), none, "a click while the passage is being marked");
}

// "This figure" is on a page in view, also when that page has no text or the
// text read for the question had no room for it.
function assertPagesInViewAreNamedWithoutTheirText() {
	const { window } = new JSDOM(["Gone by", "Long ".repeat(500), "", "The figure's page", "Not yet"].map((text, index) => `<div class="page" data-page-number="${index + 1}">${text}</div>`).join(""));
	window.innerHeight = 900;
	window.document.querySelectorAll(".page").forEach((page, index) => { page.getBoundingClientRect = () => ({ width: 600, height: 400, top: -450 + index * 420, bottom: -50 + index * 420 }); });
	const { pdfGetVisibleText } = loadFunctions(["pdfGetVisibleText", "getPdfPages", "visibleEnough", "getPageNumber", "pdfPageText", "normalizeText", "rectToObject"], { window, document: window.document, HTMLElement: window.HTMLElement, sourceUrl: "" });
	const visible = pdfGetVisibleText({ maxChars: 1800, maxBlocks: 8 });
	assert.deepEqual(visible.blocks.map((block) => block.pageNumber), [2], "the first page in view fills the text");
	assert.deepEqual(visible.pagesInView, [2, 3, 4], "a page without text and one left out of it are in view");
}

// After a zoom out the images from before can fill the budget. Only the two pages
// nearest the middle were drawn whatever the budget said, so the others in view
// stayed blank, and nothing drew them until the reader scrolled.
async function assertPagesInViewAreDrawnWhenTheBudgetIsSpent() {
	const { window } = new JSDOM(`<body>${Array.from({ length: 40 }, (_, index) => `<section class="page" data-page-number="${index + 1}" data-onhand-pdf-pending="true"></section>`).join("")}</body>`);
	const { document } = window;
	window.innerHeight = 900;
	// Nine pages of 100 px in view, 16 to 24 to begin with.
	let firstInView = 16;
	const pages = [...document.querySelectorAll(".page")];
	pages.forEach((page, index) => { page.getBoundingClientRect = () => ({ width: 80, height: 100, top: (index + 1 - firstInView) * 100, bottom: (index + 2 - firstInView) * 100 }); });
	const pageAt = (pageNumber) => pages[pageNumber - 1];
	const timers = new Map();
	let lastTimer = 0;
	let whileDrawing = () => {};
	const sharpened = [];
	const pageRenderedAt = new Map();
	const draw = (pageNumber, side) => {
		pageAt(pageNumber).innerHTML = '<div class="canvasWrapper"><canvas></canvas></div>';
		const canvas = pageAt(pageNumber).querySelector("canvas");
		canvas.width = canvas.height = side;
		pageAt(pageNumber).removeAttribute("data-onhand-pdf-pending");
		pageRenderedAt.set(pageNumber, Date.now());
	};
	const constants = Object.fromEntries(["PAGE_IMAGE_BUDGET_BYTES", "PAGE_IMAGE_MAX_PAGES", "PAGE_IMAGE_MIN_PAGES", "PAGE_IMAGE_RELEASE_GRACE_MS", "BACKGROUND_FILL_DELAY_MS", "VIEWPORT_RENDER_DELAY_MS"].map((name) => [name, constant(name)]));
	const names = [
		"getPdfPages", "getPageNumber", "isPendingPage", "visibleEnough", "findViewportPage", "pagesOrderedFromViewport", "pagesNearViewport", "renderSharpPagesNearViewport",
		"currentReadingPageNumber", "renderedPageImages", "pageImagesExceedBudget", "canReleasePageImage", "releasePageImage", "trimPageImages", "backgroundFillHasRoomFor",
		"backgroundFillRunning", "nextPendingPageNumber", "countPendingPages", "waitForToolkitIdle", "renderRemainingPages", "scheduleBackgroundFill",
	];
	const viewerWith = (more = {}) => loadFunctions(names, {
		// The limit is a variable once a hidden tab keeps fewer images.
		...constants, pageImageLimit: constants.PAGE_IMAGE_MAX_PAGES, document, HTMLElement: window.HTMLElement, pageRenderedAt, pageRenderPromises: new Map(), pageInput: { value: "20" }, statusElement: {}, setStatus() {},
		window: { innerHeight: 900, scrollY: 0, setTimeout(run, delay) { if (delay === 40) return setTimeout(run, 0); timers.set(++lastTimer, { run, delay }); return lastTimer; }, clearTimeout: (id) => timers.delete(id) },
		renderSequence: 1, zoomRevision: 1, backgroundFillSequence: null, backgroundFillTimer: null, filledPages: new Set(), activeToolkitCommands: 0, lastToolkitCommandAt: 0, TOOLKIT_QUIET_MS: 400,
		pdfDocument: { numPages: 40, getPage: async () => ({ cleanup() {} }) }, pageNeedsSharperRender: () => false, hasTransientZoom: () => false, scheduleViewportRender() {}, fillPendingPageText: async () => {},
		async ensurePageRendered(pageNumber, sequence, options = {}) {
			if (options.sharpen) sharpened.push(pageNumber);
			if (!pageAt(pageNumber).querySelector("canvas")) draw(pageNumber, 370);
			whileDrawing(pageNumber);
		},
		...more,
	});
	const drawn = () => pages.map((page, index) => (page.querySelector("canvas") ? index + 1 : 0)).filter(Boolean);
	const megabytes = () => Math.round([...document.querySelectorAll("canvas")].reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0) / 2 ** 20);
	// At 300% these six filled the budget. All of them were drawn just now.
	const zoomOut = () => {
		for (const page of pages) { page.replaceChildren(); page.setAttribute("data-onhand-pdf-pending", "true"); }
		for (const pageNumber of [4, 5, 19, 20, 21, 22]) draw(pageNumber, 4160);
		sharpened.length = 0;
		timers.clear();
	};
	const inView = [16, 17, 18, 19, 20, 21, 22, 23, 24];

	zoomOut();
	assert.equal(megabytes(), 396);
	await viewerWith().renderSharpPagesNearViewport(1, 1);
	assert.deepEqual(drawn().filter((pageNumber) => inView.includes(pageNumber)), inView, "every page in view has its image");
	assert.equal(sharpened.length, 2, "only the two nearest are made sharper");
	assert.equal(drawn().includes(4), false, "the image farthest away gives up its place, although it was just drawn");
	assert.ok(megabytes() < constants.PAGE_IMAGE_BUDGET_BYTES / 2 ** 20, `the images fit the budget again (${megabytes()} MB)`);
	assert.deepEqual([...timers.values()].map((timer) => timer.delay), [constants.BACKGROUND_FILL_DELAY_MS], "and the pages around may be drawn in it");

	zoomOut();
	await viewerWith({ activeToolkitCommands: 1 }).renderSharpPagesNearViewport(1, 1);
	assert.deepEqual(drawn(), [4, 5, ...inView], "a page drawn for a command that still runs keeps its image");

	// A pass that finds no page blank takes no image away, and none is taken from a
	// page that is being drawn.
	zoomOut();
	for (const pageNumber of inView) if (!drawn().includes(pageNumber)) draw(pageNumber, 370);
	await viewerWith().renderSharpPagesNearViewport(1, 1);
	assert.deepEqual(drawn(), [4, 5, ...inView], "images that were just drawn go only for a page that was blank in view");
	zoomOut();
	await viewerWith({ pageRenderPromises: new Map([[4, null]]) }).renderSharpPagesNearViewport(1, 1);
	assert.deepEqual(drawn(), [4, ...inView], "a page that is being drawn is passed over, and the next one goes");

	// The reader zooms again before the pass of the last zoom has run.
	zoomOut();
	await viewerWith({ zoomRevision: 2 }).renderSharpPagesNearViewport(1, 1);
	assert.deepEqual([drawn().length, sharpened.length], [6, 0], "the pass of an older zoom draws nothing");

	// The reader scrolls on while the pages are drawn.
	zoomOut();
	whileDrawing = () => { firstInView = 30; };
	await viewerWith().renderSharpPagesNearViewport(1, 1);
	assert.ok(drawn().length < 8, "pages that are no longer in view are left to the next pass");
	firstInView = 16;
	whileDrawing = () => {};

	// The pages around wait for the places of images that were just drawn, and get
	// them without a scroll.
	zoomOut();
	const viewer = viewerWith();
	await viewer.renderRemainingPages(1, { quiet: true });
	assert.deepEqual([...timers.values()].map((timer) => timer.delay), [constants.PAGE_IMAGE_RELEASE_GRACE_MS], "the fill comes back when they may go");
	assert.equal(drawn().length, 6);
	for (const pageNumber of [4, 5, 19, 20, 21, 22]) pageRenderedAt.set(pageNumber, 0);
	const [[id, retry]] = timers;
	timers.delete(id);
	retry.run();
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(drawn().length, 40, "one large image has gone, and every other page fits in its place");

	// A scroll during the fill has set its own, earlier time.
	zoomOut();
	await viewerWith({ backgroundFillTimer: 7 }).renderRemainingPages(1, { quiet: true });
	assert.equal(timers.size, 0, "the fill leaves a time that is already set alone");

	// Marks keep their pages' images for good: nothing to come back for.
	zoomOut();
	for (const pageNumber of [4, 5]) pageAt(pageNumber).insertAdjacentHTML("beforeend", '<i data-onhand-annotation-id="a"></i>');
	await viewerWith().renderRemainingPages(1, { quiet: true });
	assert.equal(timers.size, 0, "no timer runs for a place that will not come free");
	assert.match(code, /addEventListener\("resize", scheduleViewportRender/, "a larger window draws the pages it brings into view");
	window.close();
}

// Pages of different sizes can push each other's images out for ever: a large
// sheet takes the places of small pages, which take them back three seconds later.
async function assertDrawingEndsWithPagesOfDifferentSizes() {
	const { window } = new JSDOM(`<body>${Array.from({ length: 40 }, (_, index) => `<section class="page" data-page-number="${index + 1}" data-onhand-pdf-pending="true"></section>`).join("")}</body>`);
	const { document } = window;
	const pages = [...document.querySelectorAll(".page")];
	let readingPage = 1;
	pages.forEach((page, index) => { page.getBoundingClientRect = () => ({ width: 80, height: 100, top: (index + 1 - readingPage) * 1000, bottom: (index + 1 - readingPage) * 1000 + 900 }); });
	const timers = new Map();
	let lastTimer = 0;
	let now = 1e6;
	let draws = 0;
	const pageRenderedAt = new Map();
	const viewer = loadFunctions([
		"getPdfPages", "getPageNumber", "isPendingPage", "visibleEnough", "currentReadingPageNumber", "renderedPageImages", "pageImagesExceedBudget", "canReleasePageImage", "releasePageImage",
		"trimPageImages", "backgroundFillHasRoomFor", "backgroundFillRunning", "nextPendingPageNumber", "countPendingPages", "waitForToolkitIdle", "renderRemainingPages", "scheduleBackgroundFill",
	], {
		...Object.fromEntries(["PAGE_IMAGE_BUDGET_BYTES", "PAGE_IMAGE_MAX_PAGES", "PAGE_IMAGE_MIN_PAGES", "PAGE_IMAGE_RELEASE_GRACE_MS", "BACKGROUND_FILL_DELAY_MS"].map((name) => [name, constant(name)])),
		pageImageLimit: constant("PAGE_IMAGE_MAX_PAGES"), document, HTMLElement: window.HTMLElement, Date: { now: () => now }, pageRenderedAt, pageRenderPromises: new Map(), pageInput: { get value() { return String(readingPage); } }, statusElement: {}, setStatus() {},
		window: { innerHeight: 900, setTimeout(run, delay) { timers.set(++lastTimer, { run, at: now + delay }); return lastTimer; }, clearTimeout: (id) => timers.delete(id) },
		renderSequence: 1, backgroundFillSequence: null, backgroundFillTimer: null, filledPages: new Set(), activeToolkitCommands: 0, lastToolkitCommandAt: 0, TOOLKIT_QUIET_MS: 400,
		pdfDocument: { numPages: 40, getPage: async () => ({ cleanup() {} }) }, hasTransientZoom: () => false, scheduleViewportRender() {}, fillPendingPageText: async () => {},
		// Every ninth page is a sheet of six times the size.
		async ensurePageRendered(pageNumber) {
			pages[pageNumber - 1].innerHTML = '<div class="canvasWrapper"><canvas></canvas></div>';
			const canvas = pages[pageNumber - 1].querySelector("canvas");
			canvas.width = canvas.height = pageNumber % 9 === 4 ? 5792 : 2284;
			pages[pageNumber - 1].removeAttribute("data-onhand-pdf-pending");
			now += drawingTime;
			draws += 1;
			assert.ok(draws <= 40, `no page is drawn twice while the reader stays on page ${readingPage}`);
			pageRenderedAt.set(pageNumber, now);
		},
	});
	// The reader goes to a page and then leaves the PDF alone. On a slow computer
	// an image is three seconds old before the next few are drawn.
	let drawingTime = 20;
	for (const [page, time] of [[1, 20], [2, 20], [10, 20], [16, 20], [35, 20], [1, 20], [10, 1200], [16, 1200]]) {
		[readingPage, drawingTime] = [page, time];
		now += 10000;
		draws = 0;
		viewer.scheduleBackgroundFill();
		for (let turn = 0; timers.size && turn < 20; turn += 1) {
			const [[id, timer]] = timers;
			timers.delete(id);
			now = timer.at;
			timer.run();
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		assert.equal(timers.size, 0, `drawing should come to rest on page ${page}`);
		const near = [page - 2, page - 1, page, page + 1, page + 2].filter((pageNumber) => pageNumber > 0);
		assert.deepEqual(near.filter((pageNumber) => !pages[pageNumber - 1].querySelector("canvas")), [], `the pages around page ${page} have their images`);
	}
	window.close();
}

// Every page of a long PDF used to be drawn and kept: 883 pages held 5.8 GB of
// page images, and on a slower computer a highlight ran past its time limit
// behind that work and behind a walk of every page's text. The viewer now
// keeps the images of the pages around the reading position, inside a budget;
// the other pages keep only their text, for find-in-page and selection.
async function assertLongPdfsKeepOnlyNearbyPageImages() {
	const pageCount = 100;
	const dom = new JSDOM(`<body>${Array.from({ length: pageCount }, (_, index) => `<section class="page" data-page-number="${index + 1}" data-onhand-pdf-pending="true"></section>`).join("")}</body>`);
	const { document } = dom.window;
	const constants = Object.fromEntries(["PAGE_IMAGE_BUDGET_BYTES", "PAGE_IMAGE_MAX_PAGES", "PAGE_IMAGE_MIN_PAGES", "PAGE_IMAGE_RELEASE_GRACE_MS"].map((name) => [name, constant(name)]));
	const pageInput = { value: "1" };
	const pageRenderedAt = new Map();
	const pageRenderPromises = new Map();
	const filledPages = new Set();
	const cleaned = [];
	const statuses = [];
	const visiblePages = new Set();
	let canvasSide = 1000;
	let warmed = 0;
	let renders = 0;
	let sharpenPasses = 0;
	const dependencies = {
		...constants,
		document, window: dom.window, HTMLElement: dom.window.HTMLElement,
		pageInput, pageRenderedAt, pageRenderPromises,
		renderSequence: 1, backgroundFillSequence: null, activeToolkitCommands: 0, lastToolkitCommandAt: 0, TOOLKIT_QUIET_MS: 400,
		findViewportPage: () => null, backgroundFillTimer: null, scheduleBackgroundFill() {}, filledPages,
		visibleEnough: (rect) => Boolean(rect.onScreen),
		pdfDocument: { numPages: pageCount, async getPage(pageNumber) { return { cleanup() { cleaned.push(pageNumber); } }; } },
		// A rendered page is a canvas and a ready text layer, as renderPageContent leaves it.
		async ensurePageRendered(pageNumber) {
			renders += 1;
			const page = document.querySelector(`.page[data-page-number="${pageNumber}"]`);
			page.innerHTML = '<div class="canvasWrapper"><canvas></canvas></div><div class="textLayer" data-onhand-pdf-text-ready="true"><span>text</span></div>';
			const canvas = page.querySelector("canvas");
			canvas.width = canvasSide;
			canvas.height = canvasSide;
			page.getBoundingClientRect = () => ({ onScreen: visiblePages.has(pageNumber) });
			page.removeAttribute("data-onhand-pdf-pending");
			// Rendered long enough ago to be released.
			pageRenderedAt.set(pageNumber, 0);
		},
		setStatus: (message) => statuses.push(message),
		statusElement: { get textContent() { return statuses.at(-1) || ""; } },
		scheduleViewportRender() { sharpenPasses += 1; },
		fillPendingPageText: async () => { warmed += 1; },
		pageImageLimit: constants.PAGE_IMAGE_MAX_PAGES, hiddenTabReleaseTimer: null, HIDDEN_TAB_RELEASE_DELAY_MS: 40,
		backgroundFillTimer: null, BACKGROUND_FILL_DELAY_MS: 1, hasTransientZoom: () => false,
	};
	const names = [
		"getPdfPages", "getPageNumber", "isPendingPage", "currentReadingPageNumber", "renderedPageImages", "pageImagesExceedBudget", "canReleasePageImage",
		"releasePageImage", "trimPageImages", "backgroundFillHasRoomFor", "backgroundFillRunning", "nextPendingPageNumber", "countPendingPages",
		"waitForToolkitIdle", "renderRemainingPages", "scheduleBackgroundFill", "limitPageImagesWhileHidden",
	];
	const viewer = loadFunctions(names, dependencies);
	const renderedNumbers = () => viewer.getPdfPages().filter((page) => !viewer.isPendingPage(page)).map((page) => viewer.getPageNumber(page));
	const pageAt = (pageNumber) => document.querySelector(`.page[data-page-number="${pageNumber}"]`);

	// Opening the PDF: the fill stops at the page limit, nearest pages first.
	await viewer.renderRemainingPages(1);
	assert.deepEqual(renderedNumbers(), Array.from({ length: constants.PAGE_IMAGE_MAX_PAGES }, (_, index) => index + 1), "the fill renders the pages nearest the reading position and stops at the limit");
	assert.equal(document.body.getAttribute("data-onhand-pdf-rendered"), "true");
	assert.equal(statuses.at(-1), "Ready", "the viewer is ready although pages stay unrendered");
	assert.equal(warmed, 1, "the pages left without an image get their text");
	assert.equal(viewer.backgroundFillRunning(1), false);

	// The reader jumps to page 90. Page 3 holds a mark, page 5 a note, page 7 is
	// still on screen in a second window, page 9 is rendering and page 11 only
	// just rendered: all keep their images. The rest make room, farthest first.
	const mark = document.createElement("div");
	mark.setAttribute("data-onhand-annotation-id", "onhand-1");
	pageAt(3).append(mark);
	const note = document.createElement("aside");
	note.setAttribute("data-onhand-note-for", "onhand-2");
	pageAt(5).append(note);
	visiblePages.add(7);
	pageRenderPromises.set(9, Promise.resolve());
	pageRenderedAt.set(11, Date.now());
	pageInput.value = "90";
	renders = 0;
	await viewer.renderRemainingPages(1, { quiet: true });
	const afterJump = renderedNumbers();
	assert.ok(afterJump.length <= constants.PAGE_IMAGE_MAX_PAGES, "the rendered pages stay within the limit");
	for (const kept of [3, 5, 7, 9, 11]) assert.ok(afterJump.includes(kept), `page ${kept} keeps its image`);
	for (const near of [80, 88, 89, 90, 91, 92, 100]) assert.ok(afterJump.includes(near), `page ${near} near the reading position is rendered`);
	assert.equal(afterJump.includes(1), false, "a far page with nothing on it gives its image back");
	assert.equal(pageAt(1).querySelector("canvas, .canvasWrapper"), null, "a released page has no image");
	assert.equal(pageAt(1).querySelector('.textLayer[data-onhand-pdf-text-ready="true"]')?.textContent, "text", "and keeps its text for find-in-page");
	assert.equal(pageAt(1).querySelector(".textLayer").matches(undrawnTextSelector()), false, "which stays laid out");
	assert.equal(pageAt(3).contains(mark), true, "the mark is untouched");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.ok(cleaned.includes(1), "PDF.js is told to drop a released page's fonts and images");
	assert.equal(cleaned.includes(3), false);
	assert.ok(renders > 0 && renders <= pageCount - 5, "the fill renders pages around the new position without churning");
	const settledRenders = renders;
	await viewer.renderRemainingPages(1, { quiet: true });
	assert.equal(renders, settledRenders, "a second pass at the same position renders nothing");
	assert.equal(statuses.at(-1), "Ready", "a fill that follows scrolling leaves the status alone");

	// A zoom that settles while a fill runs shows the page count and leaves
	// its sharpening to the end of that fill, whichever kind of fill it is.
	statuses.push("Rendered 60/100");
	sharpenPasses = 0;
	await viewer.renderRemainingPages(1, { quiet: true });
	assert.equal(statuses.at(-1), "Ready", "the fill clears the page count a zoom left");
	assert.equal(sharpenPasses, 1, "and sharpens the pages on screen");
	statuses.push("Zoom 150%");
	await viewer.renderRemainingPages(1, { quiet: true });
	assert.equal(statuses.at(-1), "Zoom 150%", "another status is not the fill's to change");

	// The tab goes behind another one. A PDF left open there held all its page
	// images for as long as the tab existed.
	let hidden = false;
	Object.defineProperty(document, "hidden", { get: () => hidden });
	const setHidden = (value) => { hidden = value; viewer.limitPageImagesWhileHidden(); };
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const beforeHiding = renderedNumbers();
	renders = 0;
	for (let turn = 0; turn < 3; turn += 1) {
		setHidden(true);
		setHidden(false);
	}
	await wait(100);
	assert.deepEqual([renderedNumbers(), renders], [beforeHiding, 0], "a tab that is back soon has kept every image and draws nothing again");
	setHidden(true);
	await wait(100);
	const around = [88, 89, 90, 91, 92];
	assert.deepEqual(renderedNumbers(), [3, 5, 7, 9, 11, ...around], "a tab that stays hidden keeps the pages around the reading position, and those that never give their image up");
	assert.equal(pageAt(60).querySelector(".textLayer")?.textContent, "text", "the others keep their text");
	assert.equal(renders, 0);
	pageInput.value = "50";
	await viewer.renderRemainingPages(1, { quiet: true });
	assert.ok(renderedNumbers().includes(50) && renderedNumbers().length <= 10, "Onhand going to another page of a hidden PDF does not draw everything around it");
	pageInput.value = "90";
	setHidden(false);
	await wait(100);
	assert.equal(renderedNumbers().length, constants.PAGE_IMAGE_MAX_PAGES, "the pages are drawn again when the reader is back");
	assert.ok(around.every((pageNumber) => renderedNumbers().includes(pageNumber)));

	// Large page images (a zoomed or scanned PDF) fill the byte budget first.
	for (const page of viewer.getPdfPages()) {
		if (!viewer.isPendingPage(page)) viewer.releasePageImage(page, viewer.getPageNumber(page));
		page.querySelector("[data-onhand-annotation-id], [data-onhand-note-for]")?.remove();
	}
	pageRenderPromises.clear();
	visiblePages.clear();
	canvasSide = 4000;
	filledPages.clear();
	pageInput.value = "50";
	await viewer.renderRemainingPages(1, { quiet: true });
	const largePages = renderedNumbers();
	const bytesPerPage = canvasSide * canvasSide * 4;
	assert.equal(largePages.length, Math.floor(constants.PAGE_IMAGE_BUDGET_BYTES / bytesPerPage), "large images stop the fill at the byte budget");
	assert.ok(largePages.includes(50) && largePages.every((pageNumber) => Math.abs(pageNumber - 50) <= 3), "and the pages kept are the ones around the reading position");

	// Over the budget with marks on ten far pages: the marked pages stay, and so
	// do the pages beside the reading position, whatever the budget says.
	canvasSide = 9000;
	const marked = Array.from({ length: 10 }, (_, index) => 20 + index);
	for (const pageNumber of [...marked, 48, 49, 50, 51, 52]) {
		await dependencies.ensurePageRendered(pageNumber);
		if (!marked.includes(pageNumber)) continue;
		const farMark = document.createElement("div");
		farMark.setAttribute("data-onhand-annotation-id", `onhand-${pageNumber}`);
		pageAt(pageNumber).append(farMark);
	}
	viewer.trimPageImages();
	for (const pageNumber of [...marked, 48, 49, 50, 51, 52]) assert.ok(renderedNumbers().includes(pageNumber), `page ${pageNumber} is kept over the budget`);
	assert.equal(renderedNumbers().includes(47) || renderedNumbers().includes(53), false, "the unmarked page three away is released");
	dom.window.close();
}

// The one rule that leaves the text of undrawn pages without a layout. Firefox
// lost such pages from a selection, so the rule may not reach it.
function undrawnTextSelector() {
	const exceptInFirefox = /@supports not \(-moz-appearance: none\) \{\s*([^{}]+?)\s*\{\s*content-visibility: auto;\s*\}\s*\}/;
	const [rule, selector] = viewerPage.match(exceptInFirefox) || [];
	assert.ok(rule, "the text of undrawn pages waits for its layout, but not in Firefox");
	assert.equal(viewerPage.replace(rule, "").includes("content-visibility"), false, "and no other rule of the page does this");
	return selector;
}

function assertOnlyTheTextOfUndrawnPagesWaits() {
	const { window } = new JSDOM('<section class="page" data-onhand-pdf-pending="true"><div class="textLayer"></div></section>');
	const text = window.document.querySelector(".textLayer");
	assert.equal(text.matches(undrawnTextSelector()), true);
	text.parentElement.removeAttribute("data-onhand-pdf-pending");
	assert.equal(text.matches(undrawnTextSelector()), false, "the text of a drawn page is laid out");
	window.close();
}

// Runs the viewer's own lines that watch the tab, with a clock that the test turns.
function assertAHiddenTabIsWatchedFromTheStart() {
	const watchingLines = code.split("\n").filter((line) => /^(?!\s|function ).*\blimitPageImagesWhileHidden\b/.test(line));
	const openTab = (hidden) => {
		const { document, Event } = new JSDOM().window;
		Object.defineProperty(document, "hidden", { get: () => hidden });
		const timers = new Map();
		let lastTimer = 0;
		let fills = 0;
		const dependencies = {
			document, scheduleBackgroundFill: () => { fills += 1; },
			window: { setTimeout(run, delay) { timers.set(++lastTimer, { run, delay }); return lastTimer; }, clearTimeout: (id) => timers.delete(id) },
			hiddenTabReleaseTimer: null, pageImageLimit: constant("PAGE_IMAGE_MAX_PAGES"),
			...Object.fromEntries(["PAGE_IMAGE_MAX_PAGES", "PAGE_IMAGE_MIN_PAGES", "HIDDEN_TAB_RELEASE_DELAY_MS"].map((name) => [name, constant(name)])),
		};
		const state = new Function(...Object.keys(dependencies), `${declaration("limitPageImagesWhileHidden")}\n${watchingLines.join("\n")}\nreturn () => pageImageLimit;`)(...Object.values(dependencies));
		return {
			waits: () => [...timers.values()].map((timer) => timer.delay),
			limitAndFills: () => [state(), fills],
			switchTab(value) { hidden = value; document.dispatchEvent(new Event("visibilitychange")); },
			elapse() { const [[id, timer]] = timers; timers.delete(id); timer.run(); },
		};
	};

	const tab = openTab(false);
	assert.deepEqual(tab.waits(), [], "nothing waits in a tab that is on screen");
	tab.switchTab(true);
	assert.deepEqual(tab.waits(), [180000], "a tab that goes behind another one keeps its images for three minutes");
	tab.switchTab(false);
	assert.deepEqual([tab.waits(), tab.limitAndFills()], [[], [60, 0]], "and loses none if it is back before that");
	tab.switchTab(true);
	tab.elapse();
	assert.deepEqual(tab.limitAndFills(), [6, 1], "after that it keeps six");
	tab.switchTab(false);
	assert.deepEqual(tab.limitAndFills(), [60, 2], "and draws the others again when it is back");

	const openedBehind = openTab(true);
	assert.deepEqual(openedBehind.waits(), [180000], "a PDF opened in a tab that nobody looks at waits from the start");
	openedBehind.elapse();
	assert.deepEqual(openedBehind.limitAndFills(), [6, 1]);
}

// PDF.js holds on to the decoded pictures and fonts of every page it drew: 330 MB
// for 40 scanned pages. It is told to let go once drawing has stopped, and never
// while a page is drawn or read or a command runs.
async function assertPdfJsLetsGoWhenDrawingStops() {
	const timers = new Map();
	let lastTimer = 0;
	let cleanups = 0;
	const dependencies = {
		window: { setTimeout(run, delay) { timers.set(++lastTimer, { run, delay }); return lastTimer; }, clearTimeout: (id) => timers.delete(id) },
		IDLE_CLEANUP_DELAY_MS: constant("IDLE_CLEANUP_DELAY_MS"),
		idleCleanupTimer: null, renderSequence: 1, textFillSequence: null,
		pageRenderPromises: new Map(), pageTextReads: new Map(), pageRenderedAt: new Map(), activeToolkitCommands: 0,
		getPdfPageByNumber: () => ({ getAttribute: () => "true", removeAttribute() {}, querySelector: () => ({}) }),
		renderPageContent: async () => {}, pageNeedsSharperRender: () => false,
		// PDF.js refuses when a page began to draw after it was asked.
		pdfDocument: { cleanup: async () => { cleanups += 1; throw new Error("Page 1 is currently rendering."); } },
	};
	const elapse = async () => {
		const [[id, timer]] = timers;
		timers.delete(id);
		assert.equal(timer.delay, 30000);
		timer.run();
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	const names = ["isPendingPage", "ensurePageRendered", "scheduleIdleCleanup"];
	const viewer = loadFunctions(names, dependencies);
	await viewer.ensurePageRendered(1);
	await viewer.ensurePageRendered(2);
	assert.equal(timers.size, 1, "the time runs from the last page drawn");
	await elapse();
	assert.deepEqual([cleanups, timers.size], [1, 0], "then it runs once, and not again until something is drawn");

	for (const busy of [{ pageRenderPromises: new Map([[3, null]]) }, { pageTextReads: new Map([[3, null]]) }, { textFillSequence: 1 }, { activeToolkitCommands: 1 }]) {
		loadFunctions(names, { ...dependencies, ...busy }).scheduleIdleCleanup();
		await elapse();
		assert.deepEqual([cleanups, timers.size], [1, 1], `it is put off while a page is drawn or read, or a tool runs: ${Object.keys(busy)}`);
		timers.clear();
	}
}

// Pages without an image get their text layer, built from one read of the
// page's text that also feeds Onhand's own search of unrendered pages. Search,
// read and highlight then use that text and leave those layers alone.
async function assertUnrenderedPagesKeepTextWithoutBeingWalked() {
	const dom = new JSDOM(`<body>${[1, 2, 3].map((pageNumber) => `<section class="page" data-page-number="${pageNumber}" data-onhand-pdf-pending="true"></section>`).join("")}</body>`);
	const { document } = dom.window;
	const pageAt = (pageNumber) => document.querySelector(`.page[data-page-number="${pageNumber}"]`);
	const pageTextContentCache = new Map();
	const pageRenderPromises = new Map();
	const reads = [];
	class TextLayer {
		constructor({ textContentSource, container }) { this.items = textContentSource.items; this.container = container; }
		async render() {
			for (const item of this.items) {
				if (typeof item.str !== "string") continue;
				const span = document.createElement("span");
				span.textContent = item.str;
				this.container.append(span);
			}
		}
	}
	const textFor = (pageNumber) => `Page ${pageNumber} holds the phrase alpha${pageNumber} beta.`;
	const dependencies = {
		document, HTMLElement: dom.window.HTMLElement, TextLayer, pageTextContentCache, pageRenderPromises,
		renderSequence: 1, textFillSequence: null, committedScale: 1, activeToolkitCommands: 0, lastToolkitCommandAt: 0, TOOLKIT_QUIET_MS: 400, window: dom.window,
		pdfDocument: { numPages: 3, async getPage(pageNumber) {
			return {
				getViewport: () => ({ width: 600, height: 800 }),
				async getTextContent(options) {
					reads.push({ pageNumber, markedContent: options?.includeMarkedContent === true });
					if (pageNumber === 3) throw new Error("Damaged page stream");
					return { items: [{ type: "beginMarkedContent" }, { str: textFor(pageNumber), hasEOL: true }, { type: "endMarkedContent" }] };
				},
			};
		} },
	};
	const viewer = loadFunctions(["normalizeText", "getPdfPages", "getPageNumber", "isPendingPage", "textFromPdfTextItems", "waitForToolkitIdle", "createTextLayer", "renderPageTextOnly", "fillPendingPageText"], dependencies);
	// Page 2 is rendering in full: its render builds the text itself.
	pageRenderPromises.set(2, Promise.resolve());
	await viewer.fillPendingPageText(1);
	const layer = pageAt(1).querySelector(".textLayer");
	assert.equal(layer?.getAttribute("data-onhand-pdf-text-ready"), "true", "an unrendered page gets a ready text layer");
	assert.equal(layer.textContent, textFor(1));
	assert.equal(layer.querySelector("span").getAttribute("data-onhand-pdf-text-span"), "0", "its spans are numbered as a full render numbers them");
	assert.equal(pageAt(1).querySelector("canvas"), null, "and no image");
	assert.equal(pageAt(1).getAttribute("data-onhand-pdf-pending"), "true", "the page still counts as unrendered");
	assert.equal(pageTextContentCache.get(1), textFor(1), "the same read fills the text Onhand's search uses");
	assert.deepEqual(reads.filter((read) => read.pageNumber === 1), [{ pageNumber: 1, markedContent: true }], "one read per page");
	assert.equal(pageAt(2).querySelector(".textLayer"), null, "a page that is rendering is left to its render");
	assert.equal(pageAt(3).querySelector(".textLayer"), null, "a page that cannot be read has no text layer");
	assert.equal(pageTextContentCache.has(3), false, "and stays readable later");
	await viewer.fillPendingPageText(1);
	assert.equal(reads.filter((read) => read.pageNumber === 1).length, 1, "a second pass does not read the page again");

	// Search and read take an unrendered page's text from the cache, not from its layer.
	layer.querySelector("span").textContent = "Stale layer text that tools must not read.";
	const walked = [];
	const tools = loadFunctions(["normalizeText", "foldTypesetPunctuation", "isPendingPage", "foldSearchWord", "searchWordsOf", "searchWordMatch", "rankPassagesByWords", "pdfSearch", "pdfSearchOne", "pdfReadPages"], {
		SEARCH_LOOKALIKE_LETTERS: constant("SEARCH_LOOKALIKE_LETTERS"), WORD_SEARCH_MAX_QUERY_WORDS: constant("WORD_SEARCH_MAX_QUERY_WORDS"), PDF_SEARCH_MAX_QUERIES: constant("PDF_SEARCH_MAX_QUERIES"),
		pageTextContentCache, cachedPdfTextLayerInfo: null, pdfDocument: dependencies.pdfDocument,
		getPdfPages: () => [pageAt(1)], getPdfPageByNumber: () => pageAt(1), getPageNumber: () => 1, parsePdfPageNumbers: () => [1],
		getPageTextContent: async (pageNumber) => pageTextContentCache.get(pageNumber), loadPageTexts: async () => {},
		pdfPageText: (page) => { walked.push(page); return page.textContent; },
		findMappedTextRange: () => assert.fail("search must not walk an unrendered page's text layer"),
		describePdfTextLayer: async () => null, snippetForMatch: () => ({ before: "", after: "", snippet: "" }),
		rectToObject: () => ({}), visibleEnough: () => false, sourceUrl: "https://example.test/long.pdf", document: { title: "Long" },
		pdfSectionList: async () => [],
	});
	const search = await tools.pdfSearch({ query: "alpha1 beta" });
	assert.equal(search.matchCount, 1);
	assert.equal(search.matches[0].pendingRender, true, "the match is reported on an unrendered page");
	assert.equal((await tools.pdfReadPages({ pages: "1" })).text, `[p. 1] ${textFor(1)}`);
	assert.deepEqual(walked, [], "neither walked the layer");
	dom.window.close();
}

// The first search of a long PDF read its pages' text one page at a time,
// each read a turn of a main thread busy drawing. They are now read several at
// a time, at most once each, and a page that fails is left for its caller.
async function assertPageTextsAreReadTogetherAndOnce() {
	const pageTextContentCache = new Map([[2, "already read"]]);
	const reads = [];
	let inFlight = 0;
	let mostInFlight = 0;
	const limit = constant("PAGE_TEXT_READS_AT_ONCE");
	const viewer = loadFunctions(["normalizeText", "textFromPdfTextItems", "getPageTextContent", "loadPageTexts"], {
		pageTextContentCache, pageTextReads: new Map(), PAGE_TEXT_READS_AT_ONCE: limit,
		pdfDocument: { async getPage(pageNumber) {
			return { async getTextContent() {
				reads.push(pageNumber);
				inFlight += 1;
				mostInFlight = Math.max(mostInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 2));
				inFlight -= 1;
				if (pageNumber === 7) throw new Error("Damaged page stream");
				return { items: [{ str: `Text of page ${pageNumber}`, hasEOL: true }] };
			} };
		} },
	});
	const pageNumbers = Array.from({ length: 40 }, (_, index) => index + 1);
	// A second caller arrives while the first is still reading.
	await Promise.all([viewer.loadPageTexts(pageNumbers), viewer.loadPageTexts(pageNumbers), viewer.getPageTextContent(5)]);
	assert.equal(mostInFlight, limit, "pages are read several at a time, up to the limit");
	assert.equal(reads.filter((pageNumber) => pageNumber === 5).length, 1, "a page being read is not read again by a second caller");
	assert.equal(reads.includes(2), false, "a page already read is not read again");
	assert.equal(pageTextContentCache.get(40), "Text of page 40");
	assert.equal(pageTextContentCache.has(7), false, "a failed read is not kept");
	await assert.rejects(viewer.getPageTextContent(7), /Damaged page stream/, "and its caller still sees the failure");
}

// PDF.js waits for an animation frame between the steps of drawing a page,
// and frames stop in a hidden tab: a page being drawn when the reader
// switched tabs stayed undrawn until they came back. Frames waited on in a
// hidden document now run from a task.
async function assertAnimationFramesContinueInAHiddenTab() {
	const nativeFrames = new Map();
	const cancelled = [];
	let nextId = 1;
	let visibilityListener = null;
	const document = { visibilityState: "visible", addEventListener: (type, fn) => { assert.equal(type, "visibilitychange"); visibilityListener = fn; } };
	const window = {
		requestAnimationFrame(callback) { const id = nextId++; nativeFrames.set(id, callback); return id; },
		cancelAnimationFrame(id) { cancelled.push(id); nativeFrames.delete(id); },
	};
	const paint = () => { for (const [id, callback] of [...nativeFrames]) { nativeFrames.delete(id); callback(16); } };
	const task = () => new Promise((resolve) => setTimeout(resolve, 5));
	loadFunctions(["installHiddenTabAnimationFrames"], { window, document, MessageChannel, performance }).installHiddenTabAnimationFrames();
	const ran = [];

	window.requestAnimationFrame(() => ran.push("visible"));
	await task();
	assert.deepEqual(ran, [], "a visible document waits for its frame");
	paint();
	assert.deepEqual(ran, ["visible"]);

	// The reader switches tabs while a frame is waited on.
	window.requestAnimationFrame(() => ran.push("waiting when hidden"));
	const dropped = window.requestAnimationFrame(() => ran.push("cancelled"));
	document.visibilityState = "hidden";
	visibilityListener();
	window.cancelAnimationFrame(dropped);
	await task();
	assert.deepEqual(ran, ["visible", "waiting when hidden"], "a frame still waited on when the tab is hidden runs from a task; a cancelled one never runs");
	assert.equal(nativeFrames.size, 0, "and is no longer left with the browser");

	window.requestAnimationFrame(() => ran.push("asked while hidden"));
	await task();
	assert.equal(ran.at(-1), "asked while hidden", "a frame asked for while hidden runs from a task");

	// Back in view: frames come from the browser again, each callback once.
	document.visibilityState = "visible";
	visibilityListener();
	window.requestAnimationFrame(() => ran.push("visible again"));
	await task();
	assert.equal(ran.at(-1), "asked while hidden");
	paint();
	paint();
	assert.deepEqual(ran.filter((entry) => entry === "visible again"), ["visible again"]);
}

function assertPendingPageSearchFormsAreCached() {
	const pageSearchFormsCache = new Map();
	const { pageSearchForms } = loadFunctions(["compactPendingSearchText", "normalizeSearchChar", "isSearchableChar", "buildSearchText", "compactSearchText", "pageSearchForms"], { pageSearchFormsCache });
	const first = pageSearchForms(4, "Bees Dance, to share: directions.");
	assert.equal(first.lower, "bees dance, to share: directions.");
	assert.equal(first.compact, "beesdance,toshare:directions.");
	assert.equal(first.letters, "beesdancetosharedirections");
	assert.equal(pageSearchForms(4, "Bees Dance, to share: directions."), first, "the same page text is prepared once");
	assert.notEqual(pageSearchForms(4, "Other text."), first, "new text for a page replaces its cached forms");
}

function assertPageRangesParse() {
	// "pages": "1-6" used to fall back to the current page alone.
	const { parsePdfPageNumbers } = loadFunctions(["parsePdfPageNumbers"], {
		pdfDocument: { numPages: 8 },
		getPdfPages: () => [],
		pageInput: { value: "2" },
	});
	assert.deepEqual(parsePdfPageNumbers({ pages: "1-6" }), [1, 2, 3, 4, 5, 6]);
	assert.deepEqual(parsePdfPageNumbers({ pages: "2, 5–7" }), [2, 5, 6, 7], "en dash ranges mix with single pages");
	assert.deepEqual(parsePdfPageNumbers({ pages: "3 - 4,8" }), [3, 4, 8]);
	assert.deepEqual(parsePdfPageNumbers({ pages: "6 to 12" }), [6, 7, 8], "ranges clamp to the page count");
	assert.deepEqual(parsePdfPageNumbers({ pages: "2,8,9" }), [2, 8]);
	assert.deepEqual(parsePdfPageNumbers({}), [2], "no pages still reads the current page");
}

async function assertExtractionCoverage() {
	const failures = new Set([2]);
	const pageTextContentCache = new Map();
	const pages = [1, 2, 3].map((pageNumber) => ({
		pageNumber,
		// A render creates its empty text-layer container before extraction is
		// ready. Search must still ask PDF.js for that pending page's text.
		querySelector: (selector) => pageNumber === 2 && selector === ".textLayer" ? {} : null,
		getBoundingClientRect: () => ({}),
	}));
	const dependencies = {
		pageTextContentCache,
		pageTextReads: new Map(), PAGE_TEXT_READS_AT_ONCE: constant("PAGE_TEXT_READS_AT_ONCE"),
		cachedPdfTextLayerInfo: null,
		pdfDocument: { numPages: 3, async getPage(pageNumber) {
			return { async getTextContent() {
				if (failures.has(pageNumber)) throw new Error("Damaged page stream");
				return { items: [{ str: pageNumber === 3 ? "" : `Page ${pageNumber} readable content`, hasEOL: true }] };
			} };
		} },
		getPdfPages: () => pages,
		getPdfPageByNumber: (pageNumber) => pages[pageNumber - 1],
		getPageNumber: (page) => page.pageNumber,
		parsePdfPageNumbers: () => [1, 2, 3],
		isPendingPage: () => false,
		pdfPageText: () => "",
		rectToObject: (rect) => rect,
		sourceUrl: "https://example.test/fixture.pdf",
		document: { title: "Fixture" },
		pdfSectionList: async () => [],
	};
	const viewer = loadFunctions(
		["normalizeText", "foldTypesetPunctuation", "textFromPdfTextItems", "getPageTextContent", "loadPageTexts", "describePdfTextLayer", "foldSearchWord", "searchWordsOf", "searchWordMatch", "rankPassagesByWords", "pdfSearch", "pdfSearchOne", "pdfReadPages"],
		{ ...dependencies, SEARCH_LOOKALIKE_LETTERS: constant("SEARCH_LOOKALIKE_LETTERS"), WORD_SEARCH_MAX_QUERY_WORDS: constant("WORD_SEARCH_MAX_QUERY_WORDS"), PDF_SEARCH_MAX_QUERIES: constant("PDF_SEARCH_MAX_QUERIES") },
	);
	const search = await viewer.pdfSearch({ query: "absent needle" });
	assert.equal(search.matchCount, 0);
	assert.equal(search.coverage.searchedAllPages, false);
	assert.deepEqual(search.coverage.searchedPageNumbers, [1, 3]);
	assert.deepEqual(search.coverage.failedPageNumbers, [2]);
	assert.equal(search.textLayer.likelyScanned, null, "failed text extraction cannot establish that a PDF is scanned");
	assert.equal(search.textLayer.checkedPages, 2);
	assert.deepEqual(search.textLayer.failedPageNumbers, [2]);
	const read = await viewer.pdfReadPages();
	assert.deepEqual(read.readPageNumbers, [1, 3], "successfully read blank pages count as readable");
	assert.deepEqual(read.failedPageNumbers, [2]);
	assert.equal(read.incomplete, true);
	assert.equal(read.blockCount, 1, "other readable pages survive a neighboring extraction failure");
	failures.clear();
	const retry = await viewer.pdfSearch({ query: "absent needle" });
	assert.equal(retry.coverage.searchedAllPages, true);
	assert.deepEqual(retry.coverage.failedPageNumbers, []);
	assert.equal(retry.textLayer.checkedPages, 3);
	assert.equal(retry.textLayer.likelyScanned, false);
	const successfulRead = await viewer.pdfReadPages();
	assert.equal(successfulRead.incomplete, false);
	assert.equal(successfulRead.blockCount, 2);

	// A typed ' " or - finds a PDF's typeset one: searching the IRS W-4 for
	// "Employee's Withholding Certificate" found nothing, because the form
	// sets its title with a curly apostrophe.
	const typeset = loadFunctions(["normalizeText", "foldTypesetPunctuation", "textFromPdfTextItems", "getPageTextContent", "loadPageTexts", "describePdfTextLayer", "foldSearchWord", "searchWordsOf", "searchWordMatch", "rankPassagesByWords", "pdfSearch", "pdfSearchOne"], {
		SEARCH_LOOKALIKE_LETTERS: constant("SEARCH_LOOKALIKE_LETTERS"), WORD_SEARCH_MAX_QUERY_WORDS: constant("WORD_SEARCH_MAX_QUERY_WORDS"), PDF_SEARCH_MAX_QUERIES: constant("PDF_SEARCH_MAX_QUERIES"),
		...dependencies, pageTextContentCache: new Map(), cachedPdfTextLayerInfo: null,
		pdfDocument: { numPages: 1, async getPage() {
			return { async getTextContent() { return { items: [{ str: "Form W-4 Employee\u2019s Withholding Certificate \u2013 \u201cStep 1\u201d", hasEOL: true }] }; } };
		} },
		getPdfPages: () => pages.slice(0, 1),
		snippetForMatch: (_text, matchedText) => ({ before: "", after: "", snippet: matchedText }),
		findMappedTextRange: () => null,
		buildPdfAnchor: () => ({}),
		visibleEnough: () => true,
	});
	for (const query of ["Employee's Withholding Certificate", "employee\u2019s withholding certificate", 'Certificate - "Step 1"']) {
		const found = await typeset.pdfSearch({ query });
		assert.equal(found.matchCount, 1, `a typed query finds typeset punctuation: ${query}`);
	}
	const typesetMatch = (await typeset.pdfSearch({ query: "Employee's Withholding" })).matches[0];
	assert.equal(typesetMatch.matchedText, "Employee\u2019s Withholding", "the match is reported in the page's own characters");
	assert.equal((await typeset.pdfSearch({ query: "Employer's Withholding Certificate" })).matchCount, 0, "other words still have to match");

	// A read of pages with no text says whether the PDF has any: "no text
	// returned" alone read like a failed load, and a scan was never named.
	const scanPages = pages.slice(0, 1);
	// An override of the check replaces the production one (a loaded function would shadow it).
	const scanRead = (overrides = {}) => loadFunctions(["normalizeText", "textFromPdfTextItems", "getPageTextContent", ...(overrides.describePdfTextLayer ? [] : ["describePdfTextLayer"]), "pdfReadPages"], {
		...dependencies, pageTextContentCache: new Map(), cachedPdfTextLayerInfo: null,
		pdfDocument: { numPages: 1, async getPage() { return { async getTextContent() { return { items: [] }; } }; } },
		getPdfPages: () => scanPages, getPdfPageByNumber: () => scanPages[0], parsePdfPageNumbers: () => [1], ...overrides,
	}).pdfReadPages();
	const scan = await scanRead();
	assert.equal(scan.charCount, 0);
	assert.deepEqual(scan.readPageNumbers, [1]);
	assert.equal(scan.textLayer?.likelyScanned, true, "a read that found no text reports the scan");
	assert.equal("textLayer" in successfulRead, false, "a read with text carries no verdict");
	const uncheckable = await scanRead({ describePdfTextLayer: async () => { throw new Error("check failed"); } });
	assert.equal("textLayer" in uncheckable, false, "a check that fails leaves the read as it was");
	assert.equal(uncheckable.charCount, 0);
	const unavailable = loadFunctions(["normalizeText", "textFromPdfTextItems", "getPageTextContent"], {
		...dependencies, pageTextContentCache: new Map(),
		pdfDocument: { async getPage() { throw new Error("Page unavailable"); } },
	});
	await assert.rejects(unavailable.getPageTextContent(1), /Page unavailable/);
}

async function assertZoomPreservesLiveEdits(pendingPages) {
	const dom = new JSDOM('<body><section class="page" data-page-number="1"><div class="onhand-pdf-annotation-layer" data-onhand-pdf-coordinate-scale="1"></div></section></body>');
	const { document } = dom.window;
	const page = document.querySelector(".page");
	const layer = page.firstElementChild;
	layer.style.transform = "scale(2)";
	const addMark = (id) => {
		const mark = document.createElement("div");
		mark.setAttribute("data-onhand-annotation-id", id);
		mark.setAttribute("data-onhand-highlight-kind", "pdf");
		mark.setAttribute("data-onhand-pdf-anchor", JSON.stringify({ rects: [{ left: 10, top: 20, width: 30, height: 10 }], pageNumber: 1 }));
		layer.append(mark);
		return mark;
	};
	const keep = addMark("keep");
	addMark("delete-during-sharpen");
	const note = document.createElement("aside");
	note.setAttribute("data-onhand-note-for", "keep");
	note.setAttribute("data-onhand-note-collapsed", "true");
	note.textContent = "Original note";
	layer.append(note);
	let callback;
	let releaseRender;
	let reachedRender;
	const blockedRender = new Promise((resolve) => { releaseRender = resolve; });
	const startedRender = new Promise((resolve) => { reachedRender = resolve; });
	const positioned = [];
	const textLaidOut = [];
	const markWhenDrawing = [];
	const dependencies = {
		document, Element: dom.window.Element, CSS: { escape: (value) => value },
		getPdfPages: () => [page], getPageLayoutSize: () => ({ width: 200, height: 300 }),
		currentScale: 2, PDF_VIEWER_ANNOTATION_THEME: "light",
		findNoteForAnnotation: (id) => document.querySelector(`[data-onhand-note-for="${id}"]`),
		removeNotesForAnnotation: (id) => document.querySelector(`[data-onhand-note-for="${id}"]`)?.remove(),
		refreshPdfNotePositions: (...args) => positioned.push(args),
		window: { clearTimeout() {}, setTimeout(fn) { callback = fn; return 1; } },
		zoomRenderTimer: null, renderSequence: 1, zoomRevision: 1, ZOOM_RENDER_DELAY_MS: 1,
		commitTransientZoom() {}, countPendingPages: () => pendingPages,
		// "Still filling" is whether the background fill runs, not whether pages are unrendered.
		backgroundFillRunning: () => Boolean(pendingPages), scheduleBackgroundFill() {},
		pagesNearViewport: () => [page], pageNeedsSharperRender: () => true, setStatus() {}, layOutTextInView: () => textLaidOut.push(page),
		pdfDocument: { numPages: 3 },
		async renderSharpPagesNearViewport() { markWhenDrawing.push(keep.style.left, keep.style.width); reachedRender(); await blockedRender; },
	};
	const viewer = loadFunctions(["parsePdfAnchor", "clampPdfRectToPageSize", "unionRects", "makePdfHighlightPassive", "applyHighlightStyles", "refreshPdfAnnotationLayers", "settleZoomRender", "pdfRemoveAnnotations"], dependencies);
	viewer.settleZoomRender(1, 1);
	const settling = callback();
	if (!pendingPages) await startedRender;
	assert.equal(document.querySelector('[data-onhand-annotation-id="keep"]'), keep, "zoom must retain the actual mark element");
	assert.equal(keep.style.left, "20px");
	assert.equal(keep.style.width, "60px");
	assert.deepEqual(markWhenDrawing, pendingPages ? [] : ["20px", "60px"], "after a zoom the marks sit at their new places before any page is drawn again");
	assert.equal(layer.style.transform, "none");
	assert.equal(layer.getAttribute("data-onhand-pdf-coordinate-scale"), "2");
	assert.equal(document.querySelector('[data-onhand-note-for="keep"]'), note);
	assert.equal(note.getAttribute("data-onhand-note-collapsed"), "true");
	assert.equal(positioned.length, 1, "zoom lays out the notes once");
	assert.equal(textLaidOut.length, 1, "a zoom lays out the text in view, also while the rest of the PDF is still being drawn");
	const added = addMark("created-during-sharpen");
	viewer.pdfRemoveAnnotations(["delete-during-sharpen"]);
	note.textContent = "Edited during sharpening";
	note.setAttribute("data-onhand-note-collapsed", "false");
	releaseRender();
	await settling;
	assert.equal(document.querySelector('[data-onhand-annotation-id="created-during-sharpen"]'), added);
	assert.equal(document.querySelector('[data-onhand-annotation-id="delete-during-sharpen"]'), null);
	assert.equal(note.textContent, "Edited during sharpening");
	assert.equal(note.getAttribute("data-onhand-note-collapsed"), "false");
	viewer.refreshPdfAnnotationLayers();
	assert.equal(keep.style.left, "20px", "refresh at the same scale must not compound geometry");
	assert.equal(keep.children.length, 1, "refresh must replace old painted segments, not accumulate them");
	dom.window.close();
}

async function assertCitationAndHighlightSearchSurvivePageFailures() {
	const failures = new Set([3]);
	const texts = ["Page one", "References [14] Valid paper. [15] Another paper.", "Target passage"];
	const layerLookups = [];
	const pages = [2, 3].map((pageNumber) => ({ pageNumber, querySelector: (selector) => { layerLookups.push(selector); return null; },
		getBoundingClientRect: () => ({ width: 100, height: 150, top: 0 }) }));
	const dependencies = {
		pdfDocument: { numPages: 3 },
		async getPageTextContent(pageNumber) {
			if (failures.has(pageNumber)) throw new Error(`Damaged page ${pageNumber}`);
			return texts[pageNumber - 1];
		},
		sourceUrl: "https://example.test/fixture.pdf", document: { title: "Fixture" },
		extractCitationIdentifiers: () => ({}),
		getPdfPages: () => pages,
		isPendingPage: () => true, getPageNumber: (page) => page.pageNumber,
	};
	const viewer = loadFunctions(
		["normalizeText", "compactPendingSearchText", "isSearchableChar", "normalizeSearchChar", "buildSearchText", "normalizeSearchText", "compactSearchText", "findFuzzyTokenRange", "pdfFindCitation", "pageSearchForms", "loadPageTexts", "findPendingPageWithText"],
		{ ...dependencies, pageSearchFormsCache: new Map(), pageTextContentCache: new Map(), PAGE_TEXT_READS_AT_ONCE: constant("PAGE_TEXT_READS_AT_ONCE") },
	);
	const citation = await viewer.pdfFindCitation({ reference: "14" });
	assert.equal(citation.found, true, "an unreadable unrelated last page must not hide a healthy bibliography entry");
	assert.equal(citation.pageNumber, 2);
	assert.deepEqual(citation.coverage.failedPageNumbers, [3]);
	assert.equal(citation.coverage.incomplete, true);
	const missing = await viewer.pdfFindCitation({ reference: "99" });
	assert.equal(missing.found, false);
	assert.equal(missing.coverage.incomplete, true);
	assert.match(missing.message, /incomplete/i, "a partial miss must report its extraction gap");
	failures.clear();
	const complete = await viewer.pdfFindCitation({ reference: "14" });
	assert.equal(complete.coverage.incomplete, false);
	assert.deepEqual(complete.coverage.failedPageNumbers, []);
	failures.add(2);
	const failedPageNumbers = [];
	assert.equal(await viewer.findPendingPageWithText("Target passage", failedPageNumbers), 3,
		"a failed pending page must not hide a matching later page");
	assert.deepEqual(failedPageNumbers, [2]);
	let textLayerVerdict = async () => ({ likelyScanned: false });
	const highlightViewerWith = (changes) => loadFunctions(["pdfHighlightText", "findNearPdfTextMatch"], {
		layOutPageText() {},
		...dependencies, ...viewer, normalizePdfRegionRect: () => null, pdfAnchorPageNumber: () => null,
		visibleEnough: () => false, window: { innerHeight: 600 },
		describePdfTextLayer: () => textLayerVerdict(), PDF_SCAN_MISS_NOTE: constant("PDF_SCAN_MISS_NOTE"),
		...changes,
	});
	const highlightViewer = highlightViewerWith({});
	await assert.rejects(highlightViewerWith({ pdfDocument: null, findPendingPageWithText: async () => null, pdfNotLoadedMessage: () => "not here yet" }).pdfHighlightText("Absent passage"),
		/^Error: No visible text matched: Absent passage \(not here yet\)$/, "a mark on a PDF that has not arrived says so");
	await assert.rejects(highlightViewer.pdfHighlightText("Absent passage"), /search is incomplete: could not read pages 2/,
		"a pending-page miss must preserve the extraction failure instead of claiming a complete no-match");
	failures.clear();
	await assert.rejects(highlightViewer.pdfHighlightText("Absent passage"), /^Error: No visible text matched: Absent passage$/);
	// On a scan the miss says so: no other wording could land either.
	textLayerVerdict = async () => ({ likelyScanned: true });
	await assert.rejects(highlightViewer.pdfHighlightText("Absent passage."),
		/^Error: No visible text matched: Absent passage\. \(this PDF appears to be a scanned image without an extractable text layer, so no quote can match\)$/);
	textLayerVerdict = async () => ({ likelyScanned: null });
	await assert.rejects(highlightViewer.pdfHighlightText("Absent passage"), /^Error: No visible text matched: Absent passage$/, "an unfinished check is not a verdict");
	textLayerVerdict = async () => { throw new Error("check failed"); };
	await assert.rejects(highlightViewer.pdfHighlightText("Absent passage"), /^Error: No visible text matched: Absent passage$/, "a check that fails leaves the plain miss");
	// Unrendered pages of a long PDF hold a text layer for find-in-page. A
	// highlight compares their PDF.js text and never walks those layers.
	assert.deepEqual(layerLookups.filter((selector) => /textLayer/.test(selector)), [], "a highlight leaves the text layers of unrendered pages alone");
}

// A PDF's curly quotes and long dashes used to be compared as typed, so a
// quote with a plain " or - matched nothing; and with no near match at all, a
// quote that left out one word (or the "[12]" the PDF has mid-sentence) could
// not be marked. Punctuation no longer counts, and a near match lands when
// every page's exact passes found nothing.
async function assertPdfQuotesMatchDespitePunctuationAndMissingWords() {
	const dom = new JSDOM(`<body>
		<section class="page" data-page-number="1"><div class="textLayer">
			<span>Charlie Munger – The Architect of Berkshire Hathaway.</span>
			<span>He said “invest in wonderful businesses” and never looked back at the earlier mistakes.</span>
		</div></section>
		<section class="page" data-page-number="2"><div class="textLayer">
			<span>Recurrent models [12] typically factor computation along the symbol positions of the input and output sequences.</span>
		</div></section>
	</body>`);
	const { window } = dom;
	const pages = [...window.document.querySelectorAll(".page")];
	const names = [
		"normalizeText", "isSearchableChar", "normalizeSearchChar", "pdfTextNodeBoundaryNeedsSpace", "rangeTextWithPdfBoundarySpaces", "buildNormalizedTextMap",
		"buildSearchText", "normalizeSearchText", "compactSearchText", "collectMatchIndices", "commonSuffixLength", "commonPrefixLength", "scoreContextAt",
		"pickMatchIndex", "extractNormalizedContext", "extendRangeOverQuoteMarks", "rangeFromMapPositions", "findFuzzyTokenRange", "findMappedTextRange", "findNearPdfTextMatch",
	];
	const viewer = loadFunctions(names, {
		document: window.document, Node: window.Node, NodeFilter: window.NodeFilter, window,
		ANCHOR_CONTEXT_LENGTH: 80, MIN_CONTEXT_SCORE: 6,
		getPageNumber: (page) => Number(page.getAttribute("data-page-number")),
		isPendingPage: () => false,
		getPageTextContent: async () => "",
		ensurePageRendered: async () => {},
		getPdfPageByNumber: (pageNumber) => pages[pageNumber - 1],
	});
	const [first, second] = pages.map((page) => page.querySelector(".textLayer"));

	const plainQuotes = viewer.findMappedTextRange(first, 'He said "invest in wonderful businesses" and never looked back');
	assert.equal(plainQuotes?.fallback, undefined, "plain quotes for curly ones is an exact match");
	assert.match(plainQuotes.matchedText, /^He said “invest in wonderful businesses” and never looked back$/);
	assert.ok(viewer.findMappedTextRange(first, "Charlie Munger - The Architect of Berkshire Hathaway"), "a hyphen for an en dash matches");

	// A quote is matched on its letters and digits, so its highlight stopped
	// short of the full stop or bracket it ends or begins with.
	assert.match(viewer.findMappedTextRange(first, "never looked back at the earlier mistakes.").matchedText, /^never looked back at the earlier mistakes\.$/, "a quoted sentence keeps its full stop");
	assert.match(viewer.findMappedTextRange(second, "[12] typically factor computation").matchedText, /^\[12\] typically factor computation$/, "a quote keeps the bracket it opens with");
	assert.match(viewer.findMappedTextRange(first, "and never looked back.").matchedText, /^and never looked back$/, "a mark the page does not have there is not taken from its neighbour");

	const withoutCitation = "Recurrent models typically factor computation along the symbol positions of the input and output sequences.";
	assert.equal(viewer.findMappedTextRange(second, withoutCitation), null, "the exact passes don't skip the citation number");
	const near = viewer.findMappedTextRange(second, withoutCitation, 1, null, { fuzzy: true });
	assert.equal(near?.fallback, "approximate");
	assert.match(near.matchedText, /^Recurrent models \[12\] typically factor .* output sequences$/, "the near match covers the sentence, citation number included");
	assert.ok(
		viewer.findMappedTextRange(second, "Recurrent models [12] typically factor computation along the symbol positions of the input sequences", 1, null, { fuzzy: true }),
		"a longer quote can leave a word out",
	);
	assert.equal(viewer.findMappedTextRange(second, "Recurrent models [12] usually factor computation", 1, null, { fuzzy: true }), null, "a short quote must have all its words");
	assert.equal(
		viewer.findMappedTextRange(second, "Convolutional networks rarely factor images along the spatial dimensions of each layer", 1, null, { fuzzy: true }),
		null,
		"a sentence that only shares a few words is not a match",
	);

	const found = await viewer.findNearPdfTextMatch(withoutCitation, pages);
	assert.equal(found?.page, pages[1], "the near match is taken from the page that holds the sentence");
	assert.equal(await viewer.findNearPdfTextMatch("Convolutional networks rarely factor images along the spatial dimensions of each layer", pages), null);
	dom.window.close();
}

// The PDF search compared text as typed, so another form of a word, a Latin C
// typed for the Cyrillic С, or a space where the page has a hyphen found
// nothing, and the model searched one wording after another, a model round
// each. A phrase that is on no page now returns the passages that hold its
// words, and one call can carry several wordings.
async function assertPdfSearchFindsWordsWhenThePhraseIsAbsent() {
	const texts = [
		"Фотосинтез — сложный химический процесс преобразования энергии видимого света в энергию химических связей органических веществ при участии фотосинтетических пигментов.",
		"Газообмен листа: при фотодыхании кислород поглощается, а углекислый газ выделяется. При интенсивном фотосинтезе углеводы могут полимеризоваться.",
		"С4-фотосинтез, или цикл Хэтча — Слэка, уменьшает потери в процессе фотодыхания. Цикл Кальвина у таких растений идёт в клетках обкладки проводящих пучков.",
		"История изучения. В 1877 году В. Пфеффер назвал этот процесс «фотосинтезом». Хлорофиллы были впервые выделены в 1818 году.",
		"Photosynthesis in C3 plants fixes carbon directly. The organism keeps its stomata open, and photosynthesis slows when the station statistics show a dry season.",
	];
	const pages = texts.map((_, index) => ({ pageNumber: index + 1, querySelector: () => null, getBoundingClientRect: () => ({ width: 100, height: 150, top: 0 }) }));
	let textLayerChecks = 0;
	const viewer = loadFunctions(
		["normalizeText", "foldTypesetPunctuation", "snippetForMatch", "foldSearchWord", "searchWordsOf", "searchWordMatch", "rankPassagesByWords", "pdfSearch", "pdfSearchOne"],
		{
			pdfDocument: { numPages: texts.length },
			getPdfPages: () => pages,
			isPendingPage: () => true,
			getPageNumber: (page) => page.pageNumber,
			getPageTextContent: async (pageNumber) => texts[pageNumber - 1],
			loadPageTexts: async () => {},
			pdfPageText: () => "",
			findMappedTextRange: () => null,
			buildPdfAnchor: () => null,
			visibleEnough: () => false,
			describePdfTextLayer: async () => { textLayerChecks += 1; return { likelyScanned: false }; },
			sourceUrl: "https://example.test/fotosintez.pdf",
			document: { title: "Фотосинтез" },
			SEARCH_LOOKALIKE_LETTERS: constant("SEARCH_LOOKALIKE_LETTERS"),
			WORD_SEARCH_MAX_QUERY_WORDS: constant("WORD_SEARCH_MAX_QUERY_WORDS"),
			PDF_SEARCH_MAX_QUERIES: constant("PDF_SEARCH_MAX_QUERIES"),
		},
	);

	// The phrase as typed is still an exact match, with no word passages beside it.
	const exact = await viewer.pdfSearch({ query: "цикл Кальвина" });
	assert.equal(exact.matchCount, 1);
	assert.equal(exact.matches[0].pageNumber, 3);
	assert.equal(exact.wordMatches, undefined, "an exact match is not padded with word passages");
	assert.equal(exact.coverage.searchKind, "exact-text");

	// Another form of the word.
	const otherForm = await viewer.pdfSearch({ query: "фотодыхание" });
	assert.equal(otherForm.matchCount, 0, "the exact match count stays exact");
	assert.deepEqual(otherForm.wordMatches.map((passage) => passage.pageNumber).sort(), [2, 3]);
	assert.ok(otherForm.wordMatches.every((passage) => passage.matchKind === "words"));
	assert.ok(otherForm.wordMatches.some((passage) => passage.matchedWords.includes("фотодыхании")), "the words are reported as the page has them");
	assert.ok(texts[1].includes(otherForm.wordMatches.find((passage) => passage.pageNumber === 2).text.slice(0, 40)), "a passage is the page's own text");
	assert.equal(otherForm.coverage.searchedAllPages, true);
	assert.equal(otherForm.textLayer, undefined, "a word match is not reported as a scan");

	// A Latin C for the Cyrillic С, and a space for the hyphen.
	const lookalike = await viewer.pdfSearch({ query: "C4 фотосинтез" });
	assert.equal(lookalike.matchCount, 0);
	assert.equal(lookalike.wordMatches[0].pageNumber, 3);
	assert.deepEqual(lookalike.wordMatches[0].matchedWords, ["С4", "фотосинтез"]);
	assert.equal(lookalike.wordMatches[0].startsPage, true);

	// Numbers and short words must be the same word: C3 is not C4.
	assert.equal(viewer.searchWordMatch("c3", "c4"), 0);
	assert.equal(viewer.searchWordMatch("1877", "1878"), 0);
	assert.equal(viewer.searchWordMatch("кот", "кода"), 0);
	assert.equal(viewer.searchWordMatch(viewer.foldSearchWord("фотосинтеза"), viewer.foldSearchWord("Фотосинтез")), 0.8);
	assert.equal(viewer.searchWordMatch("organisms", "organism"), 0.8);
	assert.equal(viewer.searchWordMatch("plants", "plant"), 0.8);
	assert.equal(viewer.searchWordMatch("analysis", "analyses"), 0.8);
	assert.equal(viewer.searchWordMatch("plant", "planet"), 0, "a short Latin word that differs near its end is another word");
	assert.equal(viewer.searchWordMatch("word", "work"), 0);
	assert.equal(viewer.searchWordMatch("station", "statistics"), 0);
	assert.equal(viewer.searchWordMatch("process", "progress"), 0);
	const folded = (a, b) => viewer.searchWordMatch(viewer.foldSearchWord(a), viewer.foldSearchWord(b));
	assert.equal(folded("история", "историю"), 0.8);
	assert.equal(folded("вода", "воды"), 0.8, "a case ending on a short stem");
	assert.equal(folded("изучал", "изучение"), 0.8);
	assert.equal(folded("цикл", "циклический"), 0, "a much longer word is not a form of the short one");
	assert.equal(folded("вода", "водопровод"), 0);

	// A whole question: the rare words decide, not the ones every page has.
	const question = viewer.rankPassagesByWords(texts.map((text, index) => ({ pageNumber: index + 1, text })), "Кто и как изучал фотосинтез? Расскажи про историю открытия.");
	assert.equal(question.passages[0].pageNumber, 4, "the history page outranks pages that only say 'фотосинтез'");
	assert.ok(question.passages[0].matchedWords.includes("История"));

	// Words of the question that are on no page do not invent a passage.
	const absent = await viewer.pdfSearch({ query: "квантовая хромодинамика" });
	assert.equal(absent.matchCount, 0);
	assert.equal(absent.wordMatches, undefined);
	assert.deepEqual(absent.textLayer, { likelyScanned: false }, "a complete miss still says whether the PDF is a scan");

	// The phrase itself or nothing, for a caller that needs the exact place.
	textLayerChecks = 0;
	const exactOnly = await viewer.pdfSearch({ query: "фотодыхание", exactOnly: true });
	assert.equal(exactOnly.wordMatches, undefined);
	assert.equal(textLayerChecks, 1);

	// Passages only, from a page on: what the up-front read asks for.
	textLayerChecks = 0;
	const passagesOnly = await viewer.pdfSearch({ query: "Где происходит цикл Кальвина?", passagesOnly: true, minPageNumber: 3 });
	assert.equal(passagesOnly.matchCount, 0);
	assert.ok(passagesOnly.wordMatches.length >= 1);
	assert.ok(passagesOnly.wordMatches.every((passage) => passage.pageNumber >= 3), "pages before the given one are left out");
	assert.equal(passagesOnly.wordMatches[0].pageNumber, 3);
	const nothingPast = await viewer.pdfSearch({ query: "галобактерии", passagesOnly: true, minPageNumber: 3 });
	assert.equal(nothingPast.wordMatches, undefined);
	assert.equal(textLayerChecks, 0, "the up-front ranking does not inspect the text layer");

	// Several wordings in one call.
	const several = await viewer.pdfSearch({ query: "фотодыхание", queries: ["цикл Кальвина", "фотодыхание", "", "stomata"] });
	assert.deepEqual(several.queries.map((entry) => entry.query), ["фотодыхание", "цикл Кальвина", "stomata"], "the same wording is searched once");
	assert.equal(several.query, "фотодыхание | цикл Кальвина | stomata");
	assert.equal(several.matchCount, 2);
	assert.deepEqual(several.matches.map((match) => [match.query, match.pageNumber]), [["цикл Кальвина", 3], ["stomata", 5]]);
	assert.ok(several.queries[0].wordMatches.length >= 1, "a wording that missed keeps its word passages");
	assert.equal(several.queries[1].wordMatches, undefined);
	assert.ok(several.queries.every((entry) => entry.coverage.searchedAllPages === true), "each wording reports its own coverage");
	const capped = await viewer.pdfSearch({ query: "a1", queries: ["a2", "a3", "a4", "a5", "a6", "a7", "a8"] });
	assert.equal(capped.queries.length, constant("PDF_SEARCH_MAX_QUERIES"));
	await assert.rejects(viewer.pdfSearch({ query: "  ", queries: [] }), /non-empty query/);
}

// A line whose words are separate text runs (justified text, a heading a
// browser printed) was highlighted one box per word, with the spaces bare.
function assertHighlightBoxesJoinAlongALine() {
	const viewer = loadFunctions(["joinRectsAlongLines"], {});
	const word = (left, top, width = 40) => ({ left, top, width, height: 12 });
	assert.deepEqual(viewer.joinRectsAlongLines([word(10, 100), word(57, 100), word(105, 101)]), [{ left: 10, top: 100, width: 135, height: 13 }],
		"words a space apart on one line are one box");
	assert.equal(viewer.joinRectsAlongLines([word(10, 100), word(57, 100), word(10, 116)]).length, 2, "the next line is its own box");
	assert.equal(viewer.joinRectsAlongLines([word(10, 100), word(80, 100)]).length, 2, "a column gutter is not bridged");
	assert.deepEqual(viewer.joinRectsAlongLines([word(105, 100), word(57, 100), word(10, 100)]), [{ left: 10, top: 100, width: 135, height: 12 }],
		"runs that follow one another leftward join too");
	assert.deepEqual(viewer.joinRectsAlongLines([word(10, 100)]), [word(10, 100)]);
}

function assertFirstAnnotationCreatedDuringTransientZoom() {
	const dom = new JSDOM('<section class="page"></section>');
	try {
		const { document } = dom.window;
		const page = document.querySelector(".page");
		let width = 100, height = 150;
		Object.defineProperties(page, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
		page.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 300 });
		const viewer = loadFunctions(["getPageLayoutSize", "clampPdfRectToPageSize", "joinRectsAlongLines", "rangeRectsForPage", "unionRects", "ensureAnnotationLayer", "refreshPdfAnnotationLayers"], {
			document, currentScale: 2, committedScale: 1, getPdfPages: () => [page],
			textSegmentRectsForPage: () => [],
			parsePdfAnchor: (mark) => JSON.parse(mark.getAttribute("data-onhand-pdf-anchor")),
			applyHighlightStyles: (mark, rects) => mark.setAttribute("painted", JSON.stringify(rects)),
			refreshPdfNotePositions() {},
		});
		const rects = viewer.rangeRectsForPage({ getClientRects: () => [{ left: 20, top: 40, width: 60, height: 20 }] }, page);
		assert.deepEqual(rects, [{ left: 10, top: 20, width: 30, height: 10 }]);
		const layer = viewer.ensureAnnotationLayer(page);
		const mark = document.createElement("div");
		mark.setAttribute("data-onhand-highlight-kind", "pdf");
		mark.setAttribute("data-onhand-pdf-anchor", JSON.stringify({ rects }));
		layer.append(mark);
		// The gesture now commits its scale to the page's actual layout.
		width = 200; height = 300;
		viewer.refreshPdfAnnotationLayers();
		assert.deepEqual(JSON.parse(mark.getAttribute("painted")), [{ left: 20, top: 40, width: 60, height: 20 }],
			"the first mark created during a gesture must scale from its committed-layout coordinates");
		assert.equal(layer.firstElementChild, mark, "settling preserves the mark identity");
	} finally { dom.window.close(); }
}

async function assertPdfScrollRestoresInsideViewerWithPausedFrames() {
	let refreshed = false;
	const window = { scrollX: 0, scrollY: 0, scrollTo({ left, top, behavior }) {
		assert.equal(behavior, "auto");
		this.scrollX = Math.min(80, left); this.scrollY = Math.min(2400, top);
	} };
	const viewer = loadFunctions(["waitForNextFrame", "pdfRestoreScrollPosition", "runPdfToolkitMethod"], {
		window, document: { visibilityState: "visible" }, requestAnimationFrame: () => 1, setTimeout, updatePageFromScroll: () => { refreshed = true; },
	});
	// A hidden viewer (background tab) has no frame to wait for and Chrome
	// clamps its timers to 1 s; it yields a message-channel task instead.
	const hiddenViewer = loadFunctions(["waitForNextFrame"], {
		document: { visibilityState: "hidden" }, MessageChannel,
		requestAnimationFrame: () => assert.fail("a hidden viewer must not wait for a frame"),
		setTimeout: () => assert.fail("a hidden viewer must not wait on a clamped timer"),
	});
	await hiddenViewer.waitForNextFrame();
	const result = await viewer.runPdfToolkitMethod("restoreScrollPosition", [{ scrollX: 25, scrollY: 1200 }]);
	assert.deepEqual(result, { surface: "pdf", viewer: "onhand-pdf-viewer", scrollX: 25, scrollY: 1200 });
	assert.equal(refreshed, true, "restoring scroll updates the viewer page indicator");
	assert.deepEqual(await viewer.pdfRestoreScrollPosition({ scrollX: 500, scrollY: 5000 }),
		{ surface: "pdf", viewer: "onhand-pdf-viewer", scrollX: 80, scrollY: 2400 }, "return the actual clamped viewer position");

	const background = await readFile(new URL("../packages/browser-extension/background.js", import.meta.url), "utf8");
	for (const useBridge of [false, true]) {
		const calls = [];
		const dependencies = {
			resolveTargetTab: async () => ({ id: 7 }), withTabCommand: async (_id, fn) => fn(), simplifyTab: (tab) => tab,
			async callOnhandPdfViewerFrameViaRuntimePort(tabId, payload) {
				calls.push("port"); assert.equal(tabId, 7);
				if (useBridge) throw new Error("Port disconnected");
				return viewer.runPdfToolkitMethod(payload.methodName, payload.args);
			},
			async callOnhandPdfViewerFrameViaBridge(tabId, payload) {
				calls.push("bridge"); assert.equal(tabId, 7);
				return viewer.runPdfToolkitMethod(payload.methodName, payload.args);
			},
			evaluateInTab: () => assert.fail("PDF scroll must not evaluate the tab's native top frame"),
		};
		const command = new Function(...Object.keys(dependencies), `${declaration("handleCommandInner", background)}\nreturn handleCommandInner;`)(...Object.values(dependencies));
		const restored = await command("pdf_restore_scroll", { tabId: 7, scrollX: 25, scrollY: 1200 });
		assert.equal(restored.scroll.scrollY, 1200);
		assert.deepEqual(calls, useBridge ? ["port", "bridge"] : ["port"]);
	}
}

// The viewer's own "not in this PDF" used to be sent again over three more
// routes to the same viewer, each running the search again, and on a tab the
// debugger may not attach to the last route added Chrome's refusal to the
// message (a failed page capture read as "restricted").
async function assertViewerAnswersAreNotSentAgain() {
	const background = await readFile(new URL("../packages/browser-extension/background.js", import.meta.url), "utf8");
	const load = (names, dependencies) => new Function(...Object.keys(dependencies), `${names.map((name) => declaration(name, background)).join("\n")}\nreturn { ${names.join(", ")} };`)(...Object.values(dependencies));

	// The runtime port marks an answer from the viewer; a missing port is not one.
	const listeners = [];
	const port = {
		onMessage: { addListener: (fn) => listeners.push(fn), removeListener: (fn) => listeners.splice(listeners.indexOf(fn), 1) },
		postMessage(message) {
			queueMicrotask(() => [...listeners].forEach((fn) => fn({ type: "onhand-pdf-viewer-evaluate-result", requestId: message.requestId, ok: false, error: "No visible text matched: absent quote" })));
		},
	};
	const records = new Map([["7|https://example.test/a.pdf", { port }]]);
	const { callOnhandPdfViewerFrameViaRuntimePort } = load(["callOnhandPdfViewerFrameViaRuntimePort"], {
		chrome: { tabs: { get: async (id) => ({ id }) } },
		resolveInlineOnhandPdfViewerSourceUrl: async () => "https://example.test/a.pdf",
		onhandPdfViewerPortRecords: records,
		onhandPdfViewerPortKey: (tabId, url) => `${tabId}|${url}`,
		normalizeExecuteScriptValue: (value) => value,
		PDF_READER_FRAME_EXECUTION_TIMEOUT_MS: 1000,
		setTimeout, clearTimeout,
	});
	const answered = await callOnhandPdfViewerFrameViaRuntimePort(7, { command: "page-toolkit-method" }, "missing").catch((error) => error);
	assert.equal(answered.message, "No visible text matched: absent quote");
	assert.equal(answered.onhandPdfViewerAnswered, true, "a failure the viewer reported is its answer");
	const missing = await callOnhandPdfViewerFrameViaRuntimePort(8, { command: "page-toolkit-method" }, "No Onhand PDF viewer frame context found for highlightText").catch((error) => error);
	assert.equal(missing.onhandPdfViewerAnswered, undefined, "a tab without a viewer port has not answered");

	const run = async (portError) => {
		const calls = [];
		const { executePageToolkitMethodViaOnhandPdfViewerFrame } = load(["isOnhandPdfViewerAnswer", "executePageToolkitMethodViaOnhandPdfViewerFrame"], {
			async callOnhandPdfViewerFrameViaRuntimePort() { calls.push("port"); throw portError; },
			async callOnhandPdfViewerFrameViaBridge() { calls.push("bridge"); throw new Error("No Onhand PDF viewer frame context found for highlightText"); },
			async evaluateInOnhandPdfViewerFrameViaScripting() { calls.push("scripting"); throw new Error("No Onhand PDF viewer frame context found for highlightText"); },
			async evaluateInMatchingFrame() { calls.push("debugger"); throw new Error("Cannot access a chrome-extension:// URL of different extension"); },
			frameOrContextLooksLikeOnhandPdfViewer: () => true,
			createPageToolkit: () => ({}),
		});
		const error = await executePageToolkitMethodViaOnhandPdfViewerFrame(7, "highlightText", ["absent quote", {}]).catch((caught) => caught);
		return { calls, message: error.message };
	};
	assert.deepEqual(await run(answered), { calls: ["port"], message: "No visible text matched: absent quote" }, "the viewer's answer stands as it is, with nothing added");
	const unsupported = Object.assign(new Error("Unsupported Onhand PDF viewer toolkit method: getScrollState"), { onhandPdfViewerAnswered: true });
	assert.deepEqual((await run(unsupported)).calls, ["port", "bridge", "scripting", "debugger"], "a method the viewer lacks still goes on to the generic toolkit");
	assert.deepEqual((await run(new Error("Timed out waiting for Onhand PDF viewer runtime bridge"))).calls, ["port", "bridge", "scripting", "debugger"], "a port that did not answer still falls back to the other routes");
}

async function assertGenericScrollSettlesWithPausedFrames() {
	const runtimeSource = await readFile(new URL("../packages/browser-extension/src/browser-runtime.ts", import.meta.url), "utf8");
	const { code: runtimeCode } = await transform(runtimeSource, { loader: "ts", target: "es2022" });
	const roots = 'const collectRestoreScrollRoots = () => [{ type: "window", maxX: 100, maxY: 2000, scrollHeight: 2600, clientHeight: 600 }];';
	const expression = new Function("replayScrollRootsScript", `${declaration("replayScrollToScript", runtimeCode)}\n${declaration("replayScrollPositionExpression", runtimeCode)}\nreturn replayScrollPositionExpression;`)(() => roots)(25, 1200);
	const window = { scrollX: 0, scrollY: 0, innerHeight: 600, scrollTo({ left, top, behavior }) { if (behavior === "instant") Object.assign(this, { scrollX: left, scrollY: top }); } };
	let timeout;
	try {
		const result = await Promise.race([
			new Function("window", "requestAnimationFrame", "setTimeout", "clearTimeout", `return ${expression};`)(window, () => 1, setTimeout, clearTimeout),
			new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Scroll waited indefinitely for an animation frame")), 1000); }),
		]);
		assert.equal(result.scrollX, 25);
		assert.equal(result.scrollY, 1200, "generic page scroll must settle even when no animation frame arrives");
	} finally { clearTimeout(timeout); }
}

// Notes without room beside the page sit over it. The card last shown or
// clicked always has a place; others stay open while no card covers another:
// every card the reader opened, and a card Onhand added only where it is clear
// of the text. The rest fold into tabs at the page edge, level with their
// highlights. (One card a page was the rule at first: opening a second note
// closed the first, so two notes could not be read together.)
function assertNarrowPdfNotesFoldToTabs() {
	// A card is measured where it has the page's width to size itself in, not
	// at the margin spot it is leaving (zooming in past the margin columns
	// measured it narrow there, called it clear of the text, then widened it).
	assert.match(
		source,
		/setImportantStyle\(note, "left", "0px"\);\n\t\tconst measuredRect = note\.getBoundingClientRect\(\);/,
		"in-page cards are measured at the page's left edge",
	);
	const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
	const build = ({ pageWidth = 500, pageHeight = 650, tops = [200, 215, 230], dense = true } = {}) => {
		const dom = new JSDOM('<section class="page" data-page-number="1"><div class="textLayer"></div><div class="onhand-pdf-annotation-layer"></div></section>');
		const { document } = dom.window;
		const page = document.querySelector(".page");
		const layer = page.lastElementChild;
		Object.defineProperties(page, { clientWidth: { get: () => pageWidth }, clientHeight: { get: () => pageHeight } });
		page.getBoundingClientRect = () => rect(0, 0, pageWidth, pageHeight);
		// A dense page: a line of text every 16 px, margin to margin.
		for (let top = 20; dense && top < pageHeight - 20; top += 16) {
			const line = document.createElement("span");
			line.getBoundingClientRect = () => rect(40, top, pageWidth - 80, 12);
			page.firstElementChild.append(line);
		}
		const notes = tops.map((top, index) => {
			const id = `a${index + 1}`;
			const mark = document.createElement("div");
			mark.setAttribute("data-onhand-annotation-id", id);
			mark.getBoundingClientRect = () => rect(80, top, Math.min(340, pageWidth - 160), 12);
			const note = document.createElement("div");
			note.setAttribute("data-onhand-pdf-note", "true");
			note.setAttribute("data-onhand-note-for", id);
			note.setAttribute("data-onhand-note-collapsed", "false");
			note.setAttribute("data-onhand-note-opened", String(index + 1));
			note.getBoundingClientRect = () => {
				const folded = note.getAttribute("data-onhand-note-collapsed") === "true";
				return rect(parseFloat(note.style.left) || 0, parseFloat(note.style.top) || 0, folded ? 30 : 300, folded ? 30 : 90);
			};
			layer.append(mark, note);
			return note;
		});
		const viewer = loadFunctions(
			["setImportantStyle", "setImportantStyles", "setPdfNoteCollapsed", "getPageLayoutSize", "toPageRect", "rectOverlapArea", "getPdfTextRects", "scorePdfNoteCandidate", "choosePdfNotePosition", "layoutPdfInPageNotes", "markPdfNoteOpened", "expandPdfNoteForAnnotation"],
			{
				document, CSS: { escape: (value) => value }, pdfNoteOpenSequence: 10,
				PDF_NOTE_FOLDED_ATTRIBUTE: "data-onhand-note-folded", PDF_NOTE_OPENED_ATTRIBUTE: "data-onhand-note-opened", PDF_NOTE_READER_OPENED_ATTRIBUTE: "data-onhand-note-reader-opened",
				PDF_NOTE_TAB_SIZE: 30, PDF_NOTE_TAB_INSET: 6, PDF_NOTE_TAB_GAP: 4, PDF_NOTE_CLEAR_TEXT_FRACTION: constant("PDF_NOTE_CLEAR_TEXT_FRACTION"),
				findNoteForAnnotation: (id) => notes[Number(id.slice(1)) - 1],
				refreshPdfNotePositions: ([target], note) => viewer.layoutPdfInPageNotes(target, target.getBoundingClientRect(), note || null),
			},
		);
		const layout = (note = null) => viewer.layoutPdfInPageNotes(page, page.getBoundingClientRect(), note);
		const open = () => notes.filter((note) => note.getAttribute("data-onhand-note-collapsed") !== "true");
		const covering = () => {
			const cards = open().map((note) => note.getBoundingClientRect());
			return cards.some((a, i) => cards.some((b, j) => i < j && viewer.rectOverlapArea(a, b) > 0));
		};
		return { dom, notes, viewer, layout, open, covering };
	};

	// A dense page, notes Onhand added: every extra card would sit on the text, so only the latest stays open.
	const dense = build();
	try {
		const { notes, viewer, layout, open, covering } = dense;
		layout();
		assert.deepEqual(open(), [notes[2]], "the latest note stays open");
		const tabs = notes.slice(0, 2);
		for (const tab of tabs) {
			assert.equal(tab.getAttribute("data-onhand-note-folded"), "true");
			assert.equal(tab.style.left, "6px", "a tab sits at the page edge nearer its highlight");
			assert.equal(tab.style.opacity, "0.9");
		}
		assert.equal(tabs[0].style.top, "200px", "a tab is level with its highlight");
		assert.equal(tabs[1].style.top, "234px", "tabs stack without covering each other");
		// The reader opens another: the card already open stays open beside it.
		viewer.expandPdfNoteForAnnotation("a1");
		assert.deepEqual(open(), [notes[0], notes[2]], "opening one note does not close another");
		assert.equal(covering(), false, "and neither card covers the other");
		assert.equal(notes[0].hasAttribute("data-onhand-note-folded"), false);
		assert.equal(notes[1].getAttribute("data-onhand-note-folded"), "true", "a note nobody opened stays a tab");
		// They stay through a later layout (a zoom step, a new render).
		layout();
		assert.deepEqual(open(), [notes[0], notes[2]]);
		// The third, too.
		viewer.expandPdfNoteForAnnotation("a2");
		assert.deepEqual(open(), notes, "three notes the reader opened are all open");
		assert.equal(covering(), false);
		// Closing one leaves the others as they were, and it is an ordinary tab again.
		viewer.setPdfNoteCollapsed(notes[0], true);
		layout();
		assert.deepEqual(open(), [notes[1], notes[2]]);
		assert.equal(notes[0].hasAttribute("data-onhand-note-folded"), false, "a note the reader closed is not waiting for room");
		assert.equal(notes[0].hasAttribute("data-onhand-note-reader-opened"), false);
	} finally { dense.dom.window.close(); }

	// A page with room clear of the text (slides, a title page): the notes Onhand added all stay open.
	const clear = build({ dense: false });
	try {
		clear.layout();
		assert.deepEqual(clear.open(), clear.notes, "cards clear of the text stay open together");
		assert.equal(clear.covering(), false);
	} finally { clear.dom.window.close(); }

	// No way to show two cards without one covering the other: the one just opened wins, as before.
	const cramped = build({ pageWidth: 340, pageHeight: 150, tops: [40, 70], dense: false });
	try {
		const { notes, viewer, layout, open } = cramped;
		layout();
		assert.deepEqual(open(), [notes[1]]);
		viewer.expandPdfNoteForAnnotation("a1");
		assert.deepEqual(open(), [notes[0]], "cards never cover each other, whoever opened them");
		assert.equal(notes[1].getAttribute("data-onhand-note-folded"), "true");
		assert.equal(notes[1].hasAttribute("data-onhand-note-reader-opened"), false);
	} finally { cramped.dom.window.close(); }
}

// Centered pages split the spare width; when only the two gutters together fit
// a note column, the pages slide left to make one.
function assertPdfPagesSlideForOneNoteColumn() {
	const dom = new JSDOM('<section class="page" data-page-number="1"><div class="onhand-pdf-annotation-layer"></div></section>');
	try {
		const { document } = dom.window;
		const page = document.querySelector(".page");
		const layer = page.firstElementChild;
		let viewportWidth = 900, pageWidth = 509;
		Object.defineProperty(document.documentElement, "clientWidth", { get: () => viewportWidth });
		Object.defineProperties(page, { clientWidth: { get: () => pageWidth }, clientHeight: { get: () => 659 } });
		const viewer = { style: { translate: "", setProperty(name, value) { this[name] = value; }, removeProperty(name) { this[name] = ""; } } };
		page.getBoundingClientRect = () => {
			const left = (viewportWidth - pageWidth) / 2 + (parseFloat(viewer.style.translate) || 0);
			return { left, top: 0, width: pageWidth, height: 659, right: left + pageWidth, bottom: 659 };
		};
		const notes = loadFunctions(["getPageLayoutSize", "measurePdfMarginNoteSides", "updatePdfNoteShift"], {
			document, window: { innerWidth: viewportWidth }, viewer, pdfNoteShift: 0,
			PDF_MARGIN_NOTE_MIN_WIDTH: 180, PDF_MARGIN_NOTE_MAX_WIDTH: 300, PDF_MARGIN_NOTE_GAP: 16, PDF_NOTE_SHIFT_KEEP_LEFT: 24,
		});
		assert.equal(notes.updatePdfNoteShift(), false, "no notes, no shift");
		assert.equal(viewer.style.translate, "");
		const note = document.createElement("div");
		note.setAttribute("data-onhand-pdf-note", "true");
		layer.append(note);
		// Gutters of 195.5 px: neither fits a 180 px column with its gaps, together they do.
		assert.equal(notes.updatePdfNoteShift(), true);
		assert.equal(viewer.style.translate, "-138px 0");
		assert.deepEqual(notes.measurePdfMarginNoteSides(page, page.getBoundingClientRect()), { right: 300, left: 0 });
		assert.equal(notes.updatePdfNoteShift(), false, "an unchanged layout keeps its shift");
		viewportWidth = 1440;
		assert.equal(notes.updatePdfNoteShift(), true);
		assert.equal(viewer.style.translate, "", "wide windows keep the page centered");
		viewportWidth = 900; pageWidth = 785;
		notes.updatePdfNoteShift();
		assert.equal(viewer.style.translate, "", "without room for a column the page stays put");
	} finally { dom.window.close(); }
}

// A new --scale-factor lays a page's text out again, so a zoom must not hand one
// to every page: a 900-page PDF stood still for two seconds. How much the browser
// really lays out is counted in run-real-pdf-zoom-regressions.mjs.
function assertZoomStretchesTextLayers() {
	const { document } = new JSDOM('<main id="viewer"><section class="page" style="width: 600px; height: 800px"></section><section class="page" style="width: 600px; height: 800px"></section><section class="page" style="width: 600px; height: 800px"></section></main>').window;
	const viewer = document.querySelector("#viewer");
	const pages = [...viewer.children];
	const zoom = loadFunctions(["hasTransientZoom", "centeredTransientZoomAnchor", "commitTransientZoom", "createTextLayer", "scaleTextLayerForZoom", "layOutPageText"], {
		document, viewer, window: { scrollX: 0, scrollY: 0 }, currentScale: 1.5, committedScale: 1, transientZoomAnchor: null, transientZoomGeometry: null, transientZoomCentersHorizontally: false, transientZoomScroll: null,
		getPdfPages: () => pages, scaleAnnotationLayerForZoom() {}, restoreZoomAnchor() {},
	});
	// The second page's text was laid out two zooms ago; the third has none yet.
	pages[0].append(zoom.createTextLayer(1));
	pages[1].append(zoom.createTextLayer(0.75));
	const state = () => pages.slice(0, 2).map((page) => [page.firstElementChild.style.getPropertyValue("--scale-factor"), page.firstElementChild.style.transform]);
	zoom.commitTransientZoom();
	assert.deepEqual(pages.map((page) => page.style.width), ["900px", "900px", "900px"], "every page takes the new size");
	assert.deepEqual(state(), [["1", "scale(1.5)"], ["0.75", "scale(2)"]], "a page's text keeps the scale it was laid out at and is stretched over its page");
	assert.equal(viewer.style.getPropertyValue("--scale-factor"), "", "no scale is set for all pages at once");
	for (const page of pages) zoom.layOutPageText(page);
	assert.deepEqual(state(), [["1.5", ""], ["1.5", ""]], "a page about to be read or marked is laid out at the current scale, with no transform left");
	zoom.scaleTextLayerForZoom(pages[0], 3);
	assert.equal(state()[0][1], "scale(2)");
	zoom.scaleTextLayerForZoom(pages[0], 1.5);
	assert.equal(state()[0][1], "", "back at the scale it was laid out at, a page needs no transform");

	// Zoomed far out, more pages are in view than get a sharper image. The text of
	// every one is laid out again: a drag reads the letters under the pointer.
	const column = Array.from({ length: 8 }, (_, index) => ({ index, getBoundingClientRect: () => ({ width: 150, height: 200, top: index * 200 - 200, bottom: index * 200 }) }));
	const laidOut = [];
	const view = {
		selectionDrag: null, document: { querySelector: () => null }, window: { innerHeight: 900 }, pagesOrderedFromViewport: () => [...column].sort((a, b) => Math.abs(a.index - 2) - Math.abs(b.index - 2)), layOutPageText: (page) => laidOut.push(page.index),
	};
	loadFunctions(["pagesNearViewport", "layOutTextInView"], { ...view, selectionDrag: {} }).layOutTextInView();
	assert.deepEqual(laidOut, [], "no text is laid out under a selection being dragged");
	const near = loadFunctions(["pagesNearViewport", "layOutTextInView"], view);
	near.layOutTextInView();
	assert.deepEqual(laidOut.sort(), [1, 2, 3, 4, 5], "the text of every page in view, and of no other page, is laid out again");
	assert.equal(near.pagesNearViewport().length, 2, "sharper images stay limited to two pages");
}

// PDF.js sizes the text by the --scale-factor it finds, and stretches each run by
// the scale of the viewport it is given. If the two differ, words and their marks
// sit beside the page's picture. Both places that make a text layer are run here.
async function assertTextLayersCarryTheirScale() {
	const dom = new JSDOM('<main id="viewer"></main>');
	const { document } = dom.window;
	dom.window.HTMLCanvasElement.prototype.getContext = () => ({});
	const viewer = document.querySelector("#viewer");
	const laidOut = [];
	class TextLayer {
		constructor({ container, viewport }) {
			laidOut.push({ page: container.parentElement.dataset.pageNumber, viewport: viewport.scale, layer: Number(container.style.getPropertyValue("--scale-factor")) });
		}
		async render() {}
	}
	const open = (drawing = () => {}) => {
		viewer.innerHTML = [1, 2].map((number) => `<section class="page" data-page-number="${number}" data-onhand-pdf-pending="true" style="width: 720px; height: 960px"></section>`).join("");
		const functions = loadFunctions(["createTextLayer", "scaleTextLayerForZoom", "canvasOutputScale", "renderPageContent", "renderPageTextOnly", "textFromPdfTextItems", "normalizeText", "hasTransientZoom", "centeredTransientZoomAnchor", "commitTransientZoom"], {
			document, window: { scrollX: 0, scrollY: 0, devicePixelRatio: 1 }, viewer, TextLayer, renderSequence: 1, currentScale: 1.8, committedScale: 1.2, MAX_CANVAS_PIXELS: 1e9, MAX_CANVAS_DIMENSION: 1e5,
			pageTextContentCache: new Map(), pageRenderPromises: new Map(), transientZoomAnchor: null, transientZoomGeometry: null, transientZoomCentersHorizontally: false, transientZoomScroll: null,
			getPdfPages: () => [...viewer.children], scaleAnnotationLayerForZoom() {}, restoreZoomAnchor() {},
			pdfDocument: { getPage: async () => ({
				getViewport: ({ scale }) => ({ scale, width: 600 * scale, height: 800 * scale }),
				render: () => ({ promise: Promise.resolve().then(() => drawing(functions)) }),
				getTextContent: async () => ({ items: [] }),
			}) },
		});
		return functions;
	};
	const transform = (page) => page.querySelector(".textLayer").style.transform;

	const opened = open();
	await opened.renderPageContent(viewer.children[0], 1, 1);
	await opened.renderPageTextOnly(viewer.children[1], 2, 1);
	assert.deepEqual(laidOut.splice(0), [{ page: "1", viewport: 1.2, layer: 1.2 }, { page: "2", viewport: 1.2, layer: 1.2 }], "a drawn page and a page with text only both carry the scale their text is laid out at");
	assert.deepEqual([...viewer.children].map(transform), ["", ""], "and are not stretched before a zoom");

	// The reader zooms while the page is being drawn: its text comes after.
	await open((functions) => functions.commitTransientZoom()).renderPageContent(viewer.children[0], 1, 1);
	assert.deepEqual(laidOut.splice(0), [{ page: "1", viewport: 1.2, layer: 1.2 }], "text that arrives after a zoom keeps to the scale its page was drawn for");
	assert.equal(viewer.children[0].style.width, "1080px");
	assert.equal(Number(/^scale\((.+)\)$/.exec(transform(viewer.children[0]))?.[1]).toFixed(6), "1.500000", "and is stretched over the page's new size");
}

// A window resize refits through a zoom preview. A citation jump during the
// preview must survive the commit instead of snapping back to where the
// preview began (the "citation 2 reaches its PDF note" CI flake).
function assertZoomCommitKeepsScrollFromPreview() {
	const commitWith = (scrollY) => {
		const restored = [];
		const zoom = loadFunctions(["hasTransientZoom", "centeredTransientZoomAnchor", "commitTransientZoom"], {
			window: { scrollX: 0, scrollY }, viewer: { style: { transform: "translate3d(0px, 0px, 0) scale(0.9)", transformOrigin: "0 0", setProperty() {} } },
			currentScale: 0.8, committedScale: 0.86, transientZoomAnchor: { pageNumber: 1, xRatio: 0.5, yRatio: 0.4, clientX: 270, clientY: 500 },
			transientZoomGeometry: {}, transientZoomCentersHorizontally: false, transientZoomScroll: { x: 0, y: 0 },
			getPdfPages: () => [], scaleAnnotationLayerForZoom() {}, visibleViewportWidth: () => 540,
			captureZoomAnchor: () => ({ pageNumber: 3, xRatio: 0.5, yRatio: 0.1, clientX: 270, clientY: 500 }),
			restoreZoomAnchor: (anchor) => restored.push(anchor),
		});
		zoom.commitTransientZoom();
		return restored[0];
	};
	assert.equal(commitWith(0).pageNumber, 1, "an undisturbed preview restores its own anchor");
	assert.equal(commitWith(1339).pageNumber, 3, "a scroll during the preview keeps the new reading position");
}

// A model that reads "pages 1-2" of a paper needs to know where the method
// and the results are. The viewer lists the document's sections with their
// pages: from its bookmarks, or, when it has none, from its numbered headings.
async function assertSectionsComeFromBookmarksOrNumberedHeadings() {
	const names = ["normalizeText", "outlineEntryPageNumber", "readOutlineSections", "numberedHeadingOnLine", "numberedHeadingRun", "readNumberedHeadingSections", "loadPdfSections", "pdfSectionList"];
	const constants = Object.fromEntries(
		["PDF_SECTION_LIST_MAX", "PDF_SECTION_TITLE_MAX_CHARS", "PDF_SECTION_HEADING_SCAN_MAX_PAGES", "PDF_SECTION_MIN_NUMBERED_HEADINGS", "PDF_SECTION_WAIT_MS", "NUMBERED_HEADING_LINE"].map((name) => [name, constant(name)]),
	);
	const lines = (...text) => ({ getTextContent: async () => ({ items: text.map((str) => ({ str, hasEOL: true })) }) });
	const load = async (pdf) => {
		const viewer = loadFunctions(names, { ...constants, pdfDocument: pdf, pdfSections: [], pdfSectionsLoad: null });
		await viewer.loadPdfSections(pdf);
		return await viewer.pdfSectionList();
	};

	// Bookmarks: named and explicit destinations, two levels deep.
	const refs = { intro: { num: 1 }, method: { num: 5 }, setup: { num: 6 } };
	const bookmarked = {
		numPages: 40,
		getOutline: async () => [
			{ title: "1  Introduction", dest: "sec.intro", items: [] },
			{ title: "Method", dest: [refs.method, { name: "XYZ" }], items: [{ title: "Setup", dest: [refs.setup], items: [{ title: "Too deep", dest: [refs.setup] }] }] },
			{ title: "Broken link", dest: "missing" },
			{ title: "Appendix", dest: [11, { name: "Fit" }] },
		],
		getDestination: async (name) => (name === "sec.intro" ? [refs.intro, { name: "XYZ" }] : null),
		getPageIndex: async (ref) => ({ 1: 0, 5: 4, 6: 5 })[ref.num],
		getPage: async () => assert.fail("a document with bookmarks is not scanned for headings"),
	};
	assert.deepEqual(await load(bookmarked), [
		{ title: "1 Introduction", pageNumber: 1, level: 1 },
		{ title: "Method", pageNumber: 5, level: 1 },
		{ title: "Setup", pageNumber: 6, level: 2 },
		{ title: "Appendix", pageNumber: 12, level: 1 },
	]);

	// A lone top bookmark is the document's title (a browser's "print to PDF"
	// writes one): the sections are its children.
	const titled = { ...bookmarked, getOutline: async () => [{ title: "A Paper About Things", dest: [0], items: await bookmarked.getOutline() }] };
	assert.deepEqual((await load(titled)).map((section) => `${section.level} ${section.title}`), ["1 1 Introduction", "1 Method", "2 Setup", "1 Appendix"]);

	// A book: hundreds of bookmarks are cut down to its chapters.
	const book = {
		numPages: 900,
		getOutline: async () => Array.from({ length: 20 }, (_, chapter) => ({
			title: `Chapter ${chapter + 1}`,
			dest: [chapter * 40],
			items: Array.from({ length: 5 }, (_, part) => ({ title: `Part ${part + 1}`, dest: [chapter * 40 + part] })),
		})),
		getDestination: async () => null,
		getPageIndex: async () => 0,
	};
	const chapters = await load(book);
	assert.equal(chapters.length, 20);
	assert.ok(chapters.every((section) => section.level === 1), "only chapters when every entry would not fit");

	// No bookmarks: the headings numbered 1, 2, 3, … in page order. A footnote
	// "1 …" above the first heading, a numbered list item, a table row and a
	// sentence are not headings.
	const pages = {
		1: lines("A Paper About Things", "1 Equal contribution", "Abstract", "1 Introduction", "We study things. In 2 Related Work we survey."),
		2: lines("2 Related Work", "1. First, we collect the data and clean it carefully before doing anything else at all.", "3 12.5 44.1"),
		3: lines("3 Method", "3.1 Setup", "Table 2 Results by model"),
		4: lines("4 Results:", "4 Results", "5 Limitations and Future Work"),
	};
	const plain = { numPages: 4, getOutline: async () => null, getPage: async (pageNumber) => pages[pageNumber] };
	assert.deepEqual(await load(plain), [
		{ title: "1 Introduction", pageNumber: 1, level: 1 },
		{ title: "2 Related Work", pageNumber: 2, level: 1 },
		{ title: "3 Method", pageNumber: 3, level: 1 },
		{ title: "4 Results", pageNumber: 4, level: 1 },
		{ title: "5 Limitations and Future Work", pageNumber: 4, level: 1 },
	]);

	// Two numbered lines are not a section list, and a document without either is still fine.
	const sparse = { numPages: 2, getOutline: async () => [], getPage: async (pageNumber) => (pageNumber === 1 ? lines("1 Overview", "2 Details") : lines("Body text.")) };
	assert.deepEqual(await load(sparse), []);
	const unreadable = { numPages: 3, getOutline: async () => { throw new Error("no catalog"); }, getPage: async () => { throw new Error("Damaged page stream"); } };
	assert.deepEqual(await load(unreadable), []);
}

// Two columns of three lines, the second line of the left one short, with a gap
// between the second and third lines as between paragraphs.
function assertSelectionStaysNearThePointerInBlankSpace() {
	const { placeInBlankSpace } = loadFunctions(["placeInBlankSpace", "placeBesideRightToLeftLine", "storedLine", "storedColumn"], {});
	const box = (run, left, right, top, rightToLeft = false) => ({ run, rightToLeft, left, right, top, bottom: top + 10 });
	const runs = [box("L1", 0, 100, 0), box("L2", 0, 40, 14), box("L3", 0, 100, 50), box("R1", 120, 220, 0), box("R2", 120, 220, 14), box("R3", 120, 220, 50)];
	const place = (x, y, reached) => placeInBlankSpace(runs, x, y, reached);
	// Past a short line's end, the end of that line and not of the longer one above.
	assert.deepEqual(place(60, 19, "L1"), { run: "L2", side: "after" });
	assert.deepEqual(place(-8, 55, "L1"), { run: "L3", side: "before" });
	// Between two columns, the column the selection came from, though the other is nearer.
	assert.deepEqual(place(115, 5, "L1"), { run: "L1", side: "after" });
	assert.deepEqual(place(105, 5, "R1"), { run: "R1", side: "before" });
	// Between two paragraphs: where it was, until the next line is the nearer one.
	assert.deepEqual(place(30, 28, "L2"), { run: "L2", side: null });
	assert.deepEqual(place(30, 45, "L2"), { run: "L3", side: "before" });
	assert.deepEqual(place(30, 30, "L3"), { run: "L2", side: "after" });
	// Pressed in blank space, with nothing reached yet: the nearest line.
	assert.deepEqual(place(112, 5, null), { run: "R1", side: "before" });
	assert.equal(placeInBlankSpace([], 5, 5, null), null);
	// A line stored in two runs, then a short one: that is the next line, not a column.
	const linked = [box("A1", 0, 50, 0), box("A2", 55, 100, 0), box("B", 0, 30, 14)];
	assert.deepEqual(placeInBlankSpace(linked, 45, 19, "A2"), { run: "B", side: "after" });
	// A short heading, an indented block under it, and a second column: down the
	// margin the block is taken line by line, and the second column is not.
	const indented = [box("T", 0, 30, 0), box("I1", 50, 100, 20), box("I2", 50, 100, 34), box("C1", 120, 220, 0), box("C2", 120, 220, 48)];
	assert.deepEqual(placeInBlankSpace(indented, -8, 25, "T"), { run: "I1", side: "before" });
	assert.deepEqual(placeInBlankSpace(indented, -8, 39, "T"), { run: "I2", side: "before" });
	assert.deepEqual(placeInBlankSpace(indented, -8, 53, "I2"), { run: "I2", side: "before" });
	// Hebrew: a line ends at its left edge. The second is stored in three runs from
	// left to right, one of them a number; the third in two, from right to left.
	const hebrew = [box("H1", 0, 100, 0, true), box("H2a", 20, 40, 14, true), box("H2b", 42, 50, 14), box("H2c", 56, 100, 14, true), box("H3a", 60, 100, 28, true), box("H3b", 10, 50, 28, true)];
	const beside = (x, y, reached = "H1") => placeInBlankSpace(hebrew, x, y, reached);
	assert.deepEqual(beside(-8, 5), { run: "H1", side: "after" });
	assert.deepEqual(beside(108, 5), { run: "H1", side: "before" });
	assert.deepEqual(beside(10, 19), { run: "H2c", side: "after" }, "the whole of a line stored left to right");
	assert.deepEqual(beside(108, 19), { run: "H2a", side: "before" }, "none of it");
	assert.deepEqual(beside(52, 19), { run: "H2b", side: "after" }, "between two of its runs");
	assert.deepEqual(beside(-8, 33), { run: "H3b", side: "after" });
	assert.deepEqual(beside(108, 33), { run: "H3a", side: "before" });
	assert.deepEqual(beside(52, 33), { run: "H3b", side: "before" }, "between two runs stored right to left");
	// An English line that ends with a Hebrew word still ends at its right edge.
	assert.deepEqual(placeInBlankSpace([box("E", 0, 80, 0), box("H", 84, 100, 0, true)], 108, 5, "E"), { run: "H", side: "after" });
}

// A PDF from a server that sends it only whole had 20 s to arrive: 8 MB at
// 300 KB a second take 27 s and could never be opened. The time now counts
// from the last bytes.
async function assertPdfsThatKeepArrivingAreWaitedFor() {
	const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
	// 100 by 100, with a red square in the middle.
	const onePagePdf = () => {
		const draw = "1 0 0 rg 25 25 50 50 re f";
		const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R /Resources << >> >>", `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
		return new TextEncoder().encode(`%PDF-1.4\n${objects.map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`).join("")}trailer << /Size 5 /Root 1 0 R >>\n%%EOF\n`);
	};
	const names = ["megabytes", "describePdfDownload", "pdfDownloadStatus", "pdfNotLoadedMessage", "getPdfDocumentWithTimeout", "isHttpsUrl", "decodeBase64PdfBytes", "openSavedPdfCopy", "savedPdfCopyOnceLoaded", "downloadPdfOrOpenSavedCopy"];
	// answer: what background.js says to a message from the viewer.
	const build = (answer = () => null) => {
		let now = 0;
		let timers = [];
		const newTask = () => {
			const task = { destroyed: false, onProgress: null, destroy: async () => { task.destroyed = true; } };
			task.promise = new Promise((resolve, reject) => Object.assign(task, { resolve, reject }));
			task.promise.catch(() => {});
			return task;
		};
		const task = newTask(), copyTask = newTask();
		const sent = [];
		const setTimer = (run, ms, every = 0) => { const timer = { run, at: now + ms, every }; timers.push(timer); return timer; };
		const clearTimer = (timer) => { if (timer) timer.cleared = true; timers = timers.filter((other) => other !== timer); };
		const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
		const statusElement = { textContent: "Loading PDF..." };
		const dom = new JSDOM("<body></body>");
		const viewer = loadFunctions(names, {
			window: { setTimeout: setTimer, clearTimeout: clearTimer, setInterval: (run, ms) => setTimer(run, ms, ms), clearInterval: clearTimer },
			chrome: { runtime: { sendMessage: async (message) => { sent.push([now, message]); return answer(message); } } },
			Date: { now: () => now },
			document: dom.window.document,
			statusElement,
			setStatus: (text) => { statusElement.textContent = text; },
			getDocument: (options) => (options.data ? copyTask : task),
			pdfDownload: null,
			PDF_LOAD_TIMEOUT_MS: constant("PDF_LOAD_TIMEOUT_MS"),
			SAVED_PDF_COPY_AFTER_MS: constant("SAVED_PDF_COPY_AFTER_MS"),
			KEEP_PDF_PERMISSION_EVERY_MS: constant("KEEP_PDF_PERMISSION_EVERY_MS"),
			PDF_TAB_LOAD_WAIT_MS: constant("PDF_TAB_LOAD_WAIT_MS"),
			PDF_LOAD_PROGRESS_BYTES: constant("PDF_LOAD_PROGRESS_BYTES"),
			PDF_LOAD_PATIENCE_MAX_BYTES: constant("PDF_LOAD_PATIENCE_MAX_BYTES"),
		});
		const pass = async (ms) => {
			now += ms;
			const due = timers.filter((timer) => timer.at <= now);
			timers = timers.filter((timer) => timer.at > now || timer.every);
			for (const timer of due) {
				if (timer.cleared) continue;
				timer.at = now + timer.every;
				timer.run();
				await settle();
			}
			await settle();
		};
		const start = (options = { url: "https://papers.example/slow.pdf" }) => {
			const outcome = { done: "" };
			(options.load || ((load) => viewer.getPdfDocumentWithTimeout(load, 20000)))(options).then((opened) => { outcome.done = "open"; outcome.opened = opened; }, (error) => { outcome.done = error.message; });
			return outcome;
		};
		// `bytes` every second, as PDF.js reports them, until the load ends.
		const stream = async (outcome, bytes, seconds, total, from = 0) => {
			let loaded = from;
			for (let second = 0; second < seconds && !outcome.done; second += 1) {
				loaded += bytes;
				task.onProgress?.({ loaded, total });
				await pass(1000);
			}
			return loaded;
		};
		return { ...viewer, task, copyTask, sent, statusElement, dom, pass, start, stream, clock: () => now, pending: () => timers.length };
	};
	{
		const h = build();
		const outcome = h.start();
		await h.stream(outcome, 300_000, 26, 8_000_000);
		assert.equal(outcome.done, "", "still loading after 26 s, with bytes coming");
		assert.equal(h.statusElement.textContent, "Loading PDF... 7.8 of 8.0 MB", "the reader sees how far it is");
		assert.deepEqual(h.pdfDownloadStatus(), { progress: "7.8 of 8.0 MB", runningMs: 26000, quietMs: 1000, restMs: 641 }, "and so does whoever waits for the viewer");
		h.task.resolve({});
		await h.pass(0);
		assert.equal(outcome.done, "open");
		assert.equal(h.pending(), 0, "no time limit is left running");
		assert.equal(h.task.onProgress, null, "bytes that arrive after the PDF has opened change no status line");
		assert.equal(h.pdfDownloadStatus(), null);
	}
	{
		const h = build();
		const outcome = h.start();
		await h.stream(outcome, 2_000_000, 2, 8_000_000);
		await h.pass(18_000);
		assert.equal(outcome.done, "", "19 s after the last bytes");
		await h.pass(1000);
		assert.equal(outcome.done, "Timed out loading the PDF.", "20 s after them, a download that stopped half-way has failed");
		assert.equal(h.task.destroyed, true, "and its request is closed");
	}
	{
		const h = build();
		const outcome = h.start();
		await h.pass(20_000);
		assert.equal(outcome.done, "Timed out loading the PDF.", "a server that sends nothing gets the same 20 s as before");
	}
	{
		// The retry with cookies counts the same way.
		const h = build();
		const outcome = h.start({ url: "https://papers.example/slow.pdf", withCredentials: true });
		await h.stream(outcome, 300_000, 26, 8_000_000);
		assert.equal(outcome.done, "");
		assert.equal(h.pdfDownloadStatus().progress, "7.8 of 8.0 MB");
	}
	{
		// Whoever waits is told when nothing has come, and for how long.
		const h = build();
		h.start();
		await h.pass(9000);
		assert.deepEqual(h.pdfDownloadStatus(), { progress: "", runningMs: 9000, quietMs: 9000, restMs: null });
	}
	const url = "https://papers.example/slow.pdf";
	const kept = (message) => (message.savedCopyOnly ? { ok: true, dataBase64: btoa("%PDF-1.7") } : { ok: true });
	const loadOrCopy = (h) => h.start({ url, load: ({ url: address }) => h.downloadPdfOrOpenSavedCopy({ url: address }) });
	{
		// The tab has the whole PDF and the browser kept it: no need to wait
		// for a second download of it on a slow line.
		const h = build(kept);
		const outcome = loadOrCopy(h);
		await h.stream(outcome, 100_000, 4, 8_000_000);
		assert.deepEqual(h.sent, [], "a download that is soon done asks for nothing");
		await h.stream(outcome, 100_000, 1, 8_000_000, 400_000);
		assert.deepEqual(h.sent, [[5000, { type: "pdf-viewer:load-authorized-source", url, savedCopyOnly: true }]]);
		assert.equal(h.pdfDownloadStatus().progress, "0.5 of 8.0 MB", "the download goes on beside it");
		h.copyTask.resolve("the copy");
		await h.pass(0);
		assert.deepEqual([outcome.done, outcome.opened], ["open", "the copy"]);
		assert.equal(h.task.destroyed, true, "the download is ended");
		assert.equal(h.pending(), 0);
		assert.equal(h.pdfDownloadStatus(), null);
	}
	{
		// No copy: the download goes on, and so does the permission for the
		// ways round it, which lasts two minutes.
		const h = build((message) => (message.savedCopyOnly ? { ok: false, error: "The browser kept no copy of this PDF." } : { ok: true }));
		const outcome = loadOrCopy(h);
		await h.stream(outcome, 50_000, 140, 8_000_000);
		assert.equal(outcome.done, "", "still loading");
		assert.deepEqual(h.sent.map(([at, message]) => [at, message.type, message.stillDownloading]), [
			[5000, "pdf-viewer:load-authorized-source", undefined],
			...[20000, 40000, 60000, 80000, 100000, 120000, 140000].map((at) => [at, "pdf-viewer:authorize-credentialed-source", true]),
		]);
		h.task.reject(new Error("network error"));
		await h.pass(0);
		assert.equal(outcome.done, "network error");
		await h.pass(60_000);
		assert.equal(h.sent.length, 8, "and it is not kept alive after the download");
	}
	// The question came while the tab itself is still loading the PDF. The
	// browser is asked for the copy from 5 s on and says no after 20 s each
	// time, until the tab has it (tabDoneAt).
	const whileTabLoads = (tabDoneAt = Infinity) => {
		const asked = [];
		const h = build((message) => {
			if (!message.savedCopyOnly) return { ok: true };
			return new Promise((resolve) => { asked.push({ at: h.clock(), resolve }); });
		});
		h.outcome = loadOrCopy(h);
		h.asked = asked;
		h.second = async (loaded, total) => {
			if (loaded) h.task.onProgress?.({ loaded, total });
			await h.pass(1000);
			const last = asked.at(-1);
			if (last && h.clock() >= tabDoneAt) last.resolve({ ok: true, dataBase64: btoa("%PDF-1.7") });
			else if (last && h.clock() - last.at >= 20_000) last.resolve({ ok: false });
			await h.pass(0);
		};
		return h;
	};
	{
		const h = whileTabLoads(60_000);
		h.copyTask.resolve("the copy");
		for (let second = 1; second < 60; second += 1) await h.second(second * 100_000, 8_000_000);
		assert.deepEqual([h.outcome.done, h.task.destroyed], ["", false], "the tab may never finish: the viewer's own download goes on beside it");
		await h.second();
		assert.deepEqual([h.outcome.opened, h.task.destroyed, h.pending()], ["the copy", true, 0], "the tab was first");
		assert.deepEqual(h.asked.map(({ at }) => at), [5000, 25_000, 45_000]);
	}
	for (const [total, name] of [[8_000_000, "one that is nearly here goes on"], [undefined, "and one of unknown size: nobody can tell"]]) {
		const h = whileTabLoads();
		const real = getDocument({ data: onePagePdf(), verbosity: 0 });
		const { destroy } = h.task;
		h.task.destroy = async () => { await destroy(); await real.destroy(); };
		for (let second = 1; second <= 26; second += 1) await h.second(second * 300_000, total);
		assert.deepEqual([h.outcome.done, h.task.destroyed, h.asked.length], ["", false, 2], name);
		h.task.resolve(await real.promise);
		await h.second();
		assert.equal(h.outcome.done, "open");
		for (let second = 0; second < 30; second += 1) await h.second();
		assert.equal(h.asked.length, 2, "nothing is asked for after that");
		// The reader has the PDF open while its tab goes on loading: a page
		// drawn now, or taken as a picture, still needs PDF.js.
		const page = await h.outcome.opened.getPage(1);
		const picture = h.outcome.opened.canvasFactory.create(100, 100);
		await page.render({ canvasContext: picture.context, viewport: page.getViewport({ scale: 1 }) }).promise;
		assert.deepEqual([...picture.context.getImageData(50, 50, 1, 1).data], [255, 0, 0, 255], "the opened PDF still draws");
		await real.destroy();
	}
	{
		const h = whileTabLoads();
		while (!h.outcome.done && h.clock() < 300_000) await h.second(h.clock() < 140_000 ? 1000 + h.clock() * 100 : 0, 80_000_000);
		assert.equal(h.outcome.done, "Timed out loading the PDF.", "neither comes: the ways round a failed download follow");
		assert.equal(h.asked.length, 7, "a tab that never has it is not asked for ever");
	}
	{
		// The download is done first: the copy is let go.
		const h = build(kept);
		const outcome = loadOrCopy(h);
		await h.stream(outcome, 100_000, 5, 8_000_000);
		h.task.resolve("the download");
		await h.pass(0);
		assert.equal(outcome.opened, "the download");
		let released = false;
		h.copyTask.resolve({ destroy: async () => { released = true; } });
		await h.pass(0);
		assert.equal(released, true);
	}
	{
		// A copy that turns out not to open changes nothing for the download.
		const h = build(kept);
		const outcome = loadOrCopy(h);
		await h.stream(outcome, 300_000, 6, 8_000_000);
		h.copyTask.reject(new Error("Invalid PDF structure."));
		await h.pass(0);
		assert.equal(outcome.done, "");
		assert.equal(h.pdfDownloadStatus().progress, "1.8 of 8.0 MB");
	}
	{
		// Without https there is no copy to be had, as before.
		const h = build(kept);
		h.start({ load: () => h.downloadPdfOrOpenSavedCopy({ url: "http://papers.example/slow.pdf" }) });
		await h.pass(19_000);
		assert.deepEqual(h.sent, []);
	}
	assert.match(code, /return await downloadPdfOrOpenSavedCopy\(baseOptions\);\s+\} catch \(initialError\) \{/, "every web PDF goes this way");
	{
		const h = build();
		const outcome = h.start();
		const loaded = await h.stream(outcome, 2_000_000, 2, 8_000_000);
		await h.stream(outcome, 1, 60, 8_000_000, loaded);
		assert.equal(outcome.done, "Timed out loading the PDF.");
		assert.equal(h.clock(), 21_000, "a byte now and then does not keep a load going");
	}
	{
		// No Content-Length, and an address that never stops sending.
		const h = build();
		const outcome = h.start();
		await h.stream(outcome, 20_000_000, 5, undefined);
		assert.equal(h.statusElement.textContent, "Loading PDF... 100.0 MB");
		assert.equal(h.pdfDownloadStatus().restMs, null);
		await h.stream(outcome, 20_000_000, 100, undefined, 100_000_000);
		assert.equal(outcome.done, "Timed out loading the PDF.");
		assert.ok(h.clock() < 50_000, "an endless file ends at a size");
	}
	{
		// Bytes already in memory: only opening them is timed, as before.
		const h = build();
		const outcome = h.start({ data: new Uint8Array(4) });
		assert.equal(h.task.onProgress, null);
		assert.equal(h.pdfDownloadStatus(), null);
		await h.pass(20_000);
		assert.equal(outcome.done, "Timed out loading the PDF.");
	}
	{
		// A tool that needs the PDF is told that it is not here. An empty
		// result read as a PDF without text: a scan.
		const h = build();
		const outcome = h.start();
		assert.match(h.pdfNotLoadedMessage(), /^This PDF has not finished downloading, so nothing in it can be read/);
		await h.stream(outcome, 300_000, 10, 8_000_000);
		assert.match(h.pdfNotLoadedMessage(), /^This PDF has not finished downloading \(3\.0 of 8\.0 MB so far\), so nothing in it can be read/);
		h.dom.window.document.body.innerHTML = '<section class="onhand-pdf-error">Timed out loading the PDF.</section>';
		assert.equal(h.pdfNotLoadedMessage(), "Onhand PDF viewer failed to load the PDF: Timed out loading the PDF.");
		const run = (pdfDocument) => loadFunctions(["runPdfToolkitMethod"], {
			pdfDocument,
			pdfNotLoadedMessage: () => "not here yet",
			pdfSearch: () => "searched", pdfReadPages: () => "read", pdfCapturePageImage: () => "pictured", pdfGetSelectionInfo: () => "selection",
		}).runPdfToolkitMethod;
		for (const [method, answer] of [["searchPdf", "searched"], ["readPdfPages", "read"], ["capturePdfPageImage", "pictured"]]) {
			await assert.rejects(run(null)(method, [{}]), /^Error: not here yet$/);
			assert.equal(await run({ numPages: 3 })(method, [{}]), answer);
		}
		// The status command carries it to whoever waits.
		const status = loadFunctions(["runViewerCommand"], { document: h.dom.window.document, statusElement: h.statusElement, pageCountElement: { textContent: "" }, pageInput: null, pdfDocument: null, pdfSections: [], sourceUrl: "", PDF_FETCHING_FROM_SITE_ATTRIBUTE: "x", pdfDownloadStatus: () => ({ progress: "3.0 of 8.0 MB" }) });
		assert.deepEqual((await status.runViewerCommand({ command: "status" })).download, { progress: "3.0 of 8.0 MB" });
		assert.equal(await run(null)("getSelectionInfo"), "selection", "what the reader has selected can still be asked");
	}
}

assertZoomCommitKeepsScrollFromPreview();
await assertPdfsThatKeepArrivingAreWaitedFor();
assertZoomStretchesTextLayers();
await assertTextLayersCarryTheirScale();
assertSelectionStaysNearThePointerInBlankSpace();
assertNarrowPdfNotesFoldToTabs();
assertPdfPagesSlideForOneNoteColumn();
assertPageRangesParse();
await assertExtractionCoverage();
await assertSectionsComeFromBookmarksOrNumberedHeadings();
await assertHandedOverSelectionStaysUntilTheReaderClicks();
await assertPagesInViewAreDrawnWhenTheBudgetIsSpent();
await assertDrawingEndsWithPagesOfDifferentSizes();
assertPagesInViewAreNamedWithoutTheirText();
await assertLongPdfsKeepOnlyNearbyPageImages();
assertOnlyTheTextOfUndrawnPagesWaits();
assertAHiddenTabIsWatchedFromTheStart();
await assertPdfJsLetsGoWhenDrawingStops();
await assertUnrenderedPagesKeepTextWithoutBeingWalked();
await assertPageTextsAreReadTogetherAndOnce();
await assertAnimationFramesContinueInAHiddenTab();
assertPendingPageSearchFormsAreCached();
await assertZoomPreservesLiveEdits(0);
await assertZoomPreservesLiveEdits(1);
await assertCitationAndHighlightSearchSurvivePageFailures();
await assertPdfQuotesMatchDespitePunctuationAndMissingWords();
await assertPdfSearchFindsWordsWhenThePhraseIsAbsent();
assertFirstAnnotationCreatedDuringTransientZoom();
assertHighlightBoxesJoinAlongALine();
await assertPdfScrollRestoresInsideViewerWithPausedFrames();
await assertViewerAnswersAreNotSentAgain();
await assertGenericScrollSettlesWithPausedFrames();
console.log("PDF viewer review regressions: PASS");
