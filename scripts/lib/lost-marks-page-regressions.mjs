import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

// "Restore pages" on a page whose text moves, comes late or has changed, with
// the real page toolkit: what the reader has at the end. A mark counts only when
// it is on the page then, with its note. The counterpart that counts tries and
// scrolls is lost-marks-restore-regressions.mjs.
export async function runLostMarksPageRegressions({ installChromeStorageStub }) {
	const extension = new URL("../../packages/browser-extension/", import.meta.url);
	installChromeStorageStub();
	const { createOnhandBrowserRuntime } = await import(new URL("onhand-runtime.bundle.js", extension));
	const background = await readFile(new URL("background.js", extension), "utf8");
	const start = background.indexOf("const createPageToolkit = ");
	const factory = background.slice(background.indexOf("=", start) + 1, background.indexOf("\n};\n\nasync function evaluateInTab", start) + 2);
	const tab = { id: 7, windowId: 3, active: true, title: "A long article", url: "https://example.test/article" };
	const WINDOW = 800;

	// "rows(y, page)": the page's rows with the window at y, each with its own
	// place ("y") and "html". They are drawn "delay" ms after a scroll, and "page"
	// keeps what the page knows between two of them. "frame": a frame of the page
	// does not answer. A question that has to ask it comes back "unsure", or
	// ("silent") not at all. With "loading" that takes a while, and so does each
	// try that misses, as it looks in the frame too. "marksInFrame": the marks are made in a frame, not in
	// the page's own document. "young": the page was opened a moment ago.
	// "bare": a row is the paragraph itself, with nothing around it, so that a note
	// stands beside the row. "notesThatWork": the notes after these fail.
	// "startAt": where the page stands when the restore begins. "savedAt": there is
	// a saved copy of the page, which had it at this place, with the marks in
	// "copied". The conversation has them too, as after each answer. "act": what is done
	// instead of a restore, with the runtime.
	const restore = async ({ rows, marks, delay = 0, height = 8000, begins, frame = "", marksInFrame = false, young = false, bare = false, notesThatWork = Infinity, startAt = 0, savedAt, copied = marks, act }) => {
		installChromeStorageStub();
		const dom = new JSDOM("<!doctype html><html><head><style>* { opacity: 1 }</style></head><body><main></main></body></html>", { url: tab.url, pretendToBeVisual: true, runScripts: "outside-only" });
		const { window } = dom;
		const { document } = window;
		const page = { y: startAt, height };
		const fixed = (target, name, get) => Object.defineProperty(target, name, { configurable: true, get });
		fixed(window, "innerHeight", () => WINDOW);
		fixed(window, "scrollY", () => page.y);
		const opened = young ? Date.now() : 1;
		fixed(window.performance, "timeOrigin", () => opened);
		fixed(document.documentElement, "scrollHeight", () => page.height);
		fixed(document.documentElement, "clientHeight", () => WINDOW);
		fixed(window.HTMLElement.prototype, "innerText", function () { return this.textContent; });
		window.HTMLElement.prototype.scrollIntoView = () => {};
		window.Element.prototype.getBoundingClientRect = function () {
			const hidden = this.closest('[style*="display:none"]');
			const row = this.closest("[data-y]");
			const top = Number(row?.dataset.y || 0) - page.y;
			const size = hidden ? { width: 0, height: 0 } : { width: 640, height: row ? 40 : page.height };
			return { x: 16, y: top, top, left: 16, right: 16 + size.width, bottom: top + size.height, ...size };
		};
		let drawing = 0;
		let silences = 0;
		let tries = 0;
		let scrolls = 0;
		let removals = 0;
		// A row that stays keeps its marks. One that is drawn again has none.
		const draw = () => {
			const main = document.querySelector("main");
			const now = rows(page.y, page);
			for (const row of main.querySelectorAll("[data-y]")) if (!now.some((entry) => String(entry.y) === row.dataset.y)) row.remove();
			for (const { y, html } of now) {
				if (main.querySelector(`[data-y="${y}"]`)) continue;
				let row = document.createElement("div");
				row.innerHTML = html;
				if (bare) row = row.firstElementChild;
				row.dataset.y = y;
				main.append(row);
			}
		};
		window.scrollTo = (first, top) => {
			const y = Math.max(0, Math.min(page.height - WINDOW, Number(typeof first === "object" ? first.top : top)));
			if (y === page.y) return;
			page.y = y;
			scrolls += 1;
			clearTimeout(drawing);
			if (delay) drawing = setTimeout(draw, delay);
			else draw();
		};
		draw();
		const toolkit = window.eval(`(${factory})`)({ theme: "light" });
		begins?.(page, draw);
		const commands = {
			highlight_text: async (args) => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				tries += 1;
				const annotation = await toolkit.highlightText(args.text, args).catch(async (error) => {
					if (frame === "loading") await new Promise((resolve) => setTimeout(resolve, 12_000));
					throw error;
				});
				return { annotation: marksInFrame ? { ...annotation, pageToolkitFrameFallback: { ok: true, frameId: 4 } } : annotation };
			},
			check_still_shown: async (args) => {
				const answer = { known: true, ...toolkit.checkStillShown(args.items, { pageMove: args.pageMove }) };
				const open = answer.items.filter((item, index) => frame && args.items[index].frame && !item.marked && !item.found);
				for (const item of open) item.unsure = true;
				if (frame === "loading" && open.length) await new Promise((resolve) => setTimeout(resolve, 1750));
				if (frame !== "silent" || !open.length) return answer;
				silences += 1;
				await new Promise((resolve) => setTimeout(resolve, 2000));
				throw new Error("Timed out asking the page what it still shows");
			},
			show_note: async (args) => {
				if ((notesThatWork -= 1) < 0) throw new Error("The note could not be shown");
				return { note: await toolkit.showNote(args.annotationId, args.note, args) };
			},
			remove_annotations: async (args) => {
				removals += 1;
				return toolkit.removeAnnotations(args.annotationIds);
			},
			clear_annotations: async () => toolkit.clearAnnotations(),
			scroll_to_annotation: async (args) => ({ annotation: await toolkit.scrollToAnnotation(args.annotationId, args) }),
			run_js: async (args) => ({ result: await window.eval(args.expression) }),
		};
		const runtime = createOnhandBrowserRuntime({
			runCommand: async (name, args) => ({ tab, ...(await commands[name]?.(args)) }),
			snapshotState: async () => ({ windows: [{ id: 3, focused: true, tabs: [tab] }], tabs: [tab], activeTab: tab }),
			emit() {},
			log() {},
			isTabVisible: () => true,
		});
		await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-1", aiApiKey: "test", authMode: "api-key" });
		const { data } = globalThis.chrome.storage.local;
		const session = data.onhandBrowserSessions[data.onhandBrowserRuntime.currentSessionId];
		session.pageActions = marks.flatMap(({ text, note }, index) => {
			const saved = { tabId: 7, title: tab.title, url: tab.url, annotationId: `saved-${index}` };
			return [
				{ ...saved, key: `highlight:saved-${index}`, type: "annotation", label: "Highlighted text", citationText: text },
				...(note ? [{ ...saved, key: `note:saved-${index}`, type: "note", label: "Note", citationText: note }] : []),
			];
		});
		if (savedAt !== undefined) {
			const annotations = copied.map(({ text, note }, index) => ({ annotationId: `saved-${index}`, matchedText: text, ...(note ? { note: { text: note } } : {}) }));
			data.onhandBrowserArtifacts = { copy: { id: "copy", createdAt: new Date().toISOString(), tab, page: { title: tab.title, url: tab.url, scrollX: 0, scrollY: savedAt, annotations } } };
			session.artifactIds = ["copy"];
		}
		const began = Date.now();
		const result = act ? await act(runtime).catch((error) => error.message) : (await runtime.restoreSession()).restoredPages[0];
		const took = Date.now() - began;
		await new Promise((resolve) => setTimeout(resolve, delay + 100));
		const plain = (element) => element.textContent.replace(/\s+/g, " ").trim();
		const shown = [...new Set([...document.querySelectorAll("[data-onhand-highlight-kind]")].map((element) => element.dataset.onhandAnnotationId))]
			.map((id) => [...document.querySelectorAll(`[data-onhand-annotation-id="${id}"][data-onhand-highlight-kind]`)].map(plain).join(" ").trim());
		const notes = [...document.querySelectorAll('[data-onhand-note-kind="card"]')].map(plain);
		window.close();
		return { result, shown, notes, y: page.y, silences, scrolls, tries, removals, took };
	};

	const TEXT = [
		"Barnacle counts at the northern station doubled between the spring and autumn surveys.",
		"A sheltered gully kept its limpets through the storm while the open ledge lost most of them.",
		"Volunteers measured salinity twice a day with instruments borrowed from the harbour office.",
		"The oldest quadrat has been photographed from the same bolt since nineteen eighty seven.",
		"Mussels settle first where the rock is rough and only later spread across smooth faces.",
		"Funding for the shore survey runs out in March unless the council renews its grant.",
		"Whelks drill through younger shells and leave a neat round hole near the hinge.",
	];
	const LOST = "Nobody ever wrote this sentence about trams, violins and the price of copper wire.";
	const all = TEXT.map((text, index) => ({ y: index * WINDOW, html: `<p>${text}</p>` }));
	const near = (y) => all.filter((row) => Math.abs(row.y - y) <= 900);
	const has = (list, text) => list.some((entry) => entry.includes(text));

	// A list that draws only the rows near its window, at once or a while after it
	// is scrolled: the mark is on the page at the end, and in the window.
	for (const delay of [0, 200, 400]) {
		const { result, shown, notes, y } = await restore({ rows: near, delay, marks: [{ text: LOST }, { text: TEXT[5], note: "Who pays." }] });
		assert.equal(result.restoredAnnotations, 1);
		assert.equal(result.failedCount, 1);
		// (Before, the look for a mark that is lost came last here and took the row away.)
		assert.ok(shown.length === 1 && TEXT[5].includes(shown[0].replace(/\.$/, "")), `rows drawn ${delay} ms late: ${shown}`);
		assert.ok(has(notes, "Who pays."), "with its note");
		assert.ok(Math.abs(y - 5 * WINDOW) <= 900, `at its place: ${y}`);
	}

	// With a saved copy the page is first scrolled to the place it had. Rows that
	// come late there are waited for, before the rest of the page is looked at.
	for (const delay of [0, 300, 600, 1200]) {
		const { result, shown, scrolls, took } = await restore({ rows: near, delay, marks: [{ text: TEXT[5] }], savedAt: 5 * WINDOW });
		assert.equal(result.restoredAnnotations, 1);
		assert.ok(has(shown, TEXT[5].replace(/\.$/, "")), `rows ${delay} ms late: ${shown}`);
		assert.equal(scrolls, 1, `rows ${delay} ms late: only the saved place is looked at`);
		assert.ok(took < 2200, `rows ${delay} ms late: ${took} ms`);
	}
	// A page that is there already is not waited for twice, nor is one that fits in
	// its window.
	for (const height of [8000, WINDOW]) {
		const lost = { rows: () => (height > WINDOW ? all : all.slice(0, 1)), height, marks: [{ text: LOST }] };
		const [plain, copy] = [await restore(lost), await restore({ ...lost, savedAt: 0 })];
		assert.ok(copy.took - 2 * plain.took < 600, `${height}: ${copy.took} ms with a saved copy, ${plain.took} without`);
	}

	// After each answer the page is saved, so a restore starts from that copy. What
	// the copy did not bring back is looked for once more from the conversation: its
	// text may have come since. When the copy brought back something, the page is not
	// taken for one that is still empty.
	for (const young of [false, true]) {
		const session = { rows: () => all, young, marks: [{ text: TEXT[1] }, { text: LOST }, { text: TEXT[5], note: "Who pays." }] };
		const [plain, copy] = [await restore(session), await restore({ ...session, savedAt: WINDOW })];
		assert.equal(copy.result.restoredAnnotations, 2);
		assert.equal(copy.notes.length, 1);
		assert.ok(copy.took - 2 * plain.took < 2500, `${copy.took} ms with a saved copy, ${plain.took} without`);
	}
	for (const seconds of [3, 5, 7]) {
		let come = false;
		const begins = (_page, draw) => setTimeout(() => { come = true; draw(); }, seconds * 1000);
		const { result } = await restore({ rows: () => (come ? all : all.slice(0, 3)), young: true, savedAt: 0, begins, marks: [1, 3, 5].map((index) => ({ text: TEXT[index] })) });
		assert.equal(result.restoredAnnotations, 3, `text that comes ${seconds} s after the page opened`);
	}
	{
		const session = { rows: near, young: true, savedAt: 0, copied: [{ text: TEXT[1] }, { text: LOST }] };
		const { result, shown } = await restore({ ...session, marks: [{ text: TEXT[1] }, { text: TEXT[5] }] });
		assert.equal(result.restoredAnnotations, 2);
		assert.ok(has(shown, TEXT[5].replace(/\.$/, "")), `${shown}`);
		const other = "A second sentence that this page never had, about ferries, brass bands and tea.";
		const gone = { ...session, rows: () => all, marks: [{ text: TEXT[1] }, { text: other }], copied: [{ text: TEXT[1] }] };
		const [open, young] = [await restore({ ...gone, young: false }), await restore(gone)];
		assert.equal(young.result.failedCount, 1);
		assert.ok(young.scrolls > 5, "the page is gone through");
		assert.ok(young.took - open.took < 2000, `${young.took} ms on a page opened a moment ago, ${open.took} on one that was open`);
	}

	// A longer list that stands at its end, like a chat. The last place of the first
	// way through it shows the same rows as the end, and the rows of the other places
	// come too late to be seen there: that it is a list is noticed all the same.
	{
		const height = 15 * WINDOW;
		const long = Array.from({ length: 15 }, (_unused, index) => ({ y: index * WINDOW, html: `<p>${TEXT[index] || `Entry ${index} of the log speaks about weather, boats and other matters.`}</p>` }));
		const rows = (y) => long.filter((row) => Math.abs(row.y - y) <= 900);
		for (const delay of [200, 400, 800]) {
			for (const startAt of [0, height / 2, height - WINDOW]) {
				const { result } = await restore({ rows, delay, height, startAt, marks: [1, 3, 5].map((index) => ({ text: TEXT[index] })) });
				assert.equal(result.restoredAnnotations, 3, `rows drawn ${delay} ms late, from ${startAt}: ${result.failures}`);
			}
		}
		// It takes one wait more, and only from the lower half of a page.
		const took = async (startAt) => (await restore({ rows: () => all, startAt, marks: [{ text: TEXT[1] }, { text: LOST }] })).took;
		const [top, end] = [await took(0), await took(8000 - WINDOW)];
		assert.ok(end - top <= 1600, `from the end ${end} ms, from the top ${top} ms`);
	}

	// A list with bare paragraphs as rows. It takes a row away and leaves
	// its note, which stands beside it. One note is on the page at the end: the new
	// one, or the old one when no new one could be made.
	for (const [delay, notesThatWork] of [[0, Infinity], [400, Infinity], [0, 1]]) {
		const { shown, notes, removals } = await restore({ rows: near, delay, bare: true, notesThatWork, marks: [{ text: TEXT[5], note: "Who pays." }] });
		assert.equal(shown.length, 1, `rows drawn ${delay} ms late: ${shown}`);
		assert.ok(notes.length === 1 && has(notes, "Who pays."), `rows drawn ${delay} ms late, ${notesThatWork} notes work: ${notes.length} notes`);
		assert.equal(removals, notesThatWork === 1 ? 0 : 1);
	}
	// Several marks put back: their old notes are removed in one go. Where the rows
	// took them along, or nothing was dropped, there is nothing to remove, and
	// finding that out by a removal that fails takes seconds.
	for (const [name, options, removed] of [["bare rows", { rows: near, bare: true }, 1], ["rows with their notes", { rows: near }, 0], ["a page that keeps its rows", { rows: () => all }, 0]]) {
		const { shown, notes, removals } = await restore({ ...options, marks: [{ text: LOST }, ...[4, 5, 6].map((index) => ({ text: TEXT[index], note: `Note ${index}.` }))] });
		assert.ok(shown.length > 1, `${name}: ${shown}`);
		for (const index of [4, 5, 6]) assert.ok(notes.filter((note) => note.includes(`Note ${index}.`)).length <= 1, `${name}: ${notes}`);
		assert.equal(removals, removed, name);
	}

	// The same list on a page with a frame that does not answer (an advert that
	// is still loading): the mark is in the page's own document, which does.
	for (const frame of ["unsure", "silent"]) {
		const { result, shown, notes, y, silences } = await restore({ rows: near, frame, marks: [{ text: TEXT[5], note: "Who pays." }] });
		assert.equal(result.restoredAnnotations, 1);
		assert.ok(shown.length === 1 && TEXT[5].includes(shown[0].replace(/\.$/, "")), `a frame is ${frame}: ${shown}`);
		assert.ok(has(notes, "Who pays."), "with its note");
		assert.ok(Math.abs(y - 5 * WINDOW) <= 900, `at its place: ${y}`);
		assert.ok(silences <= 12, `asked where the passage is not, and not about the mark: ${silences}`);
	}
	// Two passages are gone from such a page, and one was edited. The frame is not
	// waited for at every place: a restore ends, and the edited one is found.
	{
		const edited = TEXT[2].replace("instruments", "gauges");
		const page = [...all.filter((row, index) => index !== 2), { y: 2 * WINDOW, html: `<p>${edited}</p>` }];
		const { result, shown, took, tries } = await restore({ rows: () => page, frame: "loading", marks: [{ text: LOST }, { text: TEXT[2] }, { text: TEXT[6] }, { text: `${LOST} It never came.` }] });
		assert.equal(result.restoredAnnotations, 2);
		assert.equal(result.failedCount, 2);
		assert.ok(has(shown, TEXT[6]) && shown.some((text) => edited.includes(text.replace(/\.$/, ""))), `${shown}`);
		assert.ok(took < 180_000, `it took ${took} ms and ${tries} tries`);
	}
	// The same frame, and the text comes late: a part that was only in doubt
	// before is tried when the page has it.
	{
		const { shown } = await restore({ rows: (y, page) => ((page.scrolled ||= y > 0) ? [{ y: 2400, html: `<p>${TEXT[0]} New words.</p>` }] : [{ y: 5, html: "<p>Loading</p>" }]), frame: "unsure", marks: [{ text: `${TEXT[0]} ${LOST}` }] });
		assert.ok(shown.length === 1 && TEXT[0].includes(shown[0].replace(/\.$/, "")) && shown[0].length > 60, `${shown}`);
	}
	// A page opened a moment ago that draws its text in two steps, a second apart:
	// the marks of the second one come back too.
	{
		const { result, shown } = await restore({
			young: true,
			height: WINDOW,
			rows: (y, page) => TEXT.slice(0, page.steps || 0).map((text, index) => ({ y: 40 * index, html: `<p>${text}</p>` })),
			begins: (page, draw) => [[500, 1], [1500, 4]].forEach(([after, steps]) => setTimeout(() => { page.steps = steps; draw(); }, after)),
			marks: TEXT.slice(0, 4).map((text) => ({ text })),
		});
		assert.deepEqual([result.restoredAnnotations, shown.length], [4, 4], `${shown}`);
	}
	// Marks in a frame, and nobody can say whether they are still there. The last
	// one is put back where it was found. The other is not called restored.
	for (const frame of ["unsure", "silent"]) {
		const { result, shown, notes } = await restore({ rows: near, frame, marksInFrame: true, marks: [{ text: TEXT[3], note: "The bolt." }, { text: TEXT[6], note: "The hole." }] });
		assert.equal(shown.length, 1, `${shown}`);
		assert.ok(TEXT[6].includes(shown[0].replace(/\.$/, "")) && has(notes, "The hole."), `${shown}`);
		assert.equal(result.restoredAnnotations, 1);
		assert.equal(result.restoredNotes, 1);
		assert.equal(result.failedCount, 1);
		assert.match(result.failures[0], /quadrat/);
	}

	// A page that is still drawing itself when the restore begins.
	{
		const { result, shown, y } = await restore({
			rows: (_y, page) => (page.drawn ? all : [{ y: 5, html: "<p>Loading</p>" }]),
			height: WINDOW,
			begins: (page, draw) => setTimeout(() => { Object.assign(page, { drawn: true, height: 8000 }); draw(); }, 1200),
			marks: TEXT.slice(1, 5).map((text) => ({ text })),
		});
		assert.equal(result.restoredAnnotations, 4);
		assert.equal(shown.length, 4);
		assert.ok(y <= 7200);
	}

	// Words that stand in the page's text and that a mark skips, in a passage of
	// which the rest was rewritten: footnote markers, hidden text, a formula's
	// source. Accents, and text that comes when the page is scrolled.
	const REST = "Most of them are now shrinking fast.";
	const cases = {
		"a footnote marker": ['Glaciers hold much fresh water,<sup><a href="#n12">[12]</a></sup> and feed large rivers.', "Glaciers hold much fresh water, and feed large rivers.", "and feed large rivers"],
		"hidden text": ['Glaciers hold much fresh water, <span style="display:none">a tip</span>and feed large rivers.', "Glaciers hold much fresh water, and feed large rivers.", "and feed large rivers"],
		"a formula": ['The orbital period <span class="katex"><span class="katex-mathml"><math><semantics><mi>T</mi><annotation encoding="application/x-tex">\\tau_{max}</annotation></semantics></math></span><span class="katex-html">T</span></span> grows with the cube of the distance.', "The orbital period T grows with the cube of the distance.", "the cube of the distance"],
		"an option's letter, which the page draws itself": ["Which gas is it? <span>carbon dioxide gas.</span>", "Mark the right one. b) carbon dioxide gas.", "carbon dioxide gas"],
		"accents": ["The cafe near the Zurich quay opened early in the resume season.", "The café near the Zürich quay opened early in the résumé season.", "in the resume season"],
	};
	for (const [name, [html, text, end]] of Object.entries(cases)) {
		for (const late of [false, true]) {
			const row = { y: late ? 3 * WINDOW : 0, html: `<p>${html} ${REST}</p>` };
			const { result, shown } = await restore({ rows: (y, page) => ((page.scrolled ||= !late || y > 0) ? [row] : [{ y: 5, html: "<p>Loading</p>" }]), marks: [{ text: `${text} Many have grown lately, it said here.` }] });
			assert.equal(result.restoredAnnotations, 1, name);
			assert.ok(has(shown, end), `${name}: the sentence that is left is marked to its end, not ${shown}`);
		}
	}
	// The same markers in a passage that is all there, and comes late.
	{
		const html = '<p>Glaciers hold much fresh water<sup><a href="#n12">[12]</a></sup> and feed large rivers<sup><a href="#n13">[13]</a></sup> in summer.</p>';
		const { shown } = await restore({ rows: (y, page) => ((page.scrolled ||= y > 0) ? [{ y: 2400, html }] : [{ y: 5, html: "<p>Loading</p>" }]), marks: [{ text: "Glaciers hold much fresh water[12] and feed large rivers[13] in summer." }] });
		assert.deepEqual(shown, ["Glaciers hold much fresh water[12] and feed large rivers[13] in summer."]);
	}
	// The same passage in other letters, or with something hidden after each word,
	// so that hardly ten letters in a row are the same. It comes late, when it is
	// looked for only if the page says that it is there.
	const between = (text, what) => text.split(" ").map((word) => word + what).join(" ");
	for (const [name, html, text] of [
		["accents on the page", "Élève très âgé, Léa écrit à Noël près du café fermé.", "Eleve tres age, Lea ecrit a Noel pres du cafe ferme."],
		["accents in the saved text", "Eleve tres age, Lea ecrit a Noel pres du cafe ferme.", "Élève très âgé, Léa écrit à Noël près du café fermé."],
		["accents, and every fourth word changed", "Die Prufung beginnt genau acht Uhr, und jeder spater kommt, darf sofort mehr hinein.", "Die Prüfung beginnt um acht Uhr, und wer später kommt, darf nicht mehr hinein."],
		["Russian ё", "Её ёжик ещё поёт, её ёлка моё всё.", "Ее ежик еще поет, ее елка мое все."],
		["Arabic vowel marks", "قَرَأَ زيد كِتَابًا ومعه عُمَرُ سعيد دَفْتَرًا", "قرأ زيد كتابا ومعه عمر سعيد دفترا"],
		["times signs", "A box of 2 × 3 × 4 × 5 × 6 × 7 cm", "A box of 2 x 3 x 4 x 5 x 6 x 7 cm"],
		["roots", "√2 + √3 + √5 + √7 + √11", "sqrt2 + sqrt3 + sqrt5 + sqrt7 + sqrt11"],
		["Greek letters left out", "Let α be one, β be two, γ be six, δ be ten, ε be odd.", "Let be one, be two, be six, be ten, be odd."],
		["a footnote after each word", between("Salt melts ice, lead sinks, oil floats.", '<sup><a href="#n1">[1]</a></sup>'), "Salt melts ice, lead sinks, oil floats."],
		["hidden text after each word", between("Salt melts ice, lead sinks, oil floats.", '<span style="display:none">tip</span>'), "Salt melts ice, lead sinks, oil floats."],
		["a short option's letter", "Which gas? <span>neon gas.</span>", "b) neon gas."],
	]) {
		const { result, shown } = await restore({ rows: (y, page) => ((page.scrolled ||= y > 0) ? [{ y: 2400, html: `<p>${html}</p>` }] : [{ y: 5, html: "<p>Loading</p>" }]), marks: [{ text }] });
		assert.equal(result.restoredAnnotations, 1, name);
		assert.equal(shown.length, 1, name);
	}
	// Going to one source from an answer: its text comes a while after the page is
	// scrolled, unchanged or with accents that were not saved.
	for (const [html, text] of [
		[TEXT[2], TEXT[2]],
		["Élève très âgé, Léa écrit à Noël près du café fermé.", "Eleve tres age, Lea ecrit a Noel pres du cafe ferme."],
	]) {
		const { result, shown } = await restore({
			rows: (y, page) => ((page.scrolled ||= y > 0) ? [{ y: 2400, html: `<p>${html}</p>` }] : [{ y: 5, html: "<p>Loading</p>" }]),
			delay: 300,
			marks: [{ text }],
			act: (runtime) => runtime.jumpToLearnerSource({ annotationId: "saved-0", url: tab.url }),
		});
		assert.equal(result.mode, "text", `the source is found: ${result}`);
		assert.ok(shown.length === 1 && html.includes(shown[0]), `and marked, at least a part of it: ${shown}`);
	}
	// A short passage without one long word, with its number changed.
	for (const late of [false, true]) {
		const row = { y: late ? 2400 : 0, html: `<p>Set the fee to 45 USD per lot.</p><p>${TEXT[0]}</p>` };
		const { shown } = await restore({ rows: (y, page) => ((page.scrolled ||= !late || y > 0) ? [row] : [{ y: 5, html: "<p>Loading</p>" }]), marks: [{ text: "Set the fee to 40 USD per lot." }] });
		assert.ok(has(shown, "Set the fee to 45 USD per lot"), `the edited sentence: ${shown}`);
		const other = await restore({ rows: () => [{ y: 0, html: "<p>Set the bar low for us all. The cost to us per day is not set.</p>" }], marks: [{ text: "Set the fee to 40 USD per lot." }] });
		assert.deepEqual(other.shown, [], "not another one of short words");
	}
	// A table row that comes late, with one cell changed: the page finds it by the others.
	{
		const html = "<table><tr><td>Shanghai Tower</td><td>632 m</td><td>2015</td><td>China, updated</td></tr><tr><td>Taipei 101</td><td>508 m</td><td>2004</td><td>Taiwan</td></tr></table>";
		const { shown } = await restore({ rows: (y, page) => ((page.scrolled ||= y > 0) ? [{ y: 2400, html }] : [{ y: 5, html: "<p>Loading</p>" }]), marks: [{ text: "| Shanghai Tower | 632 m | 2015 | China |" }] });
		assert.ok(has(shown, "China, updated"), `the whole row: ${shown}`);
	}

	// Two marks over the same sentence, the end of one of them gone. Each has its
	// own mark and its own note, whichever was saved first, when the text is there
	// and when it comes late.
	for (const [late, wholeFirst] of [[false, false], [true, false], [false, true], [true, true]]) {
		const row = { y: late ? 2400 : 0, html: `<p>${TEXT[0]} ${TEXT[1]} Everything after this was rewritten.</p>` };
		const { result, shown, notes } = await restore({
			rows: (y, page) => ((page.scrolled ||= !late || y > 0) ? [row] : [{ y: 5, html: "<p>Loading</p>" }]),
			marks: [{ text: `${TEXT[1]} ${TEXT[2]}`, note: "On the edited one." }, { text: `${TEXT[0]} ${TEXT[1]}`, note: "On the whole one." }].sort((left, right) => (wholeFirst ? right.note.localeCompare(left.note) : 0)),
		});
		assert.equal(result.restoredAnnotations, 2);
		assert.equal(shown.length, 2);
		assert.ok(has(notes, "On the edited one.") && has(notes, "On the whole one."), `both notes: ${notes}`);
	}

	// A block with a formula can hold only one mark. A second one shares it when it
	// has no note. With a note it is reported as missing: the first keeps its note.
	{
		const html = `<p>${TEXT[0]} The period <span class="katex"><span class="katex-html">T</span></span> grows with the cube of the distance. New words.</p>`;
		const marks = [{ text: "The period T grows with the cube of the distance.", note: "The first." }, { text: "T grows with the cube of the distance. The old ending spoke of comets." }];
		const shared = await restore({ rows: () => [{ y: 0, html }], marks });
		assert.equal(shared.result.restoredAnnotations, 2);
		assert.ok(has(shared.notes, "The first."));
		const own = await restore({ rows: () => [{ y: 0, html }], marks: [marks[0], { ...marks[1], note: "The second." }] });
		assert.equal(own.result.failedCount, 1);
		assert.match(own.result.failures[0], /already carries another highlight/, "it is there: the page is not searched for it");
		assert.equal(own.scrolls, 0);
		assert.ok(has(own.notes, "The first."));
	}

	console.log("Restoring marks on lists, late text and edited passages passed");
}
