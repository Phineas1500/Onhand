import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { fixedTextId } from "./free-tier-fixed-texts.mjs";

// Onhand Free's model calls and Decisions calls go gzipped. Every call carries
// the whole conversation, so sending it plain is most of the wait on a slow
// connection. A server from before that must still get an answer out.
export async function runFreeUploadRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	installChromeStorageStub();
	// A copy of the runtime for each server: what a server cannot read is
	// remembered for as long as the extension's worker lives.
	const load = async (name) => await import(`../../packages/browser-extension/onhand-runtime.bundle.js?${name}`);
	const model = (provider, baseUrl) => ({ id: "gpt-6-luna", api: "openai-completions", provider, baseUrl, reasoning: false, input: ["text"], contextWindow: 1_050_000, maxTokens: 32_768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
	const free = model("onhand-free", "https://free.test/v1");
	const conversation = (chars) => ({ messages: [{ role: "user", content: "The page says 日本語 and 😀, then goes on. ".repeat(Math.ceil(chars / 40)), timestamp: 1 }] });
	const reply = () => new Response(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	const refusal = (status, message) => new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } });
	const originalFetch = globalThis.fetch;
	let requests = [];
	const read = (init) => {
		const encoding = new Headers(init.headers).get("content-encoding");
		return { encoding, bytes: encoding ? init.body.byteLength : Buffer.byteLength(init.body), text: encoding ? gunzipSync(Buffer.from(init.body)).toString() : init.body };
	};
	// Answers with what `server` returns for each request, and keeps them.
	const serve = (server) => {
		requests = [];
		globalThis.fetch = async (url, init = {}) => {
			init.signal?.throwIfAborted();
			if (!/\/(?:completions|decisions)$/.test(String(url))) return new Response("", { status: 200 });
			const request = { url: String(url), ...read(init) };
			requests.push(request);
			return await server(request, init);
		};
	};
	const call = async (test, target, context, options = {}) => {
		let last;
		for await (const event of test.streamOnhandProviderForTest(target, context, { apiKey: "oft_fixture", maxRetries: 0, ...options })) last = event;
		return last.type === "done" ? { text: last.message.content[0].text } : { stopReason: last.error.stopReason, error: last.error.errorMessage };
	};
	const encodings = () => requests.map((request) => request.encoding);
	const olderServer = (request) => (request.encoding ? refusal(400, "Request body must be JSON.") : reply());
	try {
		const { __browserRuntimeTest: test } = await load("reads-packed");
		serve(reply);
		assert.deepEqual(await call(test, free, conversation(100_000)), { text: "Done." });
		assert.deepEqual(encodings(), ["gzip"]);
		const sent = JSON.parse(requests[0].text);
		assert.equal(sent.messages.at(-1).content, conversation(100_000).messages[0].content, "the server unpacks the same conversation");
		assert.ok(requests[0].bytes * 3 < Buffer.byteLength(requests[0].text), `a long body is sent packed: ${requests[0].bytes} of ${Buffer.byteLength(requests[0].text)} bytes`);
		const packedText = requests[0].text;

		serve(reply);
		await call(test, free, conversation(200));
		await call(test, model("openrouter", "https://openrouter.ai/api/v1"), conversation(100_000));
		await call(test, model("openai", "https://api.openai.com/v1"), conversation(100_000));
		assert.deepEqual(encodings(), [null, null, null], "a short body goes as it is, and so does everything sent with the reader's own key");

		// Every other failure is the caller's to handle, as before: one request,
		// and the next one is packed again, made anew from the conversation.
		for (const [status, message] of [[400, "The free tier serves gpt-6-luna only."], [401, "Unknown free-tier token."], [413, "Request too large for the free tier."], [429, "Onhand Free is busy."]]) {
			serve(() => refusal(status, message));
			const failed = await call(test, free, conversation(100_000));
			assert.ok(failed.error.includes(message), `${status}: ${failed.error}`);
			assert.deepEqual(encodings(), ["gzip"], `${status} is not asked twice`);
		}
		serve(() => { throw new TypeError("Failed to fetch"); });
		assert.equal((await call(test, free, conversation(100_000))).stopReason, "error");
		assert.deepEqual(encodings(), ["gzip"], "a dropped connection is not taken for a server that cannot unpack");
		serve(reply);
		assert.deepEqual(await call(test, free, conversation(100_000)), { text: "Done." });
		assert.deepEqual([requests.length, requests[0].encoding, requests[0].text], [1, "gzip", packedText], "asked again, the body is whole, and packed: one has been answered");

		// Stop: before the request is out nothing is sent, and one that is out ends there.
		const stopped = new AbortController();
		serve(reply);
		const early = call(test, free, conversation(100_000), { signal: stopped.signal });
		stopped.abort();
		assert.equal((await early).stopReason, "aborted");
		assert.equal(requests.length, 0, "stopped while packing: nothing is sent");
		const stop = new AbortController();
		serve((_request, init) => new Promise((_, reject) => {
			init.signal.addEventListener("abort", () => reject(init.signal.reason));
			stop.abort();
		}));
		assert.equal((await call(test, free, conversation(100_000), { signal: stop.signal })).stopReason, "aborted");
		assert.equal(requests.length, 1, "stopped while sending: not asked again");

		// A server that cannot read a packed body: asked again plain, once, and
		// not packed for again. One from before packed bodies says 400, one that
		// got it damaged on the way 415.
		for (const [name, server] of [["older-server", olderServer], ["cannot-unpack", (request) => (request.encoding ? refusal(415, "Request body must be plain or gzipped JSON.") : reply())]]) {
			const { __browserRuntimeTest: other } = await load(name);
			serve(server);
			assert.deepEqual(await call(other, free, conversation(100_000)), { text: "Done." }, name);
			assert.deepEqual(encodings(), ["gzip", null], name);
			assert.equal(requests[1].text, requests[0].text, `${name}: the same request, plain`);
			assert.deepEqual(await call(other, free, conversation(100_000)), { text: "Done." });
			assert.deepEqual(encodings(), ["gzip", null, null], `${name}: remembered`);
			serve(() => refusal(400, "Request body must be JSON."));
			assert.match((await call(other, free, conversation(100_000))).error, /must be JSON/);
			assert.equal(requests.length, 1, "a plain body refused is refused");
		}

		// No reply at all to a packed body: something on the way may drop those.
		// Until one has been answered, the next try goes plain, and an answer to
		// that settles it. A connection that drops both is packed for again.
		const { __browserRuntimeTest: filtered } = await load("drops-packed");
		const dropped = () => { throw new TypeError("Failed to fetch"); };
		const long = () => call(filtered, free, conversation(100_000));
		serve(dropped);
		for (let round = 0; round < 4; round += 1) assert.equal((await long()).stopReason, "error");
		assert.deepEqual(encodings(), ["gzip", null, "gzip", null], "a dead connection settles nothing, and each call is one request");
		const given = new AbortController();
		serve((_request, init) => new Promise((_, reject) => {
			init.signal.addEventListener("abort", () => reject(init.signal.reason));
			given.abort();
		}));
		await call(filtered, free, conversation(100_000), { signal: given.signal });
		serve((request) => (request.encoding ? dropped() : reply()));
		assert.equal((await long()).stopReason, "error");
		assert.deepEqual(encodings(), ["gzip"], "a call that was stopped says nothing about packing");
		assert.deepEqual([await long(), await long()], [{ text: "Done." }, { text: "Done." }]);
		assert.deepEqual(encodings(), ["gzip", null, null], "plain from then on");

		// Fixed texts. The instructions and each tool are named by id, inside a
		// packed and wrapped request, once the server has said that it has them.
		const { __browserRuntimeTest: naming } = await load("fixed-texts");
		const tools = naming.allToolsForTest();
		const asked = (systemPrompt = naming.systemPromptForTest, target = free) => call(naming, target, { ...conversation(3000), systemPrompt, tools });
		serve(reply);
		await asked();
		await asked();
		const wholeText = requests[0].text;
		assert.equal(requests[1].text, wholeText, "a server that offers no ids gets the whole request");
		const wholeBody = JSON.parse(wholeText);
		const ids = [wholeBody.messages[0].content, ...wholeBody.tools].map(fixedTextId);
		const offering = (list) => (request, made = reply()) => { if (request.encoding) made.headers.set("X-Onhand-Fixed-Texts", list.join(",")); return made; };
		serve(offering(ids));
		await asked();
		assert.equal(requests[0].text, wholeText);
		serve(reply);
		assert.deepEqual(await asked(), { text: "Done." });
		assert.equal(encodings()[0], "gzip");
		const { fixed, ...unwrapped } = JSON.parse(requests[0].text);
		assert.deepEqual(unwrapped, {}, "a server without the texts finds no model and no messages");
		assert.deepEqual([fixed.messages[0].content, ...fixed.tools], ids.map((id) => ({ id })));
		assert.deepEqual({ ...fixed, messages: fixed.messages.slice(1), tools: null }, { ...wholeBody, messages: wholeBody.messages.slice(1), tools: null }, "all else is as it was");
		assert.ok(requests[0].bytes < 4000, `${requests[0].bytes} bytes for a request of ${wholeText.length}`);
		// Text that is not a release's goes whole: other instructions, a tool the server lacks, another provider.
		serve(offering(ids.slice(0, -1)));
		await asked("Other instructions.");
		assert.equal(JSON.parse(requests[0].text).fixed.messages[0].content, "Other instructions.");
		await asked(undefined, model("openrouter", "https://openrouter.ai/api/v1"));
		assert.deepEqual([requests[1].encoding, JSON.parse(requests[1].text).messages[0].content], [null, naming.systemPromptForTest]);
		await call(naming, free, conversation(3000));
		assert.ok(JSON.parse(requests[2].text).messages, "a request with no such text is not wrapped");
		// Refused for the names: whole at once, packed, and no more names until they are offered again.
		// 409 is a server that has lost one, the 400s are what it was before fixed texts and before packed bodies.
		const withoutTexts = (request) => (JSON.parse(request.text).model ? reply() : refusal(400, "The free tier serves gpt-6-luna only."));
		const lostOne = (request) => (JSON.parse(request.text).model ? reply() : Response.json({ error: { message: "Please send the whole request.", code: "unknown_fixed_text" } }, { status: 409 }));
		const offer = async () => { serve(offering(ids)); await asked(); serve(offering(ids)); await asked(); assert.ok(JSON.parse(requests[0].text).fixed); };
		for (const [name, server] of [["lost one", lostOne], ["before fixed texts", withoutTexts]]) {
			await offer();
			serve(server);
			assert.deepEqual(await asked(), { text: "Done." }, name);
			assert.deepEqual(encodings(), ["gzip", "gzip"], name);
			assert.equal(requests[1].text, wholeText, `${name}: the whole request`);
			await asked();
			assert.deepEqual([requests.length, requests[2].text], [3, wholeText], `${name}: remembered`);
		}
		await offer();
		serve(() => refusal(400, "Invalid schema for function."));
		assert.match((await asked()).error, /Invalid schema/);
		assert.equal(requests.length, 1, "any other 400 is not asked twice");
		serve(olderServer);
		assert.deepEqual(await asked(), { text: "Done." });
		assert.deepEqual(encodings(), ["gzip", null]);
		assert.equal(requests[1].text, wholeText, "a plain body never carries an id");

		// Decisions, and a whole turn on a server from before packed bodies.
		const { __browserRuntimeTest: classifier, createOnhandBrowserRuntime } = await load("older-server-turn");
		const classified = (request) => Response.json({ answers: JSON.parse(request.text).questions.map(({ name }) => ({ type: "predicate", name, probability: name === "pageScoped" ? 0.98 : 0.01 })) });
		serve(classified);
		const endpoint = { url: "https://free.test/v1/decisions", headers: { Authorization: "Bearer oft_fixture" } };
		await classifier.classifyPromptIntentWithDecisionsForTest({ ...endpoint, freeTier: true }, "Summarize this page.");
		await classifier.classifyPromptIntentWithDecisionsForTest("sk-test-key", "Summarize this page.");
		assert.deepEqual(encodings(), ["gzip", null], "Decisions is packed for Onhand Free only");
		assert.equal(requests[0].text, requests[1].text);
		Object.assign(globalThis.chrome.storage.local.data, { onhandFreeTierBaseUrl: "https://free.test/v1", onhandFreeTierToken: "oft_fixture" });
		serve((request) => (request.encoding ? refusal(400, "Request body must be JSON.") : request.url.endsWith("/decisions") ? classified(request) : reply()));
		const runtime = createOnhandBrowserRuntime(createReplayHost());
		await runtime.updateSettings({ aiProvider: "onhand-free", aiModel: "gpt-6-luna", authMode: "api-key", diagnosticsEnabled: false, experimentalModelLaneClassifier: true });
		await runtime.submitPrompt({ prompt: "What is this page about?", displayPrompt: "What is this page about?", attachments: [] });
		const turn = (await waitForRuntimeCompletion(runtime)).turns.at(-1);
		assert.equal(turn.error, false, turn.assistantText);
		assert.ok(requests.length >= 3);
		assert.equal(encodings().filter(Boolean).length, 1, "one packed try for the whole turn");
		assert.equal(requests[0].text, requests[1].text);
	} finally {
		globalThis.fetch = originalFetch;
		installChromeStorageStub();
	}
	console.log("Onhand Free bodies go packed, and plain to a server that cannot unpack passed");
}
