import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

// A saved passage that the page does not hold as it was saved was looked for by
// its words, and two of them were enough. A passage that was gone, or whose row
// a list had not drawn yet, got its mark and its note on a sentence about
// something else, and was counted as restored (ONH-105). These restores and
// jumps run the extension's own page code on pages made here.
const ROW = 80;
const WINDOW = 768;
const HERONS = "The herons wait beside the weir until the lamps along the river go out in the morning.";
const LEDGER = "The harbour council keeps a written ledger of every boat that enters the northern basin.";
const OTTERS = "Otters sleep on the slipway below the boathouse in the first light of the day.";
const SCORES = "Visitor numbers rose from 412 in March to 655 in April at the maritime museum.";
// Shares "harbour", "council", "written" and "boat" with the ledger, and no more.
const NEAR = "A written apology from the council reached the harbour office about the sunken boat.";
const filler = (index) => `Paragraph ${index} tells of quiet afternoons, painted shutters and bread from the corner bakery.`;

const toolkit = readFile(new URL("../../packages/browser-extension/page-toolkit-content.js", import.meta.url), "utf8");

// "near": the page draws only the rows this close to its window, as long lists do,
// and "drawMs" after it was scrolled there; with "pool" always as many rows. "opened": how long ago it was opened,
// and "textMs" when after that its rows come, in place of those "before". "clock":
// it shows the time. Time passes fast on these pages.
const FAST = 10;
async function openPage({ rows, near, pool = 0, drawMs = 0, opened = 60000, textMs = 0, before = [], clock = false }) {
	const { window } = new JSDOM("<!doctype html><title>Harbour notes</title><main></main>", { url: "https://example.test/harbour", pretendToBeVisual: true, runScripts: "outside-only" });
	windows.push(window);
	const main = window.document.querySelector("main");
	const height = rows.length * ROW;
	const { performance, setTimeout: later } = window;
	const openedAt = performance.now();
	const now = performance.now.bind(performance);
	Object.defineProperty(performance, "now", { value: () => opened + (now() - openedAt) * FAST });
	window.setTimeout = (run, ms = 0, ...rest) => later(run, ms / FAST, ...rest);
	let top = 0;
	let moves = 0;
	let readyAt = opened + textMs;
	const draw = () => {
		const ready = performance.now() >= readyAt;
		const first = Math.min(rows.length - pool, Math.floor(top / ROW));
		const within = (index) => (pool ? index >= first && index < first + pool : near === undefined || (index * ROW > top - near && index * ROW < top + WINDOW + near));
		const standing = new Map([...main.children].map((row) => [Number(row.dataset.row), row]));
		// Rows that are still near stay while the others are on their way.
		const drawn = (index) => within(index) && (ready || before[index] || standing.has(index));
		rows.forEach((text, index) => {
			if (!drawn(index)) return standing.get(index)?.remove();
			const shown = ready ? text : before[index] || text;
			if (standing.get(index)?.textContent === shown) return main.append(standing.get(index));
			standing.get(index)?.remove();
			const row = window.document.createElement("p");
			row.dataset.row = index;
			row.textContent = shown;
			main.append(row);
		});
	};
	const scrollTo = (x, y) => {
		const to = Math.max(0, Math.min(height - WINDOW, Number(typeof x === "object" ? x.top : y) || 0));
		if (to !== top) moves += 1;
		top = to;
		if (near === undefined) return;
		if (drawMs) readyAt = performance.now() + drawMs;
		draw();
		if (drawMs) window.setTimeout(draw, drawMs + FAST);
	};
	const box = (y, high) => ({ x: 0, y, left: 0, top: y, right: 800, bottom: y + high, width: 800, height: high, toJSON() { return this; } });
	const elements = window.HTMLElement.prototype;
	for (const name of ["scrollY", "pageYOffset"]) Object.defineProperty(window, name, { get: () => top });
	for (const root of [window.document.documentElement, window.document.body]) Object.defineProperty(root, "scrollHeight", { get: () => height });
	Object.assign(window, { innerHeight: WINDOW, scrollTo, scrollBy: (x, y) => scrollTo(0, top + Number(typeof x === "object" ? x.top : y)) });
	elements.scrollIntoView = function () { scrollTo(0, Number(this.closest("[data-row]")?.dataset.row || 0) * ROW - WINDOW / 2); };
	elements.getBoundingClientRect = function () {
		const row = this.closest("[data-row]");
		return row ? box(Number(row.dataset.row) * ROW - top, ROW - 16) : box(-top, height);
	};
	elements.getClientRects = function () { return [this.getBoundingClientRect()]; };
	window.Range.prototype.getClientRects = () => [box(0, 20)];
	window.Range.prototype.getBoundingClientRect = () => box(0, 20);
	Object.defineProperty(elements, "innerText", { get() { return this.children.length && !this.dataset.row ? [...this.children].map((child) => child.textContent).join("\n") : this.textContent; } });
	// jsdom leaves the opacity empty, which reads as 0, hidden.
	const styleOf = window.getComputedStyle.bind(window);
	window.getComputedStyle = (...args) => { const style = styleOf(...args); style.opacity ||= "1"; return style; };
	draw();
	if (textMs) window.setTimeout(draw, textMs + FAST);
	if (clock) {
		const time = window.document.createElement("time");
		main.before(time);
		const tick = () => { time.textContent = `12:00:${Math.floor(performance.now() / 250)}`; window.setTimeout(tick, 250); };
		tick();
	}
	window.eval(await toolkit);
	return { window, tools: window.eval("globalThis.__onhandPageToolkitFactory()"), scrollTo, place: () => top, moves: () => moves, age: () => Math.round(performance.now()) };
}

const windows = [];

export async function runWeakMatchRegressions({ installChromeStorageStub, getStoredStore, storedStoreEntries }) {
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const tab = { id: 36, windowId: 3, active: true, title: "Harbour notes", url: "https://example.test/harbour" };

	// "copy": the session has a saved copy of the page, left at "savedAt" px.
	// "reader" says whether somebody has used the page since the look began.
	// "asks": how long the page takes to say what it holds, the first times.
	const start = async ({ quotes, copy, savedAt = 0, asks = [], reader = () => false, ...drawnAs }) => {
		installChromeStorageStub();
		const { rows } = drawnAs;
		const page = await openPage(drawnAs);
		const opened = [];
		const tries = [];
		const host = {
			async snapshotState() { return { windows: [{ id: 3, focused: true, tabs: [tab] }] }; },
			async runCommand(name, args = {}) {
				const { tools } = page;
				if (name === "run_js") return { tab, result: JSON.parse(JSON.stringify((await page.window.eval(args.expression)) ?? null)) };
				if (name === "highlight_text") tries.push(args.text);
				if (name === "check_still_shown" && args.items[0]?.key === "reader") return { tab, known: false, items: [], pageMove: reader(page) ? { pageMoved: false, pageHeld: "reader" } : { pageMoved: true } };
				if (name === "highlight_text") return { tab, annotation: await tools.highlightText(args.text, args) };
				if (name === "show_note") return { tab, note: await tools.showNote(args.annotationId, args.note, args) };
				if (name === "scroll_to_annotation") return { tab, annotation: await tools.scrollToAnnotation(args.annotationId, args) };
				if (name === "remove_annotations") return { tab, ...(await tools.removeAnnotations(args.annotationIds)) };
				if (name === "clear_annotations") return { tab, ...(await tools.clearAnnotations()) };
				if (name === "check_still_shown" && asks.length) await new Promise((done) => page.window.setTimeout(done, asks.shift()));
				if (name === "check_still_shown") return { tab, known: true, ...tools.checkStillShown(args.items, { pageMove: args.pageMove }) };
				if (name === "navigate") opened.push(args.url);
				if (name === "pdf_search") throw new Error("Not a PDF.");
				return { tab };
			},
		};
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-1", aiApiKey: "test", authMode: "api-key" });
		const store = getStoredStore();
		const session = store.sessions[store.currentSessionId];
		const now = new Date().toISOString();
		session.pageActions = quotes.map((quote, index) => ({ key: `highlight:saved-${index}`, type: "annotation", label: "Highlighted text", detail: quote, citationText: quote, annotationId: `saved-${index}`, tabId: tab.id, title: tab.title, url: tab.url }));
		if (copy) session.artifactIds = ["harbour-copy"];
		await globalThis.chrome.storage.local.set({
			...storedStoreEntries(store),
			onhandBrowserArtifacts: { "harbour-copy": { id: "harbour-copy", createdAt: now, updatedAt: now, sessionId: session.id, label: "saved page", snapshot: { html: "<p>Saved</p>" }, tab, page: { title: tab.title, url: tab.url, scrollX: 0, scrollY: savedAt, annotations: quotes.map((matchedText, index) => ({ annotationId: `saved-${index}`, kind: "inline", matchedText, note: { text: `Note ${index}` } })) } } },
		});
		const marks = () => [...page.window.document.querySelectorAll("[data-onhand-highlight-kind]")].map((mark) => rows[Number(mark.closest("[data-row]").dataset.row)]);
		const notes = () => [...page.window.document.querySelectorAll("[data-onhand-note-kind]")].map((note) => note.querySelector('[data-onhand-note-part="body"]')?.textContent);
		return { runtime, page, marks, notes, opened, tries };
	};
	const restore = async (setup) => {
		const started = await start(setup);
		const { restoredPages } = await started.runtime.restoreSession();
		return { ...started, count: restoredPages.reduce((total, entry) => total + entry.restoredAnnotations, 0), failures: restoredPages.flatMap((entry) => entry.failures) };
	};
	const rowsWith = (count, texts) => Array.from({ length: count }, (_, index) => texts[index] || filler(index));

	for (const copy of [true, false]) {
		// The passage is gone, and a sentence shares some of its words.
		const gone = await restore({ copy, quotes: [HERONS, LEDGER], rows: rowsWith(24, { 1: HERONS, 3: NEAR }) });
		assert.deepEqual([gone.marks(), gone.count], [[HERONS], 1], "a passage that is gone is not marked anywhere");
		assert.ok(gone.failures.some((failure) => /not currently loaded|No visible text matched/.test(failure)), "and is reported as not found");
		const alone = await restore({ copy, quotes: [LEDGER], rows: rowsWith(24, { 3: NEAR }) });
		assert.deepEqual([alone.marks(), alone.count, alone.failures.length > 0], [[], 0, true]);
		// Four of its ten words, in order, are not most of them; nor are two of three.
		const some = await restore({ copy, quotes: [LEDGER], rows: rowsWith(24, { 3: "The harbour council keeps quiet about the northern shore road." }) });
		assert.deepEqual(some.marks(), []);
		const short = await restore({ copy, quotes: ["The ferry sleeps in winter."], rows: rowsWith(24, { 3: "A ferry line for winter visitors." }) });
		assert.deepEqual(short.marks(), []);

		// Small honest edits: still the same passage.
		for (const edited of [
			LEDGER.replace("written", "printed"),
			LEDGER.replace("every boat that enters", "each boat entering"),
			"The harbour board keeps a tidy ledger of all boat traffic that enters its northern basin.",
			`${LEDGER.replace("keeps", "– as before – keeps").slice(0, -1)} …`,
		]) {
			const kept = await restore({ copy, quotes: [LEDGER], rows: rowsWith(24, { 3: NEAR, 5: edited }) });
			assert.deepEqual([kept.marks(), kept.count], [[edited], 1], `still found: ${edited}`);
		}

		// Another row of the same kind is told by its numbers.
		const otherRow = "Visitor numbers rose in spring, March 388 and April 701, says the maritime museum.";
		const numbers = await restore({ copy, quotes: [SCORES], rows: rowsWith(24, { 3: otherRow }) });
		assert.deepEqual(numbers.marks(), []);

		// A list that has not drawn the passage's row yet: the similar row in the
		// window does not win over it.
		const list = await restore({ copy, near: 200, quotes: [LEDGER], rows: rowsWith(60, { 3: NEAR, 41: LEDGER }) });
		assert.equal(list.count, 1);
		assert.equal(list.marks().includes(NEAR), false, "not the row that was drawn first");
		list.page.scrollTo(0, 41 * ROW);
		if (!copy) assert.deepEqual(list.marks(), [LEDGER], "but its own, further down");
	}

	// Looking for a passage that is gone takes a list to its end and back, and the
	// rows at its saved place are drawn anew. Their marks and notes are made again.
	const redrawn = await restore({ copy: true, near: 200, quotes: [HERONS, OTTERS, LEDGER], rows: rowsWith(60, { 1: HERONS, 4: OTTERS, 6: NEAR }) });
	assert.deepEqual([redrawn.page.place(), redrawn.marks(), redrawn.notes(), redrawn.count], [0, [HERONS, OTTERS], ["Note 0", "Note 1"], 2]);

	// Learning mode's jump to a source uses the same search.
	const jump = async (setup, matchedText, artifactId = "") => {
		const started = await start(setup);
		const result = await started.runtime.jumpToLearnerSource({ annotationId: "older-id", matchedText, artifactId, url: tab.url, title: tab.title }).catch((error) => error);
		return { ...started, result };
	};
	const missed = await jump({ quotes: [], rows: rowsWith(24, { 3: NEAR }) }, LEDGER);
	assert.match(String(missed.result.message), /Source not found on this page/);
	assert.deepEqual(missed.marks(), []);
	const reworded = LEDGER.replace("written", "printed");
	const found = await jump({ quotes: [], rows: rowsWith(24, { 3: NEAR, 15: reworded }) }, LEDGER);
	assert.deepEqual([found.result.ok, found.marks()], [true, [reworded]]);
	// Two passages in the same words are two, and each is reported once.
	const twice = await restore({ copy: true, quotes: [HERONS, LEDGER, OTTERS, LEDGER], rows: rowsWith(24, { 1: HERONS, 3: NEAR }) });
	assert.equal(twice.failures.length, 3, twice.failures.join("\n"));
	// The page's other marks come back from its saved copy: that is not the source.
	const others = await jump({ copy: true, quotes: [HERONS, LEDGER], rows: rowsWith(24, { 1: HERONS, 3: NEAR }) }, LEDGER, "harbour-copy");
	assert.match(String(others.result.message), /Source not found on this page/);
	assert.deepEqual(others.marks(), [HERONS]);

	// A look for a passage that is gone went through the page with every wording at
	// every place. It is scrolled through once now, whatever number is gone, and a
	// jump that fails leaves it where its reader had it.
	const long = (texts = {}) => rowsWith(200, { 1: HERONS, 3: NEAR, ...texts });
	const several = await restore({ quotes: [HERONS, LEDGER, OTTERS, SCORES], rows: long() });
	assert.deepEqual([several.marks(), several.failures.length], [[HERONS], 3]);
	assert.ok(several.page.moves() > 15 && several.page.moves() < 25, `three lost passages, one look through the page: ${several.page.moves()} moves`);
	assert.ok(several.tries.length < 20, `and few tries: ${several.tries.length}`);
	assert.equal(several.page.place(), 0, "and the page goes back to its place");
	const away = await start({ quotes: [], rows: long() });
	away.page.scrollTo(0, 4000);
	const jumpTo = (started, artifactId = "") => started.runtime.jumpToLearnerSource({ annotationId: "older-id", matchedText: LEDGER, artifactId, url: tab.url, title: tab.title }).catch((error) => error);
	assert.match(String((await jumpTo(away)).message), /Source not found/);
	assert.deepEqual([away.page.place(), away.tries.length < 5], [4000, true], `the page is back at its place after ${away.tries.length} tries`);
	const copied = await start({ copy: true, savedAt: 800, quotes: [HERONS, LEDGER], rows: long() });
	copied.page.scrollTo(0, 4000);
	assert.match(String((await jumpTo(copied, "harbour-copy")).message), /Source not found/);
	assert.deepEqual([copied.page.place(), copied.marks()], [4000, [HERONS]], "also after a look into the saved copy");
	assert.equal(copied.tries.filter((text) => text === LEDGER).length, 1, "the lost passage is tried once by both looks together");
	assert.ok(copied.page.moves() < 30, `which does not look through it again: ${copied.page.moves()} moves`);
	const used = await start({ quotes: [], rows: long(), reader: (page) => page.moves() > 5 });
	used.page.scrollTo(0, 4000);
	await jumpTo(used);
	assert.deepEqual([used.page.moves(), used.page.place() === 4000], [6, false], "a page that its reader uses meanwhile is left to them");

	// An edited passage far down is found from where the page stands.
	const far = LEDGER.replace("written", "printed");
	const edited = await restore({ quotes: [LEDGER], rows: long({ 150: far }) });
	assert.deepEqual([edited.marks(), edited.page.moves()], [[far], 0]);

	// Rows that a list draws late, and text that a page brings after it has opened.
	for (const drawMs of [300, 1000]) {
		const slow = await restore({ near: 200, drawMs, quotes: [LEDGER], rows: rowsWith(60, { 3: NEAR, 41: LEDGER }) });
		assert.equal(slow.count, 1, `rows that come ${drawMs} ms after the scroll are waited for`);
	}
	// How long rows take is measured where some come: a reader's first place may only
	// lose rows, at once. And they may come while the page is asked what it holds.
	for (const [from, asks] of [[700, []], [5000, [0, 400]]]) {
		const down = await start({ near: 800, drawMs: 300, asks, quotes: [], rows: rowsWith(120, { 48: LEDGER }) });
		down.page.scrollTo(0, from);
		await new Promise((done) => down.page.window.setTimeout(done, 1000));
		assert.deepEqual([(await jumpTo(down)).ok, down.marks()], [true, [LEDGER]], `rows that come late are waited for, with the reader at ${from}`);
	}
	for (const [textMs, count] of [[1500, 2], [2500, 2], [20000, 0]]) {
		const opened = await restore({ opened: 200, textMs, quotes: [HERONS, LEDGER], rows: rowsWith(24, { 1: HERONS, 15: LEDGER }) });
		assert.equal(opened.count, count, `text that comes ${textMs} ms after the page`);
	}

	// Rows that differ in a number alone are told by it, wherever they are drawn,
	// and a page with a clock is not searched longer for it.
	const totals = (count, words = "Revenue total ") => Array.from({ length: count }, (_, index) => `${words}${100 + index}`);
	for (const [quotes, pool] of [[["Revenue total 148"]], [["148"]], [[LEDGER, "148"]], [[LEDGER, "148"], 12]]) {
		const row = await restore({ near: 200, pool, quotes, rows: totals(120) });
		assert.deepEqual([row.marks(), row.count], [["Revenue total 148"], 1], `a row told by its number: ${quotes}, ${pool || "other"} rows drawn`);
	}
	const late = await restore({ near: 200, drawMs: 300, quotes: ["148"], rows: totals(120, "") });
	assert.deepEqual([late.marks(), late.count], [["148"], 1], "also rows of numbers alone that come after the scroll");
	const zeros = await restore({ opened: 200, textMs: 2500, before: totals(3).map(() => "Revenue total 0"), quotes: ["Revenue total 101"], rows: totals(3) });
	assert.deepEqual([zeros.marks(), zeros.count], [["Revenue total 101"], 1], "and numbers that take the place of a 0");
	assert.ok(zeros.page.age() < 4500, `as soon as they do: ${zeros.page.age()} ms`);
	const ticking = await restore({ clock: true, quotes: [SCORES], rows: long() });
	assert.deepEqual([ticking.marks(), ticking.count], [[], 0]);
	assert.ok(ticking.page.age() < 64000, `a clock is no reason to look through a page again: ${ticking.page.age() - 60000} ms`);

	for (const window of windows) window.close();
	console.log("A saved passage the page no longer has stays unmarked: restores, lists, edits and jumps passed. It is looked for once a page, which then goes back to its place");
}
