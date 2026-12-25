import assert from "node:assert/strict";

// GOOD TEST: failed on each of eleven faults put in on purpose, 2026-12.
// A follow-up answer jumps to a highlight of an earlier answer, and the page
// no longer has that mark. The session kept the mark's text, so it is put
// back. Every wording of that text used to be tried on the page, then again at
// each place of a scroll through it, for up to eight seconds: a mark whose
// words the page had replaced took that long to be reported gone, the reader's
// page was left wherever the limit ran out, and on a list that holds text only
// near the window the limit ran out before a mark far down it was reached.
//
// Now the page is asked first. It is scrolled only when its text holds none of
// the mark's words and this answer may move it; each place is asked before any
// wording is tried there; and a scan that finds nothing puts the page back.
export async function runMissingMarkRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	if (!createReplayHost || !waitForRuntimeCompletion) {
		console.log("A jump to a mark the page lost passed (whole answers not run)");
		return;
	}
	installChromeStorageStub();
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");

	const expressionOf = (call) => (call.name === "run_js" ? String(call.args.expression || "") : "");
	const isScroll = (call) => expressionOf(call).includes("const targetY");
	const isPlacesRead = (call) => expressionOf(call).includes('restoreProbe = "scroll-places"');
	const isPlacesRestore = (call) => expressionOf(call).includes('restoreProbe = "scroll-places-restore"');
	const isWindowLook = (call) => expressionOf(call).includes("visible-replay-text-candidates");
	const isMeasure = (call) => expressionOf(call).includes("maxY");
	const isTry = (call) => call.name === "highlight_text";
	const isPassage = (call) => call.name === "check_still_shown" && call.args.items?.[0]?.key === "passage";
	const SAVED = { x: 0, y: 640, places: [{ path: [1, 0, 3], top: 120, left: 0 }] };
	const PUT_BACK = "put-back-highlight";
	const clock = { ahead: 0 };

	// The first answer marks a passage; the page then loses the mark; the
	// follow-up jumps to it. "pageAnswers(args, ask)" is the page's answer to a
	// question about the mark's words: ask.kind is "first" (before anything is
	// scrolled), "place" (one at each place of a scan) or "after" (once the
	// look has failed), and ask.place counts the places from 1.
	// "landsAfterScrolls": the mark's text can be marked again once the page
	// has been scrolled that many times (0: on the page as it is; null: never).
	// A mark placed without moving the page says so, as the page's own do.
	const runJump = async ({ pageAnswers, landsAfterScrolls = null, tabMore = {}, markedText = "", scrollTakesMs = 0 }) => {
		installChromeStorageStub();
		const tab = { id: 7, windowId: 3, active: true, title: "Replay smoke page", url: "https://example.test/replay-smoke", ...tabMore };
		const page = { lost: false, lostAt: 0, putBack: false, places: 0 };
		const sinceLost = (calls) => calls.slice(page.lostAt);
		const host = createReplayHost({
			tabs: [tab],
			strictTabIds: true,
			rejectHighlightText: (_text, _args, calls) => page.lost && !(landsAfterScrolls !== null && sinceLost(calls).filter(isScroll).length >= landsAfterScrolls),
			highlightAnnotationId: () => (page.lost ? PUT_BACK : "smoke-highlight"),
			runJsResult: (args) => {
				const expression = String(args.expression || "");
				if (expression.includes("visible-replay-text-candidates")) return { candidates: [] };
				if (expression.includes("replay-source-presence")) return { present: false, reason: "empty" };
				if (expression.includes('restoreProbe = "scroll-places-restore"')) return { x: SAVED.x, y: SAVED.y };
				if (expression.includes('restoreProbe = "scroll-places"')) return SAVED;
				if (expression.includes("maxY")) return { scrollX: 0, scrollY: 640, innerHeight: 800, scrollHeight: 8000, maxY: 7200 };
				return true;
			},
		});
		const runCommand = host.runCommand.bind(host);
		host.runCommand = async (name, args = {}) => {
			if (page.lost && name === "scroll_to_annotation" && !(page.putBack && args.annotationId === PUT_BACK)) {
				host.calls.push({ name, args });
				throw new Error(`No annotation found with id: ${args.annotationId}`);
			}
			if (name === "check_still_shown") {
				host.calls.push({ name, args });
				const all = (found) => ({ known: true, items: args.items.map((item) => ({ key: item.key, marked: false, found: found ? item.pieces.length : 0, pieces: item.pieces.length })) });
				if (!page.lost) return all(true);
				if (args.items?.[0]?.key !== "passage") return all(false);
				const scrolled = sinceLost(host.calls).some(isScroll);
				const kind = !scrolled ? "first" : args.items[0].frame === true ? "place" : "after";
				if (kind === "place") page.places += 1;
				return await pageAnswers(args, { kind, place: page.places, all });
			}
			// A slow page, without the wait: the clock moves on with each scroll.
			if (page.lost && scrollTakesMs && isScroll({ name, args })) clock.ahead += scrollTakesMs;
			const result = await runCommand(name, args);
			if (!page.lost && markedText && name === "highlight_text") return { ...result, annotation: { ...result.annotation, matchedText: markedText } };
			if (page.lost && name === "highlight_text") {
				page.putBack = true;
				return { ...result, annotation: { ...result.annotation, ...(args.scrollIntoView === false ? { pageMoved: false } : {}) } };
			}
			return result;
		};
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-learning-1", aiApiKey: "test", authMode: "api-key", learningMode: true });
		await runtime.submitPrompt({ prompt: "Teach this page concept in Learning Mode.", displayPrompt: "learning smoke", attachments: [], learningMode: true });
		const taught = await waitForRuntimeCompletion(runtime);
		assert.equal(taught?.activeRequestId, null, "the first answer did not finish");
		page.lost = true;
		page.lostAt = host.calls.length;
		const startedAt = Date.now();
		await runtime.submitPrompt({
			prompt: "I think the Alpha smoke content plays the role of confirming extraction works.",
			displayPrompt: "I think the Alpha smoke content plays the role of confirming extraction works.",
			sessionId: taught.currentSession.sessionId,
			attachments: [],
			learningMode: true,
		});
		// The wait goes by the same clock that a slow page moves on.
		const answered = await waitForRuntimeCompletion(runtime, 10000 + 10 * scrollTakesMs);
		assert.equal(answered?.activeRequestId, null, "the follow-up did not finish");
		const trace = (answered.turns.at(-1).toolTraces || []).find((entry) => entry.toolName === "browser_scroll_to_annotation");
		assert.ok(trace, "the jump keeps a trace");
		const calls = sinceLost(host.calls);
		// What the put-back did: from the jump that missed to the end.
		const from = calls.findIndex((call) => call.name === "scroll_to_annotation");
		return { trace, calls: from >= 0 ? calls.slice(from) : calls, tookMs: Date.now() - startedAt, reply: String(answered.turns.at(-1).reply || "") };
	};
	const reasons = (trace) => test.summarizeToolReliabilityForTest([], [], [{ toolName: "browser_scroll_to_annotation", state: "error", error: trace.error, duration_ms: 20 }]).tool_failure_reasons;
	const GONE = /^Annotation not found: smoke-highlight\. That highlight was on content this page no longer shows: the page has changed under the same address since it was made\./;

	const none = (_args, ask) => ask.all(false);
	const some = (_args, ask) => ask.all(true);

	// The page replaced its content under the same address: none of the mark's
	// words are there. It is looked through once, each place asked and no
	// wording tried, then put back where the reader had it and the miss says
	// the mark is gone.
	{
		const { trace, calls, tookMs, reply } = await runJump({ pageAnswers: none });
		assert.equal(trace.state, "error");
		assert.match(trace.error, GONE);
		assert.equal(reasons(trace), "scroll_to_annotation:stale_mark*1");
		const first = calls.find(isPassage);
		assert.ok(first, "the page is asked");
		assert.ok(calls.indexOf(first) < calls.findIndex(isMeasure), "before it is measured for a scan");
		assert.ok(calls.indexOf(first) < calls.findIndex(isScroll), "and before any scrolling");
		assert.deepEqual(first.args.items, [{ key: "passage", pieces: ["Alpha smoke content"], frame: true }], "about the mark's words, in its frames too");
		assert.equal(typeof first.args.pageMove?.turn, "string", "with the answer the jump is for");
		assert.equal(calls.filter(isPlacesRead).length, 1, "where the reader was is read once");
		assert.ok(calls.findIndex(isPlacesRead) < calls.findIndex(isScroll), "before the first scroll");
		const scrolls = calls.filter(isScroll).length;
		assert.ok(scrolls >= 10, `the scan went to ${scrolls} places of a page nine windows tall`);
		const placeQuestions = calls.filter((call) => isPassage(call) && !call.args.pageMove && call.args.items[0].frame === true);
		assert.equal(placeQuestions.length, scrolls, "one question at each place");
		assert.equal(calls.some(isTry), false, "no wording is tried on a page that holds none of the mark's words");
		assert.equal(calls.some(isWindowLook), false, "and what the window shows is not searched for something like them");
		const restores = calls.filter(isPlacesRestore);
		assert.equal(restores.length, 1, "the page is put back once");
		assert.ok(calls.indexOf(restores[0]) > calls.findLastIndex(isScroll), "after the last scroll");
		assert.ok(restores[0].args.expression.includes(JSON.stringify(SAVED)), "to exactly where it was");
		assert.equal(calls.filter((call) => call.name === "scroll_to_annotation").length, 1, "nothing was put back, so nothing more is jumped to");
		assert.ok(tookMs < 4000, `the miss took ${tookMs} ms`);
		assert.ok(reply.length > 0, "the follow-up still answers");
	}

	// A reload dropped the mark and the words are still there: the mark is put
	// back on the page as it is and jumped to, with no scrolling.
	{
		const { trace, calls } = await runJump({ pageAnswers: some, landsAfterScrolls: 0 });
		assert.equal(trace.state, "complete");
		assert.equal(calls.some(isScroll), false, "no scrolling for words the page holds");
		assert.equal(calls.some(isMeasure), false);
		assert.equal(calls.some(isPlacesRead), false);
		assert.equal(calls.filter(isTry).length, 1, "the mark's text is marked again");
		assert.equal(calls.find(isTry).args.scrollIntoView, false, "without moving the page: the jump does that");
		const jumps = calls.filter((call) => call.name === "scroll_to_annotation");
		assert.deepEqual(jumps.map((call) => call.args.annotationId), ["smoke-highlight", PUT_BACK], "then the jump goes to the mark that was put back");
		assert.equal(typeof jumps[1].args.pageMove?.turn, "string", "under the answer's rule for moving the page");
		assert.match(String(trace.resultSummary), new RegExp(`${PUT_BACK}.*same source highlight as smoke-highlight`));
	}

	// The words are there and still cannot be marked: scrolling brings nothing
	// more, and the page's own miss stands.
	{
		const { trace, calls } = await runJump({ pageAnswers: some });
		assert.equal(trace.state, "error");
		assert.match(trace.error, /^No annotation found with id: smoke-highlight/);
		assert.equal(calls.some(isScroll), false);
		assert.equal(calls.some(isPlacesRead), false);
		assert.ok(calls.some(isTry), "the page as it is was tried");
	}

	// ONH-83: only some of the words are there, as on a list of rows that read
	// alike. The whole passage is looked for through the page, and no place is
	// tried that holds only some of it.
	const part = (args, found) => ({ known: true, items: args.items.map((item) => ({ key: item.key, found, pieces: item.pieces.length + (found ? 1 : 0) })) });
	{
		const { trace, calls } = await runJump({ pageAnswers: (args, ask) => (ask.kind === "place" && ask.place >= 4 ? ask.all(true) : ask.kind === "place" ? ask.all(false) : part(args, 1)), landsAfterScrolls: 4 });
		assert.equal(trace.state, "complete");
		assert.equal(calls.filter(isScroll).length, 4, "looked for where the whole of it is");
		assert.ok(calls.filter(isTry).every((call) => call.args.text === "Alpha smoke content"), "whole");
		assert.equal(calls.filter(isTry).length, 2, "on the page as it is, then at that place");
		assert.equal(calls.some(isPlacesRestore), false, "and the page stays there");
	}
	{
		const { trace, calls } = await runJump({ pageAnswers: (args, ask) => (ask.kind === "place" ? ask.all(false) : part(args, 1)) });
		assert.equal(trace.state, "error");
		assert.match(trace.error, /^No annotation found with id: smoke-highlight/, "some words are there: not reported as gone");
		assert.equal(calls.filter(isPlacesRestore).length, 1, "the page is put back");
	}
	{
		const { calls } = await runJump({ pageAnswers: (args) => ({ ...part(args, 1), pageMove: { pageMoved: false, pageHeld: "reader" } }) });
		assert.equal(calls.some(isScroll), false, "a page this answer may not move is not looked through");
	}
	// The mark was on one row of such a list. Every place shows rows that share
	// some of its words; only the fifth has all of them.
	const ROW = "Entry 46. At station 46 the barnacle count by the sandy gully was 33 at low water, against 11 the year before, and the survey team noted nothing unusual about the shore that morning.";
	const someOfRow = (args) => ({ known: true, items: args.items.map((item) => ({ key: item.key, marked: false, found: item.pieces.length - 1, pieces: item.pieces.length })) });
	{
		const { trace, calls } = await runJump({ markedText: ROW, pageAnswers: (args, ask) => (ask.kind === "place" && ask.place >= 5 ? ask.all(true) : someOfRow(args)), landsAfterScrolls: 5 });
		assert.equal(trace.state, "complete");
		assert.ok(calls.find(isPassage).args.items[0].pieces.length > 1, "the row is asked about in several pieces");
		assert.equal(calls.filter(isScroll).length, 5);
		assert.equal(calls.filter(isTry).length, 2, "a place with only some of the row is not tried");
		assert.ok(calls.filter(isTry).every((call) => call.args.text === ROW), "and no part of the row is taken for it");
	}
	{
		const NOTE = "Station 46 had 33 barnacles at low water. The survey team noted nothing unusual about the shore that morning and went home early.";
		const { trace, calls } = await runJump({ markedText: NOTE, pageAnswers: (args) => someOfRow(args) });
		assert.equal(trace.state, "error", "the whole of it is nowhere");
		const tried = calls.filter(isTry).map((call) => call.args.text);
		assert.ok(tried.some((text) => text !== NOTE), "parts of it are tried on the page as it is, once the whole was looked for");
		assert.ok(calls.findIndex((call) => isTry(call) && call.args.text !== NOTE) > calls.findLastIndex(isScroll));
		for (const text of tried) assert.ok(test.keepsNumbersOfForTest(NOTE, text), `a part without its numbers is not: ${text}`);
	}
	// On a slow page the look for the whole passage runs out of time. Parts of
	// it are still tried on the page as it is.
	{
		const SLOW = "Station 46 had 33 barnacles at low water. The survey team noted nothing unusual about the shore that morning and went home early.";
		const realNow = Date.now;
		clock.ahead = 0;
		Date.now = () => realNow() + clock.ahead;
		try {
			for (const scrollTakesMs of [2500, 9000]) {
				clock.ahead = 0;
				const { calls } = await runJump({ markedText: SLOW, pageAnswers: (args) => someOfRow(args), scrollTakesMs });
				const scrolls = calls.filter(isScroll).length;
				assert.ok(scrolls >= 1 && scrolls <= 3, `the look stops at its limit (${scrolls} places at ${scrollTakesMs} ms each)`);
				assert.ok(calls.findIndex((call) => isTry(call) && call.args.text !== SLOW) > calls.findLastIndex(isScroll), `parts are tried after it (${scrollTakesMs} ms a place)`);
			}
		} finally {
			Date.now = realNow;
		}
	}
	// A part of a passage stands for it only with the passage's numbers.
	assert.equal(test.keepsNumbersOfForTest("At station 3 the count was 91 at low water", "station 3 the count was 91"), true);
	assert.equal(test.keepsNumbersOfForTest("At station 3 the count was 91 at low water", "the count was 91 at low water"), false);
	assert.equal(test.keepsNumbersOfForTest("the count was 8", "the count was 83"), false);
	assert.equal(test.keepsNumbersOfForTest("from 3 to 5", "from 5 to 3"), false);
	assert.equal(test.keepsNumbersOfForTest("3. Mix the flour", "Mix the flour"), true, "a list number is not the passage's");
	assert.equal(test.keepsNumbersOfForTest("It grew in 1990.[3] Then it fell", "It grew in 1990. Then it fell"), true, "nor is a citation marker");

	// This answer may not move the page (the question was about selected text,
	// the reader has used the page since asking, or the answer has moved it
	// once): looking for the mark does not move it either.
	for (const pageHeld of ["selection", "reader", "moved"]) {
		const { trace, calls } = await runJump({ pageAnswers: (args, ask) => ({ ...ask.all(false), ...(args.pageMove ? { pageMove: { pageMoved: false, pageHeld } } : {}) }), landsAfterScrolls: 1 });
		assert.equal(calls.some(isScroll), false, `the page stays (${pageHeld})`);
		assert.equal(calls.some(isMeasure), false, pageHeld);
		assert.equal(calls.some(isTry), false, pageHeld);
		assert.equal(trace.state, "error", pageHeld);
		assert.match(trace.error, GONE, pageHeld);
	}

	// A list that holds text only near the window: the mark's row is in the
	// page again at the fifth place. The scan stops there, the mark is put
	// back and the page stays at that place (the row would leave the page
	// again if it went back), and the jump goes to the mark.
	{
		const { trace, calls } = await runJump({ pageAnswers: (_args, ask) => ask.all(ask.kind === "place" && ask.place >= 5), landsAfterScrolls: 5 });
		assert.equal(trace.state, "complete");
		assert.equal(calls.filter(isScroll).length, 5, "the scan stops where the page holds the mark's words");
		assert.equal(calls.filter(isTry).length, 1, "and they are marked there, nowhere before");
		assert.ok(calls.findIndex(isTry) > calls.findLastIndex(isScroll));
		assert.equal(calls.filter(isPlacesRead).length, 1);
		assert.equal(calls.some(isPlacesRestore), false, "the page is not taken back to where the row is not held");
		assert.deepEqual(calls.filter((call) => call.name === "scroll_to_annotation").map((call) => call.args.annotationId), ["smoke-highlight", PUT_BACK]);
		assert.ok(calls.findLastIndex((call) => call.name === "scroll_to_annotation") > calls.findIndex(isTry), "the jump comes last");
	}

	// The page cannot say what it holds: the whole look, as before, and a look
	// that finds nothing now puts the page back.
	for (const [label, pageAnswers] of [
		["the page cannot be asked", () => ({ known: false, items: [] })],
		["a frame did not answer", (args) => ({ known: true, items: args.items.map((item) => ({ key: item.key, found: 0, pieces: item.pieces.length, unsure: true })) })],
		["the check fails", () => { throw new Error("Page toolkit scripting timed out: checkStillShown"); }],
	]) {
		const { trace, calls } = await runJump({ pageAnswers });
		assert.equal(trace.state, "error", label);
		assert.match(trace.error, /^No annotation found with id: smoke-highlight/, `${label}: a doubt never reads as gone`);
		const scrolls = calls.filter(isScroll).length;
		assert.ok(scrolls >= 10, `${label}: the page is looked through (${scrolls} places)`);
		assert.ok(calls.filter(isTry).length > scrolls, `${label}: with the mark's text tried on the page as it is and at each place`);
		assert.ok(calls.findIndex(isTry) < calls.findIndex(isScroll), `${label}: the page as it is first`);
		assert.equal(calls.filter(isPlacesRead).length, 1, label);
		assert.equal(calls.filter(isPlacesRestore).length, 1, `${label}: the page is put back`);
		assert.ok(calls.findIndex(isPlacesRestore) > calls.findLastIndex(isScroll), label);
	}
	{
		const { trace, calls } = await runJump({ pageAnswers: () => ({ known: false, items: [] }), landsAfterScrolls: 3 });
		assert.equal(trace.state, "complete", "found on the way");
		assert.equal(calls.filter(isScroll).length, 3);
		assert.equal(calls.some(isPlacesRestore), false, "and the page stays where the mark was found");
	}

	// A page that is still loading is not asked first: an empty page would
	// read as one whose content was replaced.
	{
		const { trace, calls } = await runJump({ pageAnswers: none, landsAfterScrolls: 2, tabMore: { status: "loading" } });
		assert.equal(trace.state, "complete");
		assert.equal(calls.some(isPassage), false, "no question to a page that is loading");
		assert.ok(calls.findIndex(isTry) < calls.findIndex(isScroll), "the mark's text is tried as the page fills");
		assert.equal(calls.filter(isScroll).length, 2);
		const complete = await runJump({ pageAnswers: none, tabMore: { status: "complete" } });
		assert.ok(complete.calls.findIndex(isPassage) < complete.calls.findIndex(isScroll), "a loaded page is");
		assert.equal(complete.calls.some(isTry), false);
	}

	console.log("A jump to a mark the page lost: asked before it is scrolled, put back where the reader was, and found on a list that holds text only near the window passed");
}
