// The question suggested after an answer is asked about the page in front, so
// the panel is told whether that page is one the answer was about. Real runtime
// methods; the suggestion's model call and the browser are stand-ins.
import assert from "node:assert/strict";

const SUGGESTION = "What else does this page cover?";

export async function runFollowUpPageRegressions({ installChromeStorageStub, createReplayHost, replaySmokeTab, waitForRuntimeCompletion }) {
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const fits = async (runtime, activeUrl, knownHistoryRevision) =>
		(await runtime.getSidebarState({ activeUrl, knownHistoryRevision })).state.followUpFitsPage;

	installChromeStorageStub();
	const originalFetch = globalThis.fetch;
	const streamed = [{ delta: { role: "assistant", content: "Hello." } }, { delta: {}, finish_reason: "stop" }]
		.map((choice) => `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, ...choice }] })}\n\n`).join("");
	globalThis.fetch = async (url, init = {}) => /chat\/completions$/.test(String(url)) && JSON.parse(init.body).stream
		? new Response(streamed, { headers: { "content-type": "text/event-stream" } })
		: new Response("{}", { status: 404 });
	test.setFollowUpSuggestionModelForTest(async () => JSON.stringify({ question: SUGGESTION }));
	try {
		const welcome = "https://useonhand.com/welcome.html";
		const runtime = createOnhandBrowserRuntime(createReplayHost({ tabs: [replaySmokeTab({ url: welcome, title: "Welcome" })] }));
		await runtime.updateSettings({ aiProvider: "openrouter", aiModel: "deepseek/deepseek-v4-flash", authMode: "api-key",
			aiApiKeys: { openrouter: "sk-or-test" }, diagnosticsEnabled: false });
		await runtime.submitPrompt({ prompt: "Say hello.", attachments: [], learningMode: false, targetWindowId: 3 });
		await waitForRuntimeCompletion(runtime);
		let latest = null;
		for (let tries = 0; tries < 100 && !latest?.suggestedFollowUp; tries += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			latest = (await runtime.getState()).turns.at(-1);
		}
		assert.equal(latest.suggestedFollowUp, SUGGESTION);
		assert.deepEqual([latest.pageActions, latest.toolTraces], [[], []], "fixture: the answer read and marked nothing itself");

		const { historyRevision, state } = await runtime.getSidebarState({ activeUrl: welcome });
		assert.equal(state.followUpFitsPage, true, "it fits the page the question was asked on");
		assert.equal(await fits(runtime, "https://example.test/lighthouses", historyRevision), false, "not the article the reader opens next");
		assert.equal(await fits(runtime, "chrome://newtab/", historyRevision), false, "nor a new tab");
		assert.equal(await fits(runtime, "", historyRevision), false, "nor a page the browser does not name");
		assert.equal(await fits(runtime, `${welcome}#try-it`, historyRevision), true, "it fits again once the reader is back, wherever on the page");
		assert.ok(!JSON.stringify(globalThis.chrome.storage.local.data).includes(welcome), "the page's address is not saved for this");

		// An answer can draw on several open tabs, and what it read and marked is
		// saved with it. Opened again later, that is what there is to go by.
		const data = globalThis.chrome.storage.local.data;
		const session = data.onhandBrowserSessions[data.onhandBrowserRuntime.currentSessionId];
		const pdf = "https://papers.test/sleep.pdf";
		const trace = (id, url, extra = {}) => ({ id, toolCallId: id, toolName: "browser_extract_content", state: "complete", startedAt: latest.createdAt,
			resultDetails: { tab: { id: 5, url } }, ...extra });
		session.turns = [
			{ ...latest, id: "earlier", pageActions: [{ key: "highlight:a", label: "", detail: "", url: "https://example.test/earlier" }] },
			{ ...latest, id: "latest",
				pageActions: [
					{ key: "highlight:b", label: "", detail: "", url: "https://example.test/marked" },
					{ key: "highlight:c", label: "", detail: "", url: `chrome-extension://onhand-test/pdf-viewer.html?url=${encodeURIComponent(pdf)}` },
				],
				toolTraces: [trace("read", "https://example.test/read?id=1"), trace("failed", "https://example.test/failed", { state: "error" })] },
		];
		const reopened = createOnhandBrowserRuntime(createReplayHost());
		for (const [url, expected] of [
			["https://example.test/marked", true],
			["https://example.test/read?id=1&utm_source=mail", true],
			["https://example.test/read?id=2", false],
			["https://example.test/failed", false],
			["https://example.test/earlier", false],
			[pdf, true],
			[`chrome-extension://onhand-test/pdf-viewer.html?url=${encodeURIComponent(pdf)}`, true],
			["https://example.test/", false],
		]) assert.equal(await fits(reopened, url), expected, `${url} ${expected ? "is" : "is not"} a page the latest answer was about`);
		console.log("Follow-up suggestion: only on a page its answer was about passed");
	} finally {
		test.setFollowUpSuggestionModelForTest(null);
		globalThis.fetch = originalFetch;
		installChromeStorageStub();
	}
}
