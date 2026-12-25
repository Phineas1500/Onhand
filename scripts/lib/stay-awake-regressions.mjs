import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Firefox stops a background that has made no extension call for 30 s. With the
// sidebar closed, an answer whose model thought or wrote for longer than that
// was cut off and lost with its question. While an answer is being worked on
// the runtime calls the host's stayAwake every 20 s, and never otherwise.
export async function runStayAwakeRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	installChromeStorageStub();
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const originalFetch = globalThis.fetch;
	const originalSetInterval = globalThis.setInterval;
	const timers = [];
	globalThis.setInterval = (callback, ms, ...args) => {
		const handle = originalSetInterval(callback, ms, ...args);
		timers.push({ handle, ms });
		return handle;
	};
	const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
	// What the model does with a question: a list of [milliseconds of silence, text], or a status to refuse with.
	let plan = [];
	globalThis.fetch = async (_url, init = {}) => {
		if (typeof plan === "number") return Response.json({ error: { message: "stubbed" } }, { status: plan });
		const steps = plan;
		const body = new ReadableStream({
			async start(controller) {
				const send = (text) => controller.enqueue(new TextEncoder().encode(text));
				init.signal?.addEventListener("abort", () => { try { controller.error(init.signal.reason); } catch {} });
				try {
					send(chunk({ role: "assistant", content: "" }));
					for (const [silence, content] of steps) {
						await wait(silence);
						send(chunk({ content }));
					}
					send(chunk({}, "stop"));
					send("data: [DONE]\n\n");
					controller.close();
				} catch {}
			},
		});
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	};
	const start = async (host) => {
		const runtime = createOnhandBrowserRuntime({ ...createReplayHost(), ...host });
		await runtime.updateSettings({ aiProvider: "openrouter", aiModel: "test/model", authMode: "api-key", aiApiKeys: { openrouter: "sk-test" }, diagnosticsEnabled: false, followUpSuggestionsEnabled: false, experimentalModelLaneClassifier: false });
		return runtime;
	};
	const ask = (runtime) => runtime.submitPrompt({ prompt: "What is this page about?", targetWindowId: 3 });
	try {
		let calls = [];
		const runtime = await start({ stayAwake: () => calls.push(Date.now()) });
		const quiet = async (after) => {
			calls = [];
			await wait(120_000);
			assert.deepEqual(calls, [], `nothing keeps the background awake ${after}`);
		};
		// The calls an answer needs: none of its gaps, its ends included, may come near 30 s.
		const longestGap = (from, to) => Math.max(...[...calls, to].map((at, index) => at - (index ? calls[index - 1] : from)));
		const answered = async (steps, expected) => {
			plan = steps;
			calls = [];
			const from = Date.now();
			await ask(runtime);
			const state = await waitForRuntimeCompletion(runtime, 200_000);
			assert.match(String(state.turns.at(-1).reply), expected);
			assert.ok(longestGap(from, Date.now()) <= 21_000, `the longest gap was ${longestGap(from, Date.now())} ms`);
			return calls.length;
		};
		await quiet("before the first question");

		assert.equal(await answered([[75_000, "Silent, then this."]], /Silent, then this/), 3, "one call every 20 s while the model thinks");
		await quiet("after an answer");
		assert.ok((await answered(Array.from({ length: 50 }, () => [1000, "word "]), /word word/)) >= 2, "a model that writes for 50 s is no different");
		assert.equal(await answered([[10, "Short."]], /Short/), 0, "a short answer makes no extra call");
		// The next question comes right after an answer: still one call every 20 s, not two.
		assert.equal(await answered([[45_000, "Second."]], /Second/), 2);
		await quiet("after two answers in a row");

		plan = 400;
		calls = [];
		await ask(runtime);
		assert.equal((await waitForRuntimeCompletion(runtime, 200_000)).turns.at(-1).error, true);
		await quiet("after an answer that failed");

		plan = [[80_000, "Never read."]];
		calls = [];
		await ask(runtime);
		await wait(30_000);
		assert.equal(calls.length, 1);
		await runtime.stop();
		assert.equal((await waitForRuntimeCompletion(runtime, 5000)).status, "Stopped");
		await quiet("after an answer that was stopped");

		// The open panel works on a voice call's own answer. When it closes, nothing
		// ends that answer: it must not keep the background awake for good.
		const sessionId = (await runtime.getState()).currentSession.sessionId;
		const requestId = crypto.randomUUID();
		await runtime.updateSettings({ liveDelegation: "responses" });
		calls = [];
		await runtime.liveResponses({ operation: "begin", sessionId, requestId, prompt: "Explain this." });
		await quiet("for a voice answer whose panel has closed");
		await runtime.liveResponses({ operation: "finish", sessionId, requestId, error: "Test complete", aborted: false });

		// Where the browser needs none of this (every Chromium), no timer runs.
		assert.ok(timers.some(({ ms }) => ms === 20_000));
		timers.splice(0);
		const chromium = await start({});
		plan = [[45_000, "Answered."]];
		await ask(chromium);
		assert.match(String((await waitForRuntimeCompletion(chromium, 200_000)).turns.at(-1).reply), /Answered/);
		assert.ok(!timers.some(({ ms }) => ms === 20_000), "no timer where the host asks for none");
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.setInterval = originalSetInterval;
		// One left running would keep the suite from ending.
		for (const { handle } of timers) clearInterval(handle);
	}
	const background = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	assert.match(background, /stayAwake: IS_FIREFOX \? \(\) => void chrome\.runtime\.getPlatformInfo\(\)\.catch\(\(\) => \{\}\) : undefined,/, "only Firefox is kept awake this way, with an extension call");
	console.log("Stay awake: a call every 20 s while an answer runs in Firefox, none before, between or after, and none elsewhere");
}
