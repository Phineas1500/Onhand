import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

// An answer is hidden while it is written only for as long as a rule could
// still send it back (Constitution P8). Until 2026-12-25 such a question hid
// its answer to the last word, also with every mark the rule asks for already
// on the page. The rules that send an answer back and the check that hides it
// read one list, and this suite fails when one of them grows without the other.
const mark = (text, extra = {}) => ({ toolName: "browser_highlight_text", state: "complete", args: { text }, resultSummary: `Highlighted "${text}" [tabId 7]. annotationId: onhand-${text}`, ...extra });
const note = (id) => ({ toolName: "browser_show_note", state: "complete", args: { annotationId: id }, resultSummary: "Added note" });
const pdfRead = (pages = [1, 2], pageCount = 4) => ({ toolName: "browser_pdf_read_pages", state: "complete", args: {}, resultDetails: { tab: { id: 7 }, pages: { pageCount, readPageNumbers: pages } } });
const readTab = (tabId) => ({ toolName: "browser_extract_content", state: "complete", args: { tabId }, resultDetails: { tab: { id: tabId, url: `https://example.test/${tabId}` } } });
const goTo = (url) => ({ toolName: "browser_navigate", state: "complete", args: { url } });
const back = { toolName: "browser_scroll_to_annotation", state: "complete", args: { annotationId: "onhand-old" } };
const noTool = { toolName: "browser_extract_content", state: "error", error: "Tool browser_extract_content not found" };
const marks = (count) => Array.from({ length: count }, (_, index) => mark(`m${index}`));
const list = (count) => Array.from({ length: count }, (_, index) => `${index + 1}. Section ${index + 1}`).join("\n");

const homework = {
	displayPrompt: "help me solve question 3",
	learningMode: true,
	initialActiveTab: { id: 7, title: "Homework 4" },
	initialActiveUrl: "https://example.test/hw4",
	openTabSummary: { shownTabs: [{ id: 9, title: "Lecture 4", url: "https://example.test/9", relevanceScore: 40 }] },
};

// For each rule: a question it is about, and what the turn has to do before
// the rule is content. A new rule needs a line here.
const CASES = {
	citedSourceRetry: [{ displayPrompt: "What does the study it cites say? Do not mark the page." }, [readTab(7)], [goTo("https://example.test/study")]],
	independentSourceRetry: [{ displayPrompt: "is this information true?", initialActiveTab: { id: 7 } }, [mark("a")], [goTo("https://www.google.com/search?q=a")]],
	moreDepthRetry: [{ displayPrompt: "tell me more", followsEarlierTurn: true, initialActiveTab: { id: 7 } }, [back], [mark("b")]],
	documentDepthRetry: [{ displayPrompt: "Compare these two papers, without highlighting or adding notes." }, [pdfRead([1, 2], 40)], [pdfRead([12, 13], 40)]],
	pageSourceMarkerRetry: [{ displayPrompt: "Explain this page" }, [readTab(7)], [mark("c")]],
	pdfAnchorRetry: [{ displayPrompt: "What does the introduction say?" }, [pdfRead(), mark("d")], [note("onhand-d")]],
};

function assertOneListOfRules(test, runtimeSource) {
	const hidden = test.shouldBufferAssistantDraftUntilSettledForTest;
	const rules = test.answerSendBackRulesForTest;
	assert.deepEqual(rules.map((rule) => rule.retry), Object.keys(CASES), "a rule that sends an answer back needs a case here, which shows that the answer is hidden until the rule is content");
	for (const rule of rules) {
		const [question, before, work] = CASES[rule.retry];
		const unmet = { ...question, toolTraces: before };
		assert.equal(rule.applies(unmet, "An answer."), true, `${rule.retry}: the case is one the rule sends back`);
		assert.equal(hidden({ ...unmet }), true, `${rule.retry}: an answer it may send back is hidden`);
		assert.equal(hidden({ ...question, toolTraces: [...before, ...work] }), false, `${rule.retry}: with its work done the answer shows from its first word`);
		assert.equal(hidden({ ...unmet, [rule.retry]: true }), false, `${rule.retry}: a rule asks once, so the answer after it shows too`);
	}

	// The two ways an answer is taken back that are not in the list.
	assert.equal(hidden({ ...homework }), true, "a homework answer with no other source read is replaced");
	assert.equal(hidden({ ...homework, learningWorkspaceEvidenceRetryCount: 2 }), true, "after the last try as well");
	assert.equal(hidden({ ...homework, toolTraces: [readTab(9)] }), false, "with the lecture read it shows");
	assert.equal(hidden({ displayPrompt: "What time zone does this meeting use?", toolTraces: [noTool] }), true, "a turn that asked for a tool it did not have starts again");
	assert.equal(hidden({ displayPrompt: "What time zone does this meeting use?", toolTraces: [noTool], missingToolRetry: true }), false);

	const start = runtimeSource.indexOf("async function finalizeRequest(");
	const finish = runtimeSource.slice(start, runtimeSource.indexOf("function handleAgentEvent(", start));
	assert.equal(finish.split("resetAssistantDraftText(").length - 1, 7,
		"finalizeRequest takes a draft back in seven places: a failed call, a provider's filter, a missing tool, the learning research plan (twice), missing learning evidence, and ANSWER_SEND_BACK_RULES. A new rule belongs in that list, or its answer is shown and then taken away");
}

// Whatever the turn has done: an answer that is shown is one no rule sends back, however it ends.
function assertShownAnswersStay(test) {
	const questions = [...Object.values(CASES).map(([question]) => question), homework,
		{ displayPrompt: "List the main sections on this page" }, { displayPrompt: "Compare the two options on this page" },
		{ displayPrompt: "Compare what my open tabs say about sleep" }, { displayPrompt: "Walk me through the derivation on this page" },
		{ displayPrompt: "Review this document and mark it up" }, { displayPrompt: "What time zone does this meeting use?" },
		{ displayPrompt: "Explain this page", pageChangedNoticeGiven: true }, { displayPrompt: "List the main sections on this page", pageChangedNoticeGiven: true }];
	const work = [[], marks(1), marks(2), marks(3), marks(5), marks(6), [back], [back, mark("a")], [pdfRead()], [pdfRead([1, 2], 40)], [pdfRead(), mark("a")], [pdfRead(), mark("a"), note("onhand-a")],
		[mark("a"), pdfRead([1, 2], 40), note("onhand-a")], [mark("a", { resultSummary: "Highlighted [tabId 8]. annotationId: b" }), ...marks(2)], [goTo("https://example.test/9")], [readTab(7), readTab(9)], [noTool, mark("a")]];
	const retried = [{}, ...test.answerSendBackRulesForTest.map((rule) => ({ [rule.retry]: true })), { missingToolRetry: true }];
	const texts = ["", "Short.", "I couldn't find it on the page.", ...[2, 3, 5, 11, 12, 15, 40].map(list), `${list(15)}\n\n${"- and more\n".repeat(30)}`];
	let shown = 0;
	for (const question of questions) for (const toolTraces of work) for (const before of retried) {
		const request = { ...question, toolTraces, ...before };
		if (test.shouldBufferAssistantDraftUntilSettledForTest(request)) continue;
		shown += 1;
		for (const text of texts) {
			const rule = test.answerSendBackRulesForTest.find((entry) => entry.applies(request, text));
			assert.equal(rule, undefined, `"${question.displayPrompt}" was shown, and ${rule?.retry} takes it back: ${JSON.stringify(toolTraces.map((trace) => trace.toolName))}`);
		}
	}
	assert.ok(shown > 200, `the check saw answers that show (${shown})`);

	const question = { displayPrompt: "List the main sections on this page" };
	const hidden = (count) => test.shouldBufferAssistantDraftUntilSettledForTest({ ...question, toolTraces: marks(count) });
	assert.deepEqual([3, 5, 6].map(hidden), [true, true, false], "a list may grow to any length, and six marks are the most it can be asked for");
}

const PASSAGE = "Warm water holds less oxygen.";
const callFor = (name, args) => ({ name, args });
const markCall = (text = PASSAGE) => callFor("browser_highlight_text", { text, note: "Why it matters", title: "Oxygen" });

// Runs a question with a scripted model that writes word by word, and keeps
// what the panel could show after each word, and as each message begins.
async function answerInWords({ createOnhandBrowserRuntime, createReplayHost, waitForRuntimeCompletion }, prompt, script, options = {}) {
	const seen = [];
	const screens = [];
	let runtime = null;
	let calls = 0;
	const shownText = async () => String((await runtime.getState()).messages?.filter((message) => String(message.id).startsWith("assistant:")).at(-1)?.text || "");
	const chunk = (delta, finish_reason = null) => new TextEncoder().encode(`data: ${JSON.stringify({ id: `c${calls}`, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
	globalThis.fetch = async (url, init = {}) => {
		if (!/\/chat\/completions$/.test(String(url))) return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
		const body = typeof init.body === "string" ? init.body : gunzipSync(Buffer.from(init.body)).toString();
		if (!body.includes("browser_highlight_text")) return new Response("{}", { status: 503 });
		const message = calls;
		const step = script[calls++] || { words: "The script is over." };
		screens.push(await shownText());
		return new Response(new ReadableStream({
			async start(controller) {
				controller.enqueue(chunk({ role: "assistant", content: "" }));
				for (const word of String(step.words || "").split(/(?<=\s)/).filter(Boolean)) {
					controller.enqueue(chunk({ content: word }));
					await new Promise((resolve) => setTimeout(resolve, 4));
					seen.push({ message, text: await shownText() });
				}
				if (step.cut) { controller.error(new TypeError("network error")); return; }
				(step.tools || []).forEach((tool, index) => controller.enqueue(chunk({ tool_calls: [{ index, id: `call_${message}_${index}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] })));
				controller.enqueue(chunk({}, step.tools ? "tool_calls" : "stop"));
				controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
				controller.close();
			},
		}), { headers: { "content-type": "text/event-stream" } });
	};
	let highlights = 0;
	runtime = createOnhandBrowserRuntime(createReplayHost({ extractedMarkdown: PASSAGE, highlightAnnotationId: () => `onhand-${++highlights}`, ...options }));
	await runtime.updateSettings({ aiProvider: "onhand-free", aiModel: "gpt-6-luna", authMode: "api-key", followUpSuggestionsEnabled: false, diagnosticsEnabled: false });
	await runtime.submitPrompt({ prompt, displayPrompt: prompt, attachments: [] });
	const state = await waitForRuntimeCompletion(runtime, 20000);
	assert.equal(state.activeRequestId, null, `${prompt}: the answer did not end`);
	const turn = state.turns.at(-1);
	return { seen, screens, turn, calls, of: (message) => seen.filter((entry) => entry.message === message).map((entry) => entry.text) };
}

async function assertWhatThePanelShows(context) {
	const words = "Warm pools hold less oxygen so the animals slow down until the tide returns. [[cite:onhand-1]]";
	const draft = "Draft words about warm pools that the marker rule sends back.";
	const run = (...args) => answerInWords(context, ...args);
	const grows = (texts, name) => texts.forEach((text, index) => assert.ok(!index || text.length >= texts[index - 1].length, `${name}: words that were shown are not hidden again`));

	const explained = await run("Explain this page", [{ tools: [markCall()] }, { words }]);
	assert.match(explained.of(1)[0], /^Warm/, "with its mark on the page the answer shows from its first word");
	grows(explained.of(1), "explain");
	assert.equal(explained.turn.reply, words);
	assert.equal(explained.turn.provisionalAnswerExposed, false);

	const sentBack = await run("Explain this page", [{ words: draft }, { tools: [markCall()] }, { words }]);
	assert.equal(sentBack.calls, 3);
	assert.deepEqual(sentBack.seen.filter((entry) => /Draft/.test(entry.text)), [], "the answer that is sent back is never shown");
	assert.match(sentBack.of(2)[0], /^Warm/, "the one after it shows from its first word");
	assert.equal(sentBack.turn.provisionalAnswerExposed, false);

	const few = await run("List the main sections on this page", [{ tools: [markCall("One."), markCall("Two."), markCall("Three.")] }, { words: `${list(5)} [[cite:onhand-1]]` }]);
	assert.deepEqual([few.calls, new Set(few.of(1)).size, few.of(1)[0]], [2, 1, ""], "a list with three marks may still be sent back: hidden to its end");
	assert.match(few.turn.reply, /5\. Section 5/);

	const long = await run("List the main sections on this page", [{ tools: [markCall("One."), markCall("Two."), markCall("Three.")] }, { words: list(15) }, { tools: ["Four.", "Five.", "Six."].map(markCall) }, { words: `${list(15)} [[cite:onhand-1]]` }]);
	assert.equal(long.calls, 4, "fifteen items with three marks are sent back");
	assert.equal(new Set(long.of(1)).size, 1, "and were never shown");
	assert.match(long.of(3)[0], /^1\./);
	assert.equal(long.turn.provisionalAnswerExposed, false);

	// Words beside a tool call. Those written while the answer was hidden show
	// as the finished answer has them; the reader does not see "Let me mark
	// ..." come and go.
	const beside = await run("Explain this page", [{ words: "Let me mark the passage first. ", tools: [markCall()] }, { words }]);
	assert.deepEqual(beside.seen.filter((entry) => /Let me/.test(entry.text)), []);
	assert.match(beside.of(1)[0], /^Warm/);
	assert.equal(beside.turn.reply, words);
	const kept = await run("Explain this page", [{ words: "Oxygen is the key. ", tools: [markCall()] }, { words }]);
	assert.match(kept.of(1)[0], /^Oxygen is the key\.\n\nWarm/, "words the finished answer keeps are above the rest from the start");
	assert.equal(kept.turn.reply, `Oxygen is the key.\n\n${words}`);
	const later = await run("Explain this page", [{ tools: [markCall()] }, { words: "Oxygen is the key. ", tools: [callFor("browser_get_visible_text", {})] }, { words }]);
	assert.match(later.of(1)[0], /^Oxygen/);
	grows([...later.of(1), ...later.of(2)], "words beside a later tool call");

	// A PDF: the rule asks for a mark and a note.
	const pdf = { tabs: [{ id: 7, windowId: 3, active: true, title: "paper.pdf", url: "https://example.test/paper.pdf" }], pdfReadPages: [{ pageNumber: 1, text: PASSAGE }] };
	const read = callFor("browser_pdf_read_pages", { startPage: 1, endPage: 1 });
	const paper = await run("What does this paper claim?", [{ tools: [read] }, { tools: [callFor("browser_highlight_text", { text: PASSAGE })] }, { words: draft }, { tools: [callFor("browser_show_note", { annotationId: "onhand-1", note: "Why it matters" })] }, { words }], pdf);
	assert.equal(paper.calls, 5, "a PDF answer with a mark and no note is sent back");
	assert.deepEqual(paper.seen.filter((entry) => /Draft/.test(entry.text)), []);
	assert.match(paper.of(4)[0], /^Warm/);
	// Words that were shown before the read stay while the next message is hidden.
	const seenFirst = await run("What does this paper claim?", [{ words: "I will read the first page. ", tools: [read] }, { words: "Oxygen is the key. ", tools: [callFor("browser_highlight_text", { text: PASSAGE, note: "Why it matters", title: "Oxygen" })] }, { words }], pdf);
	assert.match(seenFirst.of(0).at(-1), /^I will read the first page\./);
	assert.deepEqual([...new Set(seenFirst.of(1))], ["I will read the first page."]);
	assert.match(seenFirst.of(2)[0], /^I will read the first page\.\n\nOxygen is the key\.\n\nWarm/);

	// The one way left to see words of an answer that is sent back: they stand
	// beside a tool call, which comes after them, and that tool makes a rule
	// apply. Here a PDF is read after a mark was placed without a note. The
	// words stay until the answer is sent back, go once, with no other text in
	// their place, and the turn says that it happened.
	const late = await run("Explain this page", [{ tools: [callFor("browser_highlight_text", { text: PASSAGE })] }, { words: "Oxygen is the key. ", tools: [read] }, { words: draft }, { tools: [callFor("browser_show_note", { annotationId: "onhand-1", note: "Why it matters" })] }, { words }], pdf);
	assert.equal(late.calls, 5);
	assert.match(late.of(1).at(-1), /^Oxygen is the key\.$/);
	assert.deepEqual([...new Set(late.of(2))], ["Oxygen is the key."], "the words stay while the answer after them is hidden");
	assert.deepEqual(late.screens.slice(3), ["", ""], "sent back: the words are gone, and nothing stands in their place");
	assert.match(late.of(4)[0], /^Warm/);
	assert.equal(late.turn.reply, words);
	assert.equal(late.turn.provisionalAnswerExposed, true, "words that were taken back are recorded");

	// Nobody can foresee a lost connection. The words go and the answer starts
	// again, as with a question no rule is about, and the turn says so.
	for (const prompt of ["Explain this page", "Why do the animals slow down?"]) {
		const cut = await run(prompt, [{ tools: [markCall()] }, { words: "Warm pools hold", cut: true }, { words }]);
		assert.match(cut.of(1)[0], /^Warm/);
		assert.equal(cut.turn.reply, words, `${prompt}: nothing of the lost answer stays`);
		assert.equal(cut.turn.provisionalAnswerExposed, true);
	}
}

export async function runShownAnswerRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const runtimeSource = await readFile(new URL("../../packages/browser-extension/src/browser-runtime.ts", import.meta.url), "utf8");
	installChromeStorageStub();
	test.clearModelIntentClassificationsForTest();
	assertOneListOfRules(test, runtimeSource);
	assertShownAnswersStay(test);
	const originalFetch = globalThis.fetch;
	Object.assign(globalThis.chrome.storage.local.data, { onhandFreeTierBaseUrl: "https://free.test/v1", onhandFreeTierToken: "oft_fixture" });
	try {
		await assertWhatThePanelShows({ createOnhandBrowserRuntime, createReplayHost, waitForRuntimeCompletion });
	} finally {
		globalThis.fetch = originalFetch;
		installChromeStorageStub();
	}
	console.log("Answers show as they are written once no rule can send them back passed");
}
