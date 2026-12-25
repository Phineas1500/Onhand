import assert from "node:assert/strict";

// "Restore pages" puts a session's highlights back. A page changes: some of
// the marked passages are no longer on it, or it holds text only near the
// window. Each such mark used to be looked for on its own, every wording of it
// at every place of a scroll through the page: up to 400 tries for one mark,
// over a minute and a half on a page of a thousand elements.
//
// Now the page is asked which wordings it holds, only those are tried, and it
// is scrolled through once for all the marks still missing. These tests count
// tries, questions and scrolls on a small stand-in page whose text depends on
// where it is scrolled to, and check that every mark that was found is found.
// No mark or note may bring the page to itself, and the page ends where it was.
export async function runLostMarksRestoreRegressions({ installChromeStorageStub, createReplayHost }) {
	installChromeStorageStub();
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");

	const compact = (value) => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, "");
	const expressionOf = (call) => (call.name === "run_js" ? String(call.args.expression || "") : "");
	const scrolledTo = (call) => Number(/const targetY = (\d+)/.exec(expressionOf(call))?.[1] ?? Number.NaN);
	const isScroll = (call) => Number.isFinite(scrolledTo(call));
	const isPlacesRead = (call) => expressionOf(call).includes('restoreProbe = "scroll-places"');
	const isPlacesRestore = (call) => expressionOf(call).includes('restoreProbe = "scroll-places-restore"');
	const isWindowRead = (call) => expressionOf(call).includes("visible-replay-text-candidates");
	const isTextRead = (call) => expressionOf(call).includes("opened: performance.timeOrigin") && !isScroll(call);
	const isMeasure = (call) => expressionOf(call).includes("maxY") && !isScroll(call) && !isPlacesRead(call);
	const isTry = (call) => call.name === "highlight_text";
	const isQuestion = (call) => call.name === "check_still_shown";
	const START = { x: 0, y: 640, places: [{ path: [1, 0, 3], top: 120, left: 0 }] };
	const TALL = { scrollX: 0, scrollY: START.y, innerHeight: 800, scrollHeight: 8000, maxY: 7200 };
	const tab = { id: 7, windowId: 3, active: true, title: "A long article", url: "https://example.test/article" };

	// "showsAt(y, page)": the page's text with the window at y; y is null until
	// the page is first scrolled, "page.since" is when it came to that place, and
	// "page.document" the document the tab shows. "markable(text, y)": false for
	// text the page holds and cannot mark there. "answer(args, all)": the page's
	// answer to a question, when it is not the plain one. "windowShows(y)": what
	// the window shows that shares some words with a passage. "closed": the restore
	// opens the page. "list": the page draws only the rows near its window. It drops
	// the marks with the rows, so it ends where the last one was found.
	const restore = async ({ marks, showsAt, windowShows = () => [], markable = () => true, answer = null, metrics = () => TALL, artifact = false, closed = false, list = false, breaksAfter = Infinity, readersPage = false }) => {
		installChromeStorageStub();
		const page = { y: null, placed: [], marks: new Map(), at: START.y, since: 0, document: 1 };
		const holds = (text) => compact(showsAt(page.y, page)).includes(compact(text));
		const text = () => ({ opened: page.document, age: closed ? 0 : 60_000, text: [showsAt(page.y, page).length] });
		const moveTo = (y) => {
			page.at = page.y = y;
			page.since = Date.now();
			if (list) for (const [id, text] of page.marks) if (!holds(text)) page.marks.delete(id);
		};
		const host = createReplayHost({
			tabs: [closed ? { ...tab, id: 5, title: "Another page", url: "https://example.test/other" } : tab],
			navigateTabId: tab.id,
			navigateTitle: tab.title,
			strictTabIds: true,
			rejectHighlightText: (text, args) => {
				const around = args.anchor?.textQuote;
				const byContext = Boolean(around?.prefix && around?.suffix) && holds(around.prefix) && holds(around.suffix);
				return !byContext && !(holds(text) && markable(text, page.y));
			},
			highlightAnnotationId: (text) => {
				page.placed.push({ text, y: page.y });
				page.marks.set(`put-back-${page.placed.length}`, text);
				return `put-back-${page.placed.length}`;
			},
			runJsResult: (args) => {
				const call = { name: "run_js", args };
				if (isWindowRead(call)) return { candidates: windowShows(page.y) };
				if (expressionOf(call).includes("replay-source-presence")) return { present: false, reason: "empty" };
				if (isPlacesRestore(call)) {
					moveTo(JSON.parse(/const saved = (\{.*\});/.exec(expressionOf(call))[1]).y);
					return { x: START.x, y: page.at };
				}
				if (isPlacesRead(call)) return START;
				if (isScroll(call)) {
					moveTo(scrolledTo(call));
				}
				return isMeasure(call) ? metrics(page) : text();
			},
		});
		const runCommand = host.runCommand.bind(host);
		host.runCommand = async (name, args = {}) => {
			if (name === "navigate") page.since = Date.now();
			// A place is stayed at for a moment, as in a browser.
			if (isScroll({ name, args })) {
				await new Promise((resolve) => setTimeout(resolve, 140));
				if (Number(/performance\.timeOrigin === (\d+)/.exec(args.expression)[1]) !== page.document) {
					host.calls.push({ name, args });
					return { tab, result: null };
				}
			}
			if (host.calls.length >= breaksAfter) {
				host.calls.push({ name, args });
				throw new Error("No tab with id: 7.");
			}
			if (name !== "check_still_shown") return await runCommand(name, args);
			host.calls.push({ name, args });
			assert.ok(args.items.length <= 60, "a page answers 60 items at once");
			const all = () => ({ known: true, items: args.items.map((item) => ({ key: item.key, marked: page.marks.has(item.annotationId), found: item.pieces.filter(holds).length, pieces: item.pieces.length })) });
			return answer ? await answer(args, all, page) : all();
		};
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-1", aiApiKey: "test", authMode: "api-key" });
		const data = globalThis.chrome.storage.local.data;
		const session = data.onhandBrowserSessions[data.onhandBrowserRuntime.currentSessionId];
		const ids = marks.map((_mark, index) => `saved-${index}`);
		session.artifactIds = artifact ? ["artifact_article"] : [];
		session.pageActions = artifact
			? []
			: marks.flatMap((mark, index) => [
				{ key: `highlight:${ids[index]}`, type: "annotation", label: "Highlighted text", citationText: mark.text, tabId: 7, title: tab.title, url: tab.url, annotationId: ids[index], ...(mark.anchor ? { anchor: mark.anchor } : {}), ...(mark.pdfAnchor ? { pdfAnchor: mark.pdfAnchor } : {}) },
				...(mark.note ? [{ key: `note:${ids[index]}`, type: "note", label: "Note", citationText: mark.note, tabId: 7, title: tab.title, url: tab.url, annotationId: ids[index] }] : []),
			]);
		if (artifact) {
			data.onhandBrowserArtifacts = {
				artifact_article: { id: "artifact_article", sessionId: session.id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tab, page: { title: tab.title, url: tab.url, annotations: marks.map((mark, index) => ({ annotationId: ids[index], kind: "inline", matchedText: mark.text, ...(mark.anchor ? { anchor: mark.anchor } : {}) })) } },
			};
		}
		const run = async () => {
			const from = host.calls.length;
			const result = await runtime.restoreSession();
			const calls = host.calls.slice(from);
			for (const call of calls.filter((entry) => isTry(entry) || entry.name === "show_note")) assert.equal(call.args.scrollIntoView, false, `${call.name} must not move the page`);
			return { page: result.restoredPages[0], restored: result.restored[0], placed: page.placed, calls, endedAt: page.at, left: [...page.marks.values()] };
		};
		const first = await run();
		if (!readersPage && !list && breaksAfter === Infinity) assert.equal(first.endedAt, START.y, "the page ends where it was");
		return { ...first, again: async () => { page.y = null; page.placed = []; page.marks.clear(); answer = null; return await run(); } };
	};
	const count = (calls, is) => calls.filter(is).length;

	const SENTENCES = [
		"Barnacle counts at the northern station doubled between the spring and autumn surveys.",
		"A sheltered gully kept its limpets through the storm while the open ledge lost most of them.",
		"Volunteers measured salinity twice a day with instruments borrowed from the harbour office.",
		"The oldest quadrat has been photographed from the same bolt since nineteen eighty seven.",
		"Mussels settle first where the rock is rough and only later spread across smooth faces.",
		"Funding for the shore survey runs out in March unless the council renews its grant.",
		"Whelks drill through younger shells and leave a neat round hole near the hinge.",
		"Seaweed cover hides small crabs from gulls during the lowest tides of the month.",
		"Warm winters brought two southern species that nobody had recorded there before.",
		"Each transect starts at the painted ring and follows a compass bearing to the water.",
	];
	const LOST = [
		"Quarterly earnings beat every analyst forecast despite weaker overseas demand for tractors.",
		"The orchestra rehearsed Mahler in a disused hangar because the hall had flooded overnight.",
		"Bakers who chill their dough overnight report a deeper crust and more even crumb.",
	];
	const article = SENTENCES.join(" ");
	const marksOf = (texts, more = {}) => texts.map((text) => ({ text, ...more }));
	// A page that holds text only near the window.
	const near = (y) => SENTENCES.filter((_sentence, index) => Math.abs(index * 800 - (y ?? START.y)) <= 500).join(" ");

	// Nothing is lost: one try for each mark, and nothing else is asked of the page.
	{
		const { page, calls } = await restore({ marks: marksOf(SENTENCES), showsAt: () => article });
		assert.equal(page.restoredAnnotations, SENTENCES.length);
		assert.equal(page.failedCount, 0);
		assert.equal(count(calls, isTry), SENTENCES.length);
		assert.equal(count(calls, isQuestion), 0, "the page is asked nothing");
		assert.equal(count(calls, (call) => call.name === "run_js"), 0, "and not measured or scrolled");
	}

	// Three of ten are gone. One look through the page serves all three, and
	// no wording is tried that the page does not hold.
	for (const artifact of [false, true]) {
		const { page, calls } = await restore({ marks: marksOf([...LOST, ...SENTENCES.slice(0, 7)], { note: "Why it matters." }), showsAt: () => article, artifact });
		const one = await restore({ marks: marksOf(LOST.slice(0, 1)), showsAt: () => article, artifact });
		assert.equal(page.restoredAnnotations, 7, "every mark that is there is back");
		assert.equal(count(calls, isTry), 10, "each mark is tried once");
		assert.equal(count(calls, isScroll), count(one.calls, isScroll), "three lost marks scroll the page as often as one");
		const scrolls = count(calls, isScroll);
		assert.ok(scrolls >= 10 && scrolls <= 21, `the page is looked through: ${scrolls} places`);
		assert.equal(count(calls, isQuestion), 3 + scrolls + 1, "one question for each on the page as it is, then one for all at each place and after a wait at the last one");
		assert.ok(count(calls, isTextRead) <= 12, "its text stays the same, so it is waited for only there");
		assert.equal(count(calls, isPlacesRead), 1);
		assert.equal(count(calls, isPlacesRestore), 1, "and the page is put back");
		assert.ok(calls.findLastIndex(isPlacesRestore) > calls.findLastIndex(isScroll), "after the last scroll");
		assert.ok(expressionOf(calls.findLast(isPlacesRestore)).includes(JSON.stringify(START)), "to where it was");
		assert.deepEqual(page.failures, LOST.map((text) => `Saved source text is not currently loaded in this page: ${text.length > 96 ? `${text.slice(0, 95)}…` : text}`), "in the order they were saved");
	}

	// All of them are gone, and more wordings than one question can hold.
	{
		const many = Array.from({ length: 24 }, (_entry, index) => `${LOST[index % 3]} This is remark number ${index} of a longer passage that the page never had at all.`);
		const { page, calls } = await restore({ marks: marksOf(many), showsAt: () => article });
		assert.equal(page.restoredAnnotations, 0);
		assert.equal(page.failedCount, many.length);
		assert.equal(count(calls, isTry), many.length);
		assert.ok(count(calls, isScroll) <= 21, "still one look through the page");
	}

	// A passage that changed a little is found on the page as it is, by the
	// part that is still there, as before.
	{
		const edited = article.replace("doubled between the spring", "rose sharply between the spring");
		const { page, calls, placed } = await restore({ marks: marksOf(SENTENCES), showsAt: () => edited });
		assert.equal(page.restoredAnnotations, SENTENCES.length);
		assert.equal(count(calls, isScroll), 0, "without scrolling");
		assert.ok(SENTENCES[0].includes(placed[0].text) && placed[0].text !== SENTENCES[0], "a part of the changed sentence is marked, in its turn");
		assert.equal(count(calls, isQuestion), 1);
		assert.equal(count(calls, isTry), SENTENCES.length + 1, "the first part the page holds is the one tried");
	}

	// A sentence with changes all through it is found by what the window shows.
	// Other text that shares a few words with a passage is not marked for it.
	{
		const changed = "The first quadrat has been sketched from the same rock since nineteen eighty nine.";
		const edited = article.replace(SENTENCES[3], changed);
		const other = "The council says the survey of spring storms has been moved to March.";
		const windowShows = (y) => (y !== null && Math.abs(y - 2400) < 500 ? [other, changed] : [other, SENTENCES[5]]);
		const { page, calls, placed } = await restore({ marks: marksOf([LOST[1], SENTENCES[3]]), showsAt: () => edited, windowShows });
		assert.deepEqual(placed.map((entry) => entry.text), [changed]);
		assert.equal(page.failedCount, 1, "the lost one is reported, not put on other text");
		assert.equal(count(calls, isTry), 3);
		assert.ok(count(calls, isWindowRead) <= 21, "only for the one whose words are still about");
	}

	// A page that holds text only near the window. Every mark is found, with its
	// note, and the page is put back. For the one that is lost the page is gone
	// through once more: its text might have come late.
	{
		const { page, calls, placed } = await restore({ marks: marksOf([...SENTENCES, LOST[0]], { note: "Why it matters." }), showsAt: near });
		assert.equal(page.restoredAnnotations, SENTENCES.length);
		assert.equal(page.restoredNotes, SENTENCES.length);
		assert.equal(page.failedCount, 1);
		assert.deepEqual(placed.map((entry) => entry.text).sort(), [...SENTENCES].sort(), "each is marked whole");
		assert.ok(count(calls, isScroll) <= 2 * 21);
		assert.equal(count(calls, isPlacesRestore), 1);
	}
	// A list that also drops the marks with the rows it no longer draws. The page
	// stays at the last one found, as before, and that mark is there with its note.
	{
		const { page, calls, endedAt, left } = await restore({ marks: marksOf([LOST[0], SENTENCES[1], SENTENCES[6]], { note: "Why it matters." }), showsAt: near, list: true });
		assert.equal(page.restoredAnnotations, 2, "a mark put back twice is counted once");
		assert.equal(page.restoredNotes, 2);
		assert.equal(page.failedCount, 1);
		assert.ok(Math.abs(endedAt - 4800) <= 500, `the page stays at the last one: ${endedAt}`);
		assert.deepEqual(left, [SENTENCES[6]]);
		assert.equal(calls.findLast(isTry).args.text, SENTENCES[6]);
		assert.ok(calls.findLastIndex((call) => call.name === "show_note") > calls.findLastIndex(isTry), "its note comes back with it");
		// Marks that stood in the window at the start are back there after a look
		// for one that is lost.
		const start = await restore({ marks: marksOf([SENTENCES[1], LOST[0]], { note: "Why it matters." }), showsAt: near, list: true });
		assert.equal(start.endedAt, START.y);
		assert.deepEqual(start.left, [SENTENCES[1]]);
		assert.equal(start.page.restoredAnnotations, 1);
	}
	// The same page, when its text comes half a second after it is scrolled to.
	{
		const late = (y, page) => (y === null || Date.now() - page.since > 500 ? near(y) : "");
		const { page, calls, placed } = await restore({ marks: marksOf([...SENTENCES, LOST[0]]), showsAt: late });
		assert.equal(page.restoredAnnotations, SENTENCES.length, "each place is waited at until its text is there");
		assert.deepEqual(placed.map((entry) => entry.text).sort(), [...SENTENCES].sort());
		assert.ok(count(calls, isScroll) <= 2 * 21);
	}
	// A page that adds text at its end when it is scrolled there, again and again.
	{
		const partsUpTo = (most) => (page) => {
			if (page.due && Date.now() > page.due) Object.assign(page, { parts: Math.min(most, page.parts + 2), due: 0 });
			page.parts ||= 2;
			if (!page.due && page.y >= 1000 * page.parts - 800) page.due = Date.now() + 500;
			return page.parts;
		};
		const feed = (parts) => ({ showsAt: (_y, page) => `${SENTENCES.slice(0, parts(page)).join(" ")}${" And so on.".repeat(20 * parts(page))}`, metrics: (page) => ({ ...TALL, scrollHeight: 1000 * parts(page), maxY: 1000 * parts(page) - 800 }) });
		const { page, calls } = await restore({ marks: marksOf([...SENTENCES, LOST[0]]), ...feed(partsUpTo(10)) });
		assert.equal(page.restoredAnnotations, SENTENCES.length, "it is followed down to its end");
		assert.equal(page.failedCount, 1);
		assert.equal(count(calls, isPlacesRestore), 1);
		const endless = await restore({ marks: marksOf(LOST), ...feed(partsUpTo(Infinity)) });
		assert.equal(endless.page.failedCount, 3, "one without an end is left after a while");
		assert.ok(count(endless.calls, isTextRead) <= 202, `${count(endless.calls, isTextRead)} looks for late text`);
		assert.equal(count(endless.calls, isPlacesRestore), 1);
	}
	// A page the restore has just opened gets its text after five seconds.
	{
		const opened = Date.now();
		const loaded = () => Date.now() - opened > 5000;
		const { page, calls } = await restore({ marks: marksOf(SENTENCES), showsAt: () => (loaded() ? article : "Loading"), metrics: () => (loaded() ? TALL : { ...TALL, scrollY: 0, maxY: 0 }), closed: true, readersPage: true });
		assert.equal(page.restoredAnnotations, SENTENCES.length);
		assert.deepEqual(calls.filter(isScroll).map(scrolledTo), [0], "it is waited for, not scrolled about");
		assert.equal(count(calls, isTry), 2 * SENTENCES.length, "each mark is tried again once its text is there");
	}
	// Its link leads on to another page after a second, and that one gets its text
	// after five more.
	{
		const opened = Date.now();
		const showsAt = (_y, page) => {
			const age = Date.now() - opened;
			if (age > 1000) page.document = 2;
			return age > 6000 ? article : age > 1000 ? "Loading" : "One moment";
		};
		const { page } = await restore({ marks: marksOf(SENTENCES), showsAt, metrics: () => (Date.now() - opened > 6000 ? TALL : { ...TALL, scrollY: 0, maxY: 0 }), closed: true, readersPage: true });
		assert.equal(page.restoredAnnotations, SENTENCES.length, "the page it leads to is the one that is waited for");
	}
	// The tab goes to another page: that one is not scrolled.
	{
		const { page, calls, endedAt } = await restore({
			marks: marksOf(LOST),
			showsAt: (y, page) => {
				if (y !== null && y > 2000) page.document = 2;
				return article;
			},
			readersPage: true,
		});
		assert.equal(page.failedCount, 3);
		assert.ok(endedAt > 2000 && count(calls, isScroll) < 10, "the look ends");
		assert.equal(count(calls, isPlacesRestore), 0);
	}
	// A mark found late keeps its place among the results.
	{
		const saved = [SENTENCES[9], SENTENCES[1], LOST[0], SENTENCES[6], SENTENCES[0]];
		const { restored, placed } = await restore({ marks: marksOf(saved), showsAt: near, artifact: true });
		assert.notEqual(placed[0].text, saved[0], "the first one is found late");
		assert.deepEqual(restored.annotationResults.map((entry) => entry.matchedText), saved);
		assert.deepEqual(restored.restoredTargets.map((entry) => entry.matchedText), saved.filter((text) => text !== LOST[0]));
	}
	// Once the last one is found, the look ends.
	{
		const { calls } = await restore({ marks: marksOf([SENTENCES[0]]), showsAt: (y) => (y === null ? "Loading" : article) });
		assert.equal(count(calls, isScroll), 1);
		assert.equal(count(calls, isPlacesRestore), 1);
	}
	// Text that loads changed, between words that did not change: the words
	// around the mark place it.
	{
		const anchor = { surface: "html", textQuote: { exact: SENTENCES[1], prefix: SENTENCES[0], suffix: SENTENCES[2] }, occurrence: 1 };
		const { page, calls } = await restore({ marks: [{ text: SENTENCES[1], anchor }], showsAt: (y) => (y !== null && y > 3000 ? `${SENTENCES[0]} It was rewritten. ${SENTENCES[2]}` : "Loading") });
		assert.equal(page.restoredAnnotations, 1);
		assert.equal(count(calls, isTry), 2);
	}
	// Text that is in the page from the start and shows only once scrolled to.
	{
		const { page, calls } = await restore({ marks: marksOf([SENTENCES[4]]), showsAt: () => article, markable: (_text, y) => y !== null && Math.abs(y - 4400) < 500 });
		assert.equal(page.restoredAnnotations, 1);
		const tries = count(calls, isTry);
		assert.ok(tries <= 18 + 21, `each wording once, then one at each place: ${tries}`);
	}

	// The page could not say, or not for its frames: every wording is tried at
	// every place, as it always was.
	const doubts = {
		unanswered: () => { throw new Error("Timed out asking the page what it still shows"); },
		unknown: () => ({ known: false, items: [] }),
		unsure: (_args, all) => ({ known: true, items: all().items.map((item) => ({ ...item, found: 0, unsure: true })) }),
	};
	for (const [name, answer] of Object.entries(doubts)) {
		// Nor can it say whether the mark is still there: the page stays at it.
		const found = await restore({ marks: marksOf([SENTENCES[8]]), showsAt: (y) => (y !== null && y > 5000 ? SENTENCES[8].replace("southern", "tropical") : "Loading"), answer, list: true });
		assert.equal(found.page.restoredAnnotations, 1, `${name}: found by a part of it at the place that has it`);
		assert.equal(found.left.length, 1, "and still marked at the end");
		const lost = await restore({ marks: marksOf([LOST[0]]), showsAt: () => article, answer });
		const scrolls = count(lost.calls, isScroll);
		assert.ok(count(lost.calls, isTry) > scrolls * 5, `${name}: every wording at every place`);
		assert.equal(count(lost.calls, isPlacesRestore), 1);
	}

	// The reader scrolls while the page is looked through: it is theirs from
	// then on. It is not scrolled again, and not put back. The marks further
	// down are reported as missing, and restoring once more finds them.
	{
		const answer = (_args, all, page) => ({ ...all(), pageMove: page.y !== null && page.y > 2000 ? { pageMoved: false, pageHeld: "reader" } : { pageMoved: true } });
		const { page, calls, endedAt, again } = await restore({ marks: marksOf([SENTENCES[0], SENTENCES[5]]), showsAt: near, answer, readersPage: true });
		assert.equal(page.restoredAnnotations, 1);
		assert.deepEqual(page.failures, [`Saved source text is not currently loaded in this page: ${SENTENCES[5]}`], "the panel says which one is missing");
		assert.ok(endedAt > 2000 && count(calls, isScroll) < 10, "the look stops at that place");
		assert.equal(count(calls, isPlacesRestore), 0);
		for (const question of calls.filter(isQuestion)) assert.ok(question.args.pageMove.since > 0, "each question says since when");
		const second = await again();
		assert.equal(second.page.restoredAnnotations, 2);
		assert.equal(second.page.failedCount, 0);
		// Text that is still on its way to that place is waited for.
		const late = (y, page) => (y === null || Date.now() - page.since > 700 ? near(y) : "");
		const there = await restore({ marks: marksOf([SENTENCES[3], SENTENCES[9]]), showsAt: late, answer, readersPage: true });
		assert.deepEqual(there.placed.map((entry) => entry.text), [SENTENCES[9]]);
		assert.equal(there.page.failedCount, 1);
		assert.equal(there.endedAt, 7200, "where the reader took over");
		// The reader takes over once the page is back at its place: it is not
		// scrolled to a mark that a list has dropped.
		const back = (args, all) => ({ ...all(), pageMove: args.items.every((item) => item.annotationId) ? { pageMoved: false, pageHeld: "reader" } : { pageMoved: true } });
		const kept = await restore({ marks: marksOf([SENTENCES[6]]), showsAt: near, answer: back, list: true });
		assert.equal(kept.endedAt, START.y);
	}

	// A PDF's mark goes by its own anchor, and is not asked about.
	{
		const pdfAnchor = { surface: "pdf", pageNumber: 3, matchedText: SENTENCES[0] };
		const { page, calls } = await restore({ marks: [{ text: SENTENCES[0], pdfAnchor }], showsAt: () => article });
		assert.equal(page.restoredAnnotations, 1);
		assert.deepEqual(calls.filter(isTry).map((call) => call.args.pdfAnchor), [pdfAnchor]);
		assert.equal(count(calls, isQuestion), 0);
	}

	// The tab is closed on the way: the marks still missing are reported, and
	// nothing hangs.
	{
		const { page } = await restore({ marks: marksOf([...SENTENCES.slice(0, 3), ...LOST]), showsAt: () => article, breaksAfter: 16 });
		assert.equal(page.restoredAnnotations, 3);
		assert.equal(page.failedCount, 3);
	}

	console.log("Restoring a session whose page lost some marks passed");
}
