import assert from "node:assert/strict";

// A page reload removes every Onhand highlight, but the session still lists
// them, so a follow-up question asked the page to scroll to a highlight that
// was gone ("No annotation found with id", 17 failed steps from 6 installs in
// the week of 2026-11-13). The scroll now puts the highlight and its note back
// from the session's saved text, on the page it was made on.
export async function runStaleHighlightRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion, getStoredStore }) {
	installChromeStorageStub();
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");

	// The tool: what the model is told, and when the page's own miss stands.
	{
		const marks = new Set(["on-page"]);
		const commands = [];
		const host = {
			async runCommand(name, args = {}) {
				commands.push({ name, args });
				if (name !== "scroll_to_annotation") return {};
				if (args.annotationId === "no-tab") throw new Error("No tab with id: 9.");
				if (!marks.has(args.annotationId)) throw new Error(`No annotation found with id: ${args.annotationId}`);
				return { tab: { id: 5 }, annotation: { annotationId: args.annotationId } };
			},
			async snapshotState() {
				return { windows: [] };
			},
			log() {},
		};
		const restoreCalls = [];
		let restore = async () => null;
		const tools = test.createToolsForTest(host, {}, (params) => params, undefined, () => {}, () => null, async () => null, () => {}, async (params) => {
			restoreCalls.push(params);
			return restore(params);
		});
		const scroll = tools.find((tool) => tool.name === "browser_scroll_to_annotation");

		const present = await scroll.execute("s1", { annotationId: "on-page" });
		assert.equal(present.content[0].text, "Scrolled to annotationId on-page.");
		assert.equal(restoreCalls.length, 0, "a highlight that is on the page is scrolled to as before");

		restore = async (params) => ({ tab: { id: 5 }, annotation: { annotationId: "new-id" }, restoredAnnotation: { previousAnnotationId: params.annotationId, annotationId: "new-id" } });
		const restored = await scroll.execute("s2", { annotationId: "gone" });
		assert.equal(restoreCalls.at(-1).annotationId, "gone", "the restore is asked for the id the model used");
		assert.equal(restored.details.annotation.annotationId, "new-id");
		assert.equal(
			restored.content[0].text,
			"Scrolled to annotationId new-id. This is the same source highlight as gone, put back after its page reloaded; cite it as new-id.",
			"the model learns the id to cite",
		);

		restore = async () => null;
		await assert.rejects(scroll.execute("s3", { annotationId: "gone" }), /No annotation found with id: gone/, "a highlight the session cannot put back keeps the page's miss");
		restore = async () => {
			throw new Error("restore broke");
		};
		await assert.rejects(scroll.execute("s4", { annotationId: "gone" }), /No annotation found with id: gone/, "a failed restore keeps the page's miss too");

		const restoreCallsBefore = restoreCalls.length;
		await assert.rejects(scroll.execute("s5", { annotationId: "no-tab" }), /No tab with id/);
		assert.equal(restoreCalls.length, restoreCallsBefore, "other failures are not treated as a missing highlight");

		// Telemetry: a highlight that could not be put back has its own name.
		const reasons = (toolName, error) => test.summarizeToolReliabilityForTest([], [], [{ toolName, state: "error", error, duration_ms: 20 }]).tool_failure_reasons;
		assert.equal(reasons("browser_scroll_to_annotation", "No annotation found with id: onhand-1731-abc"), "scroll_to_annotation:stale_mark*1");
		assert.equal(reasons("browser_scroll_to_annotation", "Annotation not found: onhand-1731-abc"), "scroll_to_annotation:stale_mark*1", "the PDF viewer's wording");
		assert.equal(reasons("browser_show_note", "No annotation found with id: onhand-1731-abc"), "show_note:stale_mark*1");
		assert.equal(reasons("browser_highlight_text", "No visible text matched: a private sentence"), "highlight_text:no_match*1", "a missed quote is still a miss");
	}

	// A whole follow-up turn. The first turn highlights a passage and adds a
	// note; the page then reloads (or not), and the follow-up scrolls to the
	// highlight the session remembers.
	const noteText = "Before I explain: what role do you think Alpha smoke content plays here?";
	const runFollowUp = async ({ afterFirstTurn, rejectNavigate }) => {
		installChromeStorageStub();
		const tab = { id: 7, windowId: 3, active: true, title: "Replay smoke page", url: "https://example.test/replay-smoke" };
		// liveOnTab: a tab that still has the first turn's highlight.
		const page = { reloaded: false, liveOnTab: 0 };
		const tabs = [tab];
		const host = createReplayHost({ tabs, strictTabIds: true, rejectNavigate, highlightAnnotationId: () => (page.reloaded ? "restored-highlight" : "smoke-highlight") });
		const snapshotState = host.snapshotState.bind(host);
		const extraTabs = [];
		host.addTab = (extra) => extraTabs.push(extra);
		const runCommand = host.runCommand.bind(host);
		host.runCommand = async (name, args = {}) => {
			const extra = extraTabs.find((candidate) => candidate.id === Number(args.tabId));
			if (extra && name === "scroll_to_annotation" && page.liveOnTab === extra.id) {
				host.calls.push({ name, args });
				return { tab: extra, annotation: { annotationId: args.annotationId } };
			}
			if (page.reloaded && name === "scroll_to_annotation" && args.annotationId === "smoke-highlight") {
				host.calls.push({ name, args });
				throw new Error("No annotation found with id: smoke-highlight");
			}
			return runCommand(name, args);
		};
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-learning-1", aiApiKey: "test", authMode: "api-key", learningMode: true });
		await runtime.submitPrompt({ prompt: "Teach this page concept in Learning Mode.", displayPrompt: "learning smoke", attachments: [], learningMode: true });
		const taught = await waitForRuntimeCompletion(runtime);
		assert.equal(taught?.activeRequestId, null, "the first turn did not finish");
		assert.equal(taught.learnerState.openChecks[0].annotationId, "smoke-highlight");

		afterFirstTurn({ tab, page, host });
		if (extraTabs.length) host.snapshotState = async () => { const state = await snapshotState(); state.windows[0].tabs.push(...extraTabs); return state; };
		const callsBefore = host.calls.length;
		await runtime.submitPrompt({
			prompt: "I think the Alpha smoke content plays the role of confirming extraction works.",
			displayPrompt: "I think the Alpha smoke content plays the role of confirming extraction works.",
			sessionId: taught.currentSession.sessionId,
			attachments: [],
			learningMode: true,
		});
		const answered = await waitForRuntimeCompletion(runtime);
		assert.equal(answered?.activeRequestId, null, "the follow-up turn did not finish");
		const store = getStoredStore();
		return { answered, calls: host.calls.slice(callsBefore), session: store.sessions[store.currentSessionId] };
	};
	const scrollIds = (calls) => calls.filter((call) => call.name === "scroll_to_annotation").map((call) => call.args.annotationId);
	const turnActions = (session) => session.turns.flatMap((turn) => turn.pageActions || []);

	// No reload: the highlight is there and nothing is re-created.
	{
		const { calls, answered } = await runFollowUp({ afterFirstTurn() {} });
		assert.deepEqual(scrollIds(calls), ["smoke-highlight"]);
		assert.equal(calls.some((call) => call.name === "highlight_text"), false, "a highlight that is still on the page is not made again");
		assert.equal(answered.learnerState.openChecks[0].annotationId, "smoke-highlight");
	}

	// The page reloaded: the highlight and its note come back, and the scroll lands.
	{
		const { calls, answered, session } = await runFollowUp({
			afterFirstTurn({ page }) {
				page.reloaded = true;
			},
		});
		assert.deepEqual(scrollIds(calls), ["smoke-highlight", "restored-highlight"], "the scroll is retried on the highlight that was put back");
		const highlights = calls.filter((call) => call.name === "highlight_text");
		assert.equal(highlights.length, 1, "the saved passage is highlighted once");
		assert.equal(highlights[0].args.text, "Alpha smoke content");
		assert.equal(highlights[0].args.tabId, 7);
		assert.equal(highlights[0].args.clearExisting, false, "other marks on the page are left alone");
		assert.equal(highlights[0].args.exactOnly, true, "only the saved words are accepted, not a near match");
		const notes = calls.filter((call) => call.name === "show_note");
		assert.equal(notes.length, 1, "its note is put back with it");
		assert.equal(notes[0].args.annotationId, "restored-highlight");
		assert.equal(notes[0].args.note, noteText);
		assert.ok(calls.findIndex((call) => call.name === "show_note") < calls.findLastIndex((call) => call.name === "scroll_to_annotation"), "the scroll comes after the note is back");

		const lastTurn = answered.turns.at(-1);
		assert.equal(Boolean(lastTurn.error), false, "the follow-up answers normally");
		assert.ok(String(lastTurn.reply || "").length > 0);
		assert.equal((lastTurn.activities || []).some((activity) => activity.state === "error"), false, "no step of the follow-up failed");
		assert.equal(answered.learnerState.openChecks[0].annotationId, "restored-highlight", "the open check follows the highlight to its new id");
		const highlightAction = turnActions(session).find((action) => action.key === "highlight:smoke-highlight");
		assert.equal(highlightAction.annotationId, "restored-highlight", "the session now points at the highlight that is on the page");
		assert.deepEqual(highlightAction.citationAnnotationIds, ["smoke-highlight"], "earlier answers' citations still resolve to it");
		const noteAction = turnActions(session).find((action) => action.type === "note");
		assert.equal(noteAction.annotationId, "restored-highlight");
	}

	// The tab moved to another page (or the question is asked from another tab
	// after the first one was closed). The same words on that page are not the
	// source the earlier answer pointed at, so nothing is marked there: the
	// highlight's own page is opened again behind the current tab, and the
	// highlight is put back on it. A long session over several PDFs used to
	// fail here seven calls in a row (2026-11-29).
	{
		const { calls, answered, session } = await runFollowUp({
			afterFirstTurn({ tab, page }) {
				page.reloaded = true;
				tab.url = "https://example.test/another-article";
				tab.title = "Another article";
			},
		});
		const reopen = calls.filter((call) => call.name === "navigate");
		assert.equal(reopen.length, 1, "the highlight's page is opened again");
		assert.equal(reopen[0].args.url, "https://example.test/replay-smoke");
		assert.equal(reopen[0].args.newTab, true);
		assert.equal(reopen[0].args.active, false, "behind the tab the reader is on");
		const highlights = calls.filter((call) => call.name === "highlight_text");
		assert.equal(highlights.length, 1);
		assert.equal(highlights[0].args.tabId, 99, "the highlight goes back on its own page, not the page now in the first tab");
		assert.equal(calls.some((call) => ["highlight_text", "show_note"].includes(call.name) && call.args.tabId === 7), false, "nothing is marked on the other page");
		assert.deepEqual(scrollIds(calls), ["smoke-highlight", "smoke-highlight", "restored-highlight"], "the reopened page is asked for the mark before it is made again");
		assert.equal(calls.filter((call) => call.name === "scroll_to_annotation").at(-1).args.tabId, 99);
		const lastTurn = answered.turns.at(-1);
		assert.equal((lastTurn.activities || []).some((activity) => activity.state === "error"), false, "no step of the follow-up failed");
		const scrollTrace = (lastTurn.toolTraces || []).find((trace) => trace.toolName === "browser_scroll_to_annotation");
		assert.match(scrollTrace.resultSummary, /put back on its reopened page; cite it as restored-highlight\. It is on .*\[tabId 99\], which had been closed and is open again behind the current tab; use that tabId/);
		assert.equal(test.workspaceTabWasOpenedByRequestForTest({ toolTraces: lastTurn.toolTraces }, 99), true, "the reopened tab can be named by the calls that follow");
		assert.equal(test.workspaceTabWasOpenedByRequestForTest({ toolTraces: lastTurn.toolTraces }, 7), false);
		assert.equal(answered.learnerState.openChecks[0].annotationId, "restored-highlight");
		assert.equal(turnActions(session).find((action) => action.key === "highlight:smoke-highlight").tabId, 99, "the session now points at the reopened tab");
	}

	// Its page is already open in another tab and still has the mark: the
	// scroll named the wrong tab, so it is run on the right one and nothing is
	// made again.
	{
		const { calls, answered } = await runFollowUp({
			afterFirstTurn({ tab, page, host }) {
				page.reloaded = true;
				page.liveOnTab = 8;
				host.addTab({ id: 8, windowId: 3, active: false, title: "Replay smoke page", url: "https://example.test/replay-smoke" });
				tab.url = "https://example.test/another-article";
				tab.title = "Another article";
			},
		});
		assert.equal(calls.some((call) => call.name === "navigate"), false, "an open page is not opened twice");
		assert.equal(calls.some((call) => call.name === "highlight_text"), false, "a mark that is still there is not made again");
		assert.deepEqual(calls.filter((call) => call.name === "scroll_to_annotation").map((call) => call.args.tabId), [undefined, 8], "first the tab the reader is on, then the tab that shows the mark's page");
		const scrollTrace = (answered.turns.at(-1).toolTraces || []).find((trace) => trace.toolName === "browser_scroll_to_annotation");
		assert.match(scrollTrace.resultSummary, /^Scrolled to annotationId smoke-highlight\. It is on .*\[tabId 8\], not the tab this call named; use that tabId/);
	}

	// Its page cannot be opened again (a link that stopped working): the miss
	// says where the mark lives, so the model does not look for the passage on
	// the page that happens to be open.
	{
		const { calls, answered } = await runFollowUp({
			rejectNavigate: () => true,
			afterFirstTurn({ tab, page }) {
				page.reloaded = true;
				tab.url = "https://example.test/another-article";
				tab.title = "Another article";
			},
		});
		assert.equal(calls.some((call) => call.name === "highlight_text" || call.name === "show_note"), false, "no highlight is made on a different page");
		const scrollTrace = (answered.turns.at(-1).toolTraces || []).find((trace) => trace.toolName === "browser_scroll_to_annotation");
		assert.equal(scrollTrace.state, "error");
		assert.match(scrollTrace.error, /^Annotation not found: smoke-highlight\. That highlight is on another page of this session \("Replay smoke page"\), which is not open now and could not be reopened\. Do not highlight its text on the current page/);
		assert.equal(test.summarizeToolReliabilityForTest([], [], [{ toolName: "browser_scroll_to_annotation", state: "error", error: scrollTrace.error, duration_ms: 20 }]).tool_failure_reasons, "scroll_to_annotation:stale_mark*1", "still counted as a lost mark");
		assert.equal(answered.learnerState.openChecks[0].annotationId, "smoke-highlight");
		assert.ok(String(answered.turns.at(-1).reply || "").length > 0, "the turn still answers");
	}

	console.log("A highlight lost to a page reload is put back before scrolling passed");
}
