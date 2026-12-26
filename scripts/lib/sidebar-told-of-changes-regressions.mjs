import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// What background.js answers when a panel asks for its state: its own code, on
// the given runtime. Only the page and the browser around it are stand-ins.
async function createFetchState() {
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const start = source.indexOf('if (message?.type === "sidebar:fetch-state")');
	const end = source.indexOf('if (message?.type === "sidebar:', start + 1);
	assert.ok(start > 0 && end > start, "background.js answers sidebar:fetch-state");
	const deps = {
		chrome: { runtime: { getManifest: () => ({ version: "0" }) } },
		ONHAND_EXTENSION_RUNTIME_REVISION: "test",
		resolveTargetTab: async () => ({ id: 9, url: "https://example.test/" }),
		simplifyTab: (tab) => tab,
		panelPageCapture: { cached: () => null, look: async () => null },
	};
	const handle = new Function(...Object.keys(deps), "getOnhandBrowserRuntime", "message", "sendResponse",
		`return (async () => { ${source.slice(start, end)} })();`);
	return (runtime, knownHistoryRevision) => new Promise((resolve, reject) => {
		handle(...Object.values(deps), () => runtime, { type: "sidebar:fetch-state", knownHistoryRevision }, resolve).catch(reject);
	});
}

// While an answer grows, a panel that has the rest is sent its last message
// only. Whatever happens meanwhile, what it then has is what a full read gives.
async function assertLastMessageIsEnough({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	installChromeStorageStub();
	globalThis.chrome.storage.local.data.onhandFreeTierBaseUrl = "https://free.test/v1"; // for the feedback
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const fetchState = await createFetchState();
	const openPanel = () => {
		let known, history;
		return {
			// Says what came: the whole history, its last message, or neither.
			async read(from = runtime) {
				const next = structuredClone(await fetchState(from, known));
				const whole = structuredClone(await from.getSidebarState());
				assert.equal(next.historyRevision, whole.historyRevision);
				if (!next.historyUnchanged) history = { turns: next.state.turns, messages: next.state.messages };
				else assert.ok(!("turns" in next.state) && !("messages" in next.state));
				if (next.lastMessage) {
					assert.equal(next.lastMessage.id, history.messages.at(-1).id);
					history.messages = [...history.messages.slice(0, -1), next.lastMessage];
				}
				known = next.historyRevision;
				assert.deepEqual(history, { turns: whole.state.turns, messages: whole.state.messages });
				return !next.historyUnchanged ? "whole" : next.lastMessage ? "last" : "same";
			},
			last: () => history.messages.at(-1),
			question: () => history.messages.at(-2).text,
			revision: () => known,
			turns: () => history.turns,
		};
	};
	const originalFetch = globalThis.fetch;
	const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
	let model = null; // the answer being written
	globalThis.fetch = async (url, init = {}) => {
		if (/answer-feedback$/.test(String(url))) return Response.json({ accepted: true });
		if (!/chat\/completions$/.test(String(url)) || !JSON.parse(init.body).stream) return new Response("{}", { status: 404 });
		const send = (controller, choice) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, ...choice }] })}\n\n`));
		return new Response(new ReadableStream({
			start(controller) {
				model = {
					async say(content) { send(controller, { delta: { role: "assistant", content } }); await settle(); },
					async drop() { controller.error(new TypeError("network error")); await settle(); },
					end() { send(controller, { finish_reason: "stop" }); controller.close(); },
				};
			},
		}), { headers: { "content-type": "text/event-stream" } });
	};
	const start = () => createOnhandBrowserRuntime(createReplayHost());
	const runtime = start();
	const ask = async (prompt) => {
		model = null;
		await runtime.submitPrompt({ prompt, attachments: [], learningMode: false, targetWindowId: 3 });
		while (!model) await settle();
	};
	try {
		await runtime.updateSettings({ aiProvider: "openrouter", aiModel: "deepseek/deepseek-v4-flash", authMode: "api-key", aiApiKeys: { openrouter: "sk-or-test" } });
		await ask("Say hello.");
		await model.say("Hello.");
		model.end();
		await waitForRuntimeCompletion(runtime);
		const first = openPanel(), oldest = openPanel();
		assert.deepEqual([await first.read(), await oldest.read()], ["whole", "whole"]);

		await ask("Tell me a short story.");
		assert.equal(await first.read(), "whole", "a new question");
		await model.say("One ");
		assert.equal(await first.read(), "last");
		assert.equal(first.last().text.trim(), "One");
		assert.equal(await first.read(), "same", "nothing is sent twice");

		const second = openPanel();
		await model.say("two ");
		assert.equal(await second.read(), "whole", "a panel opened in the middle of an answer");
		await model.say("three ");
		assert.equal(await first.read(), "last", "a panel that missed some words");
		await model.say("four");
		assert.deepEqual([await first.read(), await second.read()], ["last", "last"], "two panels");
		assert.equal(second.last().text, "One two three four");

		await runtime.submitAnswerFeedback({ turnId: first.turns()[0].id, reason: "wrong" });
		assert.equal(await first.read(), "whole", "a change to an earlier answer");
		assert.equal(first.turns()[0].answerFeedback.reason, "wrong");
		await model.say(" five");
		assert.equal(await first.read(), "last");

		const dropped = model;
		await dropped.drop();
		assert.equal(await first.read(), "last", "an answer taken back to be written again");
		assert.deepEqual([first.last().text, first.last().pending], ["", true]);
		while (model === dropped) await settle();
		await model.say("Once more");
		assert.equal(await first.read(), "last");
		assert.equal(first.last().text, "Once more");
		assert.equal(await first.read(start()), "whole", "the background was started again");
		assert.equal(await first.read(), "whole");

		model.end();
		await waitForRuntimeCompletion(runtime);
		assert.equal(await first.read(), "whole", "the answer is one of the turns");
		const { sessionId } = (await runtime.getState()).currentSession;
		await runtime.startNewSession();
		assert.equal(await first.read(), "whole", "a new session");
		await runtime.switchSession(sessionId);
		assert.equal(await first.read(), "whole", "another session");
		assert.equal(await second.read(), "whole");
		assert.deepEqual(second.turns().map((turn) => turn.reply), ["Hello.", "Once more"]);

		// Hosted voice: the question can be put right while the answer is written.
		const requestId = crypto.randomUUID();
		const voice = (operation, more) => runtime.liveResponses({ operation, sessionId, requestId, ...more });
		await voice("begin", { prompt: "How warm does it get?" });
		assert.equal(await first.read(), "whole");
		await voice("update", { prompt: "How warm does it get?", reply: "It can" });
		assert.equal(await first.read(), "last", "the same question again");
		await voice("update", { prompt: "How salty does it get?", reply: "" });
		assert.equal(await first.read(), "whole", "a question put right");
		assert.match(first.question(), /How salty/);
		await voice("update", { prompt: "How salty does it get?", reply: "As water" });
		assert.equal(await first.read(), "last");
		assert.equal(first.last().text, "As water");
		await voice("finish", { aborted: true });

		// The first history and the tenth are not taken for one another.
		const number = (panel) => panel.revision().split(":").at(-1).split(".")[0];
		for (let i = 0; number(first).length === number(oldest).length; i += 1) {
			assert.ok(i < 100, "each new name makes a new history");
			await runtime.renameSession(`Name ${i}`);
			await first.read();
		}
		assert.ok(number(first).startsWith(number(oldest)));
		assert.equal(await oldest.read(), "whole");
	} finally {
		globalThis.fetch = originalFetch;
	}
}

// The runtime says when what a side panel shows has changed. It says so once,
// and again only after a panel has asked for the state: however many pieces an
// answer comes in, there is at most one message for each time a panel asks.
export async function runSidebarToldOfChangesRegressions({ installChromeStorageStub, configureSmokeRuntime, createReplayHost, waitForRuntimeCompletion }) {
	await assertLastMessageIsEnough({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion });
	installChromeStorageStub();
	const answer = async (onTold) => {
		const told = [];
		const replay = createReplayHost();
		const host = {
			...replay,
			// Every step on the page takes a moment, as in a browser.
			async runCommand(...args) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return await replay.runCommand(...args);
			},
			onSidebarStateChanged(change) {
				told.push(change);
				onTold?.(runtime, change);
			},
		};
		const runtime = await configureSmokeRuntime(host);
		told.length = 0;
		await runtime.getSidebarState();
		await runtime.submitPrompt({ prompt: "Highlight Alpha smoke content and answer briefly.", targetWindowId: 3 });
		await waitForRuntimeCompletion(runtime);
		return { runtime, told };
	};

	// No panel open: only what a reader waits for is told each time.
	const alone = await answer();
	const urgent = alone.told.filter((change) => change.now).length;
	assert.ok(urgent >= 3, `the question, its answer and the end of the turn are urgent (${urgent})`);
	assert.ok(alone.told.length <= urgent + 1, `with no panel asking, one message stands for all the rest (${alone.told.length})`);
	for (const change of alone.told) assert.deepEqual(Object.keys(change), ["now"], "a message carries nothing of the conversation");

	// A panel that asks each time it is told is told again, and never misses the end.
	let asked = 0;
	let last = null;
	const watched = await answer((runtime) => {
		setTimeout(async () => {
			asked += 1;
			last = (await runtime.getSidebarState()).state;
		}, 0);
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	const watchedUrgent = watched.told.filter((change) => change.now).length;
	assert.ok(watched.told.length > watchedUrgent + 1, "a panel that asks hears of the next change");
	assert.ok(watched.told.length <= asked + watchedUrgent, `one message for each time it asked (${watched.told.length} for ${asked})`);
	assert.equal(last.activeRequestId, null);
	assert.equal(last.turns.at(-1).pending, false, "the last message comes after the last change");

	// Nothing changes: nothing is said, however often the panel polls.
	watched.told.length = 0;
	for (let poll = 0; poll < 50; poll += 1) {
		await watched.runtime.getSidebarState();
		await new Promise((resolve) => setTimeout(resolve, 900));
	}
	assert.deepEqual(watched.told, [], "an idle panel is sent nothing");
	console.log(`Side panel told of changes: ${watched.told.length} messages while idle, ${alone.told.length} for an answer no panel shows`);
}
