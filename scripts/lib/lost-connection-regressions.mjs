import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";

// An answer whose connection is lost was asked again after 2.5 and 8 seconds
// and then thrown away, so a line that was gone for 20 seconds cost the whole
// answer. On Onhand Free it is now asked again when the line is back, for 30
// seconds. These run whole turns against a service whose line can be cut.
export async function runLostConnectionRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	const originalFetch = globalThis.fetch;
	const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	const browser = { onLine: true };
	Object.defineProperty(globalThis, "navigator", { configurable: true, get: () => browser });
	const PARTIAL = "The first half of the answer.";
	const WHOLE = "The whole answer, both halves of it.";
	const chunk = (delta, finish_reason = null) => new TextEncoder().encode(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
	const reply = (text) => new Response(new Blob([chunk({ role: "assistant", content: text }, "stop"), "data: [DONE]\n\n"]).stream(), { headers: { "content-type": "text/event-stream" } });
	const brokenOff = (text) => {
		let sent = false;
		return new Response(new ReadableStream({
			pull(stream) {
				if (sent) return new Promise((done) => setTimeout(() => { stream.error(new TypeError("network error")); done(); }, 300));
				sent = true;
				stream.enqueue(chunk({ role: "assistant", content: text }));
			},
		}), { headers: { "content-type": "text/event-stream" } });
	};
	let copies = 0;
	// One question. `server(n, at)` answers the n-th model call; undefined is a
	// line that is down. `looks(at)` says whether a look finds the service.
	// Times are seconds since the first model call failed.
	const ask = async ({ server, reachable = () => true, answeredBefore = true, settings = { aiProvider: "onhand-free", aiModel: "gpt-6-luna" }, stopAt = 0, during = null }) => {
		installChromeStorageStub();
		Object.assign(globalThis.chrome.storage.local.data, { onhandFreeTierBaseUrl: "https://free.test/v1", onhandFreeTierToken: "oft_fixture" });
		browser.onLine = true;
		const { createOnhandBrowserRuntime } = await import(`../../packages/browser-extension/onhand-runtime.bundle.js?lost-connection-${copies += 1}`);
		const run = { calls: [], looks: [], lostAt: null, statuses: [] };
		const seconds = () => Math.round((Date.now() - run.lostAt) / 100) / 10;
		let warm = answeredBefore;
		globalThis.fetch = async (url, init = {}) => {
			init.signal?.throwIfAborted();
			const path = new URL(String(url)).pathname;
			if (path === "/v1/reachable") {
				assert.equal(init.method, "HEAD");
				assert.equal(init.headers, undefined, "a look carries neither the reader's token nor anything about the question");
				assert.equal(init.body, undefined);
				run.looks.push(seconds());
				const answers = reachable(seconds());
				if (answers === "hangs") return await new Promise((_, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason), { once: true }));
				if (!answers) throw new TypeError("Failed to fetch");
				return new Response(null, { status: 404 });
			}
			if (!path.endsWith("/completions")) return new Response("{}", { status: 200 });
			// The next question Onhand suggests is asked for without tools.
			const { tools } = JSON.parse(typeof init.body === "string" ? init.body : gunzipSync(Buffer.from(init.body)).toString());
			if (warm || !tools?.length) return reply("Warm.");
			run.lostAt ??= Date.now();
			run.calls.push(seconds());
			const answer = server(run.calls.length, seconds());
			if (!answer) throw new TypeError("Failed to fetch");
			return answer;
		};
		const runtime = createOnhandBrowserRuntime(createReplayHost());
		await runtime.updateSettings({ ...settings, authMode: "api-key", diagnosticsEnabled: false });
		const question = { prompt: "What is this page about?", displayPrompt: "What is this page about?", attachments: [] };
		if (warm) {
			await runtime.submitPrompt(question);
			await waitForRuntimeCompletion(runtime);
			warm = false;
		}
		await runtime.submitPrompt(question);
		for (let tick = 0; tick < 2400; tick += 1) {
			const state = await runtime.getState();
			if (state.status !== run.statuses.at(-1)?.[1]) run.statuses.push([run.lostAt === null ? null : seconds(), state.status]);
			run.draft = String(state.messages?.at(-1)?.text || "");
			during?.(run, state, seconds);
			if (!state.activeRequestId) break;
			if (stopAt && run.lostAt !== null && seconds() >= stopAt && !run.stoppedAt) {
				run.stoppedAt = seconds();
				await runtime.stop();
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		run.endedAt = seconds();
		run.turn = (await runtime.getState()).turns.at(-1);
		run.said = run.statuses.filter(([at]) => at !== null).map(([, status]) => status);
		return run;
	};
	const down = undefined;
	const WAITING = "Connection lost — waiting for it to come back...";
	try {
		// Gone for 20 seconds in the middle of the text.
		const drafts = new Set();
		const back = await ask({
			server: (n, at) => (n === 1 ? brokenOff(PARTIAL) : at >= 20 ? reply(WHOLE) : down),
			reachable: (at) => at >= 20,
			during: (run, state) => { if (state.status === WAITING) drafts.add(run.draft); },
		});
		assert.equal(back.turn.error, false, back.turn.reply);
		assert.equal(back.turn.reply, WHOLE, "the answer is whole, with nothing of the first try left in it");
		assert.equal(back.calls.length, 2, "one model call is asked again, once");
		assert.ok(back.calls[1] >= 20 && back.calls[1] <= 25, `when the line is back (${back.calls[1]} s)`);
		assert.ok(back.looks.length <= 10, `a wait costs few looks (${back.looks.length})`);
		assert.ok(back.looks.every((at, index) => index === 0 || at - back.looks[index - 1] >= 0.9), "never more than one a second");
		assert.ok(back.said.includes(WAITING), back.said.join(" / "));
		assert.deepEqual([...drafts], [PARTIAL], "what was written stays on the screen meanwhile");

		// Back at once: asked again after the same 2.5 seconds as before.
		const blip = await ask({ server: (n) => (n === 1 ? brokenOff(PARTIAL) : reply(WHOLE)) });
		assert.equal(blip.turn.reply, WHOLE);
		assert.ok(blip.calls[1] >= 2.7 && blip.calls[1] <= 3.1, `a short loss waits no longer than it did (${blip.calls[1]} s)`);
		assert.equal(blip.looks.length, 1);

		// Never back: 30 seconds, then the connection is named and the text kept.
		for (const [reachable, longest] of [[() => false, 31.5], [() => "hangs", 36.5]]) {
			const gone = await ask({ server: (n) => (n === 1 ? brokenOff(PARTIAL) : down), reachable });
			assert.equal(gone.calls.length, 1, "no model call is sent into a line that is down");
			assert.equal(gone.turn.error, true);
			assert.ok(gone.turn.reply.startsWith(PARTIAL), gone.turn.reply);
			assert.match(gone.turn.reply, /Error: Onhand lost its connection while answering\. Check your internet connection, then ask again\.$/);
			assert.ok(gone.endedAt >= 30 && gone.endedAt <= longest, `the wait ends (${gone.endedAt} s)`);
			assert.ok(gone.looks.length <= 12, `${gone.looks.length} looks`);
			assert.doesNotMatch(gone.said.join(" / "), /provider/i);
		}

		// Stop ends the wait at once, also in the middle of a look.
		for (const reachable of [() => false, () => "hangs"]) {
			const stopped = await ask({ server: (n) => (n === 1 ? brokenOff(PARTIAL) : reply(WHOLE)), reachable, stopAt: 5 });
			assert.ok(stopped.endedAt - stopped.stoppedAt <= 0.3, `stopped at ${stopped.stoppedAt} s, over at ${stopped.endedAt} s`);
			assert.equal(stopped.calls.length, 1);
			assert.equal(stopped.turn.error, false);
			assert.doesNotMatch(stopped.turn.reply, /Error/);
		}

		// The browser says it is offline, and then that it is not: looked at once.
		const online = await ask({
			server: (n, at) => { browser.onLine = at >= 12.6; return browser.onLine ? reply(WHOLE) : down; },
			reachable: (at) => at >= 12.6,
			answeredBefore: false,
			during: (run, _state, seconds) => { if (run.lostAt !== null) browser.onLine = seconds() >= 12.6; },
		});
		assert.equal(online.turn.reply, WHOLE, "a question asked while offline is waited for too");
		assert.ok(online.calls[1] >= 12.6 && online.calls[1] <= 13.2, `asked again as soon as the browser is back online (${online.calls[1]} s)`);

		// A network that has never let anyone through to the service: as before.
		const blocked = await ask({ server: () => down, reachable: () => false, answeredBefore: false });
		assert.deepEqual([blocked.calls.length, blocked.looks.length], [3, 0]);
		assert.ok(blocked.endedAt <= 11.5, `said after ${blocked.endedAt} s`);
		assert.match(blocked.turn.reply, /^Error: Onhand lost its connection while answering\./);

		// Two losses in one answer, the second 20 seconds into the repeated reply.
		const twice = await ask({
			server: (n) => (n === 1 ? brokenOff(PARTIAL) : n === 2 ? new Response(new ReadableStream({
				start(stream) {
					stream.enqueue(chunk({ role: "assistant", content: PARTIAL }));
					setTimeout(() => stream.error(new TypeError("network error")), 20_000);
				},
			}), { headers: { "content-type": "text/event-stream" } }) : reply(WHOLE)),
		});
		assert.equal(twice.turn.reply, WHOLE);
		assert.equal(twice.calls.length, 3);

		// The line answers looks and drops every model call: twice again at most.
		const flapping = await ask({ server: (n) => (n === 1 ? brokenOff(PARTIAL) : down) });
		assert.equal(flapping.calls.length, 3);
		assert.equal(flapping.turn.error, true);

		// What answers once the line is back may turn the question down.
		const limit = "You have used today's Onhand Free answers. The limit resets tomorrow.";
		const refused = await ask({ server: (n) => (n === 1 ? brokenOff(PARTIAL) : Response.json({ error: { message: limit } }, { status: 429 })) });
		assert.equal(refused.calls.length, 2, "a daily limit is not asked again");
		assert.match(refused.turn.reply, /resets tomorrow/);
		const portal = await ask({ server: (n) => (n === 1 ? brokenOff(PARTIAL) : new Response("<!DOCTYPE html><html><body>Sign in</body></html>", { headers: { "content-type": "text/html" } })) });
		assert.match(portal.turn.reply, /something else answered in its place/, "a sign-in page is named as one");

		// The reader's own key: nothing but the two fixed tries, as before.
		const ownKey = await ask({ settings: { aiProvider: "openrouter", aiModel: "deepseek/deepseek-v4-flash", aiApiKeys: { openrouter: "sk-or-test" } }, server: (n) => (n === 1 ? brokenOff(PARTIAL) : down) });
		assert.deepEqual([ownKey.calls.length, ownKey.looks.length], [3, 0], ownKey.turn.reply);
		assert.ok(ownKey.endedAt <= 11.5, `said after ${ownKey.endedAt} s`);
	} finally {
		globalThis.fetch = originalFetch;
		if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
		else delete globalThis.navigator;
		installChromeStorageStub();
	}
	console.log("An answer waits 30 seconds for a lost connection passed");
}

// While Onhand waits for a lost connection the panel showed "Working", as for
// any other step: the runtime's status is in a menu that is closed.
export async function runLostConnectionPanelRegressions({ renderSidebar, createState }) {
	const state = createState();
	state.activeRequestId = state.currentTurnId = "asked";
	state.messages = [
		{ id: "user:asked", text: "What is this page about?", createdAt: "2026-12-25T12:00:00.000Z" },
		{ id: "assistant:asked", text: "The first half.", pending: true, createdAt: "2026-12-25T12:00:00.000Z" },
	];
	state.activities = [{ id: "read", kind: "tool", toolName: "browser_extract_content", label: "Reading page...", state: "running" }];
	state.status = "Writing answer...";
	const dom = await renderSidebar(state, []);
	const { shadowRoot } = dom.window.document.querySelector("#onhand-extension-sidebar-host");
	const shown = async (status) => {
		state.status = status;
		await dom.window.__onhandSidebarTestHooks.requestState();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const turn = shadowRoot.querySelector("[data-onhand-turn-id='asked']");
		return [turn.querySelector(".onhand-progress > summary").textContent, shadowRoot.getElementById("helper").textContent, turn.querySelector(".onhand-response").textContent.trim()];
	};
	try {
		const working = ["Working · Reading page", "Onhand is responding · press Stop to cancel", "The first half."];
		assert.deepEqual(await shown("Writing answer..."), working);
		const waiting = "Connection lost — waiting for it to come back...";
		assert.deepEqual(await shown(waiting), [waiting, `${waiting} · press Stop to cancel`, "The first half."]);
		assert.deepEqual(await shown("Thinking..."), working, "gone once the line is back");
	} finally {
		dom.window.close();
	}
	console.log("The panel says that the connection is lost passed");
}
