// Real-browser PDF zoom geometry regression.
//
// Generates a deterministic multi-page PDF whose pages are full-page raster
// images (the expensive shape of a scanned document), serves it locally, then
// launches a fresh Chromium/Helium profile with the unpacked extension. Trusted
// ctrl+wheel input verifies the two native-feeling zoom rules:
//   1. pages that fit between gray margins remain centered during and after zoom
//   2. oversized pages preserve the point under the cursor
//
// The fixture also mixes page sizes so grid alignment cannot accidentally test
// only the widest page. No model calls or personal/local PDF files are needed.
//
// A second generated PDF has many pages of text and no pictures: a zoom may lay
// out the text of the pages in view, not of every page. A third has more pages
// than stay drawn: the text of the others is not laid out until something needs it,
// and in a tab hidden for three minutes only the pages around the reader stay drawn.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import WebSocket from "ws";
import { removeTestProfile, startTestBrowser, stopTestBrowser } from "./lib/test-browser.mjs";

const EXT_DIR = fileURLToPath(new URL("../packages/browser-extension", import.meta.url));
const EXT_ID_FALLBACK = "hpjpjeehgbloadhdidmecpijppodibim";
const OVERALL_TIMEOUT_MS = 120_000;
const CENTER_TOLERANCE_PX = 0.5;
const ANCHOR_TOLERANCE_PX = 1;
const MAX_PREVIEW_LATENCY_MS = 250;
const MAX_SETTLE_LATENCY_MS = 1_500;
const VERBOSE = Boolean(process.env.ONHAND_TEST_VERBOSE);

const BROWSER_CANDIDATES = [
	process.env.ONHAND_TEST_BROWSER,
	"/Applications/Helium.app/Contents/MacOS/Helium",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
].filter(Boolean);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => VERBOSE && console.log(...args);

function findBrowser() {
	for (const candidate of BROWSER_CANDIDATES) if (existsSync(candidate)) return candidate;
	return null;
}

function pickAvailablePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => {
				if (port > 0) resolve(port);
				else reject(new Error("Could not allocate a CDP port"));
			});
		});
	});
}

function launchBrowser(profile, port) {
	const browserPath = findBrowser();
	if (!browserPath) throw new Error("No Chromium-based browser found. Set ONHAND_TEST_BROWSER.");
	return startTestBrowser(
		browserPath,
		profile,
		[
			`--load-extension=${EXT_DIR}`,
			`--disable-extensions-except=${EXT_DIR}`,
			`--remote-debugging-port=${port}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--force-device-scale-factor=1",
			"--window-size=1280,1000",
			"about:blank",
		],
	);
}

function scanPixels(width, height) {
	const pixels = Buffer.allocUnsafe(width * height);
	let seed = 0x51f15e;
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			const noise = (seed >>> 29) - 3;
			const textBand = y > 120 && y < height - 120 && y % 92 < 8 && x > 110 && x < width - 90;
			const heading = y > 70 && y < 105 && x > 180 && x < width - 180;
			const marginMark = x > 60 && x < 78 && y > 160 && y < height - 180 && y % 210 < 80;
			pixels[y * width + x] = Math.max(18, Math.min(250, (textBand || heading || marginMark ? 45 : 242) + noise));
		}
	}
	return pixels;
}

function pdfStream(dictionary, data) {
	return Buffer.concat([
		Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, "latin1"),
		data,
		Buffer.from("\nendstream", "latin1"),
	]);
}

function generateScannedPdf() {
	const imageWidth = 1200;
	const imageHeight = 1600;
	const compressedImage = deflateSync(scanPixels(imageWidth, imageHeight), { level: 6 });
	const pageSizes = [
		{ width: 612, height: 792 },
		{ width: 540, height: 720 },
		{ width: 612, height: 792 },
	];
	const pageObjectIds = pageSizes.map((_, index) => 3 + index);
	const imageObjectId = 6;
	const contentObjectIds = pageSizes.map((_, index) => 7 + index);
	const objects = new Map();
	objects.set(1, Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"));
	objects.set(2, Buffer.from(`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageSizes.length} >>`, "latin1"));
	pageSizes.forEach((size, index) => {
		objects.set(
			pageObjectIds[index],
			Buffer.from(
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size.width} ${size.height}] /Resources << /XObject << /Scan ${imageObjectId} 0 R >> >> /Contents ${contentObjectIds[index]} 0 R >>`,
				"latin1",
			),
		);
		const paint = Buffer.from(`q\n${size.width} 0 0 ${size.height} 0 0 cm\n/Scan Do\nQ`, "latin1");
		objects.set(contentObjectIds[index], pdfStream("", paint));
	});
	objects.set(
		imageObjectId,
		pdfStream(
			`/Type /XObject /Subtype /Image /Width ${imageWidth} /Height ${imageHeight} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
			compressedImage,
		),
	);

	const chunks = [Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "latin1")];
	const offsets = new Array(10).fill(0);
	let length = chunks[0].length;
	for (let id = 1; id <= 9; id += 1) {
		const body = objects.get(id);
		assert.ok(body, `missing generated PDF object ${id}`);
		offsets[id] = length;
		const object = Buffer.concat([Buffer.from(`${id} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
		chunks.push(object);
		length += object.length;
	}
	const xrefOffset = length;
	let xref = "xref\n0 10\n0000000000 65535 f \n";
	for (let id = 1; id <= 9; id += 1) xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
	xref += `trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	chunks.push(Buffer.from(xref, "latin1"));
	return Buffer.concat(chunks);
}

const TEXT_PAGES = 40;
const LONG_TEXT_PAGES = 90;
const TEXT_LINES = 40;
const textLine = (pageNumber, line) => `Page ${pageNumber} line ${line} holds words that a zoom need not lay out again`;

function generateTextPdf(pageCount) {
	const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
	const kids = [];
	for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
		const lines = Array.from({ length: TEXT_LINES }, (_, line) => `BT /F1 11 Tf 60 ${740 - line * 17} Td (${textLine(pageNumber, line + 1)}) Tj ET`).join("\n");
		objects.push(`<< /Length ${lines.length} >>\nstream\n${lines}\nendstream`);
		objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`);
		kids.push(`${objects.length} 0 R`);
	}
	objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
	let pdf = "%PDF-1.7\n";
	const offsets = objects.map((body, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
	return Buffer.from(`${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

function connect(url) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
		ws.on("open", () => resolve(ws));
		ws.on("error", reject);
	});
}

class Cdp {
	constructor(ws) {
		this.ws = ws;
		this.nextId = 1;
		this.pending = new Map();
		ws.on("message", (raw) => {
			const message = JSON.parse(raw);
			if (!message.id || !this.pending.has(message.id)) return;
			const entry = this.pending.get(message.id);
			this.pending.delete(message.id);
			clearTimeout(entry.timeout);
			if (message.error) entry.reject(new Error(message.error.message + (message.error.data ? `: ${message.error.data}` : "")));
			else entry.resolve(message.result);
		});
		const rejectPending = (reason) => {
			for (const entry of this.pending.values()) {
				clearTimeout(entry.timeout);
				entry.reject(new Error(reason));
			}
			this.pending.clear();
		};
		ws.on("close", () => rejectPending("CDP connection closed"));
		ws.on("error", (error) => rejectPending(`CDP connection failed: ${error?.message || error}`));
	}

	send(method, params = {}, sessionId) {
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			const timeout = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP ${method} timed out`));
			}, 10_000);
			this.pending.set(id, { resolve, reject, timeout });
			this.ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
	}

	close() {
		this.ws.close();
	}
}

async function waitForCdp(port, timeoutMs = 20_000) {
	const startedAt = Date.now();
	for (;;) {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/json/version`);
			if (response.ok) return await response.json();
		} catch {}
		if (Date.now() - startedAt > timeoutMs) throw new Error("Browser CDP endpoint did not come up");
		await delay(250);
	}
}

async function discoverExtensionId(cdp) {
	for (let attempt = 0; attempt < 80; attempt += 1) {
		const targets = (await cdp.send("Target.getTargets")).targetInfos;
		const extensionTarget = targets.find((target) => /^chrome-extension:\/\/[a-p]{32}\/(background\.js|sidepanel\.html|options\.html)/.test(String(target.url || "")));
		if (extensionTarget?.url) return new URL(extensionTarget.url).host;
		await delay(250);
	}
	return EXT_ID_FALLBACK;
}

async function openViewer(port, pdfUrl) {
	const version = await waitForCdp(port);
	const cdp = new Cdp(await connect(version.webSocketDebuggerUrl));
	const extensionId = await discoverExtensionId(cdp);
	const viewerUrl = `chrome-extension://${extensionId}/pdf-viewer.html?url=${encodeURIComponent(pdfUrl)}`;
	const { targetId } = await cdp.send("Target.createTarget", { url: viewerUrl });
	await cdp.send("Target.activateTarget", { targetId });
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
	await cdp.send("Page.bringToFront", {}, sessionId);
	const evaluate = async (expression) => {
		const response = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
		if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || "viewer evaluation failed");
		return response.result?.value;
	};
	return { cdp, sessionId, evaluate, viewerUrl };
}

async function waitForViewer(viewer) {
	for (let attempt = 0; attempt < 160; attempt += 1) {
		const raw = await viewer.evaluate(`JSON.stringify({
			readyState: document.readyState,
			pageCount: document.querySelectorAll('.page[data-page-number]').length,
			firstCanvasWidth: document.querySelector('.page[data-page-number="1"] canvas')?.width || 0,
			status: document.querySelector('#onhand-pdf-status')?.textContent || '',
			error: document.querySelector('.onhand-pdf-error')?.textContent || ''
		})`);
		const state = JSON.parse(String(raw || "{}"));
		if (state.error) throw new Error(`PDF viewer error: ${state.error}`);
		if (state.pageCount === 3 && state.firstCanvasWidth > 0) return state;
		await delay(100);
	}
	throw new Error("Timed out waiting for scanned PDF viewer pages");
}

async function selectPageAndFit(viewer, pageNumber) {
	await viewer.evaluate(`new Promise((resolve) => {
		const input = document.querySelector('#onhand-pdf-page');
		input.value = ${JSON.stringify(String(pageNumber))};
		input.dispatchEvent(new Event('change', { bubbles: true }));
		setTimeout(() => {
			document.querySelector('#onhand-pdf-zoom-value')?.click();
			setTimeout(resolve, 450);
		}, 80);
	})`);
	return readGeometry(viewer, pageNumber);
}

async function readGeometry(viewer, pageNumber) {
	const raw = await viewer.evaluate(`(() => {
		const page = document.querySelector('.page[data-page-number=${JSON.stringify(String(pageNumber))}]');
		const rect = page?.getBoundingClientRect();
		if (!rect) return JSON.stringify({ error: 'page missing' });
		const canvases = [...page.querySelectorAll('canvas')];
		return JSON.stringify({
			zoom: document.querySelector('#onhand-pdf-zoom-value')?.textContent || '',
			left: rect.left,
			top: rect.top,
			center: rect.left + rect.width / 2,
			width: rect.width,
			height: rect.height,
			// The document scrolls, so center within its visible width: innerWidth
			// also counts an always-on scrollbar (macOS with a mouse attached), which
			// made a correctly centered page read about half a scrollbar off.
			viewportWidth: document.documentElement.clientWidth,
			viewportCenter: document.documentElement.clientWidth / 2,
			windowWidth: innerWidth,
			transform: document.querySelector('#viewer')?.style.transform || 'none',
			status: document.querySelector('#onhand-pdf-status')?.textContent || '',
			canvasCount: canvases.length,
			canvasPixels: canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0),
		});
	})()`);
	const geometry = JSON.parse(String(raw || "{}"));
	if (geometry.error) throw new Error(geometry.error);
	return geometry;
}

async function traceWheel(viewer, pageNumber, { deltaY, clientX }) {
	const before = await readGeometry(viewer, pageNumber);
	const startedAt = performance.now();
	await viewer.cdp.send(
		"Input.dispatchMouseEvent",
		{ type: "mouseWheel", x: clientX, y: Math.max(120, Math.min(700, before.top + Math.min(before.height / 2, 320))), deltaX: 0, deltaY, modifiers: 2 },
		viewer.sessionId,
	);
	let during = null;
	let settled = null;
	let previewLatencyMs = null;
	let settleLatencyMs = null;
	for (let attempt = 0; attempt < 120; attempt += 1) {
		await delay(16);
		const state = await readGeometry(viewer, pageNumber);
		if (!during && state.transform !== "none") {
			during = state;
			previewLatencyMs = performance.now() - startedAt;
		}
		if (during && state.transform === "none" && state.zoom !== before.zoom) {
			settled = state;
			settleLatencyMs = performance.now() - startedAt;
			break;
		}
	}
	assert.ok(during, `page ${pageNumber}: pinch should produce a compositor preview`);
	assert.ok(settled, `page ${pageNumber}: pinch should commit its geometry`);
	return { before, during, settled, previewLatencyMs, settleLatencyMs };
}

function assertRasterStayedVisible(trace, label) {
	assert.ok(trace.before.canvasCount >= 1, `${label}: scanned page should have a rendered canvas`);
	assert.equal(trace.during.canvasCount, trace.before.canvasCount, `${label}: pinch preview should not remove the scanned canvas`);
	assert.ok(trace.during.canvasPixels > 0, `${label}: pinch preview should keep raster pixels available`);
	assert.ok(trace.previewLatencyMs <= MAX_PREVIEW_LATENCY_MS, `${label}: preview took ${trace.previewLatencyMs.toFixed(1)}ms`);
	assert.ok(trace.settleLatencyMs <= MAX_SETTLE_LATENCY_MS, `${label}: settle took ${trace.settleLatencyMs.toFixed(1)}ms`);
}

async function assertCenteredZoom(viewer, pageNumber) {
	const fitted = await selectPageAndFit(viewer, pageNumber);
	assert.ok(fitted.width <= fitted.viewportWidth - 48 + CENTER_TOLERANCE_PX, `page ${pageNumber}: fitted page should leave gray margins`);
	assert.ok(Math.abs(fitted.center - fitted.viewportCenter) <= CENTER_TOLERANCE_PX, `page ${pageNumber}: fitted page should start centered (page center ${fitted.center.toFixed(1)}, viewport center ${fitted.viewportCenter.toFixed(1)}, visible width ${fitted.viewportWidth}, window width ${fitted.windowWidth})`);
	const trace = await traceWheel(viewer, pageNumber, { deltaY: -5, clientX: 80 });
	const previewOffset = Math.abs(trace.during.center - trace.during.viewportCenter);
	const centerJump = Math.abs(trace.during.center - trace.settled.center);
	assert.ok(previewOffset <= CENTER_TOLERANCE_PX, `page ${pageNumber}: preview center offset ${previewOffset.toFixed(3)}px`);
	assert.ok(centerJump <= CENTER_TOLERANCE_PX, `page ${pageNumber}: settled center jumped ${centerJump.toFixed(3)}px`);
	assertRasterStayedVisible(trace, `page ${pageNumber} centered zoom`);
	return { trace, previewOffset, centerJump };
}

async function assertAnchoredOverflowZoom(viewer, pageNumber) {
	// The preceding centered case may leave a different-sized page in view.
	// Put the asserted page under the pointer before measuring its zoom anchor.
	let state = await selectPageAndFit(viewer, pageNumber);
	for (let attempt = 0; attempt < 4 && state.width <= state.viewportWidth - 48; attempt += 1) {
		const enlarged = await traceWheel(viewer, pageNumber, { deltaY: -50, clientX: state.viewportCenter });
		state = enlarged.settled;
	}
	assert.ok(state.width > state.viewportWidth - 48, `page ${pageNumber}: setup should make the page horizontally overflow`);
	const clientX = Math.max(140, Math.min(state.viewportCenter - 180, state.left + state.width - 140));
	const xRatio = (clientX - state.left) / state.width;
	assert.ok(xRatio > 0 && xRatio < 1, `page ${pageNumber}: pointer should land inside the oversized page`);
	const trace = await traceWheel(viewer, pageNumber, { deltaY: -5, clientX });
	const previewAnchorX = trace.during.left + trace.during.width * xRatio;
	const settledAnchorX = trace.settled.left + trace.settled.width * xRatio;
	const previewAnchorOffset = Math.abs(previewAnchorX - clientX);
	const settledAnchorOffset = Math.abs(settledAnchorX - clientX);
	log("overflow zoom trace", { trace, clientX, previewAnchorOffset, settledAnchorOffset });
	assert.ok(previewAnchorOffset <= ANCHOR_TOLERANCE_PX, `page ${pageNumber}: preview anchor offset ${previewAnchorOffset.toFixed(3)}px`);
	assert.ok(settledAnchorOffset <= ANCHOR_TOLERANCE_PX, `page ${pageNumber}: settled anchor offset ${settledAnchorOffset.toFixed(3)}px`);
	assertRasterStayedVisible(trace, `page ${pageNumber} overflow zoom`);
	return { trace, clientX, previewAnchorOffset, settledAnchorOffset };
}

async function pdfToolkit(viewer, methodName, args = []) {
	return await viewer.evaluate(`(async () => {
		const sourceUrl = new URL(location.href).searchParams.get('url');
		const key = 'onhandInlinePdfViewerBridge:' + encodeURIComponent(sourceUrl);
		const stored = await chrome.storage.session.get(key);
		const token = stored[key] || crypto.randomUUID();
		if (!stored[key]) await chrome.storage.session.set({ [key]: token });
		return await new Promise((resolve, reject) => {
			const channel = new MessageChannel();
			const timeout = setTimeout(() => { channel.port1.close(); reject(new Error('PDF toolkit timed out')); }, 8000);
			channel.port1.onmessage = ({ data }) => {
				clearTimeout(timeout);
				channel.port1.close();
				if (data.ok) resolve(data.value);
				else reject(new Error(data.error));
			};
			window.postMessage({ type: 'onhand-pdf-viewer-bridge-command', token, sourceUrl,
				command: 'page-toolkit-method', methodName: ${JSON.stringify(methodName)}, args: ${JSON.stringify(args)}
			}, '*', [channel.port2]);
		});
	})()`);
}

async function waitForViewerCondition(viewer, expression, message) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (await viewer.evaluate(expression)) return;
		await delay(50);
	}
	throw new Error(message);
}

async function assertAnnotationsDuringSharpening(viewer) {
	await selectPageAndFit(viewer, 1);
	await waitForViewerCondition(viewer,
		`document.querySelector('#onhand-pdf-status')?.textContent === 'Ready' && !document.querySelector('[data-onhand-pdf-pending="true"]')`,
		"All scanned pages should finish rendering before annotation race setup");
	const region = (pageNumber, left) => ({ scrollIntoView: false, pdfAnchor: {
		pageNumber, regionRect: { left, top: 0.25, width: 0.18, height: 0.1 },
	} });
	const deleted = await pdfToolkit(viewer, "highlightText", ["Delete while sharpening", region(1, 0.15)]);
	const retained = await pdfToolkit(viewer, "highlightText", ["Keep the edited note", region(3, 0.15)]);
	await pdfToolkit(viewer, "showNote", [retained.annotationId, "Original note", { scrollIntoView: false }]);
	const retainedBefore = await viewer.evaluate(`(() => {
		const mark = document.querySelector('[data-onhand-annotation-id="${retained.annotationId}"]');
		const page = mark.closest('.page');
		return { widthRatio: mark.getBoundingClientRect().width / page.getBoundingClientRect().width };
	})()`);

	// Pause PDF.js's actual display-render frame, after zoom has committed its
	// layout and before raster sharpening completes. Other toolkit commands keep
	// running, reproducing edits made while a slow scanned page is repainting.
	await viewer.evaluate(`(() => {
		const original = window.requestAnimationFrame;
		window.__onhandZoomRaceRaf = { original, queued: [] };
		window.requestAnimationFrame = (callback) => {
			if (document.querySelector('#onhand-pdf-status')?.textContent?.startsWith('Sharpening visible pages')) {
				window.__onhandZoomRaceRaf.queued.push(callback);
				return -window.__onhandZoomRaceRaf.queued.length;
			}
			return original.call(window, callback);
		};
		document.querySelector('#onhand-pdf-zoom-in').click();
	})()`);
	let added;
	try {
		await waitForViewerCondition(viewer, `window.__onhandZoomRaceRaf.queued.length > 0`, "PDF.js should reach the held sharpening frame");
		await pdfToolkit(viewer, "removeAnnotations", [[deleted.annotationId]]);
		added = await pdfToolkit(viewer, "highlightText", ["Created while sharpening", region(3, 0.55)]);
		await pdfToolkit(viewer, "showNote", [retained.annotationId, "Edited while sharpening", { scrollIntoView: false }]);
		await viewer.evaluate(`document.querySelector('[data-onhand-note-for="${retained.annotationId}"] [data-onhand-note-toggle]').click()`);
	} finally {
		await viewer.evaluate(`(() => {
			const held = window.__onhandZoomRaceRaf;
			window.requestAnimationFrame = held.original;
			delete window.__onhandZoomRaceRaf;
			for (const callback of held.queued) held.original.call(window, callback);
		})()`);
	}
	await waitForViewerCondition(viewer, `document.querySelector('#onhand-pdf-status')?.textContent === 'Ready'`, "Sharpening should finish after the held frame is released");
	const state = await pdfToolkit(viewer, "captureState");
	assert.deepEqual(state.annotations.map((mark) => mark.annotationId).sort(), [retained.annotationId, added.annotationId].sort(),
		"a mark created during sharpening must survive, and a deleted mark must stay deleted");
	assert.equal(state.annotations.find((mark) => mark.annotationId === retained.annotationId)?.note?.text, "Edited while sharpening");
	const retainedAfter = await viewer.evaluate(`(() => {
		const mark = document.querySelector('[data-onhand-annotation-id="${retained.annotationId}"]');
		const page = mark.closest('.page');
		const note = document.querySelector('[data-onhand-note-for="${retained.annotationId}"]');
		return { widthRatio: mark.getBoundingClientRect().width / page.getBoundingClientRect().width,
			collapsed: note.getAttribute('data-onhand-note-collapsed') };
	})()`);
	assert.ok(Math.abs(retainedBefore.widthRatio - retainedAfter.widthRatio) < 0.002, "existing highlight geometry should track the page scale");
	assert.equal(retainedAfter.collapsed, "true", "note collapse edits made during sharpening must survive");
	await pdfToolkit(viewer, "clearAnnotations");
	console.log("Real PDF annotation edits during sharpening: PASS");
}

// How many elements were restyled, and how many boxes laid out, while an action
// ran: the browser's own counts, which do not depend on how busy the machine is.
async function countLayoutWork(viewer, action) {
	const byProcess = new Map();
	let finish;
	const finished = new Promise((resolve) => { finish = resolve; });
	const listen = (raw) => {
		const { method, params } = JSON.parse(raw);
		if (method === "Tracing.tracingComplete") finish();
		if (method !== "Tracing.dataCollected") return;
		for (const { pid, name, args } of params.value) {
			if (name !== "Layout" && name !== "UpdateLayoutTree") continue;
			const counts = byProcess.get(pid) || { restyled: 0, laidOut: 0 };
			counts.restyled += Number(args?.elementCount) || 0;
			counts.laidOut += Number(args?.beginData?.dirtyObjects) || 0;
			byProcess.set(pid, counts);
		}
	};
	viewer.cdp.ws.on("message", listen);
	try {
		await viewer.cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline"], excludedCategories: ["*"] } });
		await action();
		await viewer.cdp.send("Tracing.end");
		await finished;
	} finally {
		viewer.cdp.ws.off("message", listen);
	}
	return [...byProcess.values()].sort((left, right) => right.laidOut - left.laidOut)[0] || { restyled: 0, laidOut: 0 };
}

// A zoom used to lay out the text of every page again, which held a 900-page
// PDF still for two seconds.
async function assertZoomLaysOutNearPages(viewer) {
	const farPage = TEXT_PAGES - 5;
	const runs = TEXT_PAGES * TEXT_LINES;
	await waitForViewerCondition(viewer,
		`document.querySelector('#onhand-pdf-status')?.textContent === 'Ready' && document.querySelectorAll('.textLayer[data-onhand-pdf-text-ready="true"]').length === ${TEXT_PAGES}`,
		"every page of the text PDF should have its text");
	assert.equal(await viewer.evaluate(`document.querySelectorAll('.textLayer span').length`), runs, "the text PDF should have one run of text for each line");
	// Where a line sits, as shares of its page: the page's picture is stretched by
	// the zoom, so its text has to keep the same place.
	const readLine = async (pageNumber) => JSON.parse(await viewer.evaluate(`(() => {
		const page = document.querySelector('.page[data-page-number="${pageNumber}"]');
		const span = [...page.querySelectorAll('.textLayer span')].at(-1);
		const [outer, inner] = [page, span].map((element) => element.getBoundingClientRect());
		return JSON.stringify({ pageWidth: outer.width, right: (inner.right - outer.left) / outer.width, bottom: (inner.bottom - outer.top) / outer.height });
	})()`));
	const zoomIn = async () => {
		const { pageWidth } = await readLine(1);
		await viewer.evaluate(`document.querySelector('#onhand-pdf-zoom-in').click()`);
		await waitForViewerCondition(viewer,
			`document.querySelector('.page').getBoundingClientRect().width > ${pageWidth} && document.querySelector('#viewer').style.transform === 'none' && document.querySelector('#onhand-pdf-status').textContent === 'Ready'`,
			"the zoom should settle");
	};
	const before = [await readLine(1), await readLine(farPage)];
	const work = await countLayoutWork(viewer, zoomIn);
	await zoomIn();
	const after = [await readLine(1), await readLine(farPage)];
	log("text zoom", { runs, work, before, after });
	assert.ok(work.laidOut > 0 && work.restyled > 0, "the trace should have seen the zoom");
	assert.ok(work.laidOut < runs / 2 && work.restyled < runs / 2, `a zoom should not lay out the text of every page: ${work.laidOut} boxes laid out and ${work.restyled} elements restyled, for ${runs} runs of text`);
	for (const [index, name] of ["the page in view", "a page far away"].entries()) {
		for (const edge of ["right", "bottom"]) {
			const moved = Math.abs(after[index][edge] - before[index][edge]) * after[index].pageWidth;
			assert.ok(moved < 2, `${name}: the zoom should keep the text on its picture (${edge} edge moved ${moved.toFixed(2)}px)`);
		}
	}

	// A press right after a scroll, on text still stretched. Laid out during the
	// drag, a line could move off the point that was pressed, and Chrome then starts
	// the selection again where the pointer is. So it waits for the button to come up.
	const pressedPage = TEXT_PAGES / 2;
	const drag = JSON.parse(await viewer.evaluate(`(async () => {
		const page = document.querySelector('.page[data-page-number="${pressedPage}"]');
		const layer = page.querySelector('.textLayer');
		const wait = (ms) => new Promise((done) => setTimeout(done, ms));
		page.scrollIntoView();
		const stretches = [layer.style.transform];
		const { left, top } = layer.querySelectorAll('span')[8].getBoundingClientRect();
		const event = { bubbles: true, button: 0, buttons: 1, clientX: left + 20, clientY: top + 4 };
		document.elementFromPoint(event.clientX, event.clientY).dispatchEvent(new MouseEvent('mousedown', event));
		await wait(600);
		stretches.push(layer.style.transform);
		window.dispatchEvent(new MouseEvent('mouseup', { ...event, buttons: 0 }));
		for (let tries = 0; tries < 100 && layer.style.transform; tries += 1) await wait(50);
		return JSON.stringify([...stretches, layer.style.transform]);
	})()`));
	assert.match(drag[0], /^scale\(/, "a page not seen since the zoom should still have its text stretched");
	assert.equal(drag[1], drag[0], "a page's text should not be laid out during a drag");
	assert.equal(drag[2], "", "and should be laid out once the drag is over");

	// A mark on the page far away is measured on text laid out at this zoom.
	const quote = textLine(farPage, 7);
	const mark = await pdfToolkit(viewer, "highlightText", [quote, { pdfAnchor: { pageNumber: farPage } }]);
	const placed = JSON.parse(await viewer.evaluate(`(() => {
		const page = document.querySelector('.page[data-page-number="${farPage}"]');
		const span = [...page.querySelectorAll('.textLayer span')].find((element) => element.textContent === ${JSON.stringify(quote)});
		const [text, box] = [span, document.querySelector('[data-onhand-annotation-id="${mark.annotationId}"]')].map((element) => element.getBoundingClientRect());
		return JSON.stringify({ off: ['left', 'top', 'right', 'bottom'].map((edge) => Math.abs(text[edge] - box[edge])), inView: box.top > 0 && box.bottom < innerHeight,
			fontSize: Number.parseFloat(getComputedStyle(span).fontSize), pageWidth: page.getBoundingClientRect().width });
	})()`));
	assert.ok(Math.max(...placed.off) < 1, `a mark after a zoom should cover its words (off by ${placed.off.map((value) => value.toFixed(2)).join(", ")}px)`);
	assert.ok(placed.inView, "and the viewer should go to it");
	assert.ok(Math.abs(placed.fontSize / placed.pageWidth - 11 / 612) < 0.0005, `the text under a mark should be laid out at the current zoom (font size ${placed.fontSize}px on a page ${placed.pageWidth}px wide)`);
	console.log(`Real PDF zoom over ${TEXT_PAGES} pages of text: PASS (${work.laidOut} boxes laid out, ${work.restyled} elements restyled, for ${runs} runs of text)`);
}

// Every page has its text for find-in-page and selection. Laying it out for the
// pages that are not drawn took 500 MB in a 900-page book.
async function assertUndrawnTextIsLaidOutWhenNeeded(viewer) {
	await waitForViewerCondition(viewer,
		`document.querySelector('#onhand-pdf-status')?.textContent === 'Ready' && document.querySelectorAll('.textLayer[data-onhand-pdf-text-ready="true"]').length === ${LONG_TEXT_PAGES}`,
		"every page of the long PDF should have its text");
	const undrawn = JSON.parse(await viewer.evaluate(`JSON.stringify([...document.querySelectorAll('.page[data-onhand-pdf-pending]')].map((page) => Number(page.dataset.pageNumber)))`));
	assert.ok(undrawn.length >= 20, `some pages should not be drawn (${undrawn.length} are not)`);
	const runsNotLaidOut = async () => JSON.parse(await viewer.evaluate(`JSON.stringify([...document.querySelectorAll('.textLayer span')].filter((run) => !run.checkVisibility({ contentVisibilityAuto: true })).map((run) => Number(run.closest('.page').dataset.pageNumber)))`));
	const skipped = await runsNotLaidOut();
	assert.deepEqual([...new Set(skipped)], undrawn, "the text of the pages that are not drawn, and no other, waits for its layout");
	assert.equal(skipped.length, undrawn.length * TEXT_LINES, "with all of its runs");

	// A selection that ends on a page that is not drawn has all its words, and a
	// place for each of them.
	const [firstUndrawn] = undrawn;
	await viewer.evaluate(`(() => {
		const line = (pageNumber, index) => document.querySelectorAll('.page[data-page-number="' + pageNumber + '"] .textLayer span')[index].firstChild;
		const end = line(${firstUndrawn}, 1);
		getSelection().setBaseAndExtent(line(${firstUndrawn - 1}, ${TEXT_LINES - 2}), 0, end, end.length);
	})()`);
	const selection = await pdfToolkit(viewer, "getSelectionInfo");
	const selectedLines = [[firstUndrawn - 1, TEXT_LINES - 1], [firstUndrawn - 1, TEXT_LINES], [firstUndrawn, 1], [firstUndrawn, 2]];
	for (const [pageNumber, line] of selectedLines) assert.ok(selection.text.includes(textLine(pageNumber, line)), `the selection should hold line ${line} of page ${pageNumber}`);
	const widths = [firstUndrawn - 1, firstUndrawn].map((pageNumber) => selection.pdfAnchor.rects.filter((rect) => rect.pageNumber === pageNumber).map((rect) => Math.round(rect.width)));
	assert.equal(widths[1].length, 2, "two lines of the undrawn page have their place");
	assert.ok(widths.flat().every((width) => width > 200), `and their width: ${JSON.stringify(widths)}`);

	// The browser's own search goes to a page that is not drawn, which is drawn then.
	const lastPage = undrawn.at(-1);
	const found = JSON.parse(await viewer.evaluate(`(() => {
		getSelection().removeAllRanges();
		const found = window.find(${JSON.stringify(textLine(lastPage, 20))});
		const rect = getSelection().rangeCount ? getSelection().getRangeAt(0).getBoundingClientRect() : null;
		return JSON.stringify({ found, inView: Boolean(rect && rect.width > 200 && rect.top > 0 && rect.bottom < innerHeight) });
	})()`));
	assert.deepEqual(found, { found: true, inView: true });
	await waitForViewerCondition(viewer, `Boolean(document.querySelector('.page[data-page-number="${lastPage}"]:not([data-onhand-pdf-pending]) canvas'))`, "the page that was found should be drawn");

	// The first page gives its image up for those around the last one. Its text
	// stays laid out, or scrolling back would lay it out again. An image is kept
	// for three seconds after it was drawn, and the next scroll lets it go.
	await delay(3100);
	await viewer.evaluate("scrollBy(0, -300)");
	await waitForViewerCondition(viewer, `Boolean(document.querySelector('.page[data-page-number="1"][data-onhand-pdf-pending]'))`, "the first page should give its image up");
	const neverDrawn = new Set(undrawn);
	assert.deepEqual((await runsNotLaidOut()).filter((pageNumber) => !neverDrawn.has(pageNumber)), [], "a page that was drawn once keeps its text laid out");
	console.log(`Real PDF text of ${undrawn.length} undrawn pages: PASS (${skipped.length} of ${LONG_TEXT_PAGES * TEXT_LINES} runs of text not laid out)`);
}

// Hides the tab for real, behind another one. Only the three minutes are not
// waited for: the page's own timer is kept, and the test ends it.
async function assertHiddenTabKeepsTheReadersPages(viewer) {
	const holdThreeMinuteTimers = `(() => {
		const { setTimeout } = window;
		window.threeMinuteTimers = [];
		window.setTimeout = (run, ms, ...rest) => {
			if (ms === 180000) window.threeMinuteTimers.push(run);
			return setTimeout(run, ms, ...rest);
		};
	})()`;
	const drawnPages = async () => JSON.parse(await viewer.evaluate(`JSON.stringify([...document.querySelectorAll('.page:not([data-onhand-pdf-pending])')].map((page) => Number(page.dataset.pageNumber)))`));
	const place = async () => JSON.parse(await viewer.evaluate(`JSON.stringify({
		top: scrollY,
		inView: [...document.querySelectorAll('.page')].filter((page) => { const rect = page.getBoundingClientRect(); return rect.bottom > 0 && rect.top < innerHeight; })
			.map((page) => ({ page: Number(page.dataset.pageNumber), drawn: Boolean(page.querySelector('canvas')?.width) })),
	})`));
	await viewer.evaluate(`document.querySelector('.page[data-page-number="45"]').scrollIntoView(); scrollBy(0, 200)`);
	await waitForViewerCondition(viewer, `Boolean(document.querySelector('.page[data-page-number="45"] canvas') && document.querySelector('.page[data-page-number="46"] canvas'))`, "the pages in view should be drawn");
	// A page keeps its image for three seconds after it was drawn, so hide the tab
	// once no page has come or gone for that long.
	for (let earlier = "", now = String(await drawnPages()); now !== earlier; now = String(await drawnPages())) {
		earlier = now;
		await delay(3100);
	}
	assert.equal((await drawnPages()).length, 60, "60 pages should be drawn while the tab is on screen");
	const before = await place();
	assert.ok(before.inView.length > 0 && before.inView.every((entry) => entry.drawn));

	await viewer.evaluate(holdThreeMinuteTimers);
	const other = await viewer.cdp.send("Target.createTarget", { url: "about:blank" });
	await viewer.cdp.send("Target.activateTarget", { targetId: other.targetId });
	await waitForViewerCondition(viewer, "document.hidden", "the tab should be hidden");
	await waitForViewerCondition(viewer, "window.threeMinuteTimers.length === 1", "a tab that was just hidden should wait three minutes");
	assert.equal((await drawnPages()).length, 60, "and keep its images until then");
	await viewer.evaluate("window.threeMinuteTimers[0]()");
	await waitForViewerCondition(viewer, `document.querySelectorAll('.page:not([data-onhand-pdf-pending])').length < 60`, "a tab hidden for three minutes should give page images up");
	const kept = await drawnPages();
	assert.equal(kept.length, 6, `six pages stay drawn: ${kept}`);
	for (const { page } of before.inView) assert.ok(kept.includes(page), `page ${page}, where the reader was, stays drawn: ${kept}`);

	const viewerTarget = (await viewer.cdp.send("Target.getTargetInfo", {}, viewer.sessionId)).targetInfo.targetId;
	await viewer.cdp.send("Target.activateTarget", { targetId: viewerTarget });
	await waitForViewerCondition(viewer, "!document.hidden", "the tab should be back");
	assert.deepEqual(await place(), before, "the reader comes back to the same place, and nothing there is blank");
	await waitForViewerCondition(viewer, `document.querySelectorAll('.page:not([data-onhand-pdf-pending])').length === 60`, "the other pages should be drawn again");

	// A PDF opened in a tab that the reader has not looked at yet.
	const { targetId } = await viewer.cdp.send("Target.createTarget", { url: "about:blank", background: true });
	const { sessionId } = await viewer.cdp.send("Target.attachToTarget", { targetId, flatten: true });
	await viewer.cdp.send("Page.enable", {}, sessionId);
	await viewer.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: holdThreeMinuteTimers }, sessionId);
	await viewer.cdp.send("Page.navigate", { url: viewer.viewerUrl }, sessionId);
	const behind = { evaluate: async (expression) => (await viewer.cdp.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result?.value };
	await waitForViewerCondition(behind, `document.querySelectorAll('.page').length === ${LONG_TEXT_PAGES}`, "the PDF should open behind the other tab");
	assert.equal(await behind.evaluate("document.hidden"), true, "without being shown");
	assert.equal(await behind.evaluate("window.threeMinuteTimers.length"), 1, "it should wait three minutes from the start");
	console.log(`Real PDF in a hidden tab: PASS (pages ${kept.join(", ")} of 60 stay drawn)`);
}

async function main() {
	if (!findBrowser()) {
		console.log("Real PDF zoom regressions: SKIP (no Chromium/Helium binary found; set ONHAND_TEST_BROWSER)");
		return;
	}
	const fixture = generateScannedPdf();
	assert.ok(fixture.length > 250_000, "scan fixture should contain a substantial raster image");
	const fixtures = { "/scanned-mixed-pages.pdf": fixture, "/many-text-pages.pdf": generateTextPdf(TEXT_PAGES), "/long-text.pdf": generateTextPdf(LONG_TEXT_PAGES) };
	const fixtureServer = http.createServer((request, response) => {
		const body = fixtures[new URL(request.url || "/", "http://localhost").pathname];
		if (body) {
			response.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": body.length, "Cache-Control": "no-store" });
			response.end(body);
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
	const fixtureOrigin = `http://127.0.0.1:${fixtureServer.address().port}`;
	const profile = await mkdtemp(join(tmpdir(), "onhand-pdf-zoom-"));
	const port = await pickAvailablePort();
	const browser = launchBrowser(profile, port);
	let viewer = null;
	try {
		viewer = await openViewer(port, `${fixtureOrigin}/scanned-mixed-pages.pdf`);
		const ready = await waitForViewer(viewer);
		log("viewer ready", ready);
		await assertAnnotationsDuringSharpening(viewer);
		const wideCentered = await assertCenteredZoom(viewer, 1);
		const narrowCentered = await assertCenteredZoom(viewer, 2);
		const anchored = await assertAnchoredOverflowZoom(viewer, 1);
		// Always-on scrollbars (macOS with a mouse attached, most Linux/Windows
		// setups) shrink the visible width; zoom previews centered on innerWidth
		// landed half a scrollbar off. Force a classic scrollbar so this runs everywhere.
		await viewer.evaluate(`(() => { const style = document.createElement('style'); style.textContent = '::-webkit-scrollbar { width: 15px; background: #ccc; } ::-webkit-scrollbar-thumb { background: #888; }'; document.head.appendChild(style); document.documentElement.style.overflowY = 'scroll'; return document.documentElement.clientWidth < innerWidth; })()`);
		const scrollbarCentered = await assertCenteredZoom(viewer, 1);
		viewer.cdp.close();
		viewer = await openViewer(port, `${fixtureOrigin}/many-text-pages.pdf`);
		await assertZoomLaysOutNearPages(viewer);
		viewer.cdp.close();
		viewer = await openViewer(port, `${fixtureOrigin}/long-text.pdf`);
		await assertUndrawnTextIsLaidOutWhenNeeded(viewer);
		await assertHiddenTabKeepsTheReadersPages(viewer);
		console.log("Real PDF zoom regressions: PASS");
		console.log(`Fixture: full-page raster image, mixed page sizes, ${Math.round(fixture.length / 1024)} KiB`);
		console.log(
			`Centered page 1: preview=${wideCentered.previewOffset.toFixed(3)}px settle=${wideCentered.centerJump.toFixed(3)}px latency=${wideCentered.trace.previewLatencyMs.toFixed(1)}ms`,
		);
		console.log(
			`Centered page 2: preview=${narrowCentered.previewOffset.toFixed(3)}px settle=${narrowCentered.centerJump.toFixed(3)}px latency=${narrowCentered.trace.previewLatencyMs.toFixed(1)}ms`,
		);
		console.log(
			`Centered page 1 with a classic scrollbar: preview=${scrollbarCentered.previewOffset.toFixed(3)}px settle=${scrollbarCentered.centerJump.toFixed(3)}px`,
		);
		console.log(
			`Oversized page 1: preview anchor=${anchored.previewAnchorOffset.toFixed(3)}px settled anchor=${anchored.settledAnchorOffset.toFixed(3)}px latency=${anchored.trace.previewLatencyMs.toFixed(1)}ms`,
		);
	} finally {
		viewer?.cdp.close();
		await stopTestBrowser(browser);
		fixtureServer.closeAllConnections?.();
		await new Promise((resolve) => fixtureServer.close(resolve));
		await removeTestProfile(profile);
	}
}

let overallTimeout = null;
await Promise.race([
	main(),
	new Promise((_, reject) => {
		overallTimeout = setTimeout(() => reject(new Error(`Real PDF zoom regressions timed out after ${OVERALL_TIMEOUT_MS}ms`)), OVERALL_TIMEOUT_MS);
	}),
])
	.catch((error) => {
		console.error(`Real PDF zoom regressions: FAIL — ${error?.message || error}`);
		// main() may still be waiting on the browser after a timeout.
		process.exit(1);
	})
	.finally(() => {
		if (overallTimeout !== null) clearTimeout(overallTimeout);
	});
