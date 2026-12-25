import assert from "node:assert/strict";

// GOOD TEST: caught, 2026-12: the page was searched twice for one highlight, and a quote was changed before the page was asked for it.
// A quote the model asks to highlight and the matcher does not find used to be
// looked for by scrolling the page, place by place, for up to eight seconds,
// on every question that asks where the page says something. The matcher
// already reads the whole document, so scrolling finds a quote only where a
// page puts text in as it is scrolled. Every other missed quote (words from a
// picture of the page, from another tab, in the model's own wording) cost the
// whole eight seconds and left the reader's page at its bottom or top.
//
// Now the page is asked first, and it is scrolled only when its text holds
// none of the quote, the model was given the quote as text of this page, and
// a mark for this answer may move the page. A scan that finds nothing puts the
// page back. A quote that was never page text gets a miss that says so.
export async function runMissedQuoteRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	installChromeStorageStub();
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const compact = (value) => String(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, "");

	// ---- What the answer being written has given the model as a tab's text ----
	{
		const held = test.requestHeldTextForTest;
		const tab = { id: 7, url: "https://curso.example.test/aula#topo", title: "Aula" };
		const request = {
			initialActiveTab: { id: 7, url: tab.url },
			initialBrowserContextText: "Active tab title: Aula\nVisible text snapshot:\nO calor flui do corpo quente para o frio.",
			initialSelection: { text: "a entropia do universo aumenta" },
			toolTraces: [
				{ toolName: "browser_extract_content", state: "complete", resultSummary: "Segundo a lei de Boyle o produto permanece constante.", resultDetails: { tab: { id: 7, url: tab.url } } },
				{ toolName: "browser_get_visible_text", state: "complete", resultSummary: "Texto de outra aba que não é desta página.", resultDetails: { tab: { id: 9, url: "https://outro.example.test/" } } },
				{ toolName: "browser_extract_content", state: "error", error: "timed out", resultSummary: "Uma leitura que falhou não deu texto algum.", resultDetails: { tab: { id: 7, url: tab.url } } },
				{ toolName: "browser_extract_content", state: "complete", resultSummary: "Lido pelo endereço da página, noutra aba.", resultDetails: { content: { url: "https://curso.example.test/aula" } } },
			],
			priorManagedTurn: { toolTraces: [{ toolName: "browser_get_visible_text", state: "complete", resultSummary: "Lido antes de a resposta ser retomada.", resultDetails: { tab: { id: 7, url: tab.url } } }] },
		};
		const text = held(request, tab);
		assert.ok(text.includes(compact("Segundo a lei de Boyle o produto permanece constante")), "a read of this tab");
		assert.ok(text.includes(compact("Lido antes de a resposta ser retomada")), "a read from before the answer was taken up again");
		assert.ok(text.includes(compact("Lido pelo endereço da página")), "a read of the same address");
		assert.ok(text.includes(compact("O calor flui do corpo quente para o frio")), "the page text sent with the question");
		assert.ok(text.includes(compact("a entropia do universo aumenta")), "the reader's selection");
		assert.equal(text.includes(compact("Texto de outra aba")), false, "not another tab's text");
		assert.equal(text.includes(compact("Uma leitura que falhou")), false, "not a read that failed");
		const other = held(request, { id: 9, url: "https://outro.example.test/" });
		assert.ok(other.includes(compact("Texto de outra aba")));
		assert.equal(other.includes(compact("O calor flui")), false, "the question's page text belongs to the tab it was asked on");
		assert.equal(held(null, tab), "");
		assert.equal(held(request, null), "");
	}

	// ---- What the page's answer says about a missed quote ----
	{
		const verdict = test.readMissedQuoteVerdictForTest;
		const pieces = ["Segundo a lei de Boyle o produto", "pela pressão permanece constante sempre"];
		const read = compact("li: Segundo a lei de Boyle o produto do volume");
		const page = (found, more = {}) => ({ known: true, items: [{ key: "passage", marked: false, found, pieces: 2 }], ...more });
		assert.deepEqual(verdict(page(0), pieces, read), { pageHoldsNone: true, pageHoldsAll: false, held: true, mayMove: true }, "one piece that a read gave is enough to call it read");
		assert.deepEqual(verdict(page(0), pieces, compact("nada disto")), { pageHoldsNone: true, pageHoldsAll: false, held: false, mayMove: true });
		assert.deepEqual(verdict(page(1), pieces, ""), { pageHoldsNone: false, pageHoldsAll: false, held: false, mayMove: true });
		assert.deepEqual(verdict(page(0, { pageMove: { pageMoved: false, pageHeld: "reader" } }), pieces, read), { pageHoldsNone: true, pageHoldsAll: false, held: true, mayMove: false });
		assert.deepEqual(verdict(page(0, { pageMove: { pageMoved: true } }), pieces, read), { pageHoldsNone: true, pageHoldsAll: false, held: true, mayMove: true });
		assert.equal(verdict(page(2), pieces, read).pageHoldsAll, true, "every piece asked about is there");
		// Any doubt is no verdict: nothing changes.
		assert.equal(verdict({ known: false, items: [] }, pieces, read), null);
		assert.equal(verdict({ known: true, items: [{ key: "passage", found: 0, pieces: 2, unsure: true }] }, pieces, read), null, "a frame that did not answer");
		assert.equal(verdict({ known: true, items: [{ key: "passage", found: 0, pieces: 0 }] }, pieces, read), null);
		assert.equal(verdict({ known: true, items: [{ key: "other", found: 0, pieces: 2 }] }, pieces, read), null);
		assert.equal(verdict(null, pieces, read), null);
	}

	// ---- The miss for a quote that is not page text, and its reason name ----
	{
		const message = test.unreadHighlightMissMessageForTest("A private sentence the model made up.");
		assert.match(message, /^No visible text matched: A private sentence the model made up\.\n/, "it starts as every miss does, so what counts misses still counts it");
		assert.match(message, /does not hold these words/);
		assert.match(message, /Do not try other wordings of it\./);
		const reasons = (error, args = {}) => test.summarizeToolReliabilityForTest([], [], [{ toolName: "browser_highlight_text", state: "error", error, args, duration_ms: 20 }]).tool_failure_reasons;
		assert.equal(reasons(message), "highlight_text:unread*1");
		assert.equal(reasons(message, { text: "理想气体的内能只取决于温度" }), "highlight_text:unread_nl*1");
		assert.equal(reasons("No visible text matched: a private sentence"), "highlight_text:no_match*1", "a plain miss keeps its name");
		assert.equal(reasons("No visible text matched: x\nThat passage was on this page earlier in this session, but the page no longer shows it: its content has changed under the same address."), "highlight_text:gone*1");
	}

	if (!createReplayHost || !waitForRuntimeCompletion) {
		console.log("A missed quote keeps the reader's page passed (whole answers not run)");
		return;
	}

	// ---- Whole answers: when the page is scrolled, and that it is put back ----
	const QUOTE = "Alpha smoke content";
	const READ_TEXT = "Replay smoke page with Alpha smoke content available for highlighting.";
	const OTHER_TEXT = "Replay smoke page about harbour tides and the ferry timetable for the coming week.";
	const isScroll = (call) => call.name === "run_js" && String(call.args.expression || "").includes("const targetY");
	const isPlacesRead = (call) => call.name === "run_js" && String(call.args.expression || "").includes('restoreProbe = "scroll-places"');
	const isPlacesRestore = (call) => call.name === "run_js" && String(call.args.expression || "").includes('restoreProbe = "scroll-places-restore"');
	const SAVED = { x: 0, y: 640, places: [{ path: [1, 0, 3], top: 120, left: 0 }] };
	const runMiss = async ({ pageText = READ_TEXT, readText = pageText, pageAnswers, highlightLands = null, missError = "" }) => {
		installChromeStorageStub();
		const host = createReplayHost({
			visibleText: pageText,
			extractedMarkdown: readText,
			rejectHighlightText: (_text, _args, calls) => !highlightLands || !calls.some(isScroll),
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
			if (name === "check_still_shown") {
				host.calls.push({ name, args });
				return await pageAnswers(args);
			}
			if (name === "highlight_text" && missError) {
				host.calls.push({ name, args });
				throw new Error(missError);
			}
			const result = await runCommand(name, args);
			if (name === "highlight_text" && highlightLands) return { ...result, annotation: { ...result.annotation, ...highlightLands } };
			return result;
		};
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-1", aiApiKey: "test", authMode: "api-key" });
		const startedAt = Date.now();
		await runtime.submitPrompt({ prompt: `Highlight where the page says ${QUOTE}.`, displayPrompt: `Highlight where the page says ${QUOTE}.`, attachments: [], learningMode: false });
		const state = await waitForRuntimeCompletion(runtime);
		assert.equal(state?.activeRequestId, null, "the answer did not finish");
		const trace = (state.turns.at(-1).toolTraces || []).find((entry) => entry.toolName === "browser_highlight_text");
		assert.ok(trace, "the highlight keeps a trace");
		return { trace, calls: host.calls, tookMs: Date.now() - startedAt, traces: state.turns.at(-1).toolTraces || [] };
	};
	// The first question of a call carries the answer's pageMove; the scan's
	// questions, one at each place it scrolls to, do not. "atPlace": the page
	// holds the quote from that place of the scan on (1 is the first).
	const answer = (found, more = {}, atPlace = 0) => {
		let place = 0;
		return (args) => {
			const here = args.pageMove ? found : atPlace > 0 && (place += 1) >= atPlace;
			return { known: true, items: args.items.map((item) => ({ key: item.key, marked: false, found: here ? item.pieces.length : 0, pieces: item.pieces.length })), ...(args.pageMove ? { pageMove: { pageMoved: true }, ...more } : {}) };
		};
	};
	const isPlaceQuestion = (call) => call.name === "check_still_shown" && !call.args.pageMove;

	// The model was given the quote as this page's text, the page no longer
	// holds it, and the page may move: it is scrolled through, and put back.
	{
		const { trace, calls, tookMs } = await runMiss({ pageAnswers: answer(false) });
		assert.equal(trace.state, "error");
		assert.ok(calls.some(isScroll), "the page was scrolled through");
		const asked = calls.find((call) => call.name === "check_still_shown");
		assert.ok(asked, "after the page was asked");
		assert.deepEqual(asked.args.items.map((item) => item.pieces), [[QUOTE]]);
		assert.equal(asked.args.items[0].frame, true, "its frames too");
		assert.equal(typeof asked.args.pageMove?.turn, "string", "with the answer it is for");
		assert.ok(asked.args.pageMove.turn.length > 0);
		assert.ok(calls.findIndex((call) => call.name === "check_still_shown") < calls.findIndex(isScroll), "asked before any scrolling");
		assert.equal(calls.filter(isPlacesRead).length, 1, "where the reader was is read once");
		assert.ok(calls.findIndex(isPlacesRead) < calls.findIndex(isScroll), "before the first scroll");
		const restores = calls.filter(isPlacesRestore);
		assert.equal(restores.length, 1, "and the page is put back once");
		assert.ok(calls.lastIndexOf(restores[0]) > calls.findLastIndex(isScroll), "after the last scroll");
		assert.ok(restores[0].args.expression.includes(JSON.stringify(SAVED)), "to exactly where it was, each scrolling part by its place in the document");
		assert.match(trace.error, /No visible text matched|not currently loaded/);
		assert.doesNotMatch(trace.error, /does not hold these words/, "it was read from this page: not called words from elsewhere");
		assert.ok(tookMs < 12000, `the miss took ${tookMs} ms`);
		// At each place the page is asked whether it holds any of the quote
		// now, and the wordings are tried only where it does: the whole page is
		// looked through instead of the first two or three places.
		const scrolls = calls.filter(isScroll).length;
		assert.ok(scrolls >= 10, `the scan went to ${scrolls} places of a page nine windows tall`);
		assert.equal(calls.filter(isPlaceQuestion).length, scrolls, "one question at each place");
		assert.equal(calls.slice(calls.findIndex(isScroll), calls.findLastIndex(isScroll) + 2).some((call) => call.name === "highlight_text"), false, "no wording is tried where the page holds none of the quote");
	}

	// What a page tool returned in this answer counts as given, not only the
	// page text sent with the question: here the window showed other text and
	// the page read gave the quote.
	{
		const { trace, calls, traces } = await runMiss({ pageText: OTHER_TEXT, readText: READ_TEXT, pageAnswers: answer(false) });
		assert.ok(traces.some((entry) => entry.toolName === "browser_extract_content" && entry.state === "complete" && String(entry.resultSummary).includes(QUOTE)), "the page read of this answer gave the quote");
		assert.ok(calls.some(isScroll), "so the page is looked through for it");
		assert.equal(calls.filter(isPlacesRestore).length, 1);
		assert.doesNotMatch(trace.error, /does not hold these words/);
	}

	// Never read from this page, and not in it: no scrolling, and the miss says
	// what kind of quote this is.
	{
		const { trace, calls } = await runMiss({ pageText: OTHER_TEXT, pageAnswers: answer(false) });
		assert.equal(trace.state, "error");
		assert.equal(calls.some(isScroll), false, "the page is not scrolled for words it was never read to hold");
		assert.equal(calls.some(isPlacesRead), false);
		assert.equal(calls.some((call) => call.name === "run_js" && String(call.args.expression || "").includes("maxY")), false, "nor measured for a scan");
		assert.match(trace.error, /^No visible text matched: Alpha smoke content\nThe text of this page does not hold these words/);
		assert.equal(test.summarizeToolReliabilityForTest([], [], [{ toolName: "browser_highlight_text", state: "error", error: trace.error, duration_ms: 20 }]).tool_failure_reasons, "highlight_text:unread*1");
		assert.equal(calls.filter((call) => call.name === "check_still_shown").length, 1, "the page is asked once for the scan's decision and the message");
	}

	// A miss that names the closest words the page does have keeps its message.
	{
		const closest = 'No visible text matched the quoted passage; the closest text only shares part of it: "Alpha trial content was not recorded.". Quote the page\'s exact words for the point you mean, or say the page does not support it.';
		const { trace, calls } = await runMiss({ pageText: OTHER_TEXT, pageAnswers: answer(false), missError: closest });
		assert.match(trace.error, /closest text only shares part of it: "Alpha trial content was not recorded\."/);
		assert.doesNotMatch(trace.error, /does not hold these words/);
		assert.equal(calls.some(isScroll), false);
	}

	// The page holds the words: what is there, the matcher has already missed,
	// and scrolling brings nothing more.
	{
		const { trace, calls } = await runMiss({ pageAnswers: answer(true) });
		assert.equal(calls.some(isScroll), false, "no scrolling for words the page holds");
		assert.match(trace.error, /^No visible text matched: /);
		assert.doesNotMatch(trace.error, /does not hold these words|no longer shows/);
		const unreadButThere = await runMiss({ pageText: OTHER_TEXT, pageAnswers: answer(true) });
		assert.equal(unreadButThere.calls.some(isScroll), false);
		assert.doesNotMatch(unreadButThere.trace.error, /does not hold these words/, "words the page holds are never called missing from it");
	}

	// A mark for this answer may not move the page (the question was about
	// selected text, the reader has used the page since asking, or the answer
	// has moved it once): looking for one does not move it either.
	for (const pageHeld of ["selection", "reader", "moved"]) {
		const { trace, calls } = await runMiss({ pageAnswers: answer(false, { pageMove: { pageMoved: false, pageHeld } }) });
		assert.equal(calls.some(isPlaceQuestion), false, pageHeld);
		assert.equal(calls.some(isScroll), false, `the page stays (${pageHeld})`);
		assert.equal(calls.some(isPlacesRead), false, pageHeld);
		assert.equal(trace.state, "error", pageHeld);
		assert.doesNotMatch(trace.error, /does not hold these words/, pageHeld);
	}

	// The page cannot say: nothing is scrolled, and the matcher's own miss stands.
	for (const [label, pageAnswers] of [
		["the page cannot be asked", () => ({ known: false, items: [] })],
		["a frame did not answer", (args) => ({ known: true, items: args.items.map((item) => ({ key: item.key, found: 0, pieces: item.pieces.length, unsure: true })) })],
		["the check fails", () => { throw new Error("Page toolkit scripting timed out: checkStillShown"); }],
		["an older answer without the word on moving", (args) => ({ known: true, items: args.items.map((item) => ({ key: item.key, found: 1, pieces: item.pieces.length })) })],
	]) {
		const { trace, calls } = await runMiss({ pageText: OTHER_TEXT, pageAnswers });
		assert.equal(calls.some(isScroll), false, label);
		assert.match(trace.error, /^No visible text matched: /, label);
		assert.doesNotMatch(trace.error, /does not hold these words/, label);
	}

	// Found on the way: the page stays at the mark when the mark moved it, and
	// goes back when the mark was not allowed to (the reader used the page
	// while the scan ran).
	{
		const moved = await runMiss({ pageAnswers: answer(false, {}, 5), highlightLands: { pageMoved: true } });
		assert.equal(moved.trace.state, "complete");
		assert.equal(moved.calls.filter(isScroll).length, 5, "the scan stops at the place where the page holds the quote");
		assert.equal(moved.calls.filter((call, index) => call.name === "highlight_text" && index > moved.calls.findIndex(isScroll)).length, 1, "and the quote is tried there");
		assert.equal(moved.calls.some(isPlacesRestore), false, "the page is left at the mark it moved to");
		const held = await runMiss({ pageAnswers: answer(false, {}, 2), highlightLands: { pageMoved: false, pageHeld: "reader" } });
		assert.equal(held.trace.state, "complete", "the mark is placed all the same");
		assert.equal(held.calls.filter(isPlacesRestore).length, 1, "and the page is put back where the reader was");
	}

	console.log("A missed quote keeps the reader's page: scrolled only for text it once held, put back after, and words from elsewhere are named passed");
}
