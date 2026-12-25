import { getDocument, GlobalWorkerOptions, TextLayer } from "pdfjs-dist/legacy/build/pdf.mjs";

declare const chrome: any;

const DEFAULT_SCALE = 1;
const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const SCALE_STEP = 0.15;
const RESIZE_RENDER_DELAY_MS = 160;
const ZOOM_RENDER_DELAY_MS = 180;
const VIEWPORT_RENDER_DELAY_MS = 100;
const MAX_CANVAS_PIXELS = 32 * 1024 * 1024;
const MAX_CANVAS_DIMENSION = 8192;
// A rendered page keeps its image, about 6 MB on a high-density screen. With
// every page of an 883-page book rendered the viewer held 5.7 GB of them, and
// a missed quote walked 80,000 text spans twice. Only the pages nearest the
// reading position stay rendered; the rest are searched through their PDF.js
// text and render when they are scrolled to, jumped to or marked.
const PAGE_IMAGE_BUDGET_BYTES = 384 * 1024 * 1024;
const PAGE_IMAGE_MAX_PAGES = 60;
const PAGE_IMAGE_MIN_PAGES = 6;
// A page rendered on request (a jump, a mark, a capture) is about to be used.
const PAGE_IMAGE_RELEASE_GRACE_MS = 3000;
const BACKGROUND_FILL_DELAY_MS = 250;
const PAGE_TEXT_READS_AT_ONCE = 8;
const TOOLKIT_QUIET_MS = 400;
const PDF_LOAD_TIMEOUT_MS = 20000;
const CREDENTIALED_PDF_LOAD_RETRY_TIMEOUT_MS = 12000;
// A download starts its time limit again with every 20 KB, so a server that
// only sends a byte now and then still runs into it. Past 512 MB it no longer
// does: an address that never stops sending must not fill the memory.
const PDF_LOAD_PROGRESS_BYTES = 20 * 1024;
const PDF_LOAD_PATIENCE_MAX_BYTES = 512 * 1024 * 1024;
// A download not done by then is on a slow line, and the browser often still
// has the copy that the PDF's own tab was drawn from.
const SAVED_PDF_COPY_AFTER_MS = 5000;
const PDF_NEARLY_HERE_MS = 10000;
const PDF_TAB_LOAD_WAIT_MS = 120000;
// The permission for the ways round a failed download lasts two minutes. A
// download may take longer, so it asks again in time; more often than that,
// so that the extension's worker stays awake to hand over a copy.
const KEEP_PDF_PERMISSION_EVERY_MS = 20000;
const PDF_FETCHING_FROM_SITE_ATTRIBUTE = "data-onhand-pdf-fetching-from-site";
const PDF_SLOW_SITE_NOTICE_MS = 5000;
const PDF_VIEWER_ANNOTATION_THEME = "light";

const viewer = document.getElementById("viewer") as HTMLElement;
const titleElement = document.getElementById("onhand-pdf-title") as HTMLElement;
const statusElement = document.getElementById("onhand-pdf-status") as HTMLElement;
const pageInput = document.getElementById("onhand-pdf-page") as HTMLInputElement;
const pageCountElement = document.getElementById("onhand-pdf-page-count") as HTMLElement;
const zoomInButton = document.getElementById("onhand-pdf-zoom-in") as HTMLButtonElement;
const zoomOutButton = document.getElementById("onhand-pdf-zoom-out") as HTMLButtonElement;
const zoomValueButton = document.getElementById("onhand-pdf-zoom-value") as HTMLButtonElement;

let pdfDocument: any = null;
let pdfDownload: { loaded: number; total: number; startedAt: number; lastBytesAt: number } | null = null;
let sourceUrl = "";
let currentScale = DEFAULT_SCALE;
let committedScale = DEFAULT_SCALE;
let scaleMode: "fit" | "custom" = "fit";
let renderSequence = 0;
let runtimeBridgePort: any = null;
let runtimeBridgeReconnectTimer: number | null = null;
let annotationSequence = 0;
let resizeRenderTimer: number | null = null;
let zoomRenderTimer: number | null = null;
let viewportRenderTimer: number | null = null;
let backgroundFillTimer: number | null = null;
// The render sequence whose background fill is running, if one is.
let backgroundFillSequence: number | null = null;
let textFillSequence: number | null = null;
// Tool commands (a read, a search, a mark) in flight. Background rendering
// and text reading wait for them: on a slow computer a just-opened long PDF
// kept the viewer busy enough to push a first highlight past its time limit.
let activeToolkitCommands = 0;
let lastToolkitCommandAt = 0;
let gestureAnimationFrame: number | null = null;
let zoomRevision = 0;
let queuedGestureScale = DEFAULT_SCALE;
let queuedGestureClientX = 0;
let queuedGestureClientY = 0;
let nativeGestureStartScale = DEFAULT_SCALE;
let transientZoomAnchor: PdfZoomAnchor | null = null;
let transientZoomGeometry: PdfTransientZoomGeometry | null = null;
let transientZoomCentersHorizontally = false;
// Where the document was scrolled when the zoom preview began.
let transientZoomScroll: { x: number; y: number } | null = null;
let lastFitRenderWidth = 0;

type PdfRect = {
	left: number;
	top: number;
	width: number;
	height: number;
};

type PdfNoteSnapshot = {
	text: string;
	label: string;
	collapsed: boolean;
};

type PdfAnnotationSnapshot = {
	annotationId: string;
	text: string;
	occurrence: number;
	pdfAnchor: any;
	note: PdfNoteSnapshot | null;
};

type PdfViewSnapshot = {
	pageNumber: number;
	pageOffsetRatio: number;
	annotations: PdfAnnotationSnapshot[];
};

type PdfZoomAnchor = {
	pageNumber: number;
	xRatio: number;
	yRatio: number;
	clientX: number;
	clientY: number;
};

type PdfTransientZoomGeometry = {
	viewerClientLeft: number;
	viewerClientTop: number;
	pageLeft: number;
	pageTop: number;
	pageWidth: number;
	pageHeight: number;
	availableWidth: number;
};

function inlinePdfViewerBridgeStorageKey(pdfUrl: string) {
	return `onhandInlinePdfViewerBridge:${encodeURIComponent(String(pdfUrl || ""))}`;
}

// PDF.js draws a page in steps and waits for an animation frame between
// them. Frames stop while the tab is hidden or its window is covered, so a
// page that was being drawn when the reader switched tabs waited until they
// came back, with every page queued behind it, and a highlight on that page
// ran out of time. A frame asked for, or still waited on, while the document
// is hidden runs from a message-channel task instead (timers are clamped to
// one a second there).
function installHiddenTabAnimationFrames() {
	const nativeRequest = window.requestAnimationFrame.bind(window);
	const nativeCancel = window.cancelAnimationFrame.bind(window);
	const waiting = new Map<number, FrameRequestCallback>();
	const runFromTask = (id: number) => {
		nativeCancel(id);
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			const callback = waiting.get(id);
			if (!waiting.delete(id) || !callback) return;
			callback(performance.now());
		};
		channel.port2.postMessage(null);
	};
	window.requestAnimationFrame = (callback: FrameRequestCallback) => {
		const id = nativeRequest((time) => {
			if (waiting.delete(id)) callback(time);
		});
		waiting.set(id, callback);
		if (document.visibilityState === "hidden") runFromTask(id);
		return id;
	};
	window.cancelAnimationFrame = (id: number) => {
		waiting.delete(id);
		nativeCancel(id);
	};
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "hidden") return;
		for (const id of [...waiting.keys()]) runFromTask(id);
	});
}

// requestAnimationFrame never fires while the tab is hidden or the window is
// occluded, which left annotation commands hanging until the surface became
// visible again (and their stale completions then clobbered newer state).
// Race a short timeout so layout-settling waits always resolve.
//
// A hidden document paints no frame to wait for, and Chrome clamps its timers
// to a 1 s wake-up, so that timeout cost every highlight, note and jump in a
// background viewer tab a full second (1.0 s vs 0.17 s in the foreground;
// Learning research marks its sources in background tabs). Hidden documents
// yield one message-channel task instead, which timer throttling skips.
function waitForNextFrame(timeoutMs = 150) {
	if (document.visibilityState === "hidden") {
		return new Promise<void>((resolve) => {
			const channel = new MessageChannel();
			channel.port1.onmessage = () => {
				channel.port1.close();
				resolve();
			};
			channel.port2.postMessage(null);
		});
	}
	return new Promise<void>((resolve) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			resolve();
		};
		requestAnimationFrame(finish);
		setTimeout(finish, timeoutMs);
	});
}

function extensionUrl(path: string) {
	if (typeof chrome !== "undefined" && chrome?.runtime?.getURL) return chrome.runtime.getURL(path);
	return path;
}

function serializeBridgeValue(value: any) {
	if (value == null) return value;
	if (["string", "number", "boolean"].includes(typeof value)) return value;
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return String(value);
	}
}

async function getBridgeToken() {
	if (!sourceUrl || typeof chrome === "undefined" || !chrome?.storage?.session) return "";
	const key = inlinePdfViewerBridgeStorageKey(sourceUrl);
	const stored = await chrome.storage.session.get(key);
	return String(stored?.[key] || "");
}

async function evaluateBridgeExpression(expression: any) {
	const source = String(expression || "");
	const value = await (0, eval)(source);
	return serializeBridgeValue(value);
}

function rectToObject(rect: DOMRect | ClientRect | null) {
	if (!rect) return null;
	return {
		x: Math.round(rect.x),
		y: Math.round(rect.y),
		left: Math.round(rect.left),
		top: Math.round(rect.top),
		right: Math.round(rect.right),
		bottom: Math.round(rect.bottom),
		width: Math.round(rect.width),
		height: Math.round(rect.height),
	};
}

function normalizeText(value: any) {
	return String(value ?? "")
		.replace(/\u00ad/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function normalizeSearchChar(char: string) {
	if (!char) return "";
	if (/\s/.test(char)) return " ";
	return char
		.normalize("NFKC")
		.replace(/[’`´]/g, "'")
		.toLowerCase();
}

// What a search compares: letters, their marks and digits, in any script.
// Punctuation is not compared. This once kept every non-ASCII character, so
// a PDF's curly quotes and long dashes had to be typed exactly: a quote with
// a plain " or - where the page has “ or – matched nothing.
function isSearchableChar(char: string) {
	return /[\p{L}\p{M}\p{N}]/u.test(char);
}

// When a mark placed during an answer may move the page.
//
// Every highlight and note used to bring the page to itself, so an answer
// with four highlights moved a PDF four times and left it on the last one,
// and a reader who had kept reading lost their place each time. Now one answer
// moves the page at most once, to its first mark, and not at all when the
// question was about text the reader had selected or when they have used the
// page since asking. The marks are still placed, and the answer's links lead
// to them.
//
// "pageMove" comes with a mark the model placed: { turn, since, still }. A
// call without it (the reader following a link from the side panel, a session
// being put back) scrolls as it always did.
let lastReaderInputAt = 0;
let answerPageMove: { turn: string; annotationId: string } | null = null;
for (const type of ["wheel", "touchstart", "touchmove", "keydown", "pointerdown", "mousedown"]) {
	window.addEventListener(type, (event) => {
		if (event.isTrusted) lastReaderInputAt = Date.now();
	}, { capture: true, passive: true });
}

// The passage that was selected in the browser's own viewer when this one opened
// over it. The reader has not selected anything else since, until they click
// here or Onhand's marks are cleared, as for a new conversation.
let handedOverSelection: { text: string; pdfAnchor: any } | null = null;
window.addEventListener("pointerdown", () => { handedOverSelection = null; }, true);

type PageMoveDecision = { move: boolean; held: "" | "selection" | "reader" | "moved"; turn: string };

function decidePageMove(options: Record<string, any>, annotationId = ""): PageMoveDecision {
	if (options.scrollIntoView === false) return { move: false, held: "", turn: "" };
	const turn = String(options.pageMove?.turn || "");
	if (!turn) return { move: true, held: "", turn: "" };
	if (options.pageMove.still === true) return { move: false, held: "selection", turn };
	if (lastReaderInputAt && lastReaderInputAt >= Number(options.pageMove.since || 0)) return { move: false, held: "reader", turn };
	// A mark that was taken off again (a weak match the runtime undid) no
	// longer holds the answer's one move.
	const earlier = answerPageMove?.turn === turn && document.querySelector(`[data-onhand-annotation-id="${CSS.escape(answerPageMove.annotationId)}"]`) ? answerPageMove : null;
	// The page may go again to the mark it went to, or to that mark's note.
	if (earlier && earlier.annotationId !== annotationId) return { move: false, held: "moved", turn };
	return { move: true, held: "", turn };
}

function recordPageMove(decision: PageMoveDecision, annotationId: string) {
	if (decision.move && decision.turn && annotationId) answerPageMove = { turn: decision.turn, annotationId };
}

function pageMoveResult(decision: PageMoveDecision) {
	return { pageMoved: decision.move, ...(decision.held ? { pageHeld: decision.held } : {}) };
}

function nextAnnotationId() {
	annotationSequence += 1;
	return `onhand-pdf-${Date.now().toString(36)}-${annotationSequence.toString(36)}`;
}

function getPdfPages() {
	return Array.from(document.querySelectorAll<HTMLElement>(".page[data-page-number]"));
}

function getPageNumber(page: Element | null) {
	if (!(page instanceof HTMLElement)) return null;
	const value = Number(page.getAttribute("data-page-number") || "");
	return Number.isFinite(value) && value > 0 ? value : null;
}

function getPdfPageByNumber(pageNumber: number) {
	if (!Number.isFinite(pageNumber) || pageNumber < 1) return null;
	return document.querySelector<HTMLElement>(`.page[data-page-number="${Math.floor(pageNumber)}"]`);
}

function visibleEnough(rect: DOMRect | ClientRect) {
	return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
}

function clampScale(value: number) {
	const scale = Number.isFinite(value) && value > 0 ? value : DEFAULT_SCALE;
	return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(scale.toFixed(3))));
}

function updateZoomControls() {
	const percent = Math.round(currentScale * 100);
	zoomValueButton.textContent = `${percent}%`;
	zoomValueButton.setAttribute("aria-label", `Zoom ${percent}%. Click to fit the page to the window.`);
	zoomOutButton.disabled = currentScale <= MIN_SCALE + 0.001;
	zoomInButton.disabled = currentScale >= MAX_SCALE - 0.001;
}

// The document scrolls, so horizontal centering uses its visible width:
// innerWidth also counts an always-on scrollbar (macOS with a mouse attached),
// which put zoom previews half a scrollbar off center.
function visibleViewportWidth() {
	return document.documentElement.clientWidth || window.innerWidth;
}

function defaultZoomClientPoint() {
	const toolbar = document.querySelector<HTMLElement>(".onhand-pdf-toolbar");
	const toolbarBottom = toolbar?.getBoundingClientRect().bottom || 0;
	return {
		clientX: visibleViewportWidth() / 2,
		clientY: toolbarBottom + Math.max(1, window.innerHeight - toolbarBottom) / 2,
	};
}

function captureZoomAnchor(clientX?: number, clientY?: number): PdfZoomAnchor | null {
	const fallbackPoint = defaultZoomClientPoint();
	const x = Number.isFinite(clientX) ? Number(clientX) : fallbackPoint.clientX;
	const y = Number.isFinite(clientY) ? Number(clientY) : fallbackPoint.clientY;
	const hit = document.elementFromPoint(x, y);
	const page = (hit instanceof Element ? hit.closest<HTMLElement>(".page[data-page-number]") : null) || findViewportPage();
	const pageNumber = getPageNumber(page);
	if (!page || !pageNumber) return null;
	const rect = page.getBoundingClientRect();
	return {
		pageNumber,
		xRatio: Math.max(0, Math.min(1, (x - rect.left) / Math.max(1, rect.width))),
		yRatio: Math.max(0, Math.min(1, (y - rect.top) / Math.max(1, rect.height))),
		clientX: x,
		clientY: y,
	};
}

function restoreZoomAnchor(anchor: PdfZoomAnchor | null) {
	if (!anchor) return;
	const page = getPdfPageByNumber(anchor.pageNumber);
	if (!page) return;
	const rect = page.getBoundingClientRect();
	const targetDocumentX = window.scrollX + rect.left + rect.width * anchor.xRatio;
	const targetDocumentY = window.scrollY + rect.top + rect.height * anchor.yRatio;
	window.scrollTo({
		left: Math.max(0, targetDocumentX - anchor.clientX),
		top: Math.max(0, targetDocumentY - anchor.clientY),
		behavior: "auto",
	});
}

function hasTransientZoom() {
	return Math.abs(currentScale - committedScale) >= 0.001 || Boolean(transientZoomAnchor) || Boolean(viewer.style.transform && viewer.style.transform !== "none");
}

function captureTransientZoomGeometry(anchor: PdfZoomAnchor | null): PdfTransientZoomGeometry | null {
	const page = (anchor ? getPdfPageByNumber(anchor.pageNumber) : null) || findViewportPage();
	if (!page) return null;
	const viewerRect = viewer.getBoundingClientRect();
	const pageRect = page.getBoundingClientRect();
	const padding = viewerPadding();
	return {
		viewerClientLeft: viewerRect.left,
		viewerClientTop: viewerRect.top,
		pageLeft: pageRect.left - viewerRect.left,
		pageTop: pageRect.top - viewerRect.top,
		pageWidth: pageRect.width,
		pageHeight: pageRect.height,
		availableWidth: Math.max(1, visibleViewportWidth() - padding.left - padding.right),
	};
}

function centeredTransientZoomAnchor(anchor: PdfZoomAnchor | null) {
	if (!anchor || !transientZoomCentersHorizontally) return anchor;
	return {
		...anchor,
		xRatio: 0.5,
		clientX: visibleViewportWidth() / 2,
	};
}

// Keep pinch/trackpad interaction on the compositor. Updating the width and
// height of every page shell makes Chromium lay out the entire document for
// every gesture frame, which is especially expensive when each page contains
// a full-page scan. The real page geometry is committed once the gesture rests.
function applyTransientZoom(nextScale: number, anchor: PdfZoomAnchor | null) {
	const startsNewGesture = !hasTransientZoom();
	currentScale = clampScale(nextScale);
	if (startsNewGesture) {
		transientZoomAnchor = anchor;
		transientZoomGeometry = captureTransientZoomGeometry(anchor);
		transientZoomScroll = { x: window.scrollX, y: window.scrollY };
	}
	const ratio = currentScale / Math.max(0.001, committedScale);
	const geometry = transientZoomGeometry;
	if (!geometry || !transientZoomAnchor || Math.abs(ratio - 1) < 0.001) {
		viewer.style.transformOrigin = "0 0";
		viewer.style.transform = "none";
		return;
	}

	// Match the grid's resting geometry during the compositor preview. When
	// the page fits between the gray margins, keep it centered regardless of
	// pointer position. Once it overflows, preserve the point under the cursor.
	transientZoomCentersHorizontally = geometry.pageWidth * ratio <= geometry.availableWidth + 0.5;
	const horizontalRatio = transientZoomCentersHorizontally ? 0.5 : transientZoomAnchor.xRatio;
	// A page slid aside for notes (updatePdfNoteShift) stays aside in the preview.
	const targetClientX = transientZoomCentersHorizontally ? visibleViewportWidth() / 2 - pdfNoteShift : transientZoomAnchor.clientX;
	const localAnchorX = geometry.pageLeft + geometry.pageWidth * horizontalRatio;
	const localAnchorY = geometry.pageTop + geometry.pageHeight * transientZoomAnchor.yRatio;
	const translateX = targetClientX - geometry.viewerClientLeft - localAnchorX * ratio;
	const translateY = transientZoomAnchor.clientY - geometry.viewerClientTop - localAnchorY * ratio;
	viewer.style.transformOrigin = "0 0";
	// Translate after scaling in the resulting matrix so these offsets stay in
	// viewport pixels and land on the same geometry as the committed layout.
	viewer.style.transform = `translate3d(${translateX}px, ${translateY}px, 0) scale(${ratio})`;
}

function commitTransientZoom() {
	if (!hasTransientZoom()) return;
	const ratio = currentScale / Math.max(0.001, committedScale);
	// A citation jump or note scroll during the preview (a resize refit runs
	// one) moved the reader elsewhere; keep what is on screen now instead of
	// returning to where the preview began.
	const scrolledDuringPreview =
		transientZoomScroll !== null && (Math.abs(window.scrollX - transientZoomScroll.x) > 1 || Math.abs(window.scrollY - transientZoomScroll.y) > 1);
	const anchor = centeredTransientZoomAnchor(scrolledDuringPreview ? captureZoomAnchor() : transientZoomAnchor);
	if (Math.abs(ratio - 1) >= 0.001) {
		for (const pageElement of getPdfPages()) {
			const width = Number.parseFloat(pageElement.style.width || "0") * ratio;
			const height = Number.parseFloat(pageElement.style.height || "0") * ratio;
			if (width > 0) pageElement.style.width = `${width}px`;
			if (height > 0) pageElement.style.height = `${height}px`;
			scaleAnnotationLayerForZoom(pageElement, currentScale);
			scaleTextLayerForZoom(pageElement, currentScale);
		}
		committedScale = currentScale;
	}
	viewer.style.transform = "none";
	viewer.style.transformOrigin = "0 0";
	transientZoomAnchor = null;
	transientZoomGeometry = null;
	transientZoomCentersHorizontally = false;
	transientZoomScroll = null;
	restoreZoomAnchor(anchor);
}

function canvasOutputScale(viewport: { width: number; height: number }) {
	const requested = Math.max(1, Number(window.devicePixelRatio) || 1);
	const dimensionLimit = MAX_CANVAS_DIMENSION / Math.max(1, viewport.width, viewport.height);
	const pixelLimit = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height));
	return Math.min(requested, dimensionLimit, pixelLimit);
}

function parsePixelValue(value: string) {
	const parsed = Number.parseFloat(value || "");
	return Number.isFinite(parsed) ? parsed : 0;
}

function viewerPadding() {
	const style = window.getComputedStyle(viewer);
	return {
		left: parsePixelValue(style.paddingLeft),
		right: parsePixelValue(style.paddingRight),
		top: parsePixelValue(style.paddingTop),
		bottom: parsePixelValue(style.paddingBottom),
	};
}

async function computeFitScale(pageNumber = 1) {
	if (!pdfDocument) return DEFAULT_SCALE;
	// Hidden or reclaimed surfaces report zero-sized layout; computing a
	// "fit" from that produces a garbage scale and a pointless full
	// re-render. Keep the current scale until real dimensions are back.
	if (document.hidden || viewer.clientWidth <= 1 || window.innerHeight <= 1) return currentScale || DEFAULT_SCALE;
	const targetPage = Math.max(1, Math.min(Number(pdfDocument.numPages || 1) || 1, Math.floor(Number(pageNumber) || 1)));
	const page = await pdfDocument.getPage(targetPage);
	const viewport = page.getViewport({ scale: 1 });
	const padding = viewerPadding();
	const toolbar = document.querySelector<HTMLElement>(".onhand-pdf-toolbar");
	const toolbarHeight = toolbar?.getBoundingClientRect().height || 0;
	const availableWidth = Math.max(1, viewer.clientWidth - padding.left - padding.right - 2);
	const availableHeight = Math.max(1, window.innerHeight - toolbarHeight - padding.top - padding.bottom - 2);
	const widthScale = availableWidth / Math.max(1, viewport.width);
	const heightScale = availableHeight / Math.max(1, viewport.height);
	return clampScale(Math.min(widthScale, heightScale));
}

function findViewportPage() {
	const pages = getPdfPages();
	if (!pages.length) return null;
	const viewportMiddle = window.scrollY + window.innerHeight * 0.45;
	let bestPage = pages[0];
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const page of pages) {
		const rect = page.getBoundingClientRect();
		const middle = window.scrollY + rect.top + rect.height / 2;
		const distance = Math.abs(middle - viewportMiddle);
		if (distance < bestDistance) {
			bestDistance = distance;
			bestPage = page;
		}
	}
	return bestPage;
}

// pdf.js renders one absolutely positioned span per text item and emits no
// whitespace between spans, so a naive node walk glues wrapped lines and
// adjacent words together ("…everywhereThis paragraph…") while the text the
// model copies from (pdf_read_pages) separates them — every cross-line quote
// then silently degrades to the compact tier, and short ones fail outright.
// Geometry tells the cases apart: a new line or a visible horizontal gap is a
// word boundary; a kerning split inside one word has neither.
function pdfTextNodeBoundaryNeedsSpace(previous: Text | null, next: Text) {
	if (!previous) return false;
	const previousElement = previous.parentElement;
	const nextElement = next.parentElement;
	if (!previousElement || !nextElement || previousElement === nextElement) return false;
	const previousRect = previousElement.getBoundingClientRect();
	const nextRect = nextElement.getBoundingClientRect();
	const lineHeight = Math.max(previousRect.height, nextRect.height);
	if (!lineHeight) {
		// Layout-less environments cannot measure; distinct spans are distinct
		// pdf.js text items, which read as separate words in reading order.
		return true;
	}
	if (Math.abs(nextRect.top - previousRect.top) > lineHeight / 2) return true;
	return nextRect.left - previousRect.right > lineHeight * 0.12;
}

// range.toString() glues text-layer spans the same way textContent does, so a
// match across a wrapped line was reported as "includingensembles". Rebuild
// the matched text with the same boundary spaces the text map uses.
function rangeTextWithPdfBoundarySpaces(range: Range) {
	const common = range.commonAncestorContainer;
	const root = common.nodeType === Node.TEXT_NODE ? common.parentNode : common;
	if (!root) return range.toString();
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let text = "";
	let previous: Text | null = null;
	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		if (!range.intersectsNode(node)) continue;
		const value = node.nodeValue || "";
		const start = node === range.startContainer ? range.startOffset : 0;
		const end = node === range.endContainer ? range.endOffset : value.length;
		const part = value.slice(start, end);
		if (!part) continue;
		if (text && !/\s$/.test(text) && !/^\s/.test(part) && pdfTextNodeBoundaryNeedsSpace(previous, node)) text += " ";
		text += part;
		previous = node;
	}
	return text || range.toString();
}

function buildNormalizedTextMap(root: Element) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const positions: Array<{ node: Text; offset: number }> = [];
	let text = "";
	let pendingSpace: { node: Text; offset: number } | null = null;
	let previousNode: Text | null = null;
	// Search projection: the same text with punctuation collapsed to spaces,
	// mirroring buildSearchText's query normalization. The exact tier compares
	// normalizeSearchText(query) against THIS projection — comparing a
	// punctuation-stripped query against the punctuation-preserving text made
	// every sentence with an internal comma silently fall to the compact tier.
	const searchPositions: Array<{ node: Text; offset: number }> = [];
	let searchText = "";
	let pendingSearchSpace: { node: Text; offset: number } | null = null;

	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		const value = node.nodeValue || "";
		if (text && !text.endsWith(" ") && !pendingSpace && pdfTextNodeBoundaryNeedsSpace(previousNode, node)) {
			pendingSpace = { node, offset: 0 };
			if (searchText && !searchText.endsWith(" ") && !pendingSearchSpace) pendingSearchSpace = { node, offset: 0 };
		}
		previousNode = node;
		for (let offset = 0; offset < value.length; offset += 1) {
			const normalized = normalizeSearchChar(value[offset]);
			if (!normalized) continue;
			if (normalized === " ") {
				if (text && !text.endsWith(" ")) pendingSpace = { node, offset };
				if (searchText && !searchText.endsWith(" ")) pendingSearchSpace = { node, offset };
				continue;
			}
			if (pendingSpace) {
				text += " ";
				positions.push(pendingSpace);
				pendingSpace = null;
			}
			// NFKC can expand one source char into several (e.g. the "ﬁ"
			// ligature -> "fi"); push one position per emitted char so
			// text.length stays in lockstep with positions and every text
			// index maps back to a real node offset.
			for (const char of normalized) {
				text += char;
				positions.push({ node, offset });
				if (isSearchableChar(char)) {
					if (pendingSearchSpace) {
						searchText += " ";
						searchPositions.push(pendingSearchSpace);
						pendingSearchSpace = null;
					}
					searchText += char;
					searchPositions.push({ node, offset });
				} else if (searchText && !searchText.endsWith(" ") && !pendingSearchSpace) {
					pendingSearchSpace = { node, offset };
				}
			}
		}
	}
	return { text, positions, searchText, searchPositions };
}

function normalizeSearchText(value: string) {
	return buildSearchText(value, true);
}

function compactSearchText(value: string) {
	return buildSearchText(value, false);
}

function buildSearchText(value: string, keepSpaces: boolean) {
	let text = "";
	let lastWasSpace = false;
	for (const char of String(value || "")) {
		const normalized = normalizeSearchChar(char);
		if (!normalized) continue;
		if (normalized === " ") {
			if (keepSpaces && text && !lastWasSpace) {
				text += " ";
				lastWasSpace = true;
			}
			continue;
		}
		if (![...normalized].some((part) => isSearchableChar(part))) {
			if (keepSpaces && text && !lastWasSpace) {
				text += " ";
				lastWasSpace = true;
			}
			continue;
		}
		text += normalized;
		lastWasSpace = false;
	}
	return text.trim();
}

// How many characters of surrounding text an anchor stores on each side to
// disambiguate and re-find its highlight. Matches the native-viewer path in
// background.js so the anchor shape is consistent across PDF surfaces.
const ANCHOR_CONTEXT_LENGTH = 80;

type AnchorContext = { prefix?: string; suffix?: string } | null | undefined;

function collectMatchIndices(haystack: string, needle: string) {
	const indices: number[] = [];
	if (!needle) return indices;
	let from = 0;
	for (;;) {
		const index = haystack.indexOf(needle, from);
		if (index === -1) break;
		indices.push(index);
		from = index + Math.max(needle.length, 1);
	}
	return indices;
}

function commonSuffixLength(a: string, b: string) {
	let i = a.length - 1;
	let j = b.length - 1;
	let count = 0;
	while (i >= 0 && j >= 0 && a[i] === b[j]) {
		i -= 1;
		j -= 1;
		count += 1;
	}
	return count;
}

function commonPrefixLength(a: string, b: string) {
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
	return i;
}

// How well the text around a candidate match position agrees with the
// anchor's stored prefix/suffix context. Compared in compact (alphanumeric)
// space so punctuation and whitespace differences between the stored context
// and the live page text never sink the score. Higher = more confident.
function scoreContextAt(haystack: string, startIndex: number, matchLength: number, compactPrefix: string, compactSuffix: string) {
	let score = 0;
	if (compactPrefix) {
		const before = compactSearchText(haystack.slice(Math.max(0, startIndex - ANCHOR_CONTEXT_LENGTH), startIndex));
		score += commonSuffixLength(before, compactPrefix);
	}
	if (compactSuffix) {
		const after = compactSearchText(haystack.slice(startIndex + matchLength, startIndex + matchLength + ANCHOR_CONTEXT_LENGTH));
		score += commonPrefixLength(after, compactSuffix);
	}
	return score;
}

// Choose which occurrence of a match to use. With stored context, pick the
// occurrence whose surroundings match it best — this is what lets re-finding
// survive edits and repeated text. Without context, fall back to the Nth
// occurrence exactly as before.
// A 1-2 char boundary coincidence is meaningless; require a real run of
// agreeing context before trusting it over the stored occurrence.
const MIN_CONTEXT_SCORE = 6;

function pickMatchIndex(haystack: string, indices: number[], matchLength: number, occurrence: number, compactPrefix: string, compactSuffix: string) {
	if (!indices.length) return -1;
	if (compactPrefix || compactSuffix) {
		const scores = indices.map((index) => scoreContextAt(haystack, index, matchLength, compactPrefix, compactSuffix));
		const bestScore = Math.max(...scores);
		if (bestScore >= MIN_CONTEXT_SCORE) {
			// Several occurrences can share identical surroundings (repeated
			// rows, boilerplate); among the tied best, honor the stored
			// occurrence so the right copy still wins.
			const tied = indices.filter((_, i) => scores[i] === bestScore);
			return tied.length === 1 ? tied[0] : tied[Math.min(Math.max(occurrence, 1), tied.length) - 1];
		}
	}
	return occurrence <= indices.length ? indices[occurrence - 1] : -1;
}

function extractNormalizedContext(haystack: string, startIndex: number, matchLength: number) {
	const prefix = haystack.slice(Math.max(0, startIndex - ANCHOR_CONTEXT_LENGTH), startIndex).trim();
	const suffix = haystack.slice(startIndex + matchLength, startIndex + matchLength + ANCHOR_CONTEXT_LENGTH).trim();
	const context: { prefix?: string; suffix?: string } = {};
	if (prefix) context.prefix = prefix;
	if (suffix) context.suffix = suffix;
	return Object.keys(context).length ? context : undefined;
}

// A quote is matched on its letters and digits, so its range ended on the last
// of them: a highlighted sentence stopped short of its full stop, and
// "(see Table 2)" lost both brackets. Where the page has the quote's own
// opening or closing marks right there, the range takes them in.
function extendRangeOverQuoteMarks(range: Range, query: string) {
	const quote = String(query || "").trim();
	const closing = /[^\p{L}\p{M}\p{N}\s]+$/u.exec(quote)?.[0] || "";
	const opening = /^[^\p{L}\p{M}\p{N}\s]+/u.exec(quote)?.[0] || "";
	if (closing && range.endContainer.nodeType === Node.TEXT_NODE) {
		const text = range.endContainer.nodeValue || "";
		let offset = range.endOffset;
		for (const mark of closing) {
			if (!text.startsWith(mark, offset)) break;
			offset += mark.length;
		}
		if (offset > range.endOffset) range.setEnd(range.endContainer, offset);
	}
	if (opening && range.startContainer.nodeType === Node.TEXT_NODE) {
		const text = range.startContainer.nodeValue || "";
		let offset = range.startOffset;
		for (const mark of [...opening].reverse()) {
			if (offset < mark.length || text.slice(offset - mark.length, offset) !== mark) break;
			offset -= mark.length;
		}
		if (offset < range.startOffset) range.setStart(range.startContainer, offset);
	}
	return range;
}

function rangeFromMapPositions(positions: Array<{ node: Text; offset: number }>, startIndex: number, endIndexInclusive: number) {
	const start = positions[startIndex];
	const end = positions[endIndexInclusive];
	if (!start || !end) return null;
	const range = document.createRange();
	range.setStart(start.node, start.offset);
	range.setEnd(end.node, end.offset + 1);
	return range;
}

// Most of a quote's words, in order, within one stretch of the page: where a
// quote lands when it left a word out, changed one, or dropped a "[12]" the
// PDF has mid-sentence. The stretch comes back as offsets into searchText,
// with the share of the quote's words it holds. A short quote must have all
// its words there (extra page words between them are fine); a longer one may
// miss one in five.
function findFuzzyTokenRange(searchText: string, queryText: string) {
	const queryTokens = queryText.split(" ").filter((token) => token.length >= 2);
	if (queryTokens.length < 5) return null;
	const pageTokens: Array<{ token: string; start: number; end: number }> = [];
	for (const match of searchText.matchAll(/\S+/g)) {
		pageTokens.push({ token: match[0], start: match.index || 0, end: (match.index || 0) + match[0].length });
	}
	const minimumScore = queryTokens.length < 8 ? 0.85 : 0.8;
	const windowSize = queryTokens.length + Math.max(4, Math.ceil(queryTokens.length * 0.3));
	const leadTokens = new Set(queryTokens.slice(0, 3));
	let best: { start: number; end: number; score: number; spanTokens: number } | null = null;
	for (let startIndex = 0; startIndex < pageTokens.length; startIndex += 1) {
		if (!leadTokens.has(pageTokens[startIndex].token)) continue;
		const windowTokens = pageTokens.slice(startIndex, startIndex + windowSize);
		const rows = queryTokens.length;
		const columns = windowTokens.length;
		// Longest run of the quote's words that appear, in order, in the window.
		const table = Array.from({ length: rows + 1 }, () => new Uint16Array(columns + 1));
		for (let row = 1; row <= rows; row += 1) {
			for (let column = 1; column <= columns; column += 1) {
				table[row][column] =
					queryTokens[row - 1] === windowTokens[column - 1].token
						? table[row - 1][column - 1] + 1
						: Math.max(table[row - 1][column], table[row][column - 1]);
			}
		}
		const shared = table[rows][columns];
		const score = shared / queryTokens.length;
		if (shared < 4 || score < minimumScore) continue;
		let row = rows;
		let column = columns;
		let first = -1;
		let last = -1;
		while (row > 0 && column > 0) {
			if (queryTokens[row - 1] === windowTokens[column - 1].token && table[row][column] === table[row - 1][column - 1] + 1) {
				if (last < 0) last = column - 1;
				first = column - 1;
				row -= 1;
				column -= 1;
			} else if (table[row - 1][column] >= table[row][column - 1]) {
				row -= 1;
			} else {
				column -= 1;
			}
		}
		if (first < 0 || last < 0) continue;
		const spanTokens = last - first + 1;
		if (!best || score > best.score || (score === best.score && spanTokens < best.spanTokens)) {
			best = { start: windowTokens[first].start, end: windowTokens[last].end, score, spanTokens };
		}
	}
	return best;
}

function findMappedTextRange(root: Element, query: string, occurrence = 1, context?: AnchorContext, options: { fuzzy?: boolean } = {}) {
	const map = buildNormalizedTextMap(root);
	const queryText = normalizeSearchText(query);
	// The near-match pass runs on its own, after every page's exact passes
	// found nothing, so a near match here never wins over an exact one elsewhere.
	if (options.fuzzy) {
		const fuzzy = findFuzzyTokenRange(map.searchText, queryText);
		const range = fuzzy ? rangeFromMapPositions(map.searchPositions, fuzzy.start, fuzzy.end - 1) : null;
		if (!fuzzy || !range) return null;
		return {
			range,
			matchedText: normalizeText(rangeTextWithPdfBoundarySpaces(range)) || normalizeText(query),
			fallback: "approximate",
			context: extractNormalizedContext(map.searchText, fuzzy.start, fuzzy.end - fuzzy.start),
			score: fuzzy.score,
		};
	}
	// Context is always compared in compact (alphanumeric) space so punctuation
	// and spacing differences between the stored anchor and the live page text
	// never break re-finding.
	const compactPrefix = context?.prefix ? compactSearchText(context.prefix) : "";
	const compactSuffix = context?.suffix ? compactSearchText(context.suffix) : "";

	// 1) Exact normalized match, disambiguated by stored context when present.
	// Compared in the map's search projection so both sides normalize
	// punctuation identically.
	const exactIndices = collectMatchIndices(map.searchText, queryText);
	const exactIndex = pickMatchIndex(map.searchText, exactIndices, queryText.length, occurrence, compactPrefix, compactSuffix);
	if (exactIndex !== -1) {
		const range = rangeFromMapPositions(map.searchPositions, exactIndex, exactIndex + queryText.length - 1);
		if (range) {
			extendRangeOverQuoteMarks(range, query);
			return {
				range,
				matchedText: normalizeText(rangeTextWithPdfBoundarySpaces(range)) || normalizeText(query),
				fallback: undefined,
				context: extractNormalizedContext(map.searchText, exactIndex, queryText.length),
			};
		}
	}

	// Build the compact (whitespace/punctuation-insensitive) projection of the
	// page once; tiers 2 and 3 both work in it.
	const compactPositions: number[] = [];
	let compactText = "";
	for (let index = 0; index < map.text.length; index += 1) {
		const char = map.text[index];
		if (!char || char === " " || !isSearchableChar(char)) continue;
		compactText += char;
		compactPositions.push(index);
	}

	// 2) Compact match, context-aware.
	const compactQuery = compactSearchText(query);
	if (compactQuery.length >= 8) {
		const compactIndices = collectMatchIndices(compactText, compactQuery);
		const compactIndex = pickMatchIndex(compactText, compactIndices, compactQuery.length, occurrence, compactPrefix, compactSuffix);
		if (compactIndex !== -1) {
			const startMapIndex = compactPositions[compactIndex];
			const endMapIndex = compactPositions[compactIndex + compactQuery.length - 1];
			const range = rangeFromMapPositions(map.positions, startMapIndex, endMapIndex);
			if (range) {
				extendRangeOverQuoteMarks(range, query);
				return {
					range,
					matchedText: normalizeText(rangeTextWithPdfBoundarySpaces(range)) || normalizeText(query),
					fallback: "compact-text",
					context: extractNormalizedContext(map.text, startMapIndex, endMapIndex - startMapIndex + 1),
				};
			}
		}
	}

	// 3) Context-anchored recovery: the exact text drifted, but the stored
	// surrounding context is stable. Highlight the compact span sitting between
	// the stored prefix and suffix, choosing — across every prefix occurrence —
	// the gap closest to the original match length, when it is plausible.
	if (compactPrefix.length >= 6 && compactSuffix.length >= 6) {
		const maxSpan = Math.max(compactQuery.length * 2, compactQuery.length + 24, 16);
		let best: { spanStart: number; suffixIndex: number; spanLength: number } | null = null;
		for (const prefixIndex of collectMatchIndices(compactText, compactPrefix)) {
			const spanStart = prefixIndex + compactPrefix.length;
			const suffixIndex = compactText.indexOf(compactSuffix, spanStart);
			if (suffixIndex <= spanStart || suffixIndex - spanStart > maxSpan) continue;
			const spanLength = suffixIndex - spanStart;
			if (!best || Math.abs(spanLength - compactQuery.length) < Math.abs(best.spanLength - compactQuery.length)) {
				best = { spanStart, suffixIndex, spanLength };
			}
		}
		if (best) {
			const startMapIndex = compactPositions[best.spanStart];
			const endMapIndex = compactPositions[best.suffixIndex - 1];
			const range = rangeFromMapPositions(map.positions, startMapIndex, endMapIndex);
			if (range) {
				return {
					range,
					matchedText: normalizeText(rangeTextWithPdfBoundarySpaces(range)) || normalizeText(query),
					fallback: "context",
					context: extractNormalizedContext(map.text, startMapIndex, endMapIndex - startMapIndex + 1),
				};
			}
		}
	}

	return null;
}

function ensureAnnotationLayer(page: HTMLElement) {
	let layer = page.querySelector<HTMLElement>(".onhand-pdf-annotation-layer");
	if (layer) return layer;
	layer = document.createElement("div");
	layer.className = "onhand-pdf-annotation-layer";
	// New marks use page-layout coordinates, even while the compositor previews
	// a different scale. Settling the gesture must scale this layer from there.
	layer.setAttribute("data-onhand-pdf-coordinate-scale", String(committedScale));
	Object.assign(layer.style, {
		position: "absolute",
		left: "0",
		top: "0",
		width: `${page.clientWidth}px`,
		height: `${page.clientHeight}px`,
		transformOrigin: "0 0",
		zIndex: "12",
		pointerEvents: "none",
	});
	page.append(layer);
	return layer;
}

function scaleAnnotationLayerForZoom(page: HTMLElement, nextScale: number) {
	const layer = page.querySelector<HTMLElement>(".onhand-pdf-annotation-layer");
	if (!layer) return;
	const coordinateScale = Number(layer.getAttribute("data-onhand-pdf-coordinate-scale") || currentScale) || currentScale;
	const ratio = nextScale / Math.max(0.001, coordinateScale);
	layer.style.transform = Math.abs(ratio - 1) < 0.001 ? "none" : `scale(${ratio})`;
}

// PDF.js gives every run of text a font size worked out from --scale-factor, so
// a new value lays the whole page's text out again. Done to every page, a zoom
// held a 900-page PDF still for two seconds. So a text layer keeps the scale it
// was laid out at and is stretched to the new one, as a page's image is, and
// only the pages in view, or about to be measured, are laid out again.
function createTextLayer(scale: number) {
	const textLayer = document.createElement("div");
	textLayer.className = "textLayer";
	textLayer.setAttribute("data-onhand-pdf-text-layer", "true");
	textLayer.style.setProperty("--scale-factor", String(scale));
	return textLayer;
}

function scaleTextLayerForZoom(page: HTMLElement, nextScale: number) {
	const textLayer = page.querySelector<HTMLElement>(".textLayer");
	if (!textLayer) return;
	const layoutScale = Number(textLayer.style.getPropertyValue("--scale-factor")) || nextScale;
	textLayer.style.transform = layoutScale === nextScale ? "" : `scale(${nextScale / layoutScale})`;
}

function layOutPageText(page: HTMLElement) {
	const textLayer = page.querySelector<HTMLElement>(".textLayer");
	if (!textLayer || textLayer.style.getPropertyValue("--scale-factor") === String(committedScale)) return;
	textLayer.style.setProperty("--scale-factor", String(committedScale));
	textLayer.style.transform = "";
}

let textMeasureCanvas: HTMLCanvasElement | null = null;

function getTextMeasureContext() {
	if (!textMeasureCanvas) textMeasureCanvas = document.createElement("canvas");
	return textMeasureCanvas.getContext("2d");
}

function measureElementText(element: HTMLElement, text: string) {
	const context = getTextMeasureContext();
	if (!context) return 0;
	const style = window.getComputedStyle(element);
	context.font =
		style.font && style.font !== ""
			? style.font
			: `${style.fontStyle || "normal"} ${style.fontWeight || "400"} ${style.fontSize || "16px"} ${style.fontFamily || "sans-serif"}`;
	return context.measureText(text).width;
}

function rangeIntersectsTextNode(range: Range, node: Text) {
	try {
		return typeof range.intersectsNode === "function" ? range.intersectsNode(node) : true;
	} catch {
		return false;
	}
}

function textSegmentRectsForPage(range: Range, page: HTMLElement) {
	const textLayer = page.querySelector<HTMLElement>(".textLayer, [data-onhand-pdf-text-layer]");
	if (!textLayer) return [];
	const pageRect = page.getBoundingClientRect();
	const size = getPageLayoutSize(page, pageRect);
	const scaleX = pageRect.width ? size.width / pageRect.width : 1;
	const scaleY = pageRect.height ? size.height / pageRect.height : 1;
	const rects: PdfRect[] = [];
	const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		if (!rangeIntersectsTextNode(range, node)) continue;
		const text = node.nodeValue || "";
		const startOffset = node === range.startContainer ? range.startOffset : 0;
		const endOffset = node === range.endContainer ? range.endOffset : text.length;
		if (endOffset <= startOffset) continue;
		const segmentText = text.slice(startOffset, endOffset);
		if (!normalizeText(segmentText)) continue;
		const element = node.parentElement;
		if (!(element instanceof HTMLElement)) continue;
		const spanRect = element.getBoundingClientRect();
		if (!spanRect || spanRect.width <= 0 || spanRect.height <= 0) continue;
		const fullWidth = measureElementText(element, text);
		const segmentWidth = measureElementText(element, segmentText);
		if (!fullWidth || !segmentWidth) continue;
		const prefixWidth = measureElementText(element, text.slice(0, startOffset));
		const left = spanRect.left + (prefixWidth / fullWidth) * spanRect.width;
		const width = Math.min(spanRect.right, left + (segmentWidth / fullWidth) * spanRect.width) - left;
		if (width <= 0) continue;
		const rect = clampPdfRectToPageSize({
			left: (left - pageRect.left) * scaleX,
			top: (spanRect.top - pageRect.top) * scaleY,
			width: width * scaleX,
			height: spanRect.height * scaleY,
		}, size);
		if (rect) rects.push(rect);
	}
	return rects;
}

function clampPdfRectToPageSize(rect: PdfRect, size: { width: number; height: number }) {
	const pageWidth = Math.max(1, Number(size.width) || 1);
	const pageHeight = Math.max(1, Number(size.height) || 1);
	const left = Math.max(0, Math.min(pageWidth, Number(rect.left) || 0));
	const top = Math.max(0, Math.min(pageHeight, Number(rect.top) || 0));
	const right = Math.max(0, Math.min(pageWidth, Number(rect.left + rect.width) || 0));
	const bottom = Math.max(0, Math.min(pageHeight, Number(rect.top + rect.height) || 0));
	const width = right - left;
	const height = bottom - top;
	if (width <= 0.5 || height <= 0.5) return null;
	return { left, top, width, height };
}

// A line whose words are separate text runs (justified text, and much of what
// a browser prints to PDF) gave one box per word, so its highlight showed in
// pieces with the spaces between them bare. Boxes that follow one another on a
// line, no further apart than a wide word space, are drawn as one. Runs can
// follow each other leftward (Arabic, Hebrew), so the distance is taken either
// way. A column gutter or a table's column gap is wider than this.
function joinRectsAlongLines(rects: PdfRect[]) {
	const joined: PdfRect[] = [];
	for (const rect of rects) {
		const previous = joined[joined.length - 1];
		if (previous) {
			const previousRight = previous.left + previous.width;
			const previousBottom = previous.top + previous.height;
			const lineHeight = Math.min(previous.height, rect.height);
			const overlap = Math.min(previousBottom, rect.top + rect.height) - Math.max(previous.top, rect.top);
			const apart = Math.max(rect.left - previousRight, previous.left - (rect.left + rect.width));
			if (overlap > lineHeight * 0.6 && apart <= lineHeight * 0.9) {
				const left = Math.min(previous.left, rect.left);
				const top = Math.min(previous.top, rect.top);
				previous.width = Math.max(previousRight, rect.left + rect.width) - left;
				previous.height = Math.max(previousBottom, rect.top + rect.height) - top;
				previous.left = left;
				previous.top = top;
				continue;
			}
		}
		joined.push({ ...rect });
	}
	return joined;
}

function rangeRectsForPage(range: Range, page: HTMLElement) {
	const textSegmentRects = textSegmentRectsForPage(range, page);
	if (textSegmentRects.length) return joinRectsAlongLines(textSegmentRects);
	const pageRect = page.getBoundingClientRect();
	const size = getPageLayoutSize(page, pageRect);
	const scaleX = pageRect.width ? size.width / pageRect.width : 1;
	const scaleY = pageRect.height ? size.height / pageRect.height : 1;
	const fallbackRects = Array.from(range.getClientRects())
		.filter((rect) => rect.width > 0 && rect.height > 0)
		.map((rect) => ({
			left: (rect.left - pageRect.left) * scaleX,
			top: (rect.top - pageRect.top) * scaleY,
			width: rect.width * scaleX,
			height: rect.height * scaleY,
		}))
		.map((rect) => clampPdfRectToPageSize(rect, size))
		.filter((rect): rect is PdfRect => Boolean(rect));
	return joinRectsAlongLines(fallbackRects);
}

function unionRects(rects: PdfRect[]) {
	const left = Math.min(...rects.map((rect) => rect.left));
	const top = Math.min(...rects.map((rect) => rect.top));
	const right = Math.max(...rects.map((rect) => rect.left + rect.width));
	const bottom = Math.max(...rects.map((rect) => rect.top + rect.height));
	return { left, top, width: right - left, height: bottom - top };
}

function applyHighlightStyles(highlight: HTMLElement, rects: PdfRect[], union: PdfRect) {
	highlight.setAttribute("data-onhand-pdf-highlight-container", "true");
	highlight.setAttribute("data-onhand-theme", PDF_VIEWER_ANNOTATION_THEME);
	makePdfHighlightPassive(highlight);
	Object.assign(highlight.style, {
		position: "absolute",
		left: `${union.left}px`,
		top: `${union.top}px`,
		width: `${union.width}px`,
		height: `${union.height}px`,
		pointerEvents: "none",
		cursor: "default",
		userSelect: "none",
		// Highlights and note cards share one annotation layer, so paint
		// order would otherwise follow DOM order — a highlight added after
		// a card would cover it. Pin highlights below cards explicitly.
		zIndex: "1",
		scrollMarginTop: "22vh",
		scrollMarginBottom: "22vh",
	});
	for (const rect of rects) {
		const segment = document.createElement("div");
		segment.setAttribute("data-onhand-pdf-highlight-segment", "true");
		segment.setAttribute("data-onhand-theme", PDF_VIEWER_ANNOTATION_THEME);
		makePdfHighlightPassive(segment);
		Object.assign(segment.style, {
			position: "absolute",
			left: `${rect.left - union.left}px`,
			top: `${rect.top - union.top}px`,
			width: `${rect.width}px`,
			height: `${rect.height}px`,
			background: "rgba(234, 157, 52, 0.34)",
			borderRadius: "2px",
		});
		highlight.append(segment);
	}
	highlight.style.setProperty("background", "transparent", "important");
	highlight.style.setProperty("border-radius", "0", "important");
	highlight.style.setProperty("pointer-events", "none", "important");
	highlight.style.setProperty("cursor", "default", "important");
	highlight.style.setProperty("user-select", "none", "important");
	highlight.style.setProperty("-webkit-user-select", "none", "important");
}

function makePdfHighlightPassive(element: HTMLElement) {
	element.removeAttribute("role");
	element.removeAttribute("tabindex");
	element.removeAttribute("title");
	element.removeAttribute("data-onhand-note-trigger-bound");
	element.setAttribute("aria-hidden", "true");
	element.style.setProperty("pointer-events", "none", "important");
	element.style.setProperty("cursor", "default", "important");
	element.style.setProperty("user-select", "none", "important");
	element.style.setProperty("-webkit-user-select", "none", "important");
}

function buildAnnotationResult(annotation: HTMLElement, rawQuery = "", extra: Record<string, any> = {}) {
	const page = annotation.closest<HTMLElement>(".page[data-page-number]");
	return {
		annotationId: annotation.getAttribute("data-onhand-annotation-id") || "",
		kind: annotation.getAttribute("data-onhand-highlight-kind") || "pdf",
		matchedText: normalizeText(annotation.getAttribute("data-onhand-matched-text") || rawQuery).slice(0, 500),
		container: {
			tag: "pdf-page",
			text: page ? `Page ${getPageNumber(page) || "?"}` : "PDF page",
			pageNumber: getPageNumber(page),
		},
		rect: rectToObject(annotation.getBoundingClientRect()),
		scrollY: window.scrollY,
		pdfAnchor: parsePdfAnchor(annotation),
		...extra,
	};
}

function parsePdfAnchor(annotation: Element | null) {
	if (!(annotation instanceof Element)) return null;
	try {
		return JSON.parse(annotation.getAttribute("data-onhand-pdf-anchor") || "null");
	} catch {
		return null;
	}
}

function pdfAnchorText(anchor: any, fallback = "") {
	return compactSearchText(anchor?.matchedText || anchor?.textQuote?.exact || fallback || "");
}

function pdfAnchorPageNumber(anchor: any) {
	const pageNumber = Number(anchor?.pageNumber || anchor?.rects?.find?.((rect: any) => Number(rect?.pageNumber) > 0)?.pageNumber || "");
	return Number.isFinite(pageNumber) && pageNumber > 0 ? pageNumber : null;
}

function pdfDocumentUrl(anchor: any) {
	return String(anchor?.document?.pdfUrl || anchor?.document?.url || "").trim();
}

function pdfHighlightMatches(annotation: HTMLElement, rawQuery: string, options: Record<string, any> = {}, occurrence = 1) {
	const targetAnchor = options.pdfAnchor;
	const existingAnchor = parsePdfAnchor(annotation);
	const targetPage = pdfAnchorPageNumber(targetAnchor);
	const existingPage = pdfAnchorPageNumber(existingAnchor) || getPageNumber(annotation.closest(".page[data-page-number]"));
	if (targetPage && existingPage && targetPage !== existingPage) return false;
	const targetUrl = pdfDocumentUrl(targetAnchor);
	const existingUrl = pdfDocumentUrl(existingAnchor);
	if (targetUrl && existingUrl && targetUrl !== existingUrl) return false;
	const targetText = compactSearchText(rawQuery) || pdfAnchorText(targetAnchor);
	const existingText = pdfAnchorText(existingAnchor, annotation.getAttribute("data-onhand-matched-text") || "");
	// A fragment inside the requested quote does not cover the requested evidence.
	if (!targetText || !existingText || !existingText.includes(targetText)) return false;
	const targetOccurrence = Number(targetAnchor?.occurrence || options.occurrence || occurrence || 1);
	const existingOccurrence = Number(existingAnchor?.occurrence || 1);
	if (Number.isFinite(targetOccurrence) && Number.isFinite(existingOccurrence) && targetOccurrence > 0 && existingOccurrence > 0 && targetOccurrence !== existingOccurrence) {
		return false;
	}
	return Boolean(targetText || existingText);
}

function findExistingPdfHighlight(rawQuery: string, options: Record<string, any> = {}, occurrence = 1) {
	for (const annotation of Array.from(document.querySelectorAll<HTMLElement>("[data-onhand-highlight-kind='pdf']"))) {
		if (pdfHighlightMatches(annotation, rawQuery, options, occurrence)) return annotation;
	}
	return null;
}

function removeDuplicatePdfHighlights(keeper: HTMLElement, rawQuery: string, options: Record<string, any> = {}, occurrence = 1) {
	let removed = 0;
	for (const annotation of Array.from(document.querySelectorAll<HTMLElement>("[data-onhand-highlight-kind='pdf']"))) {
		if (annotation === keeper || !pdfHighlightMatches(annotation, rawQuery, options, occurrence)) continue;
		// Overlapping passages can support different saved citations and notes.
		if (pdfAnchorText(parsePdfAnchor(annotation), annotation.getAttribute("data-onhand-matched-text") || "") !==
			pdfAnchorText(parsePdfAnchor(keeper), keeper.getAttribute("data-onhand-matched-text") || "")) continue;
		const annotationId = annotation.getAttribute("data-onhand-annotation-id") || "";
		if (annotationId) removeNotesForAnnotation(annotationId);
		annotation.remove();
		removed += 1;
	}
	return removed;
}

function normalizePdfRegionRect(value: any) {
	if (!value || typeof value !== "object") return null;
	const left = Number(value.left);
	const top = Number(value.top);
	const width = Number(value.width);
	const height = Number(value.height);
	if (![left, top, width, height].every((entry) => Number.isFinite(entry))) return null;
	if (left < 0 || top < 0 || width <= 0 || height <= 0 || left >= 1 || top >= 1) return null;
	const clampedLeft = Math.max(0, Math.min(0.98, left));
	const clampedTop = Math.max(0, Math.min(0.98, top));
	return {
		left: clampedLeft,
		top: clampedTop,
		width: Math.max(0.02, Math.min(1 - clampedLeft, width)),
		height: Math.max(0.01, Math.min(1 - clampedTop, height)),
	};
}

// §3.13 region marks: a durable overlay on a SCANNED page, anchored by
// normalized page fractions instead of a text quote. Reserved for pages with
// no extractable text — text pages must anchor to exact quotes so citations
// stay verifiable. Replays through the same path on zoom rebuilds and
// artifact restores because the anchor carries regionRect.
async function pdfHighlightRegion(label: string, regionRect: { left: number; top: number; width: number; height: number }, options: Record<string, any> = {}) {
	const pageNumber = pdfAnchorPageNumber(options.pdfAnchor);
	if (!pageNumber) throw new Error("A region highlight requires pdfAnchor.pageNumber.");
	await ensurePageRendered(pageNumber, renderSequence, { sharpen: false });
	const page = getPdfPageByNumber(pageNumber);
	if (!page) throw new Error(`PDF page not found: ${pageNumber}`);
	const pageText = normalizeText(isPendingPage(page) ? await getPageTextContent(pageNumber) : pdfPageText(page));
	if (pageText.length >= 40) throw new Error("This page has extractable text; anchor with an exact text quote instead of a region.");
	const size = { width: page.clientWidth || 1, height: page.clientHeight || 1 };
	const rect = clampPdfRectToPageSize(
		{
			left: regionRect.left * size.width,
			top: regionRect.top * size.height,
			width: regionRect.width * size.width,
			height: regionRect.height * size.height,
		},
		size,
	);
	if (!rect) throw new Error("Region rect resolved outside the page bounds.");
	const annotationId = nextAnnotationId();
	const pdfAnchor = {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		document: { url: sourceUrl, title: document.title },
		pageNumber,
		matchedText: label,
		textQuote: { exact: label },
		regionRect,
		rects: [rect],
		occurrence: 1,
		region: true,
	};
	const highlight = document.createElement("div");
	highlight.setAttribute("data-onhand-highlight-kind", "pdf");
	highlight.setAttribute("data-onhand-region", "true");
	highlight.setAttribute("data-onhand-annotation-id", annotationId);
	highlight.setAttribute("data-onhand-matched-text", label);
	highlight.setAttribute("data-onhand-pdf-anchor", JSON.stringify(pdfAnchor));
	applyHighlightStyles(highlight, [rect], rect);
	ensureAnnotationLayer(page).append(highlight);
	const pageMove = decidePageMove(options);
	if (pageMove.move) {
		highlight.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
		await waitForNextFrame();
		updatePageFromScroll();
		recordPageMove(pageMove, annotationId);
	}
	return buildAnnotationResult(highlight, label, { region: true, ...pageMoveResult(pageMove) });
}

async function pdfHighlightText(query: string, options: Record<string, any> = {}) {
	const rawQuery = String(query || "").trim();
	if (!rawQuery) throw new Error("highlightText requires a non-empty query");
	if (options.clearExisting === true) pdfClearAnnotations();
	const occurrence = Math.max(1, Math.min(20, Number(options.occurrence || 1) || 1));
	if (options.clearExisting !== true && options.reuseExisting === true) {
		const existing = findExistingPdfHighlight(rawQuery, options, occurrence);
		if (existing) {
			const duplicateCount = removeDuplicatePdfHighlights(existing, rawQuery, options, occurrence);
			const pageMove = decidePageMove(options, existing.getAttribute("data-onhand-annotation-id") || "");
			if (pageMove.move) {
				existing.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
				await waitForNextFrame();
				updatePageFromScroll();
				recordPageMove(pageMove, existing.getAttribute("data-onhand-annotation-id") || "");
			}
			return buildAnnotationResult(existing, rawQuery, {
				reusedExisting: true,
				...(duplicateCount ? { duplicateCount } : {}),
				...pageMoveResult(pageMove),
			});
		}
	}
	const regionRect = normalizePdfRegionRect(options.pdfAnchor?.regionRect);
	if (regionRect) return await pdfHighlightRegion(rawQuery, regionRect, options);
	const targetPageNumber = pdfAnchorPageNumber(options.pdfAnchor);
	if (targetPageNumber) await ensurePageRendered(targetPageNumber);

	async function applyHighlightToPage(page: HTMLElement, nearMatch: ReturnType<typeof findMappedTextRange> = null) {
		const textLayer = page.querySelector<HTMLElement>(".textLayer");
		if (!textLayer) return null;
		const match = nearMatch || findMappedTextRange(textLayer, rawQuery, occurrence, options.pdfAnchor?.textQuote);
		if (!match) return null;
		layOutPageText(page);
		const rects = rangeRectsForPage(match.range, page);
		if (!rects.length) return null;
		const union = unionRects(rects);
		const annotationId = nextAnnotationId();
		const pdfAnchor = {
			surface: "pdf",
			viewer: "onhand-pdf-viewer",
			document: { url: sourceUrl, title: document.title },
			pageNumber: getPageNumber(page),
			matchedText: match.matchedText,
			textQuote: {
				exact: match.matchedText,
				...(match.context?.prefix ? { prefix: match.context.prefix } : {}),
				...(match.context?.suffix ? { suffix: match.context.suffix } : {}),
			},
			rects,
			occurrence,
			fallback: match.fallback,
		};
		const highlight = document.createElement("div");
		highlight.setAttribute("data-onhand-highlight-kind", "pdf");
		highlight.setAttribute("data-onhand-annotation-id", annotationId);
		highlight.setAttribute("data-onhand-matched-text", match.matchedText);
		highlight.setAttribute("data-onhand-pdf-anchor", JSON.stringify(pdfAnchor));
		applyHighlightStyles(highlight, rects, union);
		ensureAnnotationLayer(page).append(highlight);
		const pageMove = decidePageMove(options);
		if (pageMove.move) {
			highlight.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
			await waitForNextFrame();
			updatePageFromScroll();
			recordPageMove(pageMove, annotationId);
		}
		return buildAnnotationResult(highlight, rawQuery, { approximate: Boolean(match.fallback), fallback: match.fallback, ...pageMoveResult(pageMove) });
	}

	const pages = getPdfPages()
		.map((page, index) => {
			const rect = page.getBoundingClientRect();
			const pageNumber = getPageNumber(page);
			return {
				page,
				index,
				targeted: Boolean(targetPageNumber && pageNumber === targetPageNumber),
				visible: visibleEnough(rect),
				distance: Math.abs(rect.top + rect.height / 2 - window.innerHeight / 2),
			};
		})
		.sort((a, b) => {
			if (a.targeted !== b.targeted) return a.targeted ? -1 : 1;
			if (a.visible !== b.visible) return a.visible ? -1 : 1;
			if (a.visible && b.visible && a.distance !== b.distance) return a.distance - b.distance;
			return a.index - b.index;
		});

	for (const { page } of pages) {
		// An unrendered page is searched through its PDF.js text below, not by
		// walking the text layer it may hold: a long PDF has hundreds of them.
		if (isPendingPage(page)) continue;
		const result = await applyHighlightToPage(page);
		if (result) return result;
	}

	// Nothing matched in the rendered text layers; check pages that have
	// not rendered yet via their PDF.js text content, render the first
	// page that contains the text, and anchor there.
	const failedPageNumbers: number[] = [];
	const pendingPageNumber = await findPendingPageWithText(rawQuery, failedPageNumbers);
	if (pendingPageNumber) {
		await ensurePageRendered(pendingPageNumber);
		const pendingPage = getPdfPageByNumber(pendingPageNumber);
		if (pendingPage) {
			const result = await applyHighlightToPage(pendingPage);
			if (result) return {
				...result,
				...(failedPageNumbers.length ? { coverage: { failedPageNumbers, incomplete: true } } : {}),
			};
		}
	}
	// No page holds the quote word for word. Unless the caller wants only
	// that, take the page where most of its words run in order (a word left
	// out, a citation number the quote dropped), rendered or not.
	if (occurrence === 1 && options.exactOnly !== true && options.allowApproximate !== false) {
		const nearMatch = await findNearPdfTextMatch(rawQuery, pages.map(({ page }) => page));
		if (nearMatch) {
			const result = await applyHighlightToPage(nearMatch.page, nearMatch.match);
			if (result) return result;
		}
	}
	if (failedPageNumbers.length) {
		throw new Error(`PDF text search is incomplete: could not read pages ${failedPageNumbers.join(", ")}. No readable text matched: ${rawQuery}`);
	}
	// On a scan no quote can match. Said in the error, so the caller stops
	// trying other wordings and is sent to a region mark instead.
	if (!pdfDocument) throw new Error(`No visible text matched: ${rawQuery} (${pdfNotLoadedMessage()})`);
	const textLayer = await describePdfTextLayer().catch(() => null);
	if (textLayer?.likelyScanned === true) throw new Error(`No visible text matched: ${rawQuery} (${PDF_SCAN_MISS_NOTE})`);
	throw new Error(`No visible text matched: ${rawQuery}`);
}

// The page whose text comes closest to a quote, with the match on it. Pages
// that have rendered are compared by their text layer; one that hasn't is
// compared by its PDF.js text first and rendered only if it wins.
async function findNearPdfTextMatch(rawQuery: string, pages: HTMLElement[]) {
	const queryText = normalizeSearchText(rawQuery);
	// A long PDF has hundreds of pages that haven't rendered. Comparing each
	// in full took over four seconds on a 640-page book, past what a highlight
	// may take. A page is compared only if it holds two of the quote's
	// longest words, and the scan of unrendered pages stops after a second.
	const longestWords = [...new Set(queryText.split(" ").filter((token) => token.length >= 5))].sort((a, b) => b.length - a.length).slice(0, 4);
	const wordsNeeded = Math.min(2, longestWords.length);
	const pendingScanDeadline = Date.now() + 1000;
	let best: { page: HTMLElement; pageNumber: number | null; score: number; match: ReturnType<typeof findMappedTextRange> } | null = null;
	for (const page of pages) {
		const pageNumber = getPageNumber(page);
		if (isPendingPage(page)) {
			if (!pageNumber || Date.now() > pendingScanDeadline) continue;
			let text = "";
			try {
				text = await getPageTextContent(pageNumber);
			} catch {
				continue;
			}
			const lowerText = pageSearchForms(pageNumber, text).lower;
			if (longestWords.filter((word) => lowerText.includes(word)).length < wordsNeeded) continue;
			const pending = findFuzzyTokenRange(normalizeSearchText(text), queryText);
			if (pending && (!best || pending.score > best.score)) best = { page, pageNumber, score: pending.score, match: null };
			continue;
		}
		const textLayer = page.querySelector<HTMLElement>(".textLayer");
		const match = textLayer ? findMappedTextRange(textLayer, rawQuery, 1, null, { fuzzy: true }) : null;
		if (match && (!best || (match.score || 0) > best.score)) best = { page, pageNumber, score: match.score || 0, match };
	}
	if (!best) return null;
	if (!best.match && best.pageNumber) {
		await ensurePageRendered(best.pageNumber);
		const renderedPage = getPdfPageByNumber(best.pageNumber);
		const textLayer = renderedPage?.querySelector<HTMLElement>(".textLayer");
		const match = textLayer ? findMappedTextRange(textLayer, rawQuery, 1, null, { fuzzy: true }) : null;
		return renderedPage && match ? { page: renderedPage, match } : null;
	}
	return best.match ? { page: best.page, match: best.match } : null;
}

function findAnnotation(annotationId: string) {
	const escaped = CSS.escape(annotationId);
	const annotation = document.querySelector<HTMLElement>(`[data-onhand-annotation-id="${escaped}"]`);
	if (!annotation) throw new Error(`Annotation not found: ${annotationId}`);
	return annotation;
}

function removeNotesForAnnotation(annotationId: string) {
	let count = 0;
	for (const note of Array.from(document.querySelectorAll(`[data-onhand-note-for="${CSS.escape(annotationId)}"]`))) {
		note.remove();
		count += 1;
	}
	return count;
}

function findNoteForAnnotation(annotationId: string) {
	return document.querySelector<HTMLElement>(`[data-onhand-note-for="${CSS.escape(annotationId)}"]`);
}

function setImportantStyle(element: HTMLElement, property: string, value: string) {
	element.style.setProperty(property, value, "important");
}

function setImportantStyles(element: HTMLElement, styles: Record<string, string>) {
	for (const [property, value] of Object.entries(styles)) {
		setImportantStyle(element, property, value);
	}
}

type PageRect = {
	left: number;
	top: number;
	right: number;
	bottom: number;
	width: number;
	height: number;
};

function getPageLayoutSize(page: HTMLElement, pageRect = page.getBoundingClientRect()) {
	const width = Number(page.clientWidth || page.offsetWidth || pageRect.width || 1) || 1;
	const height = Number(page.clientHeight || page.offsetHeight || pageRect.height || 1) || 1;
	return {
		width: Math.max(1, width),
		height: Math.max(1, height),
	};
}

function toPageRect(rect: DOMRect, page: HTMLElement, pageRect: DOMRect): PageRect {
	const size = getPageLayoutSize(page, pageRect);
	const scaleX = pageRect.width ? size.width / pageRect.width : 1;
	const scaleY = pageRect.height ? size.height / pageRect.height : 1;
	const left = (rect.left - pageRect.left) * scaleX;
	const top = (rect.top - pageRect.top) * scaleY;
	const width = rect.width * scaleX;
	const height = rect.height * scaleY;
	return {
		left,
		top,
		right: left + width,
		bottom: top + height,
		width,
		height,
	};
}

function rectOverlapArea(a: PageRect, b: PageRect) {
	const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
	const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
	return width * height;
}

function getPdfTextRects(page: HTMLElement, pageRect: DOMRect) {
	return Array.from(page.querySelectorAll<HTMLElement>(".textLayer span, [data-onhand-pdf-text-layer] span"))
		.map((element) => {
			const rect = element.getBoundingClientRect();
			if (!rect || rect.width <= 0 || rect.height <= 0) return null;
			return toPageRect(rect, page, pageRect);
		})
		.filter((rect): rect is PageRect => Boolean(rect));
}

function scorePdfNoteCandidate(candidate: PageRect & { order: number }, textRects: PageRect[], anchorRect: PageRect, noteRects: PageRect[] = []) {
	// Normalize overlaps to fractions so they stay comparable to the
	// distance term: raw overlap areas are in the tens of thousands of
	// square pixels and used to crush distance entirely, dumping notes at
	// the bottom of the page whenever no fully-clear spot existed near the
	// highlight. A note brushing some text near its anchor reads far
	// better than an overlap-free note far away from it.
	const candidateArea = Math.max(1, candidate.width * candidate.height);
	const anchorArea = Math.max(1, anchorRect.width * anchorRect.height);
	const textOverlap = textRects.reduce((sum, rect) => sum + rectOverlapArea(candidate, rect), 0) / candidateArea;
	const anchorOverlap = rectOverlapArea(candidate, anchorRect) / anchorArea;
	// Stacking two cards is worse than brushing text: a covered card is
	// unreadable until dismissed, so weigh note-on-note overlap far above
	// every other term and prefer any non-overlapping spot the page offers.
	const noteOverlap = noteRects.reduce((sum, rect) => sum + rectOverlapArea(candidate, rect), 0) / candidateArea;
	const anchorDistance = Math.abs(candidate.left - anchorRect.left) + Math.abs(candidate.top - anchorRect.top);
	return textOverlap * 800 + anchorOverlap * 1600 + noteOverlap * 6000 + anchorDistance + candidate.order * 4;
}

// `accept` rules candidates out (a spot that would cover another open card,
// say); with none left the answer is null.
function choosePdfNotePosition(
	page: HTMLElement,
	pageRect: DOMRect,
	anchorRect: PageRect,
	noteWidth: number,
	noteHeight: number,
	noteRects: PageRect[] = [],
	accept: ((candidate: PageRect) => boolean) | null = null,
	textRects: PageRect[] = getPdfTextRects(page, pageRect),
) {
	const { width: pageWidth, height: pageHeight } = getPageLayoutSize(page, pageRect);
	const margin = Math.max(12, Math.min(20, pageWidth * 0.025));
	const gap = Math.max(10, Math.min(18, pageHeight * 0.018));
	const clamp = (value: number, min: number, max: number) => {
		if (max < min) return min;
		return Math.max(min, Math.min(max, value));
	};
	const maxLeft = Math.max(margin, pageWidth - noteWidth - margin);
	const maxTop = Math.max(margin, pageHeight - noteHeight - margin);
	const rightOfAnchor = clamp(anchorRect.right + gap, margin, maxLeft);
	const leftOfAnchor = clamp(anchorRect.left - noteWidth - gap, margin, maxLeft);
	const alignedWithAnchor = clamp(anchorRect.left, margin, maxLeft);
	const rightEdge = maxLeft;
	const leftEdge = margin;
	const aboveAnchor = anchorRect.top - noteHeight - gap;
	const belowAnchor = anchorRect.bottom + gap;
	const alignedTop = anchorRect.top;
	const candidates = [
		[rightOfAnchor, belowAnchor],
		[alignedWithAnchor, belowAnchor],
		[rightOfAnchor, aboveAnchor],
		[alignedWithAnchor, aboveAnchor],
		[leftOfAnchor, belowAnchor],
		[leftOfAnchor, aboveAnchor],
		[rightOfAnchor, alignedTop],
		[leftOfAnchor, alignedTop],
		[rightEdge, alignedTop],
		[leftEdge, alignedTop],
		[rightEdge, belowAnchor],
		[rightEdge, aboveAnchor],
		[rightEdge, margin],
		[rightEdge, maxTop],
		[leftEdge, maxTop],
	].map(([left, top], order) => ({
		left: clamp(left, margin, maxLeft),
		top: clamp(top, margin, maxTop),
		right: clamp(left, margin, maxLeft) + noteWidth,
		bottom: clamp(top, margin, maxTop) + noteHeight,
		width: noteWidth,
		height: noteHeight,
		order,
	}));
	return candidates.reduce<(PageRect & { order: number; score: number }) | null>((best, candidate) => {
		if (accept && !accept(candidate)) return best;
		const score = scorePdfNoteCandidate(candidate, textRects, anchorRect, noteRects);
		return !best || score < best.score ? { ...candidate, score } : best;
	}, null);
}

function setPdfNoteCollapsed(note: HTMLElement, collapsed: boolean) {
	const body = note.querySelector<HTMLElement>("[data-onhand-note-part='body']");
	const label = note.querySelector<HTMLElement>("[data-onhand-note-part='label']");
	const toggle = note.querySelector<HTMLButtonElement>("[data-onhand-note-toggle]");
	note.setAttribute("data-onhand-note-collapsed", collapsed ? "true" : "false");
	if (!collapsed) note.removeAttribute(PDF_NOTE_FOLDED_ATTRIBUTE);
	else note.removeAttribute(PDF_NOTE_READER_OPENED_ATTRIBUTE);
	if (body) body.hidden = collapsed;
	if (label) label.hidden = collapsed;
	if (toggle) {
		toggle.textContent = collapsed ? "+" : "x";
		toggle.setAttribute("aria-label", collapsed ? "Expand note" : "Collapse note");
		toggle.setAttribute("title", collapsed ? "Expand note" : "Collapse note");
		toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
	}
	if (collapsed) {
		setImportantStyle(note, "width", "30px");
		setImportantStyle(note, "inline-size", "30px");
		setImportantStyle(note, "min-width", "0");
		setImportantStyle(note, "max-width", "30px");
		setImportantStyle(note, "height", "30px");
		setImportantStyle(note, "min-height", "30px");
		setImportantStyle(note, "padding", "0");
		setImportantStyle(note, "overflow", "hidden");
		setImportantStyle(note, "display", "flex");
		setImportantStyle(note, "align-items", "center");
		setImportantStyle(note, "justify-content", "center");
		setImportantStyle(note, "cursor", "pointer");
		setImportantStyle(note, "border-radius", "4px");
		setImportantStyle(note, "opacity", "0.48");
		return;
	}
	for (const property of [
		"width",
		"inline-size",
		"min-width",
		"max-width",
		"height",
		"min-height",
		"padding",
		"padding-top",
		"padding-right",
		"padding-bottom",
		"padding-left",
		"overflow",
		"display",
		"align-items",
		"justify-content",
		"cursor",
		"border-radius",
		"opacity",
	]) {
		note.style.removeProperty(property);
	}
}

// Wide windows leave empty space beside the page. Notes go there, beside
// their highlight, in two columns (right, then left) stacked in reading order,
// instead of over the page's text. Narrower windows slide the page aside for
// one column (updatePdfNoteShift) or fold notes into tabs (layoutPdfInPageNotes).
const PDF_MARGIN_NOTE_MIN_WIDTH = 180;
const PDF_MARGIN_NOTE_MAX_WIDTH = 300;
const PDF_MARGIN_NOTE_GAP = 16;
const PDF_MARGIN_NOTE_STACK_GAP = 10;
type PdfMarginSide = "right" | "left";

function measurePdfMarginNoteSides(page: HTMLElement, pageRect: DOMRect): Record<PdfMarginSide, number> {
	const layoutPerClientPx = pageRect.width ? getPageLayoutSize(page, pageRect).width / pageRect.width : 1;
	const viewportRight = document.documentElement.clientWidth || window.innerWidth || 0;
	const widthFor = (gutterClientPx: number) => {
		const available = gutterClientPx * layoutPerClientPx - PDF_MARGIN_NOTE_GAP * 2;
		return available < PDF_MARGIN_NOTE_MIN_WIDTH ? 0 : Math.floor(Math.min(PDF_MARGIN_NOTE_MAX_WIDTH, available));
	};
	return { right: widthFor(viewportRight - pageRect.right), left: widthFor(pageRect.left) };
}

// Notes from the page above can hang down beside this one; start below them.
function pdfMarginStackStart(page: HTMLElement, pageRect: DOMRect, side: PdfMarginSide, layoutPerClientPx: number) {
	let previous = page.previousElementSibling;
	while (previous && !previous.matches(".page[data-page-number]")) previous = previous.previousElementSibling;
	if (!previous) return 0;
	let start = 0;
	for (const note of Array.from(previous.querySelectorAll<HTMLElement>(`[data-onhand-pdf-note][data-onhand-margin-side="${side}"]`))) {
		const overhang = (note.getBoundingClientRect().bottom - pageRect.top) * layoutPerClientPx + PDF_MARGIN_NOTE_STACK_GAP;
		start = Math.max(start, overhang);
	}
	return start;
}

function layoutPdfMarginNotes(page: HTMLElement, sides: Record<PdfMarginSide, number>) {
	const layer = page.querySelector<HTMLElement>(".onhand-pdf-annotation-layer");
	if (!layer) return;
	// The page clips its contents; margin notes sit just outside it.
	page.setAttribute("data-onhand-margin-notes", "true");
	const pageRect = page.getBoundingClientRect();
	const { width: pageWidth, height: pageHeight } = getPageLayoutSize(page, pageRect);
	const layoutPerClientPx = pageRect.height ? pageHeight / pageRect.height : 1;
	const columns = (["right", "left"] as const)
		.filter((side) => sides[side] > 0)
		.map((side) => ({ side, width: sides[side], nextTop: pdfMarginStackStart(page, pageRect, side, layoutPerClientPx) }));
	const entries = Array.from(layer.querySelectorAll<HTMLElement>("[data-onhand-pdf-note]"))
		.map((note) => {
			const annotationId = note.getAttribute("data-onhand-note-for") || "";
			const annotation = annotationId ? document.querySelector<HTMLElement>(`[data-onhand-annotation-id="${CSS.escape(annotationId)}"]`) : null;
			return { note, anchorTop: annotation ? toPageRect(annotation.getBoundingClientRect(), page, pageRect).top : Infinity };
		})
		.sort((a, b) => a.anchorTop - b.anchorTop);
	for (const { note, anchorTop } of entries) {
		const anchor = Number.isFinite(anchorTop) ? anchorTop : 0;
		// The column that lets the note sit closest to its highlight; right wins ties.
		const column = columns.reduce((best, candidate) => (Math.max(anchor, candidate.nextTop) < Math.max(anchor, best.nextTop) ? candidate : best));
		const collapsed = note.getAttribute("data-onhand-note-collapsed") === "true";
		if (!collapsed) {
			setImportantStyles(note, {
				width: `${column.width}px`,
				"min-width": `${column.width}px`,
				"max-width": `${column.width}px`,
			});
		}
		const top = Math.max(anchor, column.nextTop);
		const left = column.side === "right" ? pageWidth + PDF_MARGIN_NOTE_GAP : -(collapsed ? 30 : column.width) - PDF_MARGIN_NOTE_GAP;
		setImportantStyle(note, "left", `${left}px`);
		setImportantStyle(note, "top", `${top}px`);
		note.setAttribute("data-onhand-margin-side", column.side);
		column.nextTop = top + (note.offsetHeight || 0) + PDF_MARGIN_NOTE_STACK_GAP;
	}
}

// Centered pages split the spare width into two gutters. When neither fits a
// note column but both together do, the pages slide left so the right gutter
// holds one, the way document editors make room for comments.
const PDF_NOTE_SHIFT_KEEP_LEFT = 24;
let pdfNoteShift = 0;

function updatePdfNoteShift() {
	const notedPage = document.querySelector<HTMLElement>(".onhand-pdf-annotation-layer [data-onhand-pdf-note]")?.closest<HTMLElement>(".page[data-page-number]");
	let shift = 0;
	if (notedPage) {
		// Measure the centered layout.
		viewer.style.removeProperty("translate");
		const pageRect = notedPage.getBoundingClientRect();
		const sides = measurePdfMarginNoteSides(notedPage, pageRect);
		if (!sides.right && !sides.left && pageRect.width) {
			const layoutPerClientPx = getPageLayoutSize(notedPage, pageRect).width / pageRect.width;
			const rightGutter = (document.documentElement.clientWidth || window.innerWidth || 0) - pageRect.right;
			const spare = pageRect.left - PDF_NOTE_SHIFT_KEEP_LEFT;
			const fits = (PDF_MARGIN_NOTE_MIN_WIDTH + PDF_MARGIN_NOTE_GAP * 2 + 1) / layoutPerClientPx;
			const roomy = (PDF_MARGIN_NOTE_MAX_WIDTH + PDF_MARGIN_NOTE_GAP * 2 + 1) / layoutPerClientPx;
			if (spare > 0 && rightGutter + spare >= fits) shift = Math.ceil(Math.min(spare, roomy - rightGutter));
		}
	}
	if (shift > 0) viewer.style.setProperty("translate", `${-shift}px 0`);
	else viewer.style.removeProperty("translate");
	const changed = shift !== pdfNoteShift;
	pdfNoteShift = shift;
	return changed;
}

// Lays out the notes on these pages; `open` is a note just shown or expanded.
function refreshPdfNotePositions(pages: HTMLElement[] = getPdfPages(), open: HTMLElement | null = null) {
	// A new shift moves every page, so all of them lay out again.
	const targets = updatePdfNoteShift() ? getPdfPages() : pages;
	for (const page of targets) layoutPdfPageNotes(page, open && page.contains(open) ? open : null);
}

function layoutPdfPageNotes(page: HTMLElement, open: HTMLElement | null) {
	const notes = Array.from(page.querySelectorAll<HTMLElement>(".onhand-pdf-annotation-layer [data-onhand-pdf-note]"));
	if (!notes.length) {
		page.removeAttribute("data-onhand-margin-notes");
		return;
	}
	const pageRect = page.getBoundingClientRect();
	const marginSides = measurePdfMarginNoteSides(page, pageRect);
	const inMargin = Boolean(marginSides.right || marginSides.left);
	for (const note of notes) {
		// Notes folded for lack of room open again once there is room.
		if (inMargin && note.hasAttribute(PDF_NOTE_FOLDED_ATTRIBUTE)) setPdfNoteCollapsed(note, false);
		applyPdfNoteCardStyles(note, page, pageRect);
	}
	if (inMargin) layoutPdfMarginNotes(page, marginSides);
	else layoutPdfInPageNotes(page, pageRect, open);
}

function applyPdfNoteCardStyles(note: HTMLElement, page: HTMLElement, pageRect: DOMRect) {
	const collapsed = note.getAttribute("data-onhand-note-collapsed") === "true";
	// Clears the sizing a previous layout set.
	if (!collapsed) setPdfNoteCollapsed(note, false);
	const maxWidth = Math.min(360, Math.max(220, getPageLayoutSize(page, pageRect).width - 32));
	setImportantStyles(note, {
		position: "absolute",
		"max-width": `${maxWidth}px`,
		"min-width": "220px",
		"min-height": "76px",
		"box-sizing": "border-box",
		padding: "10px 12px",
		background: "#e6dbd1",
		color: "#575279",
		border: "1px solid #cac1b9",
		"border-left": "3px solid #286983",
		"border-radius": "0 4px 4px 0",
		"box-shadow": "0 1px 3px rgba(47, 44, 40, 0.16)",
		// Compact cards cover less and keep a stack close to its highlights.
		font: '13px/1.45 "New York", "Iowan Old Style", Charter, Georgia, serif',
		"pointer-events": "auto",
		// Cards sit above highlights (z-index 1) in the shared layer.
		"z-index": "4",
		"scroll-margin-top": "22vh",
		"scroll-margin-bottom": "22vh",
	});
	if (collapsed) setPdfNoteCollapsed(note, true);
}

// With no room beside the page, open cards sit over it. The card last shown
// or clicked always has a place. Others stay open beside it while no card
// covers another: every card the reader opened, and a card Onhand added only
// where it sits clear of the text. The rest fold into tabs at the page edge,
// level with their highlights. (One card a page was the rule at first: a
// reader comparing two notes could not keep both open.)
const PDF_NOTE_FOLDED_ATTRIBUTE = "data-onhand-note-folded";
const PDF_NOTE_OPENED_ATTRIBUTE = "data-onhand-note-opened";
const PDF_NOTE_READER_OPENED_ATTRIBUTE = "data-onhand-note-reader-opened";
const PDF_NOTE_TAB_SIZE = 30;
const PDF_NOTE_TAB_INSET = 6;
const PDF_NOTE_TAB_GAP = 4;
// A card Onhand added counts as clear of the text when it covers about a line of it at most.
const PDF_NOTE_CLEAR_TEXT_FRACTION = 0.15;
let pdfNoteOpenSequence = 0;

function markPdfNoteOpened(note: HTMLElement) {
	pdfNoteOpenSequence += 1;
	note.setAttribute(PDF_NOTE_OPENED_ATTRIBUTE, String(pdfNoteOpenSequence));
}

function layoutPdfInPageNotes(page: HTMLElement, pageRect: DOMRect, open: HTMLElement | null) {
	page.removeAttribute("data-onhand-margin-notes");
	const { width: pageWidth, height: pageHeight } = getPageLayoutSize(page, pageRect);
	const isOpen = (note: HTMLElement) => note.getAttribute("data-onhand-note-collapsed") !== "true";
	const entries = Array.from(page.querySelectorAll<HTMLElement>(".onhand-pdf-annotation-layer [data-onhand-pdf-note]"))
		.map((note) => {
			note.removeAttribute("data-onhand-margin-side");
			const annotationId = note.getAttribute("data-onhand-note-for") || "";
			const annotation = annotationId ? document.querySelector<HTMLElement>(`[data-onhand-annotation-id="${CSS.escape(annotationId)}"]`) : null;
			return { note, annotation, anchor: annotation ? toPageRect(annotation.getBoundingClientRect(), page, pageRect) : null };
		})
		.sort((a, b) => (a.anchor?.top ?? Infinity) - (b.anchor?.top ?? Infinity));
	const openedAt = (note: HTMLElement) => Number(note.getAttribute(PDF_NOTE_OPENED_ATTRIBUTE) || 0);
	// The nearer page edge is where a note's tab sits.
	const tabSide = (anchor: PageRect | null) => (!anchor || anchor.left <= pageWidth - anchor.right ? "left" : "right");
	const tabLeft = (side: "left" | "right") => (side === "left" ? PDF_NOTE_TAB_INSET : pageWidth - PDF_NOTE_TAB_SIZE - PDF_NOTE_TAB_INSET);
	const tabTop = (anchor: PageRect | null, least = 0) => Math.max(0, Math.min(pageHeight - PDF_NOTE_TAB_SIZE, Math.max(anchor?.top ?? 0, least)));

	// Cards, latest first.
	const cards = entries
		.filter((entry) => isOpen(entry.note))
		.sort((a, b) => Number(b.note === open) - Number(a.note === open) || openedAt(b.note) - openedAt(a.note));
	const textRects = cards.some((entry) => entry.anchor) ? getPdfTextRects(page, pageRect) : [];
	const placed: PageRect[] = [];
	for (const entry of cards) {
		const { note, anchor } = entry;
		if (!anchor) continue;
		const always = placed.length === 0;
		// A card sizes itself to the room right of where it sits. One still at
		// its margin spot, past the page's edge, measures narrow and tall, was
		// judged clear of the text at that size, and then widened over it.
		setImportantStyle(note, "left", "0px");
		const measuredRect = note.getBoundingClientRect();
		// The card's rendered size, not the CSS max-width cap — overestimating
		// width inflates overlap penalties and pushes notes away from their highlight.
		const width = Math.max(220, Math.min(360, note.offsetWidth || measuredRect.width || 360));
		const height = Math.max(76, note.offsetHeight || measuredRect.height || 96);
		const cardAt = (spot: PageRect): PageRect => ({ left: spot.left, top: spot.top, right: spot.left + width, bottom: spot.top + height, width, height });
		// Keep clear of where the other notes' tabs sit, so a tab is never buried.
		const tabSlots = entries
			.filter((other) => other !== entry)
			.map((other) => {
				const left = tabLeft(tabSide(other.anchor));
				const top = tabTop(other.anchor);
				return { left, top, right: left + PDF_NOTE_TAB_SIZE, bottom: top + PDF_NOTE_TAB_SIZE, width: PDF_NOTE_TAB_SIZE, height: PDF_NOTE_TAB_SIZE };
			});
		const readerOpened = note.hasAttribute(PDF_NOTE_READER_OPENED_ATTRIBUTE);
		const fits = (spot: PageRect) => {
			const card = cardAt(spot);
			if (placed.some((rect) => rectOverlapArea(card, rect) > 0)) return false;
			if (readerOpened) return true;
			const covered = textRects.reduce((sum, rect) => sum + rectOverlapArea(card, rect), 0);
			return covered / Math.max(1, width * height) <= PDF_NOTE_CLEAR_TEXT_FRACTION;
		};
		const spot = choosePdfNotePosition(page, pageRect, anchor, width, Math.min(240, height), [...placed, ...tabSlots], always ? null : fits, textRects);
		if (!spot) {
			if (always) continue;
			setPdfNoteCollapsed(note, true);
			note.setAttribute(PDF_NOTE_FOLDED_ATTRIBUTE, "true");
			continue;
		}
		setImportantStyle(note, "left", `${spot.left}px`);
		setImportantStyle(note, "top", `${spot.top}px`);
		placed.push(cardAt(spot));
	}

	// Tabs: stacked down each edge without covering each other.
	const nextTabTop = { left: 0, right: 0 };
	for (const { note, anchor } of entries) {
		if (isOpen(note)) continue;
		// Unlike a note the reader closed, a folded note is still meant to be found.
		if (note.hasAttribute(PDF_NOTE_FOLDED_ATTRIBUTE)) setImportantStyle(note, "opacity", "0.9");
		const side = tabSide(anchor);
		const top = tabTop(anchor, nextTabTop[side]);
		setImportantStyle(note, "left", `${tabLeft(side)}px`);
		setImportantStyle(note, "top", `${top}px`);
		nextTabTop[side] = top + PDF_NOTE_TAB_SIZE + PDF_NOTE_TAB_GAP;
	}
}

function expandPdfNoteForAnnotation(annotationId: string) {
	const note = findNoteForAnnotation(annotationId);
	if (!note) return null;
	setPdfNoteCollapsed(note, false);
	markPdfNoteOpened(note);
	// Opened by the reader (a click on its tab, or on its citation in the
	// chat): it stays open until the reader closes it, text under it or not.
	// So do the cards already open on its page, which the reader chose to
	// keep beside it: opening one note must not close another.
	const page = note.closest<HTMLElement>(".page[data-page-number]");
	const beside = page ? Array.from(page.querySelectorAll<HTMLElement>('.onhand-pdf-annotation-layer [data-onhand-pdf-note]:not([data-onhand-note-collapsed="true"])')) : [];
	for (const card of [note, ...beside]) card.setAttribute(PDF_NOTE_READER_OPENED_ATTRIBUTE, "true");
	if (page) refreshPdfNotePositions([page], note);
	return note;
}

function attachPdfNoteInteractions(note: HTMLElement, annotation: HTMLElement) {
	const annotationId = String(note.getAttribute("data-onhand-note-for") || annotation.getAttribute("data-onhand-annotation-id") || "");
	if (!annotationId) return;
	makePdfHighlightPassive(annotation);
	if (note.hasAttribute("data-onhand-note-toggle-bound")) return;
	note.setAttribute("data-onhand-note-toggle-bound", "true");
	const toggle = note.querySelector<HTMLButtonElement>("[data-onhand-note-toggle]");
	toggle?.addEventListener("click", (event) => {
		event.preventDefault();
		event.stopPropagation();
		const nextCollapsed = note.getAttribute("data-onhand-note-collapsed") !== "true";
		setPdfNoteCollapsed(note, nextCollapsed);
		if (!nextCollapsed) expandPdfNoteForAnnotation(annotationId);
		else {
			// A collapsed note frees space: margin notes restack, and an
			// in-page card becomes a tab at the page edge.
			const page = note.closest<HTMLElement>(".page[data-page-number]");
			if (page) refreshPdfNotePositions([page]);
		}
	});
	note.addEventListener("click", (event) => {
		if (note.getAttribute("data-onhand-note-collapsed") !== "true") return;
		event.preventDefault();
		expandPdfNoteForAnnotation(annotationId);
	});
}

const NOTE_DEFAULT_LABEL = "Onhand";

async function pdfShowNote(annotationId: string, noteText: string, options: Record<string, any> = {}) {
	const rawAnnotationId = String(annotationId || "").trim();
	let rawNoteText = String(noteText || "").trim();
	let labelValue = String(options.label || "");
	// A framed note (one that may quote another tab) arrives as a name: its
	// title and text wait in the extension's session storage so they never pass
	// through a web page. This viewer is Onhand's own page, which no web page
	// can read, so it collects them and draws the note itself.
	const frameName = String(options.frame?.token || "");
	if (!rawNoteText && /^[0-9a-f]{64}$/.test(frameName)) {
		const key = `onhandNoteFrame:${frameName}`;
		const record = (await chrome.storage.session.get(key))?.[key];
		rawNoteText = String(record?.text || "").trim();
		labelValue = String(record?.label || "");
	}
	if (!rawAnnotationId) throw new Error("showNote requires a non-empty annotationId");
	if (!rawNoteText) throw new Error("showNote requires non-empty note text");
	const annotation = findAnnotation(rawAnnotationId);
	const page = annotation.closest<HTMLElement>(".page[data-page-number]");
	if (!page) throw new Error(`PDF annotation page not found for id: ${rawAnnotationId}`);
	const overlay = ensureAnnotationLayer(page);
	const replacedCount = removeNotesForAnnotation(rawAnnotationId);
	const noteId = nextAnnotationId();
	const note = document.createElement("div");
	note.setAttribute("data-onhand-note-kind", "card");
	note.setAttribute("data-onhand-theme", PDF_VIEWER_ANNOTATION_THEME);
	note.setAttribute("data-onhand-pdf-note", "true");
	note.setAttribute("data-onhand-note-id", noteId);
	note.setAttribute("data-onhand-note-for", rawAnnotationId);
	const header = document.createElement("div");
	header.setAttribute("data-onhand-note-part", "header");
	const label = document.createElement("span");
	label.setAttribute("data-onhand-note-part", "label");
	// The line above the note: its own title when it has one, else "Onhand".
	// A title keeps its casing (pH, mRNA, x); only the plain header is set in
	// capitals.
	const labelText = normalizeText(labelValue) || NOTE_DEFAULT_LABEL;
	const titled = labelText !== NOTE_DEFAULT_LABEL;
	label.textContent = labelText;
	if (titled) label.setAttribute("data-onhand-note-titled", "true");
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.setAttribute("data-onhand-note-toggle", "true");
	toggle.textContent = "x";
	const body = document.createElement("div");
	body.setAttribute("data-onhand-note-part", "body");
	body.setAttribute("data-onhand-note-source", rawNoteText);
	body.textContent = rawNoteText;
	header.append(label, toggle);
	note.append(header, body);
	Object.assign(label.style, {
		font: `700 11px/${titled ? "1.25" : "1"} ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`,
		letterSpacing: titled ? "normal" : "0.08em",
		textTransform: titled ? "none" : "uppercase",
		color: "#286983",
	});
	Object.assign(header.style, {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: "10px",
		marginBottom: "6px",
	});
	Object.assign(toggle.style, {
		width: "22px",
		height: "22px",
		border: "1px solid #cac1b9",
		borderRadius: "3px",
		background: "rgba(255, 255, 255, 0.35)",
		color: "#286983",
		cursor: "pointer",
		font: "700 12px/1 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
		padding: "0",
	});
	setPdfNoteCollapsed(note, false);
	markPdfNoteOpened(note);
	attachPdfNoteInteractions(note, annotation);
	overlay.append(note);
	refreshPdfNotePositions([page], note);
	const pageMove = decidePageMove(options, rawAnnotationId);
	if (pageMove.move) {
		note.scrollIntoView({ behavior: "auto", block: options.block || "center", inline: "nearest" });
		await waitForNextFrame();
		refreshPdfNotePositions([page], note);
		updatePageFromScroll();
		recordPageMove(pageMove, rawAnnotationId);
	}
	return {
		...pageMoveResult(pageMove),
		noteId,
		annotationId: rawAnnotationId,
		text: rawNoteText.slice(0, 500),
		label: labelText,
		replacedCount,
		container: { tag: "pdf-page", text: `Page ${getPageNumber(page) || "?"}`, pageNumber: getPageNumber(page) },
		insertionTarget: { tag: "pdf-overlay" },
		insertionPosition: "pdf-overlay",
		anchorRect: rectToObject(annotation.getBoundingClientRect()),
		rect: rectToObject(note.getBoundingClientRect()),
		scrollY: window.scrollY,
		pdfAnchor: parsePdfAnchor(annotation),
	};
}

async function pdfScrollToAnnotation(annotationId: string, options: Record<string, any> = {}) {
	const annotation = findAnnotation(String(annotationId || "").trim());
	const note = findNoteForAnnotation(annotationId);
	if (options.target === "note" && note) expandPdfNoteForAnnotation(annotationId);
	const target = options.target === "note" && note ? note : annotation;
	const pageMove = decidePageMove(options, String(annotationId || "").trim());
	if (pageMove.move) {
		target.scrollIntoView({ behavior: "auto", block: options.block || "center", inline: "nearest" });
		await waitForNextFrame();
		updatePageFromScroll();
		recordPageMove(pageMove, String(annotationId || "").trim());
	}
	return buildAnnotationResult(annotation, "", {
		...pageMoveResult(pageMove),
		targetKind: target === note ? "note" : "annotation",
		noteRect: note ? rectToObject(note.getBoundingClientRect()) : null,
	});
}

function pdfClearAnnotations() {
	const highlights = Array.from(document.querySelectorAll("[data-onhand-highlight-kind='pdf']"));
	const notes = Array.from(document.querySelectorAll("[data-onhand-note-kind='card']"));
	for (const element of [...highlights, ...notes]) element.remove();
	// Pages slid aside for notes return to center.
	refreshPdfNotePositions();
	return { clearedPdf: highlights.length, clearedNotes: notes.length, cleared: highlights.length + notes.length };
}

function pdfRemoveAnnotations(annotationIds: unknown) {
	const ids = Array.from(
		new Set(
			(Array.isArray(annotationIds) ? annotationIds : [annotationIds])
				.map((id) => String(id || "").trim())
				.filter(Boolean),
		),
	);
	let removedCount = 0;
	for (const annotationId of ids) {
		const elements = Array.from(document.querySelectorAll<HTMLElement>(`[data-onhand-annotation-id="${CSS.escape(annotationId)}"]`));
		if (!elements.length) continue;
		for (const element of elements) element.remove();
		removeNotesForAnnotation(annotationId);
		removedCount += 1;
	}
	if (!removedCount) throw new Error(`No annotation found with id: ${ids.join(", ") || "(blank)"}`);
	refreshPdfNotePositions();
	return { removedCount, requestedCount: ids.length };
}

function capturePdfAnnotationSnapshots(): PdfAnnotationSnapshot[] {
	return Array.from(document.querySelectorAll<HTMLElement>("[data-onhand-highlight-kind='pdf']"))
		.map((annotation) => {
			const annotationId = annotation.getAttribute("data-onhand-annotation-id") || "";
			const pdfAnchor = parsePdfAnchor(annotation);
			const note = annotationId ? findNoteForAnnotation(annotationId) : null;
			const body = note?.querySelector<HTMLElement>("[data-onhand-note-part='body']");
			const label = note?.querySelector<HTMLElement>("[data-onhand-note-part='label']");
			const text = pdfAnchorText(pdfAnchor, annotation.getAttribute("data-onhand-matched-text") || "");
			return {
				annotationId,
				text,
				occurrence: Math.max(1, Math.min(100, Number(pdfAnchor?.occurrence || 1) || 1)),
				pdfAnchor,
				note:
					note && body
						? {
								text: normalizeText(body.getAttribute("data-onhand-note-source") || body.textContent || ""),
								label: normalizeText(label?.textContent || "") || "Onhand",
								// A note folded for lack of room is not the reader's choice.
								collapsed: note.getAttribute("data-onhand-note-collapsed") === "true" && !note.hasAttribute(PDF_NOTE_FOLDED_ATTRIBUTE),
							}
						: null,
			};
		})
		.filter((snapshot) => Boolean(snapshot.text));
}

function capturePdfViewSnapshot(): PdfViewSnapshot {
	const page = findViewportPage() || getPdfPageByNumber(Number(pageInput.value || 1));
	const pageNumber = getPageNumber(page) || Number(pageInput.value || 1) || 1;
	let pageOffsetRatio = 0;
	if (page) {
		const rect = page.getBoundingClientRect();
		const pageTop = window.scrollY + rect.top;
		pageOffsetRatio = Math.max(0, Math.min(1, (window.scrollY - pageTop) / Math.max(1, rect.height)));
	}
	return {
		pageNumber,
		pageOffsetRatio,
		annotations: capturePdfAnnotationSnapshots(),
	};
}

async function restorePdfAnnotationSnapshots(annotations: PdfAnnotationSnapshot[], sequence: number) {
	for (const snapshot of annotations) {
		if (sequence !== renderSequence) return;
		try {
			const highlighted = await pdfHighlightText(snapshot.text, {
				pdfAnchor: snapshot.pdfAnchor,
				occurrence: snapshot.occurrence,
				scrollIntoView: false,
				// Each snapshot owns its id and note, even for repeated passages.
				reuseExisting: false,
			});
			if (sequence !== renderSequence) return;
			// A layout/zoom rebuild must not invalidate the ids in saved citations.
			if (snapshot.annotationId && highlighted.annotationId !== snapshot.annotationId) {
				findAnnotation(highlighted.annotationId).setAttribute("data-onhand-annotation-id", snapshot.annotationId);
				highlighted.annotationId = snapshot.annotationId;
			}
			if (snapshot.note?.text && highlighted.annotationId) {
				await pdfShowNote(highlighted.annotationId, snapshot.note.text, {
					label: snapshot.note.label || "Onhand",
					scrollIntoView: false,
				});
				const restoredNote = findNoteForAnnotation(highlighted.annotationId);
				if (restoredNote && snapshot.note.collapsed) setPdfNoteCollapsed(restoredNote, true);
			}
		} catch {}
	}
}

function refreshPdfAnnotationLayers() {
	// Zoom keeps the text layers and their marks in place. Update their existing
	// geometry synchronously, before sharpening canvases, rather than replaying
	// an old snapshot that can discard edits made during an asynchronous render.
	for (const page of getPdfPages()) {
		const layer = page.querySelector<HTMLElement>(".onhand-pdf-annotation-layer");
		if (!layer) continue;
		const coordinateScale = Number(layer.getAttribute("data-onhand-pdf-coordinate-scale") || currentScale) || currentScale;
		const ratio = currentScale / Math.max(0.001, coordinateScale);
		const size = getPageLayoutSize(page);
		layer.style.transform = "none";
		layer.style.width = `${size.width}px`;
		layer.style.height = `${size.height}px`;
		layer.setAttribute("data-onhand-pdf-coordinate-scale", String(currentScale));
		for (const annotation of Array.from(layer.querySelectorAll<HTMLElement>("[data-onhand-highlight-kind='pdf']"))) {
			const anchor = parsePdfAnchor(annotation);
			if (!Array.isArray(anchor?.rects)) continue;
			const rects = anchor.rects.map((rect: PdfRect) => clampPdfRectToPageSize({
				left: rect.left * ratio,
				top: rect.top * ratio,
				width: rect.width * ratio,
				height: rect.height * ratio,
			}, size)).filter((rect: PdfRect | null): rect is PdfRect => Boolean(rect));
			if (!rects.length) continue;
			annotation.replaceChildren();
			applyHighlightStyles(annotation, rects, unionRects(rects));
			annotation.setAttribute("data-onhand-pdf-anchor", JSON.stringify({ ...anchor, rects }));
		}
	}
	refreshPdfNotePositions();
}

async function restorePdfViewSnapshot(snapshot: PdfViewSnapshot | null, sequence: number) {
	if (!snapshot) {
		updatePageFromScroll();
		return;
	}
	await restorePdfAnnotationSnapshots(snapshot.annotations, sequence);
	if (sequence !== renderSequence) return;
	const page = getPdfPageByNumber(snapshot.pageNumber);
	if (page) {
		const rect = page.getBoundingClientRect();
		const pageTop = window.scrollY + rect.top;
		window.scrollTo({ top: Math.max(0, pageTop + rect.height * snapshot.pageOffsetRatio), left: 0, behavior: "auto" });
		setCurrentPageNumber(snapshot.pageNumber);
		await waitForNextFrame();
	}
	updatePageFromScroll();
}

function pdfGetVisibleText(options: Record<string, any> = {}) {
	const maxBlocks = Math.max(1, Math.min(80, Number(options.maxBlocks || 25) || 25));
	const maxChars = Math.max(200, Math.min(20000, Number(options.maxChars || 6000) || 6000));
	const blocks: any[] = [];
	let totalChars = 0;
	const pagesInView = getPdfPages().filter((page) => visibleEnough(page.getBoundingClientRect()));
	for (const page of pagesInView) {
		const rect = page.getBoundingClientRect();
		const pageNumber = getPageNumber(page);
		const text = pdfPageText(page);
		if (!text) continue;
		const clipped = text.slice(0, Math.max(0, maxChars - totalChars));
		totalChars += clipped.length;
		blocks.push({
			tag: "pdf-page",
			selector: `.page[data-page-number="${pageNumber || ""}"]`,
			text: clipped,
			rect: rectToObject(rect),
			pageNumber,
		});
		if (blocks.length >= maxBlocks || totalChars >= maxChars) break;
	}
	const text = blocks
		.map((block) => (block.pageNumber ? `[p. ${block.pageNumber}] ${block.text}` : block.text))
		.join("\n\n")
		.slice(0, maxChars);
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		url: sourceUrl,
		title: document.title,
		text,
		blocks,
		// Also the pages without text, and those the text above had no room for.
		pagesInView: pagesInView.map(getPageNumber),
		viewport: { width: window.innerWidth, height: window.innerHeight, scrollY: window.scrollY },
	};
}

// textContent glues the text layer's line fragments together ("FixtureThe
// important phrase…") because PDF.js marks line ends with <br> elements
// that contribute no text. Convert them to whitespace before reading.
function textLayerVisibleText(textLayer: HTMLElement | null) {
	if (!textLayer) return "";
	const clone = textLayer.cloneNode(true) as HTMLElement;
	clone.querySelectorAll("br").forEach((lineBreak) => lineBreak.replaceWith("\n"));
	return normalizeText(clone.textContent || "");
}

function pdfPageText(page: HTMLElement | null) {
	if (!page) return "";
	const textLayer = page.querySelector<HTMLElement>(".textLayer");
	if (textLayer) return textLayerVisibleText(textLayer);
	return normalizeText(page.textContent || "");
}

function buildPdfAnchor(page: HTMLElement, match: { range: Range; matchedText: string; fallback?: string; context?: { prefix?: string; suffix?: string } }, occurrence = 1) {
	const rects = rangeRectsForPage(match.range, page);
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		document: { url: sourceUrl, title: document.title },
		pageNumber: getPageNumber(page),
		matchedText: match.matchedText,
		textQuote: {
			exact: match.matchedText,
			...(match.context?.prefix ? { prefix: match.context.prefix } : {}),
			...(match.context?.suffix ? { suffix: match.context.suffix } : {}),
		},
		rects,
		occurrence,
		fallback: match.fallback,
	};
}

function getPdfPageForNode(node: Node | null | undefined) {
	const element = node instanceof Element ? node : node?.parentElement || null;
	return element?.closest?.(".page[data-page-number]") as HTMLElement | null;
}

function rectIntersectionArea(a: DOMRect | ClientRect, b: DOMRect | ClientRect) {
	const left = Math.max(a.left, b.left);
	const right = Math.min(a.right, b.right);
	const top = Math.max(a.top, b.top);
	const bottom = Math.min(a.bottom, b.bottom);
	return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function rangeIntersectsPage(range: Range, page: HTMLElement) {
	const textLayer = page.querySelector<HTMLElement>(".textLayer, [data-onhand-pdf-text-layer]") || page;
	try {
		if (typeof range.intersectsNode === "function" && range.intersectsNode(textLayer)) return true;
	} catch {}
	const rangeRects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
	if (!rangeRects.length) return false;
	const pageRect = page.getBoundingClientRect();
	return rangeRects.some((rect) => rectIntersectionArea(rect, pageRect) > 0);
}

function buildTextQuoteForSelection(page: HTMLElement, matchedText: string) {
	const textQuote: { exact: string; prefix?: string; suffix?: string } = { exact: matchedText };
	const pageText = pdfPageText(page);
	const lowerPageText = pageText.toLowerCase();
	const lowerMatchedText = matchedText.toLowerCase();
	const index = lowerMatchedText ? lowerPageText.indexOf(lowerMatchedText) : -1;
	if (index > 0) textQuote.prefix = pageText.slice(Math.max(0, index - ANCHOR_CONTEXT_LENGTH), index).trim();
	if (index >= 0) textQuote.suffix = pageText.slice(index + matchedText.length, index + matchedText.length + ANCHOR_CONTEXT_LENGTH).trim();
	return textQuote;
}

function buildPdfAnchorForSelection(range: Range, matchedText: string) {
	const startPage = getPdfPageForNode(range.startContainer);
	const endPage = getPdfPageForNode(range.endContainer);
	const commonPage = getPdfPageForNode(range.commonAncestorContainer);
	const entries = getPdfPages()
		.filter((page) => page === startPage || page === endPage || page === commonPage || rangeIntersectsPage(range, page))
		.map((page) => {
			const pageNumber = getPageNumber(page);
			const rects = rangeRectsForPage(range, page).filter((rect) => rect.width > 0 && rect.height > 0);
			return pageNumber && rects.length ? { page, pageNumber, rects } : null;
		})
		.filter(Boolean) as Array<{ page: HTMLElement; pageNumber: number; rects: PdfRect[] }>;
	if (!entries.length) return null;

	const primary = entries[0];
	const rects = entries.flatMap((entry) => entry.rects.map((rect) => ({ ...rect, pageNumber: entry.pageNumber })));
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		document: { url: sourceUrl, title: document.title },
		pageNumber: primary.pageNumber,
		matchedText,
		textQuote: buildTextQuoteForSelection(primary.page, matchedText),
		rects,
		occurrence: 1,
	};
}

function pdfGetSelectionInfo() {
	const selection = window.getSelection();
	const base = {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		source: "onhand-pdf-viewer",
		url: sourceUrl,
		title: document.title,
		scrollX: window.scrollX,
		scrollY: window.scrollY,
		viewport: { width: window.innerWidth, height: window.innerHeight },
	};
	if (handedOverSelection && !normalizeText(String(selection || ""))) {
		const { text, pdfAnchor } = handedOverSelection;
		return { ...base, hasSelection: true, isCollapsed: false, text, rangeCount: 0, rect: null, container: null, pageNumber: pdfAnchorPageNumber(pdfAnchor), pdfAnchor };
	}
	if (!selection || selection.rangeCount === 0) {
		return {
			...base,
			hasSelection: false,
			isCollapsed: true,
			text: "",
			rangeCount: 0,
			rect: null,
			container: null,
		};
	}

	const range = selection.getRangeAt(0);
	const text = normalizeText(selection.toString());
	let rect: DOMRect | null = null;
	try {
		rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
	} catch {
		rect = null;
	}
	if (!text) {
		return {
			...base,
			hasSelection: false,
			isCollapsed: selection.isCollapsed,
			text: "",
			rangeCount: selection.rangeCount,
			rect: rect && (rect.width || rect.height) ? rectToObject(rect) : null,
			container: null,
		};
	}

	const pdfAnchor = buildPdfAnchorForSelection(range, text);
	const pageNumber = pdfAnchor?.pageNumber || getPageNumber(getPdfPageForNode(range.startContainer));
	return {
		...base,
		hasSelection: true,
		isCollapsed: selection.isCollapsed,
		text,
		rangeCount: selection.rangeCount,
		rect: rect && (rect.width || rect.height) ? rectToObject(rect) : null,
		container: pageNumber
			? {
					tag: "pdf-page",
					selector: `.page[data-page-number="${pageNumber}"]`,
					text: `Page ${pageNumber}`,
					pageNumber,
				}
			: null,
		pageNumber: pageNumber || null,
		...(pdfAnchor ? { pdfAnchor } : {}),
	};
}

function snippetForMatch(pageText: string, matchedText: string, maxContextChars: number, matchIndex: number | null = null) {
	const text = normalizeText(pageText);
	const match = normalizeText(matchedText);
	if (!text) return { before: "", text: match, after: "", snippet: match };
	const index = Number.isInteger(matchIndex) && Number(matchIndex) >= 0 ? Number(matchIndex) : match ? text.toLowerCase().indexOf(match.toLowerCase()) : -1;
	if (index === -1) {
		const snippet = text.slice(0, Math.max(0, maxContextChars * 2));
		return { before: "", text: match, after: snippet, snippet };
	}
	const before = text.slice(Math.max(0, index - maxContextChars), index);
	const after = text.slice(index + match.length, index + match.length + maxContextChars);
	return {
		before,
		text: text.slice(index, index + match.length),
		after,
		snippet: normalizeText(`${before} ${text.slice(index, index + match.length)} ${after}`),
	};
}

function parsePdfPageNumbers(options: Record<string, any> = {}) {
	const pageCount = Number(pdfDocument?.numPages || getPdfPages().length || 0);
	const clamp = (value: number) => Math.max(1, Math.min(pageCount || 1, Math.floor(value)));
	const values: number[] = [];
	const rawPages = options.pages;
	if (Array.isArray(rawPages)) {
		for (const value of rawPages) {
			const pageNumber = Number(value);
			if (Number.isFinite(pageNumber) && pageNumber > 0) values.push(clamp(pageNumber));
		}
	} else if (typeof rawPages === "string") {
		// Models write ranges ("1-6") as often as lists. An unparsed range fell
		// back to the current page, so "read pages 1-6" silently returned one
		// page and the agent went on searching for text it never saw.
		const normalized = rawPages.replace(/\s*(?:[-–—]|\bto\b)\s*/gi, "-");
		for (const part of normalized.split(/[\s,]+/)) {
			const range = /^(\d+)-(\d+)$/.exec(part);
			if (range) {
				const start = clamp(Math.min(Number(range[1]), Number(range[2])));
				const end = clamp(Math.max(Number(range[1]), Number(range[2])));
				for (let pageNumber = start; pageNumber <= end && values.length < 200; pageNumber += 1) values.push(pageNumber);
				continue;
			}
			const pageNumber = Number(part);
			if (Number.isFinite(pageNumber) && pageNumber > 0) values.push(clamp(pageNumber));
		}
	}
	if (!values.length) {
		const singlePage = Number(options.pageNumber || options.page || options.pdfAnchor?.pageNumber || "");
		if (Number.isFinite(singlePage) && singlePage > 0) values.push(clamp(singlePage));
	}
	if (!values.length) {
		const startPage = Number(options.startPage || options.start || pageInput.value || 1);
		const endPage = Number(options.endPage || options.end || startPage);
		if (Number.isFinite(startPage) && Number.isFinite(endPage) && startPage > 0 && endPage > 0) {
			const start = clamp(Math.min(startPage, endPage));
			const end = clamp(Math.max(startPage, endPage));
			for (let pageNumber = start; pageNumber <= end; pageNumber += 1) values.push(pageNumber);
		}
	}
	return [...new Set(values)].sort((a, b) => a - b);
}

let cachedPdfTextLayerInfo: { extractableChars: number; checkedPages: number; failedPageNumbers: number[]; likelyScanned: boolean | null } | null = null;
// Ends a missed highlight's error on a scan. The runtime looks for these
// words (PDF_SCAN_PATTERN in browser-runtime.ts): keep the two in step.
const PDF_SCAN_MISS_NOTE = "this PDF appears to be a scanned image without an extractable text layer, so no quote can match";

// Distinguish "no matches" from "nothing searchable": a scanned/image-only
// PDF has no text layer at all, and reporting a plain miss misleads the model
// into thinking the terms are absent rather than the document unreadable.
async function describePdfTextLayer() {
	if (cachedPdfTextLayerInfo) return cachedPdfTextLayerInfo;
	const pageCount = Number(pdfDocument?.numPages || 0);
	const maxPages = Math.min(pageCount, 30);
	let extractableChars = 0;
	let checkedPages = 0;
	const failedPageNumbers: number[] = [];
	for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
		try {
			extractableChars += normalizeText(await getPageTextContent(pageNumber)).length;
			checkedPages += 1;
		} catch {
			failedPageNumbers.push(pageNumber);
		}
		if (extractableChars >= 400) break;
	}
	const info = { extractableChars, checkedPages, failedPageNumbers, likelyScanned: extractableChars >= 40 ? false : failedPageNumbers.length ? null : true };
	// A transient extraction error is not evidence of an image-only PDF, and
	// must be retried rather than caching an unreadable document as scanned.
	if (!failedPageNumbers.length) cachedPdfTextLayerInfo = info;
	return info;
}

// A typed ' " or - rarely equals a PDF's typeset one, so a search for
// "Employee's Withholding Certificate" found nothing on a form with that
// title. Each fold swaps one character for one, so positions in the folded
// text are positions in the page's text.
function foldTypesetPunctuation(value: string) {
	return value
		.replace(/[\u2018\u2019\u201B\u2032]/g, "'")
		.replace(/[\u201C\u201D\u201F\u2033]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, "-");
}

// ---- Word search ------------------------------------------------------------
// The search above compares text as typed. A query in another word form
// (Russian "фотодыхание" where the page has "фотодыхания"), with a Latin C
// where the page has a Cyrillic С, or with a space where the page has a hyphen
// found nothing, and the model tried one wording after another, one model round
// each: 12 of the 14 rounds of one measured answer went to searching and
// re-reading (2026-11-29). When the phrase is on no page, the search now ranks
// the passages that hold the query's words, in any word form.

// Letters that look the same in Latin and Cyrillic and are typed for each other.
const SEARCH_LOOKALIKE_LETTERS: Record<string, string> = { "а": "a", "с": "c", "е": "e", "ё": "e", "о": "o", "р": "p", "х": "x", "у": "y" };
const WORD_SEARCH_MAX_QUERY_WORDS = 24;
const PDF_SEARCH_MAX_QUERIES = 6;

function foldSearchWord(word: string) {
	let folded = "";
	for (const char of String(word || "").normalize("NFKC").toLowerCase()) folded += SEARCH_LOOKALIKE_LETTERS[char] || char;
	return folded;
}

// The words of a text, each with where it is, so a passage can be cut from the text as written.
function searchWordsOf(text: string) {
	const words: Array<{ word: string; start: number; end: number }> = [];
	for (const match of String(text || "").matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
		words.push({ word: foldSearchWord(match[0]), start: match.index || 0, end: (match.index || 0) + match[0].length });
	}
	return words;
}

// 1 for the same word, 0.8 for another form of it (the same stem, a different
// ending), 0 otherwise. Words under four letters and words with digits must be
// the same word: C3 is not C4. In Latin script a short word that differs near
// its end is usually another word (plant, planet; word, work), so the stem must
// be longer there; elsewhere endings change more (вода, воды; изучал, изучение).
function searchWordMatch(queryWord: string, textWord: string) {
	if (queryWord === textWord) return 1;
	const query = [...queryWord];
	const text = [...textWord];
	const shorter = Math.min(query.length, text.length);
	const longer = Math.max(query.length, text.length);
	if (shorter < 4 || /\p{N}/u.test(queryWord) || /\p{N}/u.test(textWord)) return 0;
	let stem = 0;
	while (stem < shorter && query[stem] === text[stem]) stem += 1;
	const longestEnding = longer - stem;
	const latin = /^[a-z]+$/.test(queryWord) && /^[a-z]+$/.test(textWord);
	const stemNeeded = latin ? (stem === shorter ? 4 : 5) : longestEnding <= 2 ? 3 : 4;
	return stem >= stemNeeded && longestEnding <= (latin ? 3 : 5) && stem * 2 >= longer ? 0.8 : 0;
}

// The passages that hold the most of the query's words, best first. A word
// found on few pages counts for more than one found on every page, so the
// question's ordinary words ("what", "is", the document's own subject) do not
// decide the ranking.
function rankPassagesByWords(
	pages: Array<{ pageNumber: number; text: string }>,
	query: string,
	options: { maxPassages?: number; windowWords?: number; minPageNumber?: number; wordIndex?: Map<number, Array<{ word: string; start: number; end: number }>> } = {},
) {
	const maxPassages = Math.max(1, Math.min(12, Number(options.maxPassages || 5) || 5));
	const windowWords = Math.max(10, Math.min(160, Number(options.windowWords || 90) || 90));
	const queryWords = [...new Set(searchWordsOf(query).map((entry) => entry.word))]
		.filter((word) => [...word].length >= 3 || /\p{N}/u.test(word))
		.slice(0, WORD_SEARCH_MAX_QUERY_WORDS);
	if (!queryWords.length) return { queryWords, passages: [] as any[] };
	const matchCache = new Map<string, Array<[number, number]>>();
	const matchesOf = (word: string) => {
		let found = matchCache.get(word);
		if (!found) {
			found = [];
			for (let index = 0; index < queryWords.length; index += 1) {
				const weight = searchWordMatch(queryWords[index], word);
				if (weight > 0) found.push([index, weight]);
			}
			matchCache.set(word, found);
		}
		return found;
	};
	// One call may search several wordings: the pages' words are split once for all of them.
	const pageWords = pages.map((page) => {
		let words = options.wordIndex?.get(page.pageNumber);
		if (!words) {
			words = searchWordsOf(page.text);
			options.wordIndex?.set(page.pageNumber, words);
		}
		return { page, words };
	});
	const pagesWithWord = queryWords.map(() => 0);
	for (const entry of pageWords) {
		const seen = new Set<number>();
		for (const word of entry.words) for (const [index] of matchesOf(word.word)) seen.add(index);
		for (const index of seen) pagesWithWord[index] += 1;
	}
	const pageCount = Math.max(1, pageWords.length);
	// Three-letter words are mostly "the", "and", "что", "как": they count for less.
	const worthOf = queryWords.map((word, index) => (pagesWithWord[index] ? Math.log(1 + pageCount / pagesWithWord[index]) * ([...word].length <= 3 && !/\p{N}/u.test(word) ? 0.4 : 1) : 0));
	const candidates: Array<{ pageIndex: number; first: number; last: number; score: number; matched: Map<number, { weight: number; at: number }> }> = [];
	pageWords.forEach(({ page, words }, pageIndex) => {
		if (options.minPageNumber && page.pageNumber < options.minPageNumber) return;
		const hits: Array<[number, number, number]> = [];
		for (let at = 0; at < words.length; at += 1) for (const [index, weight] of matchesOf(words[at].word)) hits.push([at, index, weight]);
		for (let left = 0; left < hits.length; left += 1) {
			// One window per place a query word starts a run of them.
			if (left > 0 && hits[left - 1][0] === hits[left][0]) continue;
			const matched = new Map<number, { weight: number; at: number }>();
			const pairs = new Set<number>();
			let last = hits[left][0];
			for (let right = left; right < hits.length && hits[right][0] <= hits[left][0] + windowWords; right += 1) {
				const [at, index, weight] = hits[right];
				const known = matched.get(index);
				if (!known || weight > known.weight) matched.set(index, { weight, at });
				last = at;
				// Two of the query's words side by side, in the query's order ("цикл Кальвина").
				for (let next = right + 1; next < hits.length && hits[next][0] <= at + 1; next += 1) {
					if (hits[next][0] === at + 1 && hits[next][1] === index + 1) pairs.add(index);
				}
			}
			let score = 0;
			for (const [index, entry] of matched) score += entry.weight * worthOf[index];
			for (const index of pairs) score += 0.5 * Math.min(worthOf[index], worthOf[index + 1]);
			candidates.push({ pageIndex, first: hits[left][0], last, score, matched });
		}
	});
	candidates.sort((a, b) => b.score - a.score || b.matched.size - a.matched.size || a.pageIndex - b.pageIndex || a.first - b.first);
	const needed = queryWords.length >= 4 ? 2 : 1;
	const best = candidates[0]?.score || 0;
	const chosen: typeof candidates = [];
	for (const candidate of candidates) {
		if (chosen.length >= maxPassages) break;
		if (candidate.score <= 0 || candidate.score < best * 0.4 || candidate.matched.size < needed) continue;
		// Cut the same number of words on each side of the run, and skip a passage that overlaps one already taken.
		const { words } = pageWords[candidate.pageIndex];
		const spare = Math.max(0, windowWords - (candidate.last - candidate.first));
		const from = Math.max(0, candidate.first - Math.floor(spare / 2));
		const to = Math.min(words.length - 1, candidate.last + Math.ceil(spare / 2));
		if (chosen.some((other) => other.pageIndex === candidate.pageIndex && (other as any).from <= to && from <= (other as any).to)) continue;
		chosen.push(Object.assign(candidate, { from, to }));
	}
	const passages = chosen.map((candidate) => {
		const { page, words } = pageWords[candidate.pageIndex];
		const { from, to } = candidate as any;
		const matchedWords = [...candidate.matched.values()]
			.sort((a, b) => a.at - b.at)
			.map((entry) => page.text.slice(words[entry.at].start, words[entry.at].end));
		return {
			pageNumber: page.pageNumber,
			text: normalizeText(page.text.slice(words[from].start, words[to].end)),
			startsPage: from === 0,
			endsPage: to === words.length - 1,
			matchedWords: [...new Set(matchedWords)],
			matchedWordCount: candidate.matched.size,
			queryWordCount: queryWords.length,
			score: Math.round(candidate.score * 100) / 100,
		};
	});
	return { queryWords, passages };
}

async function pdfSearch(options: Record<string, any> = {}) {
	const first = String(options.query || options.text || "").trim();
	const more = Array.isArray(options.queries) ? options.queries.map((query: any) => String(query || "").trim()).filter(Boolean) : [];
	const queries = [...new Set([first, ...more].filter(Boolean))].slice(0, PDF_SEARCH_MAX_QUERIES);
	if (queries.length <= 1) return await pdfSearchOne({ ...options, query: queries[0] || "" });
	// Several wordings in one call: each is searched across the whole PDF.
	const searches: any[] = [];
	const wordIndex = new Map();
	for (const query of queries) {
		searches.push(await pdfSearchOne({ ...options, query, text: undefined, wordIndex, maxMatches: Math.min(5, Number(options.maxMatches || options.limit || 5) || 5) }));
	}
	const sum = (key: string) => searches.reduce((total, search) => total + Number(search[key] || 0), 0);
	return {
		...searches[0],
		query: queries.join(" | "),
		matchCount: sum("totalMatchCount"),
		totalMatchCount: sum("totalMatchCount"),
		returnedMatchCount: sum("returnedMatchCount"),
		truncated: searches.some((search) => search.truncated),
		matches: searches.flatMap((search) => search.matches.map((match: any) => ({ ...match, query: search.query }))),
		wordMatches: undefined,
		queries: searches.map((search) => ({
			query: search.query,
			matchCount: search.matchCount,
			totalMatchCount: search.totalMatchCount,
			returnedMatchCount: search.returnedMatchCount,
			truncated: search.truncated,
			coverage: search.coverage,
			matches: search.matches,
			...(search.wordMatches ? { wordMatches: search.wordMatches } : {}),
		})),
	};
}

async function pdfSearchOne(options: Record<string, any> = {}) {
	const query = String(options.query || options.text || "").trim();
	if (!query) throw new Error("PDF search requires a non-empty query.");
	const maxMatches = Math.max(1, Math.min(50, Number(options.maxMatches || options.limit || 8) || 8));
	const maxContextChars = Math.max(40, Math.min(1000, Number(options.maxContextChars || 220) || 220));
	const pages = getPdfPages();
	const totalPageCount = Math.max(Number(pdfDocument?.numPages || 0), pages.length);
	// passagesOnly: rank passages by the query's words without looking for it as a phrase.
	const normalizedQuery = options.passagesOnly === true ? "" : foldTypesetPunctuation(normalizeText(query).toLowerCase());
	const matches: any[] = [];
	const searchedPageNumbers: number[] = [];
	const failedPageNumbers: number[] = [];
	const matchedPageNumbers = new Set<number>();
	const pageTexts: Array<{ pageNumber: number; text: string }> = [];
	let totalMatchCount = 0;
	await loadPageTexts(pages.filter((page) => isPendingPage(page)).map((page) => getPageNumber(page) || 0).filter(Boolean));
	for (const page of pages) {
		const pageNumber = getPageNumber(page);
		if (!pageNumber) continue;
		const textLayer = isPendingPage(page) ? null : page.querySelector<HTMLElement>('.textLayer[data-onhand-pdf-text-ready="true"]');
		let pageText = "";
		try {
			// Rendered pages already have normalized text in the DOM. Pending or
			// otherwise unrendered pages use PDF.js text content, so every page is
			// searched even after the returned-snippet limit is reached.
			pageText = textLayer ? pdfPageText(page) : await getPageTextContent(pageNumber);
			searchedPageNumbers.push(pageNumber);
			pageTexts.push({ pageNumber, text: pageText });
		} catch {
			failedPageNumbers.push(pageNumber);
			continue;
		}
		const lowerText = foldTypesetPunctuation(pageText.toLowerCase());
		let fromIndex = 0;
		for (let occurrence = 1; ; occurrence += 1) {
			const index = normalizedQuery ? lowerText.indexOf(normalizedQuery, fromIndex) : -1;
			if (index === -1) break;
			fromIndex = index + Math.max(1, normalizedQuery.length);
			totalMatchCount += 1;
			matchedPageNumbers.add(pageNumber);
			if (matches.length >= maxMatches) continue;
			const matchedText = pageText.slice(index, index + normalizedQuery.length);
			const mappedMatch = textLayer ? findMappedTextRange(textLayer, query, occurrence) : null;
			const anchoredText = mappedMatch?.matchedText || matchedText;
			const snippet = snippetForMatch(pageText, anchoredText, maxContextChars, index);
			const pendingRender = !textLayer;
			const pdfAnchor = mappedMatch
				? buildPdfAnchor(page, mappedMatch, occurrence)
				: {
					surface: "pdf",
					viewer: "onhand-pdf-viewer",
					document: { url: sourceUrl, title: document.title },
					pageNumber,
					matchedText: anchoredText,
					textQuote: { exact: anchoredText },
					occurrence,
				};
			matches.push({
				pageNumber,
				occurrence,
				matchedText: anchoredText,
				before: snippet.before,
				after: snippet.after,
				snippet: snippet.snippet,
				visible: textLayer ? visibleEnough(page.getBoundingClientRect()) : false,
				...(pendingRender ? { pendingRender: true } : {}),
				pdfAnchor,
			});
		}
	}
	const searchedAllPages = totalPageCount > 0 && searchedPageNumbers.length === totalPageCount && failedPageNumbers.length === 0;
	const truncated = totalMatchCount > matches.length;
	// The phrase is on no page: the passages that hold its words, in any word
	// form. They are kept apart from the matches, which stay exact.
	const wordMatches = totalMatchCount === 0 && options.exactOnly !== true
		? rankPassagesByWords(pageTexts, query, {
			maxPassages: Math.min(maxMatches, 5),
			windowWords: Math.round((maxContextChars * 2) / 7),
			minPageNumber: Number(options.minPageNumber) > 0 ? Number(options.minPageNumber) : undefined,
			wordIndex: options.wordIndex instanceof Map ? options.wordIndex : undefined,
		}).passages.map((passage) => ({ ...passage, matchKind: "words" }))
		: [];
	const textLayer = totalMatchCount === 0 && !wordMatches.length && options.passagesOnly !== true ? await describePdfTextLayer() : null;
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		url: sourceUrl,
		title: document.title,
		query,
		matchCount: totalMatchCount,
		totalMatchCount,
		returnedMatchCount: matches.length,
		truncated,
		coverage: {
			searchKind: "exact-text",
			searchedPageCount: searchedPageNumbers.length,
			totalPageCount,
			searchedAllPages,
			searchedPageNumbers,
			failedPageNumbers,
			matchedPageNumbers: [...matchedPageNumbers].sort((left, right) => left - right),
		},
		matches,
		...(wordMatches.length ? { wordMatches } : {}),
		...(textLayer ? { textLayer } : {}),
	};
}

// --- Section list ---
//
// Where the document's parts start, so a reader can go to the method or the
// results instead of reading on from page 1: the PDF's own bookmarks when it
// has them, otherwise its numbered headings ("3 Method") read from the pages.
type PdfSection = { title: string; pageNumber: number; level: number };
const PDF_SECTION_LIST_MAX = 60;
const PDF_SECTION_TITLE_MAX_CHARS = 80;
const PDF_SECTION_HEADING_SCAN_MAX_PAGES = 120;
const PDF_SECTION_MIN_NUMBERED_HEADINGS = 3;
const PDF_SECTION_WAIT_MS = 600;
let pdfSections: PdfSection[] = [];
let pdfSectionsLoad: Promise<void> | null = null;

async function outlineEntryPageNumber(pdf: any, dest: any) {
	const explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
	const target = Array.isArray(explicit) ? explicit[0] : null;
	if (Number.isInteger(target)) return Number(target) + 1;
	if (target && typeof target === "object") return Number(await pdf.getPageIndex(target)) + 1;
	return 0;
}

async function readOutlineSections(pdf: any) {
	const sections: PdfSection[] = [];
	const walk = async (items: any, level: number) => {
		for (const item of Array.isArray(items) ? items : []) {
			if (sections.length >= PDF_SECTION_LIST_MAX * 8) return;
			const title = normalizeText(item?.title).slice(0, PDF_SECTION_TITLE_MAX_CHARS);
			let pageNumber = 0;
			try {
				pageNumber = await outlineEntryPageNumber(pdf, item?.dest);
			} catch {
				// A bookmark that leads nowhere is left out.
			}
			if (title && pageNumber > 0) sections.push({ title, pageNumber, level });
			if (level < 2) await walk(item?.items, level + 1);
		}
	};
	// A lone top entry is the document's title: the sections are its children.
	let top = await pdf.getOutline();
	while (Array.isArray(top) && top.length === 1 && Array.isArray(top[0]?.items) && top[0].items.length > 1) top = top[0].items;
	await walk(top, 1);
	// A book's bookmarks run to hundreds: its chapters alone are the map then.
	const kept = sections.length > PDF_SECTION_LIST_MAX ? sections.filter((section) => section.level === 1) : sections;
	return kept.slice(0, PDF_SECTION_LIST_MAX);
}

// A heading on a line of its own: a number, then a short title that starts
// with a capital and does not end a sentence.
const NUMBERED_HEADING_LINE = /^(\d{1,2})\.?\s+(\p{Lu}[\p{L}\p{N} ,:&'’()\/–-]{2,70})$/u;

function numberedHeadingOnLine(line: string) {
	const text = normalizeText(line);
	const match = NUMBERED_HEADING_LINE.exec(text);
	if (!match || /[.,:–-]$/.test(match[2]) || match[2].split(" ").length > 9) return null;
	return { number: Number(match[1]), title: text.slice(0, PDF_SECTION_TITLE_MAX_CHARS) };
}

// The headings are the lines numbered 1, 2, 3, … in page order. A numbered
// list, a table row or a footnote does not continue that run, and where two
// lines carry the same number before the next one appears (a footnote "1 …"
// above "1 Introduction"), the later one is the heading.
function numberedHeadingRun(lines: Array<{ number: number; title: string; pageNumber: number }>) {
	const sections: PdfSection[] = [];
	let index = 0;
	for (let wanted = 1; index < lines.length; wanted += 1) {
		const nextAt = lines.findIndex((line, at) => at >= index && line.number === wanted + 1);
		const span = lines.slice(index, nextAt < 0 ? lines.length : nextAt);
		const own = span.filter((line) => line.number === wanted);
		if (!own.length) break;
		const heading = nextAt < 0 ? own[0] : own[own.length - 1];
		sections.push({ title: heading.title, pageNumber: heading.pageNumber, level: 1 });
		if (nextAt < 0) break;
		index = nextAt;
	}
	return sections.length >= PDF_SECTION_MIN_NUMBERED_HEADINGS ? sections.slice(0, PDF_SECTION_LIST_MAX) : [];
}

async function readNumberedHeadingSections(pdf: any) {
	const lines: Array<{ number: number; title: string; pageNumber: number }> = [];
	const pageCount = Math.min(Number(pdf?.numPages || 0), PDF_SECTION_HEADING_SCAN_MAX_PAGES);
	for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
		let items: any[] = [];
		try {
			items = (await (await pdf.getPage(pageNumber)).getTextContent()).items || [];
		} catch {
			continue;
		}
		let line = "";
		const endLine = () => {
			const heading = numberedHeadingOnLine(line);
			if (heading) lines.push({ ...heading, pageNumber });
			line = "";
		};
		for (const item of items) {
			line += typeof item?.str === "string" ? item.str : "";
			if (item?.hasEOL) endLine();
		}
		endLine();
	}
	return numberedHeadingRun(lines);
}

function loadPdfSections(pdf: any) {
	pdfSections = [];
	const load = (async () => {
		let sections: PdfSection[] = [];
		try {
			sections = await readOutlineSections(pdf);
		} catch {
			// No readable bookmarks: the headings are tried next.
		}
		if (sections.length < PDF_SECTION_MIN_NUMBERED_HEADINGS) {
			try {
				const headings = await readNumberedHeadingSections(pdf);
				if (headings.length) sections = headings;
			} catch {
				// A document with no section list is still readable page by page.
			}
		}
		if (pdfDocument === pdf) pdfSections = sections;
	})();
	pdfSectionsLoad = load;
	return load;
}

// The section list, waiting a moment for it when the document has just loaded.
async function pdfSectionList() {
	if (pdfSectionsLoad) await Promise.race([pdfSectionsLoad, new Promise((resolve) => setTimeout(resolve, PDF_SECTION_WAIT_MS))]);
	return pdfSections;
}

async function pdfReadPages(options: Record<string, any> = {}) {
	// The default is what one read result may carry to the model (about five dense pages).
	const maxChars = Math.max(500, Math.min(50000, Number(options.maxChars || 20000) || 20000));
	const pageNumbers = parsePdfPageNumbers(options).slice(0, Math.max(1, Math.min(30, Number(options.maxPages || 12) || 12)));
	const blocks: any[] = [];
	const readPageNumbers: number[] = [];
	const failedPageNumbers: number[] = [];
	let usedChars = 0;
	for (const pageNumber of pageNumbers) {
		if (usedChars >= maxChars) break;
		const page = getPdfPageByNumber(pageNumber);
		let text: string;
		try {
			if (!page) throw new Error("PDF page is not available.");
			text = !isPendingPage(page) && page.querySelector('.textLayer[data-onhand-pdf-text-ready="true"]') ? pdfPageText(page) : await getPageTextContent(pageNumber);
			readPageNumbers.push(pageNumber);
		} catch {
			failedPageNumbers.push(pageNumber);
			continue;
		}
		if (!text) continue;
		const remaining = maxChars - usedChars;
		if (remaining <= 0) break;
		const clipped = text.length > remaining ? `${text.slice(0, Math.max(0, remaining - 3))}...` : text;
		usedChars += clipped.length + 2;
		blocks.push({
			tag: "pdf-page",
			pageNumber,
			selector: `.page[data-page-number="${pageNumber}"]`,
			text: clipped,
			rect: rectToObject(page.getBoundingClientRect()),
		});
	}
	// Pages that were read and hold no text: say whether the PDF has any text at
	// all. A scan has none, and "no text returned" alone reads like a failed
	// load, so the model kept trying text tools on it.
	const textLayer = !blocks.length && readPageNumbers.length && !failedPageNumbers.length ? await describePdfTextLayer().catch(() => null) : null;
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		url: sourceUrl,
		title: document.title,
		pageCount: Number(pdfDocument?.numPages || getPdfPages().length || 0),
		pageNumbers,
		readPageNumbers,
		failedPageNumbers,
		incomplete: failedPageNumbers.length > 0,
		blockCount: blocks.length,
		charCount: blocks.reduce((total, block) => total + String(block.text || "").length, 0),
		truncated: usedChars >= maxChars,
		sections: await pdfSectionList(),
		blocks,
		text: blocks.map((block) => `[p. ${block.pageNumber}] ${block.text}`).join("\n\n").slice(0, maxChars),
		...(textLayer ? { textLayer } : {}),
	};
}

// --- Citation lookup ---
//
// Deterministically locate a bibliography entry so the agent can chase a
// citation without freestyle-searching: find the references section in
// the page text (rendered or not), slice out the entry for a bracket
// label like [14], and extract identifiers that resolve to an openable
// URL (arXiv id, DOI, or a plain link).
function isPrivateIpv4Address(hostname: string) {
	const octets = hostname.split(".");
	if (octets.length !== 4) return false;
	const numbers = octets.map((part) => Number(part));
	if (numbers.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
	const [first, second, third] = numbers;
	return (
		first === 0 ||
		first === 10 ||
		first === 127 ||
		(first === 100 && second >= 64 && second <= 127) ||
		(first === 169 && second === 254) ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 168) ||
		(first === 192 && second === 0) ||
		(first === 192 && second === 0 && third === 2) ||
		(first === 198 && (second === 18 || second === 19)) ||
		(first === 198 && second === 51 && third === 100) ||
		(first === 203 && second === 0 && third === 113) ||
		first >= 224
	);
}

const PUBLIC_CITATION_TLDS = new Set(["com", "org", "net", "edu", "gov", "mil", "int", "io", "ai", "dev", "app", "info", "science", "technology"]);

function hasPublicCitationTld(hostname: string) {
	const tld = hostname.split(".").pop() || "";
	return /^[a-z]{2}$/.test(tld) || PUBLIC_CITATION_TLDS.has(tld);
}

function isSafeCitationUrl(rawUrl: string) {
	try {
		const parsed = new URL(String(rawUrl || "").trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
		if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) return false;
		if (hostname.includes(":")) return false;
		const isIpv4 = /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
		if (isIpv4) return !isPrivateIpv4Address(hostname);
		if (!hostname.includes(".") || /\.(local|lan|home|internal|intranet|corp|test|invalid|example|onion)$/i.test(hostname)) return false;
		if (!hasPublicCitationTld(hostname)) return false;
		return true;
	} catch {
		return false;
	}
}

function extractCitationIdentifiers(entryText: string) {
	const text = String(entryText || "");
	// Covers "arXiv:1409.0473", "arxiv.org/abs/1409.0473", and the CoRR
	// style "abs/1409.0473".
	const arxivId =
		text.match(/arxiv[:\s]*(\d{4}\.\d{4,5})(v\d+)?/i)?.[1] ||
		text.match(/\babs\/(\d{4}\.\d{4,5})/i)?.[1] ||
		text.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/i)?.[1] ||
		"";
	const doi = text.match(/\b10\.\d{4,9}\/[^\s,;)\]]+/)?.[0]?.replace(/[.,;]+$/, "") || "";
	const rawUrl = text.match(/https?:\/\/[^\s)\]]+/)?.[0]?.replace(/[.,;]+$/, "") || "";
	const url = rawUrl && isSafeCitationUrl(rawUrl) ? rawUrl : "";
	const suggestedUrl = arxivId ? `https://arxiv.org/pdf/${arxivId}` : url || (doi ? `https://doi.org/${doi}` : "");
	return {
		...(arxivId ? { arxivId } : {}),
		...(doi ? { doi } : {}),
		...(url ? { url } : {}),
		...(suggestedUrl ? { suggestedUrl } : {}),
	};
}

async function pdfFindCitation(options: Record<string, any> = {}) {
	const rawReference = String(options.reference ?? options.label ?? options.query ?? "").trim();
	if (!rawReference) throw new Error('findCitation requires a reference, like "14" or "[14]".');
	const pageCount = Number(pdfDocument?.numPages || 0);
	if (!pageCount) throw new Error("No PDF document is loaded.");
	const bracketNumber = rawReference.match(/^\[?(\d{1,3})\]?$/)?.[1] || "";
	const searchedPageNumbers = new Set<number>();
	const failedPageNumbers = new Set<number>();
	const readPage = async (pageNumber: number) => {
		if (failedPageNumbers.has(pageNumber)) return null;
		try {
			const text = await getPageTextContent(pageNumber);
			searchedPageNumbers.add(pageNumber);
			return text;
		} catch {
			failedPageNumbers.add(pageNumber);
			return null;
		}
	};
	const coverage = () => ({
		searchedPageNumbers: [...searchedPageNumbers].sort((a, b) => a - b),
		failedPageNumbers: [...failedPageNumbers].sort((a, b) => a - b),
		incomplete: failedPageNumbers.size > 0,
	});

	// Find where the references section starts; bibliographies live at the
	// back, so scan from the end.
	let referencesStartPage = 0;
	for (let pageNumber = pageCount; pageNumber >= 1; pageNumber -= 1) {
		const text = await readPage(pageNumber);
		if (text === null) continue;
		if (/\b(references|bibliography)\b/i.test(text)) {
			referencesStartPage = pageNumber;
			break;
		}
	}

	const searchStartPage = referencesStartPage || 1;
	let entryText = "";
	let entryPageNumber = 0;
	if (bracketNumber) {
		const entryPattern = new RegExp(`\\[${bracketNumber}\\]\\s`);
		const nextEntryPattern = /\[\d{1,3}\]\s/g;
		for (let pageNumber = searchStartPage; pageNumber <= pageCount; pageNumber += 1) {
			const text = await readPage(pageNumber);
			if (text === null) continue;
			const match = entryPattern.exec(text);
			if (!match) continue;
			const start = match.index;
			nextEntryPattern.lastIndex = start + match[0].length;
			const next = nextEntryPattern.exec(text);
			entryText = normalizeText(text.slice(start, next ? next.index : start + 600)).slice(0, 600);
			entryPageNumber = pageNumber;
			break;
		}
	} else {
		const needle = normalizeText(rawReference).toLowerCase();
		for (let pageNumber = searchStartPage; pageNumber <= pageCount; pageNumber += 1) {
			const text = await readPage(pageNumber);
			if (text === null) continue;
			const index = text.toLowerCase().indexOf(needle);
			if (index === -1) continue;
			entryText = normalizeText(text.slice(index, index + 600)).slice(0, 600);
			entryPageNumber = pageNumber;
			break;
		}
	}

	if (!entryText) {
		return {
			surface: "pdf",
			viewer: "onhand-pdf-viewer",
			url: sourceUrl,
			found: false,
			reference: rawReference,
			referencesStartPage: referencesStartPage || null,
			coverage: coverage(),
			message: failedPageNumbers.size
				? `Bibliography lookup is incomplete: could not read pages ${[...failedPageNumbers].sort((a, b) => a - b).join(", ")}. No readable entry matched "${rawReference}".`
				: referencesStartPage
				? `No bibliography entry matched "${rawReference}" from page ${referencesStartPage} onward.`
				: `No references section was found, and nothing matched "${rawReference}".`,
		};
	}

	// An exact prefix of the entry anchors a highlight on that page once
	// it renders (highlights render pending pages on demand).
	const anchorQuote = entryText.slice(0, 110);
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		url: sourceUrl,
		found: true,
		reference: rawReference,
		pageNumber: entryPageNumber,
		referencesStartPage: referencesStartPage || null,
		coverage: coverage(),
		entryText,
		identifiers: extractCitationIdentifiers(entryText),
		highlightAnchor: {
			surface: "pdf",
			viewer: "onhand-pdf-viewer",
			document: { url: sourceUrl, title: document.title },
			pageNumber: entryPageNumber,
			matchedText: anchorQuote,
			textQuote: { exact: anchorQuote },
			occurrence: 1,
		},
	};
}

async function pdfJumpToPage(options: Record<string, any> = {}) {
	const anchor = options.pdfAnchor || null;
	const pageNumber = Number(options.pageNumber || options.page || anchor?.pageNumber || "");
	if (!Number.isFinite(pageNumber) || pageNumber < 1) throw new Error("PDF jump requires a valid pageNumber.");
	const page = getPdfPageByNumber(pageNumber);
	if (!page) throw new Error(`PDF page not found: ${pageNumber}`);
	await ensurePageRendered(pageNumber);
	scrollToPage(pageNumber);
	await waitForNextFrame();
	const text = String(options.text || anchor?.matchedText || anchor?.textQuote?.exact || "").trim();
	let matchAnchor = null;
	if (text) {
		const textLayer = page.querySelector<HTMLElement>(".textLayer");
		const occurrence = Math.max(1, Math.min(100, Number(options.occurrence || anchor?.occurrence || 1) || 1));
		const match = textLayer ? findMappedTextRange(textLayer, text, occurrence, anchor?.textQuote) : null;
		if (match) {
			match.range.startContainer.parentElement?.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
			await waitForNextFrame();
			matchAnchor = buildPdfAnchor(page, match, occurrence);
		}
	}
	updatePageFromScroll();
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		url: sourceUrl,
		title: document.title,
		pageNumber,
		text: text || "",
		pdfAnchor: matchAnchor || anchor || null,
		viewport: { width: window.innerWidth, height: window.innerHeight, scrollY: window.scrollY },
	};
}

async function pdfCapturePageImage(options: Record<string, any> = {}) {
	const pageNumber = Number(options.pageNumber || options.page || pageInput.value || 1);
	if (!Number.isFinite(pageNumber) || pageNumber < 1) throw new Error("PDF page image capture requires a valid pageNumber.");
	const page = getPdfPageByNumber(pageNumber);
	if (!page) throw new Error(`PDF page not found: ${pageNumber}`);
	commitTransientZoom();
	await ensurePageRendered(pageNumber, renderSequence, { sharpen: true });
	const canvas = page.querySelector<HTMLCanvasElement>("canvas");
	if (!canvas) throw new Error(`PDF page ${pageNumber} has no rendered canvas.`);
	const format = String(options.format || "png").toLowerCase() === "jpeg" ? "jpeg" : "png";
	const mimeType = format === "jpeg" ? "image/jpeg" : "image/png";
	const quality = Math.max(0.1, Math.min(1, Number(options.quality || 0.92) || 0.92));
	scrollToPage(pageNumber);
	await waitForNextFrame();
	const dataUrl = format === "jpeg" ? canvas.toDataURL(mimeType, quality) : canvas.toDataURL(mimeType);
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		url: sourceUrl,
		title: document.title,
		pageNumber,
		mimeType,
		dataUrl,
		data: dataUrl.includes(",") ? dataUrl.split(",")[1] : "",
		width: canvas.width,
		height: canvas.height,
		cssWidth: Number(canvas.style.width?.replace("px", "")) || page.clientWidth,
		cssHeight: Number(canvas.style.height?.replace("px", "")) || page.clientHeight,
	};
}

function pdfCaptureState() {
	const annotations = Array.from(document.querySelectorAll<HTMLElement>("[data-onhand-highlight-kind='pdf']")).map((annotation) => {
		const annotationId = annotation.getAttribute("data-onhand-annotation-id") || "";
		const note = annotationId ? document.querySelector<HTMLElement>(`[data-onhand-note-for="${CSS.escape(annotationId)}"]`) : null;
		const body = note?.querySelector<HTMLElement>("[data-onhand-note-part='body']");
		const label = note?.querySelector<HTMLElement>("[data-onhand-note-part='label']");
		return {
			...buildAnnotationResult(annotation),
			note: note
				? {
						noteId: note.getAttribute("data-onhand-note-id") || null,
						label: normalizeText(label?.textContent || "") || null,
						text: normalizeText(body?.getAttribute("data-onhand-note-source") || body?.textContent || "").slice(0, 1000),
						rect: rectToObject(note.getBoundingClientRect()),
					}
				: null,
		};
	});
	return {
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		url: sourceUrl,
		title: document.title,
		text: pdfGetVisibleText({ maxChars: 4000, maxBlocks: 8 }).text,
		annotations,
		annotationCount: annotations.length,
		scrollY: window.scrollY,
		viewport: { width: window.innerWidth, height: window.innerHeight },
	};
}

async function pdfRestoreScrollPosition(options: Record<string, any> = {}) {
	const scrollX = Number(options.scrollX);
	const scrollY = Number(options.scrollY);
	window.scrollTo({
		left: Number.isFinite(scrollX) ? Math.max(0, scrollX) : 0,
		top: Number.isFinite(scrollY) ? Math.max(0, scrollY) : 0,
		behavior: "auto",
	});
	await waitForNextFrame();
	updatePageFromScroll();
	return { surface: "pdf", viewer: "onhand-pdf-viewer", scrollX: window.scrollX, scrollY: window.scrollY };
}

async function runPdfToolkitMethod(methodName: string, args: any[] = []) {
	if (["searchPdf", "readPdfPages", "capturePdfPageImage"].includes(methodName) && !pdfDocument) throw new Error(pdfNotLoadedMessage());
	switch (methodName) {
		case "restoreScrollPosition":
			return await pdfRestoreScrollPosition(args[0] || {});
		case "getVisibleText":
			return pdfGetVisibleText(args[0] || {});
		case "searchPdf":
			return pdfSearch(args[0] || {});
		case "findCitation":
			return await pdfFindCitation(args[0] || {});
		case "readPdfPages":
			return pdfReadPages(args[0] || {});
		case "jumpToPdfPage":
			return await pdfJumpToPage(args[0] || {});
		case "capturePdfPageImage":
			return await pdfCapturePageImage(args[0] || {});
		case "highlightText": {
			const handedOver = args[1]?.readerSelection === true ? { text: normalizeText(args[0]), pdfAnchor: args[1].pdfAnchor } : null;
			if (handedOver) handedOverSelection = handedOver;
			const annotation = await pdfHighlightText(String(args[0] || ""), args[1] || {});
			if (handedOver && annotation?.pdfAnchor) handedOver.pdfAnchor = annotation.pdfAnchor;
			return annotation;
		}
		case "showNote":
			return await pdfShowNote(String(args[0] || ""), String(args[1] || ""), args[2] || {});
		case "scrollToAnnotation":
			return await pdfScrollToAnnotation(String(args[0] || ""), args[1] || {});
		case "captureState":
			return pdfCaptureState();
		case "clearAnnotations":
			handedOverSelection = null;
			return pdfClearAnnotations();
		case "removeAnnotations":
			return pdfRemoveAnnotations(args[0] || []);
		case "getSelectionInfo":
			return pdfGetSelectionInfo();
		default:
			throw new Error(`Unsupported Onhand PDF viewer toolkit method: ${methodName || "(blank)"}`);
	}
}

async function runViewerCommand(data: any) {
	const command = String(data?.command || "");
	if (command === "evaluate") return await evaluateBridgeExpression(data?.expression);
	if (command === "status") {
		return {
			ready: document.body?.getAttribute("data-onhand-pdf-rendered") === "true",
			error: document.querySelector(".onhand-pdf-error")?.textContent || "",
			statusText: document.querySelector("#onhand-pdf-status")?.textContent || "",
			pageCountText: document.querySelector("#onhand-pdf-page-count")?.textContent || "",
			pageCount: Number(pdfDocument?.numPages || 0),
			sections: pdfSections,
			fetchingFromSite: document.body?.getAttribute(PDF_FETCHING_FROM_SITE_ATTRIBUTE) === "true",
			download: pdfDownloadStatus(),
			pageNumber: Number.parseInt(pageInput?.value || "1", 10) || 1,
			sourceUrl,
		};
	}
	if (command === "page-toolkit-method") {
		activeToolkitCommands += 1;
		try {
			return await runPdfToolkitMethod(String(data?.methodName || ""), Array.isArray(data?.args) ? data.args : []);
		} finally {
			activeToolkitCommands -= 1;
			lastToolkitCommandAt = Date.now();
		}
	}
	throw new Error(`Unsupported Onhand PDF viewer bridge command: ${command || "(blank)"}`);
}

function postRuntimeBridgeResult(port: any, requestId: string, payload: Record<string, any>) {
	try {
		port.postMessage({
			type: "onhand-pdf-viewer-evaluate-result",
			requestId,
			...payload,
		});
	} catch {}
}

async function handleRuntimeBridgeCommand(data: any, port: any) {
	const requestId = String(data?.requestId || "");
	try {
		const value = await runViewerCommand(data);
		postRuntimeBridgeResult(port, requestId, {
			ok: true,
			value,
		});
	} catch (error: any) {
		postRuntimeBridgeResult(port, requestId, {
			ok: false,
			error: error?.message || String(error),
		});
	}
}

function scheduleRuntimeBridgeReconnect() {
	if (runtimeBridgeReconnectTimer !== null || !sourceUrl) return;
	runtimeBridgeReconnectTimer = window.setTimeout(() => {
		runtimeBridgeReconnectTimer = null;
		connectRuntimeBridge();
	}, 500);
}

function connectRuntimeBridge() {
	if (!sourceUrl || typeof chrome === "undefined" || !chrome?.runtime?.connect || runtimeBridgePort) return;
	try {
		const port = chrome.runtime.connect({ name: "onhand-pdf-viewer" });
		runtimeBridgePort = port;
		port.postMessage({
			type: "onhand-pdf-viewer-register",
			sourceUrl,
		});
		port.onMessage?.addListener?.((data: any) => {
			if (data?.type !== "onhand-pdf-viewer-evaluate") return;
			void handleRuntimeBridgeCommand(data, port);
		});
		port.onDisconnect?.addListener?.(() => {
			runtimeBridgePort = null;
			scheduleRuntimeBridgeReconnect();
		});
	} catch {
		runtimeBridgePort = null;
		scheduleRuntimeBridgeReconnect();
	}
}

async function handleBridgeCommand(data: any, port: MessagePort) {
	const requestId = data?.requestId || "";
	const postResult = (payload: Record<string, any>) => {
		try {
			port.postMessage({
				type: "onhand-pdf-viewer-bridge-result",
				requestId,
				...payload,
			});
		} finally {
			try {
				port.close();
			} catch {}
		}
	};

	try {
		const commandSourceUrl = String(data?.sourceUrl || "");
		if (!sourceUrl || commandSourceUrl !== sourceUrl) {
			throw new Error("Unauthorized Onhand PDF viewer bridge command.");
		}
		const expectedToken = await getBridgeToken();
		if (!expectedToken || data?.token !== expectedToken) {
			throw new Error("Unauthorized Onhand PDF viewer bridge command.");
		}
		const value = await runViewerCommand(data);
		postResult({
			ok: true,
			value,
		});
	} catch (error: any) {
		postResult({
			ok: false,
			error: error?.message || String(error),
		});
	}
}

window.addEventListener("message", (event) => {
	const data = event?.data || {};
	if (data?.type === "onhand-pdf-viewer-bridge-init") return;
	if (data?.type !== "onhand-pdf-viewer-bridge-command") return;
	const port = event.ports?.[0];
	if (!port) return;
	void handleBridgeCommand(data, port);
});

function setStatus(message: string) {
	statusElement.textContent = message;
}

function showError(message: string) {
	viewer.replaceChildren();
	const error = document.createElement("section");
	error.className = "onhand-pdf-error";
	error.textContent = message;
	viewer.append(error);
	setStatus("Error");
}

function parseSourceUrl() {
	const params = new URLSearchParams(location.search);
	const raw = params.get("url") || params.get("file") || "";
	if (!raw.trim()) return "";
	try {
		const parsed = new URL(raw);
		// file: is allowed so the viewer can open local PDFs (requires the user's
		// "Allow access to file URLs" grant; loadPdfDocumentFromUrl reads the bytes).
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "file:") return "";
		return parsed.href;
	} catch {
		return "";
	}
}

function isHttpsUrl(value: string) {
	try {
		return new URL(String(value || "")).protocol === "https:";
	} catch {
		return false;
	}
}

function megabytes(bytes: number) {
	return (bytes / 1e6).toFixed(1);
}

function describePdfDownload(download: { loaded: number; total: number }) {
	return download.total >= download.loaded ? `${megabytes(download.loaded)} of ${megabytes(download.total)} MB` : `${megabytes(download.loaded)} MB`;
}

// For whoever waits for this viewer: how much is here (empty: nothing), how
// long ago the last of it came, and how long the rest takes at this pace
// (null: size unknown).
function pdfDownloadStatus() {
	if (!pdfDownload) return null;
	const { loaded, total, startedAt, lastBytesAt } = pdfDownload;
	return {
		progress: loaded ? describePdfDownload(pdfDownload) : "",
		quietMs: Date.now() - (lastBytesAt || startedAt),
		restMs: loaded && total >= loaded ? Math.round(((lastBytesAt - startedAt) * (total - loaded)) / loaded) : null,
	};
}

// An empty search or read says the PDF holds nothing, and the model told
// readers that a PDF which had not arrived yet was a scan.
function pdfNotLoadedMessage() {
	const failure = document.querySelector(".onhand-pdf-error")?.textContent || "";
	if (failure) return `Onhand PDF viewer failed to load the PDF: ${failure}`;
	return `This PDF has not finished downloading${pdfDownload?.loaded ? ` (${describePdfDownload(pdfDownload)} so far)` : ""}, so nothing in it can be read, searched or marked yet. Do not call PDF tools on it again this turn: tell the user it is still downloading, and to ask again once the viewer shows it.`;
}

// instead: another way to the same PDF. Whichever is first ends the other.
async function getPdfDocumentWithTimeout(options: Record<string, any>, timeoutMs: number, instead: Promise<any> | null = null) {
	const loadingTask = getDocument(options);
	let timeoutId: number | null = null;
	let download: typeof pdfDownload = null;
	try {
		return await Promise.race([
			loadingTask.promise,
			...(instead ? [instead.then((other) => {
				void loadingTask.destroy().catch(() => {});
				return other;
			})] : []),
			new Promise((_, reject) => {
				const startTimeLimit = () => {
					if (timeoutId !== null) window.clearTimeout(timeoutId);
					timeoutId = window.setTimeout(() => reject(new Error("Timed out loading the PDF.")), timeoutMs);
				};
				startTimeLimit();
				if (!options.url) return;
				// Counted from the last bytes, not from the start: from a server
				// that sends a file only whole, 8 MB at 300 KB a second take 27 s
				// and could never be opened, however often the reader tried.
				const current = { loaded: 0, total: 0, startedAt: Date.now(), lastBytesAt: 0 };
				pdfDownload = download = current;
				let counted = 0;
				loadingTask.onProgress = (progress: any) => {
					const loaded = Number(progress?.loaded) || 0;
					if (loaded <= current.loaded) return;
					Object.assign(current, { loaded, total: Number(progress?.total) || 0, lastBytesAt: Date.now() });
					const status = `Loading PDF... ${describePdfDownload(current)}`;
					if (statusElement.textContent !== status) setStatus(status);
					if (loaded - counted < PDF_LOAD_PROGRESS_BYTES || loaded > PDF_LOAD_PATIENCE_MAX_BYTES) return;
					counted = loaded;
					startTimeLimit();
				};
			}),
		]);
	} catch (error) {
		try {
			await loadingTask.destroy();
		} catch {}
		throw error;
	} finally {
		if (timeoutId !== null) window.clearTimeout(timeoutId);
		loadingTask.onProgress = null;
		if (pdfDownload === download) pdfDownload = null;
	}
}

// The file as its own tab got it, if the browser kept it: read without a
// request leaving the browser. Null when there is no such copy.
async function openSavedPdfCopy(baseOptions: Record<string, any>) {
	const saved: any = await chrome.runtime.sendMessage({ type: "pdf-viewer:load-authorized-source", url: baseOptions.url, savedCopyOnly: true });
	if (!saved?.ok || !saved.dataBase64) return null;
	const { url: _url, ...optionsWithoutUrl } = baseOptions;
	return await getPdfDocumentWithTimeout({ ...optionsWithoutUrl, data: decodeBase64PdfBytes(String(saved.dataBase64)) }, PDF_LOAD_TIMEOUT_MS);
}

// The browser says at once that it has no copy. When the tab is still loading
// the PDF itself, it waits 20 s for that load first, and only then says no.
async function savedPdfCopyOnceLoaded(baseOptions: Record<string, any>, tabIsLoading: () => boolean) {
	const until = Date.now() + PDF_TAB_LOAD_WAIT_MS;
	while (true) {
		const askedAt = Date.now();
		const copy = await openSavedPdfCopy(baseOptions).catch(() => null);
		if (copy || Date.now() - askedAt < 10000 || Date.now() > until || !tabIsLoading()) return copy;
	}
}

async function downloadPdfOrOpenSavedCopy(baseOptions: Record<string, any>) {
	if (!isHttpsUrl(baseOptions.url)) return await getPdfDocumentWithTimeout(baseOptions, PDF_LOAD_TIMEOUT_MS);
	let over = false;
	let copying: Promise<any> | null = null;
	let savedCopyTimer: number | null = null;
	const instead = new Promise((resolve) => {
		savedCopyTimer = window.setTimeout(async () => {
			copying = savedPdfCopyOnceLoaded(baseOptions, () => {
				// The tab's load and this one share a slow line. Unless this one
				// is nearly here (or can't say), it leaves the line to the tab.
				const { progress = "", restMs = null } = pdfDownloadStatus() || {};
				if (!progress || (restMs !== null && restMs > PDF_NEARLY_HERE_MS)) resolve(null);
				return !over;
			});
			const copy = await copying;
			if (copy && over) void copy.destroy();
			else if (copy) resolve(copy);
		}, SAVED_PDF_COPY_AFTER_MS);
	});
	const keepPermission = window.setInterval(() => {
		void Promise.resolve(chrome.runtime.sendMessage({ type: "pdf-viewer:authorize-credentialed-source", url: baseOptions.url, stillDownloading: true })).catch(() => {});
	}, KEEP_PDF_PERMISSION_EVERY_MS);
	try {
		const opened = await getPdfDocumentWithTimeout(baseOptions, PDF_LOAD_TIMEOUT_MS, instead);
		if (opened) return opened;
		setStatus("Loading PDF...");
		document.body?.setAttribute(PDF_FETCHING_FROM_SITE_ATTRIBUTE, "true");
		const copy = await copying;
		if (!copy) throw new Error("Timed out loading the PDF.");
		return copy;
	} finally {
		over = true;
		document.body?.removeAttribute(PDF_FETCHING_FROM_SITE_ATTRIBUTE);
		if (savedCopyTimer !== null) window.clearTimeout(savedCopyTimer);
		window.clearInterval(keepPermission);
	}
}

async function loadLocalFilePdfBytes(value: string): Promise<ArrayBuffer> {
	// XHR is the reliable transport for file:// from an extension page once the
	// user grants "Allow access to file URLs"; successful file reads report status 0.
	return await new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open("GET", value, true);
		xhr.responseType = "arraybuffer";
		xhr.onload = () => {
			if (xhr.response && (xhr.status === 200 || xhr.status === 0)) resolve(xhr.response as ArrayBuffer);
			else reject(new Error(`Could not read the local PDF (status ${xhr.status}).`));
		};
		xhr.onerror = () => reject(new Error("Could not read the local PDF file."));
		xhr.send();
	});
}

function decodeBase64PdfBytes(value: string) {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

// Firefox extensions can't read file:// URLs, and Chrome reads them only after
// the reader allows file access. Otherwise a local PDF's bytes come from a file
// the reader chooses (or drops) in the viewer.
const IS_FIREFOX = typeof (globalThis as any).browser?.runtime?.getBrowserInfo === "function";

async function canReadLocalFiles() {
	if (IS_FIREFOX) return false;
	try {
		return await new Promise<boolean>((resolve) => chrome.extension.isAllowedFileSchemeAccess((allowed: boolean) => resolve(Boolean(allowed))));
	} catch {
		return false;
	}
}

function localPdfFileName(value: string) {
	try {
		return decodeURIComponent(new URL(value).pathname.split("/").pop() || "") || "the PDF";
	} catch {
		return "the PDF";
	}
}

function promptForLocalPdfFile(value: string): Promise<ArrayBuffer> {
	const expectedName = localPdfFileName(value);
	return new Promise((resolve) => {
		viewer.replaceChildren();
		const panel = document.createElement("section");
		panel.className = "onhand-pdf-error onhand-pdf-file-prompt";
		const message = document.createElement("p");
		message.textContent = IS_FIREFOX
			? `Firefox doesn't let extensions open files on your computer directly. Choose ${expectedName}, or drop it here, to open it in Onhand.`
			: `Onhand doesn't have access to files on your computer, so choose ${expectedName}, or drop it here, to open it in Onhand. To skip this step next time, use "Allow access to local files" in Onhand's options.`;
		const input = document.createElement("input");
		input.type = "file";
		input.accept = "application/pdf,.pdf";
		input.hidden = true;
		const button = document.createElement("button");
		button.type = "button";
		button.className = "onhand-pdf-file-choose";
		button.textContent = `Choose ${expectedName}`;
		button.addEventListener("click", () => input.click());
		const accept = async (file: File | null | undefined) => {
			if (!file) return;
			setStatus(`Opening ${file.name}...`);
			resolve(await file.arrayBuffer());
		};
		input.addEventListener("change", () => void accept(input.files?.[0]));
		panel.addEventListener("dragover", (event) => event.preventDefault());
		panel.addEventListener("drop", (event) => {
			event.preventDefault();
			void accept(event.dataTransfer?.files?.[0]);
		});
		panel.append(message, button, input);
		viewer.append(panel);
		setStatus("Choose the PDF");
	});
}

async function loadPdfDocumentFromUrl(value: string) {
	const baseOptions = {
		url: value,
		cMapUrl: extensionUrl("vendor/cmaps/"),
		cMapPacked: true,
		standardFontDataUrl: extensionUrl("vendor/standard_fonts/"),
	};
	if (value.startsWith("file:") && !(await canReadLocalFiles())) {
		// The reader picks the file, so no background grant is needed.
		const data = await promptForLocalPdfFile(value);
		const { url: _url, ...optionsWithoutUrl } = baseOptions;
		return await getPdfDocumentWithTimeout({ ...optionsWithoutUrl, data }, PDF_LOAD_TIMEOUT_MS);
	}
	if (value.startsWith("file:")) {
		// pdf-viewer.html is web-accessible, so any site can open it with a
		// url=file:/// parameter. Only read local bytes when this launch was
		// granted by the background (handoff or session restore) — otherwise a
		// hostile page could render an arbitrary local file under Onhand's
		// file permission.
		let authorized = false;
		try {
			const auth = await chrome.runtime.sendMessage({ type: "pdf-viewer:authorize-file-source", url: value });
			authorized = Boolean((auth as any)?.ok);
		} catch {}
		if (!authorized) {
			throw new Error(
				"For security, Onhand only opens local PDFs it handed off itself. Open the file in a browser tab and ask Onhand from there, or reopen it from your Onhand session.",
			);
		}
		try {
			const data = await loadLocalFilePdfBytes(value);
			const { url: _url, ...optionsWithoutUrl } = baseOptions;
			return await getPdfDocumentWithTimeout({ ...optionsWithoutUrl, data }, PDF_LOAD_TIMEOUT_MS);
		} catch (error: any) {
			throw new Error(
				`Could not open this local PDF. If Onhand does not have file access, open chrome://extensions, find Onhand, enable "Allow access to file URLs", then retry. (${error?.message || String(error)})`,
			);
		}
	}
	try {
		return await downloadPdfOrOpenSavedCopy(baseOptions);
	} catch (initialError) {
		if (!isHttpsUrl(value)) throw initialError;
		let authorized = false;
		try {
			const auth = await chrome.runtime.sendMessage({ type: "pdf-viewer:authorize-credentialed-source", url: value });
			authorized = Boolean((auth as any)?.ok);
		} catch {}
		if (!authorized) throw initialError;
		setStatus("Retrying with browser credentials...");
		try {
			return await getPdfDocumentWithTimeout(
				{ ...baseOptions, withCredentials: true },
				CREDENTIALED_PDF_LOAD_RETRY_TIMEOUT_MS,
			);
		} catch (credentialError: any) {
			setStatus("Retrying through the authenticated browser tab...");
			let browserLoad: any = null;
			// Some sites build the file afresh for every request and let the
			// browser keep no copy (a Gradescope graded copy: 11 s before the
			// first byte). Whoever is waiting for this viewer is told the file is
			// still on its way, and the reader sees why nothing has appeared.
			document.body?.setAttribute(PDF_FETCHING_FROM_SITE_ATTRIBUTE, "true");
			const slowNotice = setTimeout(() => setStatus("The site is still preparing this PDF..."), PDF_SLOW_SITE_NOTICE_MS);
			try {
				browserLoad = await chrome.runtime.sendMessage({ type: "pdf-viewer:load-authorized-source", url: value });
			} catch {
			} finally {
				clearTimeout(slowNotice);
				document.body?.removeAttribute(PDF_FETCHING_FROM_SITE_ATTRIBUTE);
			}
			if (!browserLoad?.ok || !browserLoad?.dataBase64) {
				throw new Error(
					browserLoad?.error || credentialError?.message || initialError?.message || "Could not load the protected PDF.",
				);
			}
			const data = decodeBase64PdfBytes(String(browserLoad.dataBase64));
			const { url: _url, ...optionsWithoutUrl } = baseOptions;
			return await getPdfDocumentWithTimeout({ ...optionsWithoutUrl, data }, PDF_LOAD_TIMEOUT_MS);
		}
	}
}

function normalizeViewerPageNumber(value: any, maxPage = Number.MAX_SAFE_INTEGER) {
	const match = String(value ?? "").match(/\d+/);
	if (!match) return null;
	const parsed = Number.parseInt(match[0], 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return null;
	const upperBound = Number.isFinite(maxPage) && maxPage > 0 ? Math.floor(maxPage) : Number.MAX_SAFE_INTEGER;
	return Math.max(1, Math.min(upperBound, parsed));
}

function normalizeViewerScrollRatio(value: any) {
	const parsed = Number.parseFloat(String(value ?? ""));
	if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) return null;
	return Math.max(0, Math.min(1, parsed));
}

function parseInitialPageNumber(maxPage = Number.MAX_SAFE_INTEGER) {
	const params = new URLSearchParams(location.search);
	for (const key of ["page", "pageNumber", "initialPage", "p"]) {
		const pageNumber = normalizeViewerPageNumber(params.get(key), maxPage);
		if (pageNumber) return pageNumber;
	}
	const hash = String(location.hash || "").replace(/^#/, "");
	if (!hash) return null;
	const hashParams = new URLSearchParams(hash.includes("=") ? hash : `page=${hash}`);
	for (const key of ["page", "pageNumber", "initialPage", "p"]) {
		const pageNumber = normalizeViewerPageNumber(hashParams.get(key), maxPage);
		if (pageNumber) return pageNumber;
	}
	return normalizeViewerPageNumber(hash.match(/\bpage[=/:-](\d+)\b/i)?.[1], maxPage);
}

function parseInitialScrollRatio() {
	const params = new URLSearchParams(location.search);
	for (const key of ["scrollRatio", "initialScrollRatio"]) {
		const scrollRatio = normalizeViewerScrollRatio(params.get(key));
		if (scrollRatio) return scrollRatio;
	}
	const hash = String(location.hash || "").replace(/^#/, "");
	if (!hash) return null;
	const hashParams = new URLSearchParams(hash.includes("=") ? hash : `scrollRatio=${hash}`);
	for (const key of ["scrollRatio", "initialScrollRatio"]) {
		const scrollRatio = normalizeViewerScrollRatio(hashParams.get(key));
		if (scrollRatio) return scrollRatio;
	}
	return normalizeViewerScrollRatio(hash.match(/\bscrollRatio[=/:-]([.\d]+)\b/i)?.[1]);
}

function pageNumberFromScrollRatio(scrollRatio: number | null, maxPage: number) {
	if (!scrollRatio || !Number.isFinite(maxPage) || maxPage <= 1) return null;
	return normalizeViewerPageNumber(Math.round(scrollRatio * (maxPage - 1)) + 1, maxPage);
}

function updateViewerPageUrl(pageNumber: number) {
	const normalized = normalizeViewerPageNumber(pageNumber, Number(pdfDocument?.numPages || 0) || Number.MAX_SAFE_INTEGER);
	if (!normalized) return;
	try {
		const nextUrl = new URL(location.href);
		if (normalized <= 1) {
			nextUrl.searchParams.delete("page");
		} else {
			nextUrl.searchParams.set("page", String(normalized));
		}
		const nextPath = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
		const currentPath = `${location.pathname}${location.search}${location.hash}`;
		if (nextPath !== currentPath) history.replaceState(null, "", nextPath);
	} catch {}
}

function setCurrentPageNumber(pageNumber: any, options: { updateUrl?: boolean } = {}) {
	const normalized = normalizeViewerPageNumber(pageNumber, Number(pdfDocument?.numPages || 0) || Number.MAX_SAFE_INTEGER);
	if (!normalized) return;
	pageInput.value = String(normalized);
	if (options.updateUrl !== false) updateViewerPageUrl(normalized);
}

function sourceTitle(url: string) {
	try {
		const parsed = new URL(url);
		return decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || parsed.hostname);
	} catch {
		return "PDF";
	}
}

// An address that names no file ("…/files/123/download") titled the tab
// "download". The file host's own name for the file, or failing that the
// PDF's title, says what the reader has open. "" keeps the address's name.
function documentNameForTitle(urlTitle: string, metadata: any) {
	if (/\.pdf$/i.test(urlTitle)) return "";
	for (const value of [metadata?.contentDispositionFilename, metadata?.info?.Title]) {
		const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
		if (name && name.length <= 200 && name !== urlTitle) return name;
	}
	return "";
}

function updatePageFromScroll() {
	const bestPage = findViewportPage();
	if (!bestPage) return;
	setCurrentPageNumber(bestPage.getAttribute("data-page-number") || "1");
}

function scrollToPage(pageNumber: number) {
	const target = document.querySelector<HTMLElement>(`.page[data-page-number="${pageNumber}"]`);
	if (!target) return;
	target.scrollIntoView({ behavior: "auto", block: "start", inline: "nearest" });
	setCurrentPageNumber(pageNumber);
	// Jump targets render immediately instead of waiting for the
	// background fill to reach them.
	void ensurePageRendered(pageNumber);
}

async function renderPageContent(pageElement: HTMLElement, pageNumber: number, sequence: number) {
	const page = await pdfDocument.getPage(pageNumber);
	if (sequence !== renderSequence) return;
	const renderScale = committedScale;
	const viewport = page.getViewport({ scale: renderScale });
	pageElement.style.width = `${viewport.width}px`;
	pageElement.style.height = `${viewport.height}px`;

	const canvasWrapper = document.createElement("div");
	canvasWrapper.className = "canvasWrapper";
	const canvas = document.createElement("canvas");
	const context = canvas.getContext("2d", { alpha: false });
	if (!context) throw new Error("Could not create canvas context for PDF page.");
	const outputScale = canvasOutputScale(viewport);
	canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
	canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
	canvas.style.width = `${viewport.width}px`;
	canvas.style.height = `${viewport.height}px`;
	canvasWrapper.append(canvas);

	let textLayer = pageElement.querySelector<HTMLElement>(".textLayer");
	const needsTextLayer = textLayer?.getAttribute("data-onhand-pdf-text-ready") !== "true";
	if (needsTextLayer) {
		textLayer?.remove();
		textLayer = createTextLayer(renderScale);
		// TextLayer needs a live container while it builds. The old canvas can
		// stay visible, so a crisp zoom pass never blanks an already-rendered page.
		pageElement.append(textLayer);
	}

	await page.render({
		canvasContext: context,
		viewport,
		transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
		// Display-intent rendering schedules every paint chunk on
		// requestAnimationFrame, which never fires while this document is
		// hidden (background tab or occluded window) — the render promise
		// stalls forever, the viewer never reports ready, and background
		// viewer opens die on the page-command budget ("Timed out waiting for
		// page command"). Print intent paints through microtasks instead;
		// rasters are equivalent for reading, and visible tabs keep the
		// cooperative display scheduling.
		intent: document.visibilityState === "hidden" ? "print" : "display",
	}).promise;
	if (sequence !== renderSequence) return;
	const oldCanvasWrapper = pageElement.querySelector<HTMLElement>(".canvasWrapper");
	if (oldCanvasWrapper) oldCanvasWrapper.replaceWith(canvasWrapper);
	else pageElement.prepend(canvasWrapper);
	pageElement.setAttribute("data-onhand-pdf-raster-scale", String(renderScale));
	pageElement.setAttribute("data-onhand-pdf-output-scale", String(outputScale));

	if (needsTextLayer) {
		const textContentSource =
			typeof page.streamTextContent === "function"
				? page.streamTextContent({ includeMarkedContent: true })
				: await page.getTextContent({ includeMarkedContent: true });
		const layer = new TextLayer({
			textContentSource,
			container: textLayer,
			viewport,
		});
		await layer.render();
		if (sequence !== renderSequence) return;
		textLayer.setAttribute("data-onhand-pdf-text-ready", "true");
		textLayer.querySelectorAll("span").forEach((span, index) => {
			span.setAttribute("data-onhand-pdf-text-span", String(index));
		});
	}
}

// --- Progressive rendering ---
//
// Page shells for the whole document are created upfront (instant
// scrollbar and jump targets), the pages around the reading position
// render first, the viewer reports ready as soon as those land, and a
// background loop that follows the user's scroll position fills in the
// pages around it, up to the page-image budget. Pages render on demand
// when a jump, highlight, or capture targets them, with a PDF.js
// text-content fallback for searching pages that have no text layer.
const pageRenderPromises = new Map<number, Promise<void>>();
const pageTextContentCache = new Map<number, string>();
const pageTextReads = new Map<number, Promise<string>>();
const pageRenderedAt = new Map<number, number>();
// The search forms of a page's PDF.js text. Building them for every page on
// every search was most of what a missed quote cost in a long PDF.
const pageSearchFormsCache = new Map<number, { source: string; lower: string; compact: string; letters: string }>();

function isPendingPage(pageElement: Element | null) {
	return pageElement?.getAttribute("data-onhand-pdf-pending") === "true";
}

function pageNeedsSharperRender(pageElement: Element | null) {
	if (!pageElement?.querySelector("canvas")) return true;
	const rasterScale = Number(pageElement.getAttribute("data-onhand-pdf-raster-scale") || 0) || 0;
	return rasterScale + 0.01 < currentScale;
}

function compactPendingSearchText(value: string) {
	return String(value || "").toLowerCase().replace(/[\s ]+/g, "");
}

async function getPageTextContent(pageNumber: number) {
	const cached = pageTextContentCache.get(pageNumber);
	if (cached !== undefined) return cached;
	const reading = pageTextReads.get(pageNumber);
	if (reading) return await reading;
	const read = (async () => {
		const page = await pdfDocument.getPage(pageNumber);
		const content = await page.getTextContent();
		// Let extraction failures reach callers so unreadable pages do not look
		// like blank pages. A failed read is not kept, so it can be tried again.
		const text = textFromPdfTextItems(content.items);
		pageTextContentCache.set(pageNumber, text);
		return text;
	})();
	pageTextReads.set(pageNumber, read);
	try {
		return await read;
	} finally {
		if (pageTextReads.get(pageNumber) === read) pageTextReads.delete(pageNumber);
	}
}

// Reads the text of the pages that have none read yet, several at a time.
// Asked for one after another, each page costs a turn of a main thread that
// is busy drawing: the first search of an 883-page book waited seconds on that.
async function loadPageTexts(pageNumbers: number[]) {
	const queue = pageNumbers.filter((pageNumber) => !pageTextContentCache.has(pageNumber));
	const readers = Array.from({ length: Math.min(PAGE_TEXT_READS_AT_ONCE, queue.length) }, async () => {
		while (queue.length) {
			const pageNumber = queue.shift() as number;
			try {
				await getPageTextContent(pageNumber);
			} catch {
				// The caller reads the page again and reports the failure.
			}
		}
	});
	await Promise.all(readers);
}

// Glue items the way the rendered text layer does: fragments run together
// within a line, and hasEOL marks the line breaks.
function textFromPdfTextItems(items: any[]) {
	return normalizeText(
		(Array.isArray(items) ? items : [])
			.map((item: any) => `${typeof item?.str === "string" ? item.str : ""}${item?.hasEOL ? "\n" : ""}`)
			.join(""),
	);
}

async function createPageShells(sequence: number) {
	const firstPage = await pdfDocument.getPage(1);
	if (sequence !== renderSequence) return;
	const baseViewport = firstPage.getViewport({ scale: committedScale });
	for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
		const pageElement = document.createElement("section");
		pageElement.className = "page";
		pageElement.setAttribute("data-page-number", String(pageNumber));
		pageElement.setAttribute("data-onhand-pdf-page", "true");
		pageElement.setAttribute("data-onhand-pdf-pending", "true");
		pageElement.setAttribute("data-onhand-pdf-raster-scale", "0");
		pageElement.style.width = `${baseViewport.width}px`;
		pageElement.style.height = `${baseViewport.height}px`;
		viewer.append(pageElement);
	}
}

function ensurePageRendered(pageNumber: number, sequence = renderSequence, options: { sharpen?: boolean } = {}): Promise<void> {
	const pageElement = getPdfPageByNumber(pageNumber);
	const needsInitialRender = Boolean(pageElement && (isPendingPage(pageElement) || !pageElement.querySelector("canvas") || !pageElement.querySelector('[data-onhand-pdf-text-ready="true"]')));
	const needsSharperRender = Boolean(pageElement && options.sharpen && pageNeedsSharperRender(pageElement));
	if (!pageElement || (!needsInitialRender && !needsSharperRender)) return Promise.resolve();
	const existing = pageRenderPromises.get(pageNumber);
	if (existing) return existing;
	let promise: Promise<void>;
	promise = (async () => {
		await renderPageContent(pageElement, pageNumber, sequence);
		if (sequence === renderSequence && pageElement.querySelector("canvas") && pageElement.querySelector('[data-onhand-pdf-text-ready="true"]')) {
			pageElement.removeAttribute("data-onhand-pdf-pending");
			pageRenderedAt.set(pageNumber, Date.now());
		}
	})().finally(() => {
		if (pageRenderPromises.get(pageNumber) === promise) pageRenderPromises.delete(pageNumber);
	});
	pageRenderPromises.set(pageNumber, promise);
	return promise;
}

function currentReadingPageNumber() {
	return Number(pageInput.value || 1) || getPageNumber(findViewportPage()) || 1;
}

function renderedPageImages() {
	const currentNumber = currentReadingPageNumber();
	const images: Array<{ pageElement: HTMLElement; pageNumber: number; bytes: number; distance: number }> = [];
	for (const pageElement of getPdfPages()) {
		if (isPendingPage(pageElement)) continue;
		const pageNumber = getPageNumber(pageElement) || 0;
		const canvas = pageElement.querySelector("canvas");
		images.push({ pageElement, pageNumber, bytes: canvas ? canvas.width * canvas.height * 4 : 0, distance: Math.abs(pageNumber - currentNumber) });
	}
	return images;
}

function pageImagesExceedBudget(pageCount: number, bytes: number) {
	return pageCount > PAGE_IMAGE_MAX_PAGES || bytes > PAGE_IMAGE_BUDGET_BYTES;
}

// A page keeps its image while it is on screen or beside the reading position,
// while it holds a mark or a note, while it renders, and for a moment after
// it rendered.
function canReleasePageImage(image: { pageElement: HTMLElement; pageNumber: number; distance: number }) {
	const { pageElement, pageNumber, distance } = image;
	if (!pageNumber || distance <= 2) return false;
	if (pageRenderPromises.has(pageNumber)) return false;
	if (Date.now() - (pageRenderedAt.get(pageNumber) || 0) < PAGE_IMAGE_RELEASE_GRACE_MS) return false;
	if (pageElement.querySelector("[data-onhand-annotation-id], [data-onhand-note-for]")) return false;
	return !visibleEnough(pageElement.getBoundingClientRect());
}

// The page gives up its image and counts as unrendered again: every reader of
// an unrendered page (search, read, highlight, jump, capture) already handles
// that state. Its text stays, so the browser's find-in-page and a selection
// still reach it, and the next render only has to draw.
function releasePageImage(pageElement: HTMLElement, pageNumber: number) {
	for (const canvas of Array.from(pageElement.querySelectorAll("canvas"))) {
		canvas.width = 0;
		canvas.height = 0;
	}
	pageElement.querySelector(".canvasWrapper")?.remove();
	pageElement.setAttribute("data-onhand-pdf-pending", "true");
	pageElement.setAttribute("data-onhand-pdf-raster-scale", "0");
	pageRenderedAt.delete(pageNumber);
	// PDF.js keeps a rendered page's fonts and images until it is told to drop them.
	void Promise.resolve(pdfDocument?.getPage(pageNumber))
		.then((page: any) => page?.cleanup?.())
		.catch(() => {});
}

// Releases the images farthest from the reading position until the rendered
// pages fit the budget again.
function trimPageImages() {
	const images = renderedPageImages();
	let pageCount = images.length;
	let bytes = images.reduce((total, image) => total + image.bytes, 0);
	if (!pageImagesExceedBudget(pageCount, bytes)) return 0;
	let released = 0;
	for (const image of images.sort((left, right) => right.distance - left.distance)) {
		if (pageCount <= PAGE_IMAGE_MIN_PAGES || !pageImagesExceedBudget(pageCount, bytes)) break;
		if (!canReleasePageImage(image)) continue;
		releasePageImage(image.pageElement, image.pageNumber);
		pageCount -= 1;
		bytes -= image.bytes;
		released += 1;
	}
	return released;
}

// The background fill renders a page when its image fits the budget, or when
// a page farther from the reading position can give its place up.
function backgroundFillHasRoomFor(pageNumber: number) {
	const images = renderedPageImages();
	const bytes = images.reduce((total, image) => total + image.bytes, 0);
	const typicalBytes = images.length ? bytes / images.length : 0;
	if (!pageImagesExceedBudget(images.length + 1, bytes + typicalBytes)) return true;
	const distance = Math.abs(pageNumber - currentReadingPageNumber());
	return images.some((image) => image.distance > distance && canReleasePageImage(image));
}

function backgroundFillRunning(sequence = renderSequence) {
	return backgroundFillSequence === sequence;
}

function nextPendingPageNumber() {
	const currentNumber = currentReadingPageNumber();
	let best: number | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const pageElement of getPdfPages()) {
		if (!isPendingPage(pageElement)) continue;
		const pageNumber = getPageNumber(pageElement);
		if (!pageNumber) continue;
		const distance = Math.abs(pageNumber - currentNumber);
		if (distance < bestDistance) {
			best = pageNumber;
			bestDistance = distance;
		}
	}
	return best;
}

function countPendingPages() {
	return getPdfPages().filter((pageElement) => isPendingPage(pageElement)).length;
}

// Renders the pending pages nearest the reading position, nearest first, while
// their images fit the budget; once it is full, a nearer page takes the place
// of the farthest one. Runs after the document opens and again when the
// reader has scrolled, so the rendered pages stay around where they read.
async function renderRemainingPages(sequence: number, options: { quiet?: boolean } = {}) {
	if (backgroundFillRunning(sequence)) return;
	backgroundFillSequence = sequence;
	try {
		while (sequence === renderSequence) {
			await waitForToolkitIdle();
			if (sequence !== renderSequence) return;
			trimPageImages();
			const pageNumber = nextPendingPageNumber();
			if (!pageNumber || !backgroundFillHasRoomFor(pageNumber)) break;
			await ensurePageRendered(pageNumber, sequence);
			if (sequence !== renderSequence) return;
			if (options.quiet) continue;
			const total = Number(pdfDocument?.numPages || 0);
			const pendingCount = countPendingPages();
			if (pendingCount > 0) setStatus(`Rendered ${total - pendingCount}/${total}`);
		}
	} finally {
		if (backgroundFillSequence === sequence) backgroundFillSequence = null;
	}
	if (sequence !== renderSequence) return;
	document.body.setAttribute("data-onhand-pdf-rendered", "true");
	// A fill that follows the reader's scrolling draws without a word. A zoom
	// that settled while it ran left its page count in the status, though, and
	// that count is this fill's to clear.
	if (!options.quiet || /^Rendered \d/.test(statusElement.textContent || "")) setStatus("Ready");
	// If the reader zoomed while the background queue was still filling,
	// sharpen the visible page only after that queue drains. Large scanned
	// pages can otherwise make PDF.js serialize the foreground repaint behind
	// a slow offscreen image decode.
	scheduleViewportRender();
	// Pages left without an image still get their text.
	if (countPendingPages()) void fillPendingPageText(sequence);
}

function scheduleBackgroundFill() {
	if (!pdfDocument) return;
	if (backgroundFillTimer !== null) window.clearTimeout(backgroundFillTimer);
	const sequence = renderSequence;
	backgroundFillTimer = window.setTimeout(() => {
		backgroundFillTimer = null;
		if (sequence !== renderSequence || hasTransientZoom()) return;
		void renderRemainingPages(sequence, { quiet: true });
	}, BACKGROUND_FILL_DELAY_MS);
}

// Resolves once no tool command is running and none has just ended (at most a
// few seconds' wait). Highlights arrive in bursts; resuming the moment one
// ends put a page draw in the way of the next.
async function waitForToolkitIdle() {
	const busy = () => activeToolkitCommands > 0 || Date.now() - lastToolkitCommandAt < TOOLKIT_QUIET_MS;
	for (let waited = 0; busy() && waited < 100; waited += 1) {
		await new Promise((resolve) => window.setTimeout(resolve, 40));
	}
}

// Gives a page its text layer without its image. The text is what the
// browser's find-in-page searches and what the reader selects; a later render
// of the page reuses it and only draws. The same read fills the text that
// Onhand's own search and highlights use for unrendered pages.
async function renderPageTextOnly(pageElement: HTMLElement, pageNumber: number, sequence: number) {
	const hasText = () => Boolean(pageElement.querySelector(".textLayer")) || pageRenderPromises.has(pageNumber);
	if (hasText()) return;
	const page = await pdfDocument.getPage(pageNumber);
	const content = await page.getTextContent({ includeMarkedContent: true });
	if (sequence !== renderSequence) return;
	if (!pageTextContentCache.has(pageNumber)) pageTextContentCache.set(pageNumber, textFromPdfTextItems(content.items));
	// A full render that began meanwhile builds the page's text itself.
	if (hasText()) return;
	const textLayer = createTextLayer(committedScale);
	pageElement.append(textLayer);
	await new TextLayer({ textContentSource: content, container: textLayer, viewport: page.getViewport({ scale: committedScale }) }).render();
	if (sequence !== renderSequence || !textLayer.isConnected) return;
	textLayer.setAttribute("data-onhand-pdf-text-ready", "true");
	textLayer.querySelectorAll("span").forEach((span, index) => {
		span.setAttribute("data-onhand-pdf-text-span", String(index));
	});
}

// A long PDF keeps only the pages around the reading position drawn. This
// pass gives every other page its text, first page to last, so find-in-page
// covers the whole document and the first search does not wait on every page.
async function fillPendingPageText(sequence: number) {
	if (textFillSequence === sequence) return;
	textFillSequence = sequence;
	try {
		for (const pageElement of getPdfPages()) {
			if (sequence !== renderSequence) return;
			const pageNumber = getPageNumber(pageElement);
			if (!pageNumber || !isPendingPage(pageElement)) continue;
			await waitForToolkitIdle();
			try {
				await renderPageTextOnly(pageElement, pageNumber, sequence);
			} catch {
				// A search reports the pages it could not read; nothing to do here.
			}
		}
	} finally {
		if (textFillSequence === sequence) textFillSequence = null;
	}
}

// The forms of a pending page's text that findPendingPageWithText compares.
function pageSearchForms(pageNumber: number, source: string) {
	const cached = pageSearchFormsCache.get(pageNumber);
	if (cached && cached.source === source) return cached;
	const lower = source.toLowerCase();
	const forms = { source, lower, compact: compactPendingSearchText(lower), letters: compactSearchText(lower) };
	pageSearchFormsCache.set(pageNumber, forms);
	return forms;
}

async function findPendingPageWithText(query: string, failedPageNumbers: number[] = []) {
	const normalizedQuery = normalizeText(query).toLowerCase();
	const compactQuery = compactPendingSearchText(query);
	// Letters and digits only, as the rendered text layer is searched, so a
	// quote with other punctuation finds its page here too.
	const lettersQuery = compactSearchText(query);
	if (!normalizedQuery) return null;
	const pendingPages = getPdfPages().filter((pageElement) => isPendingPage(pageElement));
	await loadPageTexts(pendingPages.map((pageElement) => getPageNumber(pageElement) || 0).filter(Boolean));
	for (const pageElement of pendingPages) {
		const pageNumber = getPageNumber(pageElement);
		if (!pageNumber) continue;
		let forms: ReturnType<typeof pageSearchForms>;
		try {
			forms = pageSearchForms(pageNumber, await getPageTextContent(pageNumber));
		} catch {
			failedPageNumbers.push(pageNumber);
			continue;
		}
		if (forms.lower.includes(normalizedQuery) || forms.compact.includes(compactQuery)) return pageNumber;
		if (lettersQuery.length >= 8 && forms.letters.includes(lettersQuery)) return pageNumber;
	}
	return null;
}

async function renderDocument(options: { preserveView?: boolean } = {}) {
	if (!pdfDocument) return;
	commitTransientZoom();
	const snapshot = options.preserveView ? capturePdfViewSnapshot() : null;
	const sequence = ++renderSequence;
	document.body.removeAttribute("data-onhand-pdf-rendered");
	viewer.replaceChildren();
	pageRenderPromises.clear();
	pageRenderedAt.clear();
	pageCountElement.textContent = `/ ${pdfDocument.numPages}`;
	pageInput.max = String(pdfDocument.numPages);
	setStatus(`Preparing ${pdfDocument.numPages} pages...`);
	await createPageShells(sequence);
	if (sequence !== renderSequence) return;
	// A PDF with more pages than stay drawn is searched through its PDF.js
	// text. Reading it starts now, so the first search or highlight finds it read.
	if (Number(pdfDocument.numPages || 0) > PAGE_IMAGE_MAX_PAGES) {
		void loadPageTexts(Array.from({ length: Number(pdfDocument.numPages) }, (_, index) => index + 1));
	}
	// Render the pages nearest the reading position, then report ready so
	// highlights, notes, and citation jumps work while the rest fill in.
	for (let i = 0; i < 3; i += 1) {
		const pageNumber = nextPendingPageNumber();
		if (!pageNumber) break;
		await ensurePageRendered(pageNumber, sequence);
		if (sequence !== renderSequence) return;
	}
	document.body.setAttribute("data-onhand-pdf-rendered", "true");
	const pendingCount = countPendingPages();
	setStatus(pendingCount ? `Rendered ${pdfDocument.numPages - pendingCount}/${pdfDocument.numPages}` : "Ready");
	void renderRemainingPages(sequence);
	// And its other pages get their text layers without waiting for the image
	// fill, so find-in-page covers the whole document sooner.
	if (Number(pdfDocument.numPages || 0) > PAGE_IMAGE_MAX_PAGES) void fillPendingPageText(sequence);
	await restorePdfViewSnapshot(snapshot, sequence);
}

function pagesOrderedFromViewport() {
	const pages = getPdfPages();
	const current = findViewportPage();
	const currentNumber = getPageNumber(current) || Number(pageInput.value || 1) || 1;
	return [...pages].sort(
		(left, right) => Math.abs((getPageNumber(left) || 0) - currentNumber) - Math.abs((getPageNumber(right) || 0) - currentNumber),
	);
}

function pagesNearViewport(most = 2) {
	const ordered = pagesOrderedFromViewport();
	const toolbar = document.querySelector<HTMLElement>(".onhand-pdf-toolbar");
	const toolbarBottom = toolbar?.getBoundingClientRect().bottom || 0;
	const visible = ordered.filter((pageElement) => {
		const rect = pageElement.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0 && rect.bottom > toolbarBottom && rect.top < window.innerHeight;
	});
	return visible.length ? visible.slice(0, most) : ordered.slice(0, 2);
}

// Not while the reader selects text: a line could move off the point that was
// pressed, and Chrome then starts the selection again where the pointer is.
function layOutTextInView() {
	if (selectionDrag) return;
	for (const pageElement of pagesNearViewport(Infinity)) layOutPageText(pageElement);
}

async function renderSharpPagesNearViewport(sequence = renderSequence, expectedZoomRevision = zoomRevision) {
	const nearPages = pagesNearViewport();
	for (const pageElement of nearPages) {
		if (sequence !== renderSequence || expectedZoomRevision !== zoomRevision) return;
		const pageNumber = getPageNumber(pageElement);
		if (!pageNumber) continue;
		await ensurePageRendered(pageNumber, sequence, { sharpen: true });
		// A page that was already rendering when zoom began is allowed to
		// finish at its old scale. Upgrade it once more at the latest scale
		// instead of cancelling it and starting an overlapping PDF.js render.
		if (sequence !== renderSequence || expectedZoomRevision !== zoomRevision) return;
		if (pageNeedsSharperRender(pageElement)) {
			await ensurePageRendered(pageNumber, sequence, { sharpen: true });
		}
	}
}

function settleZoomRender(sequence: number, expectedZoomRevision: number) {
	if (zoomRenderTimer !== null) window.clearTimeout(zoomRenderTimer);
	zoomRenderTimer = window.setTimeout(async () => {
		zoomRenderTimer = null;
		if (sequence !== renderSequence || expectedZoomRevision !== zoomRevision) return;
		commitTransientZoom();
		refreshPdfAnnotationLayers();
		layOutTextInView();
		// While the background fill runs, sharpening waits for it to finish
		// (renderRemainingPages schedules it). A long PDF keeps pages unrendered
		// for good, so pending pages alone say nothing.
		if (backgroundFillRunning(sequence)) {
			setStatus(`Rendered ${Number(pdfDocument?.numPages || 0) - countPendingPages()}/${pdfDocument?.numPages || 0}`);
			return;
		}
		if (pagesNearViewport().some((page) => pageNeedsSharperRender(page))) {
			setStatus(`Sharpening visible pages at ${Math.round(currentScale * 100)}%...`);
		}
		await renderSharpPagesNearViewport(sequence, expectedZoomRevision);
		if (sequence !== renderSequence || expectedZoomRevision !== zoomRevision) return;
		setStatus(backgroundFillRunning(sequence) ? `Rendered ${Number(pdfDocument?.numPages || 0) - countPendingPages()}/${pdfDocument?.numPages || 0}` : "Ready");
		// A sharper image is a larger one: let the fill trim to the budget.
		scheduleBackgroundFill();
	}, ZOOM_RENDER_DELAY_MS);
}

function scheduleViewportRender() {
	if (!pdfDocument) return;
	if (viewportRenderTimer !== null) window.clearTimeout(viewportRenderTimer);
	const sequence = renderSequence;
	viewportRenderTimer = window.setTimeout(async () => {
		viewportRenderTimer = null;
		const expectedZoomRevision = zoomRevision;
		if (sequence !== renderSequence || hasTransientZoom()) return;
		layOutTextInView();
		await renderSharpPagesNearViewport(sequence, expectedZoomRevision);
	}, VIEWPORT_RENDER_DELAY_MS);
}

// Zoom without blanking or rebuilding the document. Gesture frames only apply
// one compositor transform; page geometry is committed once after interaction
// settles, and offscreen canvases keep their existing raster until needed.
function rescaleDocument(nextScale: number, anchor = captureZoomAnchor()) {
	if (!pdfDocument) return;
	const normalized = clampScale(nextScale);
	if (Math.abs(normalized - currentScale) < 0.001) return;
	const sequence = renderSequence;
	const expectedZoomRevision = ++zoomRevision;
	applyTransientZoom(normalized, transientZoomAnchor || anchor);
	updateZoomControls();
	setStatus(`Zoom ${Math.round(normalized * 100)}%`);
	settleZoomRender(sequence, expectedZoomRevision);
}

async function loadPdf() {
	sourceUrl = parseSourceUrl();
	if (!sourceUrl) {
		showError("Open this viewer with a valid http(s) PDF URL parameter.");
		return;
	}
	(globalThis as any).__ONHAND_PDF_VIEWER_SOURCE_URL = sourceUrl;
	document.body.setAttribute("data-onhand-pdf-url", sourceUrl);
	connectRuntimeBridge();
	const title = sourceTitle(sourceUrl);
	document.title = `${title} - Onhand PDF Viewer`;
	titleElement.textContent = title;
	GlobalWorkerOptions.workerSrc = extensionUrl("vendor/pdf.worker.mjs");
	setStatus("Loading PDF...");
	pdfDocument = await loadPdfDocumentFromUrl(sourceUrl);
	cachedPdfTextLayerInfo = null;
	// Not awaited: the section list must not hold up the first page.
	void loadPdfSections(pdfDocument);
	if (!/\.pdf$/i.test(title)) {
		// Not awaited: a better name must not hold up the first page.
		const loaded = pdfDocument;
		void Promise.resolve()
			.then(() => loaded.getMetadata())
			.then((metadata: any) => {
				const name = documentNameForTitle(title, metadata);
				if (!name || loaded !== pdfDocument) return;
				document.title = `${name} - Onhand PDF Viewer`;
				titleElement.textContent = name;
			})
			.catch(() => {});
	}
	const pageCount = Number(pdfDocument.numPages || 0);
	const explicitInitialPageNumber = parseInitialPageNumber(pageCount);
	const initialPageNumber = explicitInitialPageNumber || pageNumberFromScrollRatio(parseInitialScrollRatio(), pageCount) || 1;
	setCurrentPageNumber(initialPageNumber);
	currentScale = await computeFitScale(initialPageNumber);
	committedScale = currentScale;
	updateZoomControls();
	lastFitRenderWidth = viewer.clientWidth;
	await renderDocument();
	scrollToPage(initialPageNumber);
}

zoomInButton.addEventListener("click", () => {
	scaleMode = "custom";
	void rescaleDocument(currentScale + SCALE_STEP);
});

zoomOutButton.addEventListener("click", () => {
	scaleMode = "custom";
	void rescaleDocument(currentScale - SCALE_STEP);
});

async function fitPageToWindow() {
	if (!pdfDocument) return;
	commitTransientZoom();
	scaleMode = "fit";
	const nextScale = await computeFitScale(Number(pageInput.value || 1) || 1);
	lastFitRenderWidth = viewer.clientWidth;
	rescaleDocument(nextScale);
	updateZoomControls();
}

zoomValueButton.addEventListener("click", () => {
	void fitPageToWindow();
});

function queueGestureZoom(nextScale: number, clientX: number, clientY: number) {
	queuedGestureScale = clampScale(nextScale);
	queuedGestureClientX = clientX;
	queuedGestureClientY = clientY;
	if (gestureAnimationFrame !== null) return;
	gestureAnimationFrame = requestAnimationFrame(() => {
		gestureAnimationFrame = null;
		const anchor = transientZoomAnchor || captureZoomAnchor(queuedGestureClientX, queuedGestureClientY);
		rescaleDocument(queuedGestureScale, anchor);
	});
}

window.addEventListener(
	"wheel",
	(event) => {
		// Chromium represents a trackpad pinch as a ctrl+wheel gesture. Keep
		// ordinary two-finger scrolling untouched.
		if (!event.ctrlKey || !pdfDocument) return;
		event.preventDefault();
		scaleMode = "custom";
		const deltaPixels = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? window.innerHeight : 1);
		const factor = Math.exp(-Math.max(-60, Math.min(60, deltaPixels)) * 0.01);
		const baseScale = gestureAnimationFrame !== null ? queuedGestureScale : currentScale;
		queueGestureZoom(baseScale * factor, event.clientX, event.clientY);
	},
	{ passive: false },
);

// WebKit-style gesture events are also supported so the same interaction
// remains native-feeling in Chromium-derived and Safari-derived shells.
window.addEventListener(
	"gesturestart" as any,
	((event: any) => {
		if (!pdfDocument) return;
		event.preventDefault?.();
		scaleMode = "custom";
		nativeGestureStartScale = currentScale;
	}) as EventListener,
	{ passive: false } as AddEventListenerOptions,
);
window.addEventListener(
	"gesturechange" as any,
	((event: any) => {
		if (!pdfDocument) return;
		event.preventDefault?.();
		queueGestureZoom(nativeGestureStartScale * (Number(event.scale) || 1), Number(event.clientX) || visibleViewportWidth() / 2, Number(event.clientY) || window.innerHeight / 2);
	}) as EventListener,
	{ passive: false } as AddEventListenerOptions,
);

window.addEventListener(
	"keydown",
	(event) => {
		if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
		if (event.key === "+" || event.key === "=") {
			event.preventDefault();
			scaleMode = "custom";
			rescaleDocument(currentScale + SCALE_STEP);
		} else if (event.key === "-") {
			event.preventDefault();
			scaleMode = "custom";
			rescaleDocument(currentScale - SCALE_STEP);
		} else if (event.key === "0") {
			event.preventDefault();
			void fitPageToWindow();
		}
	},
	{ capture: true },
);

let pendingFitRender = false;

function hasUsableViewerViewport() {
	return !document.hidden && viewer.clientWidth > 1 && window.innerHeight > 1;
}

function scheduleResizeRender() {
	if (!pdfDocument || scaleMode !== "fit") return;
	// Background tabs and reclaimed iframes fire resize events with
	// zero-sized layouts; re-fitting from those re-rendered the whole
	// document twice per tab switch. Defer the check until visible.
	if (!hasUsableViewerViewport()) {
		pendingFitRender = true;
		return;
	}
	// Height-only changes (the chrome.debugger infobar appearing and
	// disappearing around tool calls, find bars, etc.) must not refit:
	// they shifted the height-bound fit scale a few percent and restarted
	// the whole document render around every agent command.
	if (viewer.clientWidth === lastFitRenderWidth) return;
	if (resizeRenderTimer !== null) window.clearTimeout(resizeRenderTimer);
	resizeRenderTimer = window.setTimeout(async () => {
		resizeRenderTimer = null;
		if (!pdfDocument || scaleMode !== "fit" || !hasUsableViewerViewport()) return;
		if (viewer.clientWidth === lastFitRenderWidth) return;
		const nextScale = await computeFitScale(Number(pageInput.value || 1) || 1);
		lastFitRenderWidth = viewer.clientWidth;
		if (Math.abs(nextScale - currentScale) < 0.01) return;
		rescaleDocument(nextScale);
	}, RESIZE_RENDER_DELAY_MS);
}

// --- Selecting text across blank space ---
//
// A text layer is one box for each run of text, with nothing between them. A
// drag that crossed the nothing (between two paragraphs, beside a column)
// left the browser to pick a place for the selection's end, often the far end
// of the page: letting go there left most of a column selected, and a question
// about the selected text was asked about that.
//
// So over blank space the viewer sets the selection's end itself: beside a
// line, at that line's near end; above or below the line the selection has
// reached, where it was. Over text the browser selects as it always did.
// PDF.js's own viewer deals with this in its TextLayerBuilder, which this one
// does not use; there the selection only stops until the pointer is back over
// text.
//
// The browser still moves the end by itself on every movement. In Chrome a box
// that cannot be selected, behind the text of the pages near the pointer and
// behind the pages, keeps it from doing so in blank space. Firefox does it all
// the same, and is put right when it reports the change. The boxes are there
// only during a drag, so nothing that reads the text layer meets them.
type TextRunBox = { run: HTMLElement; rightToLeft: boolean; left: number; top: number; right: number; bottom: number };
type SelectionPoint = { node: Node; offset: number };
type SelectionDrag = {
	x: number;
	y: number;
	/** The run the selection has reached. */
	reached: HTMLElement | null;
	/** Where the drag began, if that was in blank space. */
	anchor: SelectionPoint | null;
	/** Where the selection is to end; null over text, where the browser says. */
	end: SelectionPoint | null;
	runs: Map<HTMLElement, TextRunBox[]>;
};
let selectionDrag: SelectionDrag | null = null;
const READY_TEXT_LAYER = '.textLayer[data-onhand-pdf-text-ready="true"]';

function selectionBackdrop() {
	const box = document.createElement("div");
	box.className = "onhand-pdf-selection-backdrop";
	return box;
}

function textRunBoxes(drag: SelectionDrag, textLayer: HTMLElement) {
	const known = drag.runs.get(textLayer);
	if (known) return known;
	const origin = textLayer.getBoundingClientRect();
	const runs: TextRunBox[] = [];
	for (const run of textLayer.querySelectorAll<HTMLElement>("span")) {
		if (run.childNodes.length !== 1 || run.firstChild?.nodeType !== Node.TEXT_NODE) continue;
		const rect = run.getBoundingClientRect();
		if (rect.width > 0 && rect.height > 0) runs.push({ run, rightToLeft: run.dir === "rtl", left: rect.left - origin.left, top: rect.top - origin.top, right: rect.right - origin.left, bottom: rect.bottom - origin.top });
	}
	drag.runs.set(textLayer, runs);
	textLayer.append(selectionBackdrop());
	return runs;
}

// The runs of a line, as far as the PDF stores them one after the other.
function storedLine(runs: TextRunBox[], entry: TextRunBox) {
	const middle = (entry.top + entry.bottom) / 2;
	const isOnLine = (other?: TextRunBox) => Boolean(other && Math.abs((other.top + other.bottom) / 2 - middle) < (entry.bottom - entry.top) / 2);
	let first = runs.indexOf(entry);
	let last = first;
	while (isOnLine(runs[first - 1])) first -= 1;
	while (isOnLine(runs[last + 1])) last += 1;
	return runs.slice(first, last + 1);
}

// The first and last of the runs stored around one with no step back up the
// page between them, which is where a PDF goes on to the next column.
function storedColumn(runs: TextRunBox[], entry: TextRunBox) {
	const isStepUp = (from: TextRunBox, to: TextRunBox) => (to.top + to.bottom) / 2 < from.top;
	let first = runs.indexOf(entry);
	let last = first;
	while (first > 0 && !isStepUp(runs[first - 1], runs[first])) first -= 1;
	while (last < runs.length - 1 && !isStepUp(runs[last], runs[last + 1])) last += 1;
	return { first, last };
}

// Beside a line of Hebrew or Arabic, which ends at its left edge: past that
// edge the whole line is taken, past the other none of it. Null for a line that
// reads left to right. A PDF often stores such a line in several runs, a number
// or an English word being one of its own, and in either order, so the line
// goes by what most of it is, and by its first and last run as stored. Between
// two of its runs, the place is between them.
function placeBesideRightToLeftLine(line: TextRunBox[], nearest: TextRunBox, x: number) {
	if (line.reduce((sum, entry) => sum + (entry.right - entry.left) * (entry.rightToLeft ? 1 : -1), 0) <= 0) return null;
	if (line.every((entry) => x < entry.left)) return { run: line[line.length - 1].run, side: "after" as const };
	if (line.every((entry) => x > entry.right)) return { run: line[0].run, side: "before" as const };
	const next = line[line.indexOf(nearest) + 1];
	const nextIsAcross = next && (x > nearest.right ? next.left > x : next.right < x);
	return { run: nearest.run, side: nextIsAcross ? ("after" as const) : ("before" as const) };
}

// Where the selection ends for a point in a page's blank space: before or
// after a run, or, with neither, where it was. The line at the point's height
// comes first, then the nearest run in it. A column on the far side of the
// point from the line the selection has reached is left out, so a pointer that
// strays between two columns stays with the one it came from. Text stored in one
// go with that line is never left out: under a short line, an indented block is
// as far to the side as a column.
function placeInBlankSpace(runs: TextRunBox[], x: number, y: number, reached: HTMLElement | null) {
	const from = runs.find((entry) => entry.run === reached);
	const fromLine = from ? storedLine(runs, from) : runs;
	const left = Math.min(x, ...fromLine.map((entry) => entry.left));
	const right = Math.max(x, ...fromLine.map((entry) => entry.right));
	const column = from ? storedColumn(runs, from) : { first: 0, last: runs.length };
	let nearest: TextRunBox | null = null;
	let nearestDistance = Infinity;
	for (const [index, entry] of runs.entries()) {
		if ((entry.right < left || entry.left > right) && (index < column.first || index > column.last)) continue;
		const upDown = Math.max(entry.top - y, 0, y - entry.bottom);
		const sideways = Math.max(entry.left - x, 0, x - entry.right);
		const distance = upDown * 40 + sideways;
		if (distance >= nearestDistance) continue;
		nearest = entry;
		nearestDistance = distance;
	}
	if (!nearest) return null;
	const { run } = nearest;
	if (x < nearest.left || x > nearest.right) {
		const place = placeBesideRightToLeftLine(storedLine(runs, nearest), nearest, x);
		if (place) return place;
	}
	if (x > nearest.right) return { run, side: "after" as const };
	if (x < nearest.left) return { run, side: "before" as const };
	if (run === reached) return { run, side: null };
	return { run, side: y > nearest.bottom ? ("after" as const) : ("before" as const) };
}

function textPointAt(x: number, y: number): SelectionPoint | null {
	const position = (document as any).caretPositionFromPoint?.(x, y);
	if (position?.offsetNode) return { node: position.offsetNode, offset: position.offset };
	const range = (document as any).caretRangeFromPoint?.(x, y);
	return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

// What is under the drag's pointer: text, or blank space with the place in the
// text that stands for it (null: wherever the selection was).
function readDragPoint(drag: SelectionDrag): { overText: boolean; end: SelectionPoint | null } {
	const { x, y } = drag;
	const under = document.elementFromPoint(x, y);
	// Outside the window the browser scrolls the page and selects as it goes.
	if (!under) return { overText: true, end: null };
	// On the grey beside a page, the line at that height; between two pages, none.
	const page = under.closest(".page") || document.elementFromPoint(viewer.clientWidth / 2, y)?.closest(".page");
	const textLayer = page?.querySelector<HTMLElement>(READY_TEXT_LAYER);
	if (!textLayer) return { overText: false, end: null };
	const runs = textRunBoxes(drag, textLayer);
	for (const neighbour of [page?.previousElementSibling, page?.nextElementSibling]) {
		const layer = neighbour?.querySelector<HTMLElement>(READY_TEXT_LAYER);
		if (layer) textRunBoxes(drag, layer);
	}
	if (runs.some((entry) => entry.run === under)) {
		drag.reached = under as HTMLElement;
		return { overText: true, end: textPointAt(x, y) };
	}
	const origin = textLayer.getBoundingClientRect();
	const place = placeInBlankSpace(runs, x - origin.left, y - origin.top, drag.reached);
	if (!place) return { overText: false, end: null };
	drag.reached = place.run;
	const text = place.run.firstChild as Text;
	return { overText: false, end: place.side ? { node: text, offset: place.side === "after" ? text.length : 0 } : null };
}

// Puts the selection's end where the drag has it.
function applySelectionDrag() {
	const selection = window.getSelection();
	if (!selectionDrag?.end || !selection?.rangeCount) return;
	const { end } = selectionDrag;
	const anchor = selectionDrag.anchor || { node: selection.anchorNode as Node, offset: selection.anchorOffset };
	if (selection.focusNode === end.node && selection.focusOffset === end.offset && selection.anchorNode === anchor.node && selection.anchorOffset === anchor.offset) return;
	selection.setBaseAndExtent(anchor.node, anchor.offset, end.node, end.offset);
}

function followSelectionDrag() {
	if (!selectionDrag) return;
	const { overText, end } = readDragPoint(selectionDrag);
	const held = selectionDrag.end;
	selectionDrag.end = null;
	// A drag that began in blank space is not one the browser has right.
	if (overText && !(selectionDrag.anchor && end)) return;
	// Where it was is where the viewer last put it: right after a press the
	// browser can still have a place of its own.
	const selection = window.getSelection();
	selectionDrag.end = end || held || (selection?.focusNode ? { node: selection.focusNode, offset: selection.focusOffset } : null);
	applySelectionDrag();
}

function endSelectionDrag() {
	if (!selectionDrag) return;
	applySelectionDrag();
	selectionDrag = null;
	document.body.classList.remove("onhand-pdf-selecting");
	for (const box of document.querySelectorAll(".onhand-pdf-selection-backdrop")) box.remove();
	// The text that came into view during the drag is laid out now.
	scheduleViewportRender();
}

viewer.addEventListener(
	"mousedown",
	(event) => {
		endSelectionDrag();
		const target = event.target as Element;
		// The text of a note, or of a message shown in place of the pages, is
		// selected like any other.
		if (event.button !== 0 || target.closest("[data-onhand-note-for]") || (target !== viewer && !target.closest(".page"))) return;
		selectionDrag = { x: event.clientX, y: event.clientY, reached: null, anchor: null, end: null, runs: new Map() };
		document.body.classList.add("onhand-pdf-selecting");
		viewer.prepend(selectionBackdrop());
		const { overText, end } = readDragPoint(selectionDrag);
		if (overText || event.detail > 1) return;
		// Pressed beside a line or between two words: the selection starts there,
		// or with Shift ends there.
		selectionDrag.end = end;
		if (!event.shiftKey) selectionDrag.anchor = end;
	},
	{ capture: true },
);
window.addEventListener(
	"mousemove",
	(event) => {
		if (!selectionDrag) return;
		// The button came up outside the window.
		if (!(event.buttons & 1)) return endSelectionDrag();
		selectionDrag.x = event.clientX;
		selectionDrag.y = event.clientY;
		followSelectionDrag();
	},
	{ capture: true },
);
document.addEventListener("selectionchange", applySelectionDrag);
// Held at the window's edge, a drag scrolls the page with no pointer movement.
window.addEventListener("scroll", followSelectionDrag, { passive: true });
window.addEventListener("mouseup", endSelectionDrag, { capture: true });
window.addEventListener("dragstart", endSelectionDrag, { capture: true });
window.addEventListener("blur", endSelectionDrag);

document.addEventListener("visibilitychange", () => {
	if (document.hidden || !pendingFitRender) return;
	pendingFitRender = false;
	scheduleResizeRender();
});

pageInput.addEventListener("change", () => {
	const pageNumber = Number.parseInt(pageInput.value, 10);
	if (Number.isFinite(pageNumber) && pageNumber > 0) scrollToPage(pageNumber);
});

pageInput.addEventListener("keydown", (event) => {
	if (event.key !== "Enter") return;
	const pageNumber = Number.parseInt(pageInput.value, 10);
	if (Number.isFinite(pageNumber) && pageNumber > 0) scrollToPage(pageNumber);
});

window.addEventListener(
	"scroll",
	() => {
		updatePageFromScroll();
		scheduleViewportRender();
		scheduleBackgroundFill();
	},
	{ passive: true },
);
window.addEventListener("resize", scheduleResizeRender, { passive: true });
// Width changes can open or close the space beside the page that margin notes use.
let notePositionFrame = 0;
window.addEventListener(
	"resize",
	() => {
		if (notePositionFrame) return;
		notePositionFrame = requestAnimationFrame(() => {
			notePositionFrame = 0;
			refreshPdfNotePositions();
		});
	},
	{ passive: true },
);

installHiddenTabAnimationFrames();
loadPdf().catch((error) => {
	showError(error?.message || String(error));
});
