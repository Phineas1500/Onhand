// GOOD TEST: caught, 2026-12: the survey page and the Worker checked an email address differently. Also failed on each spending rule broken on purpose.
import "./lib/skip-idle-time.mjs"; // first, so everything after it uses the test clock
import assert from "node:assert/strict";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { streamOpenAICompletions } from "@earendil-works/pi-ai/compat";
import { currentFixedTexts, fixedTextId, fixedTextsNotDeployed } from "./lib/free-tier-fixed-texts.mjs";
import worker, { __freeTierTest } from "../workers/free-tier/src/index.mjs";
import { FIXED_TEXTS, FIXED_TEXT_RELEASES } from "../workers/free-tier/src/fixed-texts.mjs";

import { FREE_TIER_MODEL, OPENAI_CHAT_URL, OPENAI_DECISIONS_URL, MAX_OUTPUT_TOKENS, SERVICE_UNAVAILABLE_MESSAGE, accountRefusal, prepareOpenAIRequestBody, openAIUsageCost, prepareDecisionsRequestBody, decisionsUsageCost } from "../workers/free-tier/src/openai-upstream.mjs";
import { DEFAULT_REGION_FALLBACK_MODEL, OPENROUTER_CHAT_URL, REGION_FALLBACK_PROVIDERS, REGION_UNAVAILABLE_MESSAGE, prepareRegionFallbackRequestBody, regionFallbackModel, regionUnavailable } from "../workers/free-tier/src/region-fallback.mjs";
const { MAX_BODY_BYTES, QUOTA_BYPASS_HEADER, quotaBypassAuthorized, timingSafeEqualText } = __freeTierTest;
const FREE_TIER_TEXT_MODEL = FREE_TIER_MODEL;
assert.equal(MAX_BODY_BYTES, 2_500_000);
const messages = [{ role: "user", content: [{ type: "text", text: "Describe this" }, { type: "image_url", image_url: { url: "data:image/png;base64,fixture" } }] }];
const tools = [{ type: "function", function: { name: "browser_read", parameters: { type: "object", properties: {} } } }];
const prepared = prepareOpenAIRequestBody({ model: "unapproved/model", messages, tools, stream: true,
 max_tokens: 999999, reasoning_effort: "high", service_tier: "priority", store: true, n: 99,
 provider: { only: ["other"] }, models: ["other"], transforms: ["middle-out"], route: "fallback", stream_options: { include_usage: false } });
assert.equal(prepared.model, "gpt-6-luna");
assert.equal(prepared.max_completion_tokens, MAX_OUTPUT_TOKENS);
assert.equal(prepared.reasoning_effort, "none");
assert.equal(prepared.service_tier, "default");
assert.equal(prepared.store, false);
assert.equal(prepared.n, 1);
assert.deepEqual(prepared.messages, messages);
assert.deepEqual(prepared.tools, tools);
assert.deepEqual(prepared.stream_options, { include_usage: true });
for (const key of ["provider", "models", "transforms", "route", "max_tokens"]) assert.equal(Object.hasOwn(prepared, key), false);
for (const value of [-2, Infinity, "bogus", 50000, 0.5]) {
 const body = prepareOpenAIRequestBody({ max_completion_tokens: value });
 assert.ok(body.max_completion_tokens >= 1 && body.max_completion_tokens <= MAX_OUTPUT_TOKENS);
 assert.equal(Object.hasOwn(body, "stream_options"), false);
}
assert.equal(openAIUsageCost({ prompt_tokens: 1000, completion_tokens: 100 }), 0.00015);
assert.equal(openAIUsageCost({ prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 200 } }), 0.000119);
assert.equal(openAIUsageCost({ prompt_tokens: 272001, completion_tokens: 100 }), (272001 * 0.2 + 75) / 1e6);
assert.equal(openAIUsageCost({ prompt_tokens: 272000, completion_tokens: 100 }), 0.02725);
assert.equal(openAIUsageCost({ prompt_tokens: 0, completion_tokens: 0 }), 0);
for (const usage of [null, {}, { prompt_tokens: 1 }, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: 1, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 2 } }]) assert.equal(openAIUsageCost(usage), undefined);

const bypassSecret = "dev-bypass-secret-123456";
const bypassDeviceHash = "devicehash123";
const bypassEnv = {
	ONHAND_FREE_QUOTA_BYPASS_SECRET: bypassSecret,
	ONHAND_FREE_QUOTA_BYPASS_DEVICE_HASHES: bypassDeviceHash,
	ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT: String(Date.now() + 60_000),
};
const requestWithBypass = (value) =>
	new Request("https://example.test/v1/chat/completions", {
		headers: value ? { [QUOTA_BYPASS_HEADER]: value } : {},
	});

assert.equal(timingSafeEqualText(bypassSecret, bypassSecret), true);
assert.equal(timingSafeEqualText(bypassSecret, "dev-bypass-secret-000000"), false);
assert.equal(quotaBypassAuthorized(requestWithBypass(bypassSecret), bypassEnv, bypassDeviceHash), true);
assert.equal(quotaBypassAuthorized(requestWithBypass("wrong"), bypassEnv, bypassDeviceHash), false);
assert.equal(quotaBypassAuthorized(requestWithBypass(bypassSecret), { ...bypassEnv, ONHAND_FREE_QUOTA_BYPASS_SECRET: "short" }, bypassDeviceHash), false);
assert.equal(quotaBypassAuthorized(requestWithBypass(""), bypassEnv, bypassDeviceHash), false);
assert.equal(quotaBypassAuthorized(requestWithBypass(bypassSecret), { ...bypassEnv, ONHAND_FREE_QUOTA_BYPASS_DEVICE_HASHES: "" }, bypassDeviceHash), false);
assert.equal(quotaBypassAuthorized(requestWithBypass(bypassSecret), bypassEnv, "other-device"), false);
assert.equal(quotaBypassAuthorized(requestWithBypass(bypassSecret), { ...bypassEnv, ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT: String(Date.now() - 60_000) }, bypassDeviceHash), false);



// Exercise the real request/stream handlers. Only the external provider and
// bindings are mocked; no production credentials or model calls are used.
const { DailyCostLedger } = await import("../workers/free-tier/src/daily-cost-ledger.mjs");
class MemoryStorage {
	values = new Map();
	alarmAt = null;
	tail = Promise.resolve();
	async get(key) { return structuredClone(this.values.get(key)); }
	async put(key, value) {
		for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) this.values.set(k, structuredClone(v));
	}
	async delete(key) { return this.values.delete(key); }
	async list({ prefix = "", limit = Infinity } = {}) {
		return new Map([...this.values].filter(([key]) => key.startsWith(prefix)).slice(0, limit).map(([k, v]) => [k, structuredClone(v)]));
	}
	async getAlarm() { return this.alarmAt; }
	async setAlarm(at) { this.alarmAt = at; }
	async deleteAll() { this.values.clear(); this.alarmAt = null; }
	async transaction(fn) {
		const run = this.tail.then(async () => {
			const before = structuredClone(this.values);
			const alarm = this.alarmAt;
			try { return await fn(this); }
			catch (error) { this.values = before; this.alarmAt = alarm; throw error; }
		});
		this.tail = run.catch(() => {});
		return await run;
	}
}

const token = "oft_worker_regression_fixture";
const day = new Date().toISOString().slice(0, 10);
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const originalConsoleError = console.error;
let generationSequence = 0;
function fixture(startingCost = 0) {
	const data = new Map([[`token:${token}`, "{}"], [`cost:${day}`, String(startingCost)]]);
	const events = [];
	const tasks = [];
	const ledgers = new Map();
	const env = {
		OPENAI_API_KEY: "mock-openai-key",
		OPENROUTER_API_KEY: "mock-legacy-key",
		DAILY_COST_CAP_USD: "5",
		FREE_TIER_KV: { get: async (key) => data.get(key) ?? null, put: async (key, value) => { data.set(key, value); } },
		ONHAND_ANALYTICS: { writeDataPoint: (point) => { events.push(point); } },
	};
	env.FREE_TIER_COST_LEDGER = {
		getByName(name) {
			if (!ledgers.has(name)) ledgers.set(name, new DailyCostLedger(new MemoryStorage(), env));
			return ledgers.get(name);
		},
	};
	return {
		env, data, events, ledgers,
		ctx: { waitUntil: (task) => { tasks.push(task); } },
		async flush() { for (let i = 0; i < tasks.length; i++) await tasks[i]; },
		async cost(targetDay = day) { return env.FREE_TIER_COST_LEDGER.getByName(targetDay).total(targetDay); },
	};
}
function chatRequest(stream = true, headers = {}) {
	return new Request("https://worker.test/v1/chat/completions", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Onhand-Turn-Id": "fixture-turn", ...headers },
		body: JSON.stringify({ model: FREE_TIER_TEXT_MODEL, stream, messages: [{ role: "user", content: "fixture" }] }),
	});
}
// Magnified synthetic token counts exercise dollar-scale quota arithmetic.
function completionPayload(cost = 0.25) {
	return { id: `chatcmpl-fixture-${++generationSequence}`, model: FREE_TIER_TEXT_MODEL,
		choices: [{ delta: { content: "fixture" } }], usage: { prompt_tokens: 0, completion_tokens: Math.round(cost * 2_000_000), total_tokens: Math.round(cost * 2_000_000) } };
}
function providerResponse(payload, kind = "complete") {
	if (kind === "json") return Response.json(payload);
	let pulls = 0;
	return new Response(new ReadableStream({ pull(controller) {
		if (pulls++ === 0) controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
		else if (kind === "error") controller.error(new Error("fixture stream disconnected"));
		else if (kind === "cancel") return new Promise(() => {});
		else controller.close();
	} }), { headers: { "Content-Type": "text/event-stream" } });
}
async function handle(f, stream = true, headers = {}) { return worker.fetch(chatRequest(stream, headers), f.env, f.ctx); }
function providerMock(payload, kind = "complete", metadata = { total_cost: 0.25 }) {
	return async (url, init) => {
		if (String(url).includes("/generation")) return Response.json({ data: { id: payload.id, ...metadata } });
		assert.equal(String(url), OPENAI_CHAT_URL);
		assert.equal(init.headers.Authorization, "Bearer mock-openai-key");
		assert.equal(JSON.parse(init.body).model, "gpt-6-luna");
		return providerResponse(payload, kind);
	};
}
try {
	for (const kind of ["complete", "json", "cancel", "error"]) {
		const f = fixture();
		globalThis.fetch = providerMock(completionPayload(), kind);
		const response = await handle(f, kind !== "json");
		assert.equal(response.status, 200);
		if (kind === "cancel") {
			const reader = response.body.getReader();
			await reader.read();
			// The stream has another reader.read pending when cancellation fires.
			await reader.cancel("fixture stop");
		} else if (kind === "error") await assert.rejects(response.text(), /disconnected/);
		else assert.match(await response.text(), /fixture/);
		await f.flush();
		assert.equal(await f.cost(), 0.25, `${kind}: charged response reaches daily total`);
		const terminal = f.events.filter((event) => ["chat_stream_complete", "chat_response_complete", "chat_stream_error", "chat_stream_cancelled"].includes(event.indexes[0]));
		assert.equal(terminal.length, 1, `${kind}: exactly one finalization even during pending-read cancellation`);
		assert.equal(terminal[0].doubles[9], 0.25);
	}

	// Incoming network abort and ReadableStream.cancel can both notify the same
	// response. Their pending-read race must still account and emit exactly once.
	{
		const f = fixture();
		globalThis.fetch = providerMock(completionPayload(), "cancel");
		const abort = new AbortController();
		const request = new Request(chatRequest(), { signal: abort.signal });
		const response = await worker.fetch(request, f.env, f.ctx);
		const reader = response.body.getReader();
		await reader.read();
		abort.abort();
		await reader.cancel();
		await f.flush();
		assert.equal(await f.cost(), 0.25);
		assert.equal(f.events.filter((event) => event.indexes[0] === "chat_stream_cancelled").length, 1);
	}

	// A client disconnect before the response body exists must release the
	// admission's concurrency slot, even when production stops the handler at
	// its pending await. Two leaked slots fill the per-device cap of 2 for the
	// 5-minute lease, so every later Onhand Free call fails as "busy".
	{
		const activeSlots = async (f) => {
			let total = 0;
			for (const [key, value] of await f.env.FREE_TIER_COST_LEDGER.getByName(day).storage.list({ prefix: "active" })) total += key === "active" ? 0 : value;
			return total;
		};
		const cancelledEvents = (f) => f.events.filter((event) => event.indexes[0] === "chat_stream_cancelled").map((event) => event.blobs[14]);

		// The admission commits, but the handler never resumes (production's
		// clientDisconnected invocation); only the disconnect cleanup runs.
		{
			const f = fixture();
			const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
			let admitted = 0;
			ledger.admit = async (entry) => { await DailyCostLedger.prototype.admit.call(ledger, entry); admitted++; return new Promise(() => {}); };
			globalThis.fetch = async () => { throw new Error("A request cancelled during admission must not contact the provider"); };
			const abort = new AbortController();
			void worker.fetch(new Request(chatRequest(), { signal: abort.signal }), f.env, f.ctx);
			while (!admitted) await new Promise((resolve) => setTimeout(resolve, 5));
			assert.equal(await activeSlots(f), 1);
			abort.abort();
			await f.flush();
			assert.equal(await activeSlots(f), 0, "an interrupted admission releases its slot by id");
			assert.deepEqual(cancelledEvents(f), ["client_cancelled_during_admission"]);
		}

		// The handler does resume after admission: one cancellation, no provider call.
		{
			const f = fixture();
			const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
			const abort = new AbortController();
			ledger.admit = async (entry) => { const result = await DailyCostLedger.prototype.admit.call(ledger, entry); abort.abort(); return result; };
			globalThis.fetch = async () => { throw new Error("A cancelled request must not contact the provider"); };
			const response = await worker.fetch(new Request(chatRequest(), { signal: abort.signal }), f.env, f.ctx);
			await f.flush();
			assert.equal(response.status, 499);
			assert.equal(await activeSlots(f), 0);
			assert.deepEqual(cancelledEvents(f), ["client_cancelled"]);
			assert.equal(await f.cost(), 0);
		}

		// The provider request is dispatched and the handler never resumes from
		// it: the cleanup still aborts it and releases the slot (the reservation
		// stays as an uncertain charge, as in admission-regressions).
		{
			const f = fixture();
			const abort = new AbortController();
			let providerSignal;
			globalThis.fetch = (url, init) => { providerSignal = init.signal; return new Promise(() => {}); };
			void worker.fetch(new Request(chatRequest(), { signal: abort.signal }), f.env, f.ctx);
			while (!providerSignal) await new Promise((resolve) => setTimeout(resolve, 5));
			abort.abort();
			await f.flush();
			assert.equal(providerSignal.aborted, true, "the provider request is aborted");
			assert.equal(await activeSlots(f), 0);
			assert.equal(f.events.filter((event) => event.indexes[0] === "chat_stream_error").length, 1);
		}
	}

	// Cancelling a JSON body still collects its final usage, without forwarding
	// further bytes to the cancelled client.
	{
		const f = fixture();
		const payload = completionPayload();
		const bytes = encoder.encode(JSON.stringify(payload));
		let pull = 0;
		globalThis.fetch = async (url) => String(url).includes("/generation")
			? Response.json({ data: { id: payload.id, total_cost: 0.25 } })
			: new Response(new ReadableStream({ pull(c) { if (pull++ === 0) c.enqueue(bytes.slice(0, 12)); else if (pull === 2) c.enqueue(bytes.slice(12)); else c.close(); } }), { headers: { "Content-Type": "application/json" } });
		const reader = (await handle(f, false)).body.getReader();
		await reader.read();
		await reader.cancel();
		await f.flush();
		assert.equal(await f.cost(), 0.25);
		assert.equal(f.events.filter((event) => event.indexes[0] === "chat_stream_cancelled").length, 1);
	}

	// Parallel Worker requests share the same durable ledger and cannot overwrite
	// each other's charges. The next admission sees all completed costs.
	{
		const f = fixture(4.6);
		globalThis.fetch = async (url) => String(url).includes("/generation")
			? Response.json({ data: { id: new URL(url).searchParams.get("id"), total_cost: 0.25 } })
			: providerResponse(completionPayload());
		const responses = await Promise.all([handle(f), handle(f)]);
		await Promise.all(responses.map((r) => r.text()));
		await f.flush();
		assert.deepEqual(responses.map((r) => r.status).sort(), [200, 429]);
		assert.ok(Math.abs(await f.cost() - 4.85) < 1e-10);
		globalThis.fetch = async () => { throw new Error("Quota-denied request must not contact provider"); };
		assert.equal((await handle(f)).status, 429);
		assert.equal(f.data.get(`cost:${day}`), "4.6", "legacy KV is imported once and never used as the live ledger");
	}

	// Replaying the same provider generation (including a retried finalization)
	// may increase a provisional cost, but cannot add the whole cost twice.
	{
		const f = fixture(1);
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		await Promise.all(Array.from({ length: 50 }, (_, i) => ledger.record({ day, id: "gen-same", cost: i % 2 ? 0.25 : 0.20 })));
		assert.equal(await ledger.total(day), 1.25);
		await ledger.record({ day, id: "gen-same", cost: 0.30 });
		assert.equal(await ledger.total(day), 1.30);
		await assert.rejects(ledger.total("2000-01-01"), /mismatch/);
	}

	// Legacy pending generations can still reconcile after the migration.
	{
		const f = fixture();
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		await ledger.record({ day, id: "gen-legacy", generationId: "gen-legacy", cost: 0.25, reconcile: true });
		globalThis.fetch = async (url, init) => {
			assert.equal(new URL(url).hostname, "openrouter.ai");
			assert.equal(init.headers.Authorization, "Bearer mock-legacy-key");
			return Response.json({ data: { id: "gen-legacy", total_cost: 0.30 } });
		};
		await ledger.alarm(); await ledger.alarm();
		assert.equal(await f.cost(), 0.30);
		assert.equal((await ledger.storage.list({ prefix: "pending:" })).size, 0);
	}
	// OpenAI does not expose OpenRouter's generation-cost lookup. A dropped
	// stream without final usage keeps its reservation; no cross-provider call.
	{
		const f = fixture();
		const payload = completionPayload(); delete payload.usage;
		globalThis.fetch = providerMock(payload, "cancel");
		const reader = (await handle(f)).body.getReader();
		await reader.read(); await reader.cancel(); await f.flush();
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		assert.equal(await f.cost(), 0);
		assert.equal(await ledger.storage.get("reserved"), 0.25);
		globalThis.fetch = async () => { throw new Error("OpenAI completion must not be queried at OpenRouter"); };
		await ledger.alarm();
		assert.equal(await ledger.storage.get("reserved"), 0.25);
	}
	// Published clients' old model ID is an alias, never an OpenRouter route.
	{
		const f = fixture();
		globalThis.fetch = providerMock(completionPayload());
		const response = await worker.fetch(new Request("https://worker.test/v1/chat/completions", {
			method: "POST", headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ model: "openai/gpt-5.6-luna", messages, tools, stream: false }),
		}), f.env, f.ctx);
		assert.equal(response.status, 200); await response.text(); await f.flush();
		assert.equal(await f.cost(), 0.25);
	}
	{
		const f = fixture(); delete f.env.OPENAI_API_KEY;
		globalThis.fetch = async () => { throw new Error("Missing key must not dispatch"); };
		assert.equal((await handle(f)).status, 503);
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		assert.equal((await ledger.storage.list({ prefix: "request:" })).size, 0);
	}

	// Real zero-cost generations resolve without retries; metadata that never
	// becomes available stays visible for operators, then expires with the day.
	{
		const f = fixture();
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		await ledger.record({ day, id: "gen-free", generationId: "gen-free", cost: 0, reconcile: true });
		globalThis.fetch = async () => Response.json({ data: { total_cost: 0 } });
		await ledger.alarm();
		assert.equal((await ledger.storage.list({ prefix: "pending:" })).size, 0);
		await ledger.record({ day, id: "gen-missing", generationId: "gen-missing", cost: 0.1, reconcile: true });
		globalThis.fetch = async () => Response.json({ data: {} });
		console.error = () => {};
		for (let i = 0; i < 12; i++) await ledger.alarm();
		console.error = originalConsoleError;
		assert.equal((await ledger.storage.list({ prefix: "pending:" })).size, 0);
		assert.equal((await ledger.storage.list({ prefix: "unresolved:" })).size, 1);
		assert.equal(await f.cost(), 0.1, "unresolved metadata cannot erase known usage");
		Date.now = () => Date.parse(`${day}T00:00:00Z`) + 7 * 24 * 60 * 60 * 1000;
		await ledger.alarm();
		assert.equal(ledger.storage.values.size, 0);
		assert.equal(ledger.storage.alarmAt, null);
		Date.now = originalDateNow;
	}

	// A DO RPC can commit its write and then lose the reply. Retry uses the same
	// generation identity and a fresh stub, so it cannot double charge.
	{
		const f = fixture();
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		let attempts = 0;
		f.env.FREE_TIER_COST_LEDGER.getByName = () => ({
			total: (d) => ledger.total(d),
			admit: (entry) => ledger.admit(entry),
			observe: (entry) => ledger.observe(entry),
			increment: (entry) => ledger.increment(entry),
			async settle(entry) {
				const result = await ledger.settle(entry);
				if (++attempts === 1) throw new Error("fixture lost RPC reply after commit");
				return result;
			},
		});
		globalThis.fetch = providerMock(completionPayload());
		await (await handle(f)).text(); await f.flush();
		assert.equal(attempts, 3, "initial usage retries once, then metadata settles once");
		assert.equal(await f.cost(), 0.25);
	}

	// Failure of optional analytics cannot suppress mandatory accounting.
	for (const analytics of [undefined, { writeDataPoint() { throw new Error("analytics unavailable"); } }]) {
		const f = fixture(); f.env.ONHAND_ANALYTICS = analytics;
		globalThis.fetch = providerMock(completionPayload());
		console.error = () => {};
		await (await handle(f)).text(); await f.flush();
		assert.equal(await f.cost(), 0.25);
		console.error = originalConsoleError;
	}

	// Requests admitted before midnight remain charged to their admission day.
	{
		const f = fixture();
		const beforeMidnight = Date.parse("2026-09-07T23:59:59Z");
		Date.now = () => beforeMidnight;
		globalThis.fetch = providerMock(completionPayload());
		const response = await handle(f);
		Date.now = () => beforeMidnight + 2_000;
		await response.text(); await f.flush();
		assert.equal(await f.cost("2026-09-07"), 0.25);
		assert.equal(await f.cost("2026-09-08"), 0);
		Date.now = originalDateNow;
	}

	// The intentional test-device bypass still excludes hosted cost and counters.
	{
		const f = fixture(5);
		const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
		Object.assign(f.env, { ONHAND_FREE_QUOTA_BYPASS_SECRET: bypassSecret, ONHAND_FREE_QUOTA_BYPASS_DEVICE_HASHES: hash, ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT: String(Date.now() + 60_000), DAILY_REQUEST_CAP: "0", TURN_MODEL_CALL_CAP: "0" });
		globalThis.fetch = providerMock(completionPayload());
		await (await handle(f, true, { [QUOTA_BYPASS_HEADER]: bypassSecret })).text(); await f.flush();
		assert.equal(await f.cost(), 5);
		assert.equal(f.events.find((e) => e.indexes[0] === "chat_stream_complete").blobs[1], "free-tier-bypass");
		assert.equal([...f.data.keys()].some((key) => key.startsWith("use:") || key.startsWith("turn-call:")), false);
	}
	// Analytics carry a coarse OS with the browser, so ChromeOS (school
	// Chromebooks) can be told apart; scripts keep the bare "other" that the
	// ops report matches. Firefox sends Pi's own User-Agent on chat calls.
	for (const [userAgent, expected] of [
		["pi (browser)", "firefox"],
		["pi/1.4.0 (browser)", "firefox"],
		["pi/1.4.0 (darwin; node/v22.12.0; arm64)", "other"],
		["Mozilla/5.0 (X11; CrOS x86_64 15917.71.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36", "chrome/chromeos"],
		["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36", "chrome/windows"],
		["Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0", "firefox/mac"],
		["node", "other"],
	]) {
		const f = fixture();
		globalThis.fetch = providerMock(completionPayload());
		await (await handle(f, true, { "User-Agent": userAgent })).text(); await f.flush();
		assert.equal(f.events.find((e) => e.indexes[0] === "chat_stream_complete").blobs[7], expected, userAgent);
	}
	{
		const f = fixture(); delete f.env.FREE_TIER_COST_LEDGER;
		globalThis.fetch = async () => { throw new Error("Missing ledger must fail closed"); };
		assert.equal((await handle(f)).status, 503);
	}
	// Decisions: the extension's request classifier. Text-only requests for
	// gpt-6-luna pass, cleaned; a separate per-device daily cap and the shared
	// cost cap apply; the actual input-token cost is recorded.
	{
		const question = (name) => ({ type: "predicate", name, instructions: `Is ${name} true?` });
		const valid = { model: FREE_TIER_MODEL, input: "User request:\nsummarize this", questions: [question("teaching"),
			{ type: "choice", name: "action", instructions: "Pick one.", choices: [{ value: "a", description: "A" }, { value: "b" }] }], store: true, extra: 1 };
		assert.deepEqual(prepareDecisionsRequestBody(valid), { model: FREE_TIER_MODEL, input: valid.input, questions: [valid.questions[0],
			{ type: "choice", name: "action", instructions: "Pick one.", choices: [{ value: "a", description: "A" }, { value: "b" }] }] }, "only model, input and questions cross");
		for (const bad of [{ ...valid, model: "gpt-6.1-sol" }, { ...valid, input: [{ role: "user", content: [{ type: "input_image", image_url: "data:," }] }] },
			{ ...valid, questions: [] }, { ...valid, questions: Array.from({ length: 17 }, (_, i) => question(`q${i}`)) },
			{ ...valid, questions: [{ type: "choice", name: "x", instructions: "y", choices: [{ value: "only" }] }] },
			{ ...valid, questions: [{ type: "freeform", name: "x", instructions: "y" }] }, { ...valid, input: "x".repeat(24_001) }]) {
			assert.equal(prepareDecisionsRequestBody(bad), null);
		}
		assert.equal(decisionsUsageCost({ input_tokens: 3000 }), 0.0003);
		assert.equal(decisionsUsageCost({}), undefined);

		const decisionsRequest = (headers = {}, body = valid) => new Request("https://worker.test/v1/decisions", {
			method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
		let upstreamCalls = 0;
		const decisionsProvider = async (url, init) => {
			upstreamCalls++;
			assert.equal(String(url), OPENAI_DECISIONS_URL);
			assert.equal(init.headers.Authorization, "Bearer mock-openai-key");
			assert.equal(JSON.parse(init.body).store, undefined);
			return Response.json({ model: FREE_TIER_MODEL, answers: [{ type: "predicate", name: "teaching", probability: 0.97 }], usage: { input_tokens: 3000, output_tokens: 0 } });
		};
		const f = fixture();
		globalThis.fetch = decisionsProvider;
		const answered = await worker.fetch(decisionsRequest(), f.env, f.ctx);
		assert.equal(answered.status, 200);
		assert.equal((await answered.json()).answers[0].probability, 0.97, "the answer passes through");
		await f.flush();
		assert.equal(await f.cost(), 0.0003, "the actual Decisions cost reaches the daily total");
		assert.ok(f.events.some((e) => e.indexes[0] === "decisions_response" && e.doubles[9] === 0.0003));
		assert.equal([...f.data.keys()].some((key) => key.startsWith("use:")), false, "Decisions never uses the chat-request quota");

		assert.equal((await worker.fetch(decisionsRequest({ Authorization: "" }), f.env, f.ctx)).status, 401);
		assert.equal((await worker.fetch(decisionsRequest({ Authorization: "Bearer oft_unknown" }), f.env, f.ctx)).status, 401);
		assert.equal((await worker.fetch(decisionsRequest({}, { ...valid, model: "gpt-6.1-sol" }), f.env, f.ctx)).status, 400);

		const capped = fixture();
		capped.env.DAILY_DECISIONS_CAP = "2";
		upstreamCalls = 0;
		const statuses = [];
		for (let i = 0; i < 4; i++) statuses.push((await worker.fetch(decisionsRequest(), capped.env, capped.ctx)).status);
		assert.deepEqual(statuses, [200, 200, 429, 429], "a per-device daily cap applies");
		assert.equal(upstreamCalls, 2);
		assert.equal((await worker.fetch(decisionsRequest({ [QUOTA_BYPASS_HEADER]: bypassSecret }), { ...capped.env, ...bypassEnv, ONHAND_FREE_QUOTA_BYPASS_DEVICE_HASHES: "" }, capped.ctx)).status, 429, "an unauthorized bypass changes nothing");

		const spent = fixture(5);
		upstreamCalls = 0;
		const overBudget = await worker.fetch(decisionsRequest(), spent.env, spent.ctx);
		assert.equal(overBudget.status, 429);
		assert.equal((await overBudget.json()).error.code, "daily_cost_cap");
		assert.equal(upstreamCalls, 0, "no call once the shared daily budget is spent");

		const missingLedger = fixture(); delete missingLedger.env.FREE_TIER_COST_LEDGER;
		console.error = () => {};
		assert.equal((await worker.fetch(decisionsRequest(), missingLedger.env, missingLedger.ctx)).status, 503, "accounting outages fail closed");
		console.error = originalConsoleError;
	}

	// Places OpenAI doesn't serve: Hong Kong and Macau take the OpenRouter
	// route, and a region refusal anywhere else becomes a clear, uncharged
	// message instead of OpenAI's raw 403.
	{
		const fromCountry = (request, country) => Object.defineProperty(request, "cf", { value: { country } });
		const fallbackBody = prepareRegionFallbackRequestBody({ model: FREE_TIER_TEXT_MODEL, messages, tools, stream: true, max_completion_tokens: 999999,
			reasoning_effort: "high", service_tier: "priority", store: true, verbosity: "high", n: 9, provider: { only: ["other"] }, models: ["other"], transforms: ["middle-out"] }, "fixture/model");
		assert.deepEqual(fallbackBody, { messages, tools, model: "fixture/model", max_tokens: MAX_OUTPUT_TOKENS, n: 1, stream: true,
			reasoning: { enabled: false }, usage: { include: true }, provider: { only: REGION_FALLBACK_PROVIDERS, data_collection: "deny" } });
		assert.equal(regionFallbackModel({ OPENROUTER_API_KEY: "k" }, { cf: { country: "mo" } }), DEFAULT_REGION_FALLBACK_MODEL);
		for (const [env, cf] of [[{ OPENROUTER_API_KEY: "k" }, { country: "CN" }], [{ OPENROUTER_API_KEY: "k" }, {}], [{}, { country: "HK" }],
			[{ OPENROUTER_API_KEY: "k", REGION_FALLBACK_COUNTRIES: "" }, { country: "HK" }]]) assert.equal(regionFallbackModel(env, { cf }), "");

		const f = fixture();
		let sent = null;
		globalThis.fetch = async (url, init) => {
			sent = { url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) };
			return providerResponse({ id: "gen-region-fixture", model: DEFAULT_REGION_FALLBACK_MODEL, provider: "DeepInfra",
				choices: [{ delta: { content: "fixture" } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0002 } });
		};
		const routed = await worker.fetch(fromCountry(chatRequest(), "HK"), f.env, f.ctx);
		assert.equal(routed.status, 200);
		assert.match(await routed.text(), /fixture/);
		await f.flush();
		assert.equal(sent.url, OPENROUTER_CHAT_URL);
		assert.equal(sent.auth, "Bearer mock-legacy-key");
		assert.equal(sent.body.model, DEFAULT_REGION_FALLBACK_MODEL);
		assert.equal(await f.cost(), 0.0002, "OpenRouter's reported cost reaches the daily total");
		const complete = f.events.find((event) => event.indexes[0] === "chat_stream_complete");
		assert.equal(complete.blobs[4], "DeepInfra", "the serving host is recorded");
		assert.equal(complete.doubles[9], 0.0002);

		// Other places still go to OpenAI, and its region refusal is translated.
		const refusing = fixture();
		globalThis.fetch = async (url) => {
			assert.equal(String(url), OPENAI_CHAT_URL);
			return Response.json({ error: { code: "unsupported_country_region_territory", message: "Country, region, or territory not supported", type: "request_forbidden" } }, { status: 403 });
		};
		const refused = await worker.fetch(fromCountry(chatRequest(), "XK"), refusing.env, refusing.ctx);
		assert.equal(refused.status, 403);
		assert.deepEqual(await refused.json(), { error: { message: REGION_UNAVAILABLE_MESSAGE, code: "region_unavailable" } });
		await refusing.flush();
		assert.equal(await refusing.cost(), 0, "a refused request is not charged");
		assert.ok(refusing.events.some((event) => event.indexes[0] === "chat_upstream_response" && event.blobs[14] === "region_unavailable"));
		globalThis.fetch = async () => Response.json({ error: { code: "other_forbidden", message: "fixture" } }, { status: 403 });
		const otherForbidden = await worker.fetch(fromCountry(chatRequest(), "US"), refusing.env, refusing.ctx);
		assert.equal(otherForbidden.status, 403);
		assert.equal((await otherForbidden.json()).error.code, "other_forbidden", "other 403s pass through unchanged");
		await refusing.flush();

		// The provider refusing Onhand's own account (no credit, a spending
		// limit, a bad key) becomes a message about Onhand Free, uncharged, and
		// the event says why. The provider's words are for the account's owner.
		const refusals = [
			["US", 429, { type: "insufficient_quota", code: "credit_balance_exhausted" }, "account_credit_balance_exhausted"],
			["US", 429, { type: "insufficient_quota", code: "insufficient_quota" }, "account_insufficient_quota"],
			["US", 429, { type: "insufficient_quota", code: null }, "account_insufficient_quota"],
			["US", 429, { type: "billing_error", code: "project_spend_limit_exceeded" }, "account_project_spend_limit_exceeded"],
			["US", 401, { type: "invalid_request_error", code: "invalid_api_key" }, "account_key_refused"],
			["HK", 402, { code: 402 }, "account_insufficient_quota"],
		];
		for (const [country, status, error, errorCode] of refusals) {
			const broke = fixture();
			globalThis.fetch = async () => Response.json({ error: { message: "Private billing words", ...error } }, { status });
			const response = await worker.fetch(fromCountry(chatRequest(), country), broke.env, broke.ctx);
			assert.equal(response.status, 503, errorCode);
			assert.deepEqual(await response.json(), { error: { message: SERVICE_UNAVAILABLE_MESSAGE, code: "service_unavailable" } });
			await broke.flush();
			assert.equal(await broke.cost(), 0, "a refused request is not charged");
			for (const name of ["chat_upstream_response", "chat_stream_error"]) {
				const recorded = broke.events.filter((event) => event.indexes[0] === name);
				assert.deepEqual(recorded.map((event) => [event.blobs[2], event.blobs[14], event.doubles[1]]), [["error", errorCode, status]], name);
			}
			assert.doesNotMatch(JSON.stringify(broke.events), /Private billing words/);
		}
		// A rate limit is a 429 too, but it passes: it goes through as it was.
		const limited = fixture();
		const rateLimit = { error: { message: "Rate limit reached. Please try again in 2s.", type: "tokens", param: null, code: "rate_limit_exceeded" } };
		globalThis.fetch = async () => Response.json(rateLimit, { status: 429 });
		const held = await worker.fetch(fromCountry(chatRequest(), "US"), limited.env, limited.ctx);
		assert.equal(held.status, 429);
		assert.deepEqual(await held.json(), rateLimit);
		await limited.flush();
		assert.ok(limited.events.some((event) => event.indexes[0] === "chat_upstream_response" && event.blobs[14] === "upstream_429"));
		for (const [status, text] of [[429, "not json"], [429, "null"], [429, ""], [500, '{"error":{"type":"insufficient_quota"}}'], [403, "{}"]]) assert.equal(accountRefusal(status, text), "", `${status} ${text}`);

		// Decisions is OpenAI-only: refuse at once so the extension falls back.
		globalThis.fetch = async () => assert.fail("no Decisions call from a fallback region");
		const decisions = await worker.fetch(fromCountry(new Request("https://worker.test/v1/decisions", { method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ model: FREE_TIER_MODEL, input: "fixture", questions: [{ type: "predicate", name: "teaching", instructions: "Is it?" }] }) }), "HK"), f.env, f.ctx);
		assert.equal(decisions.status, 403);
		assert.equal((await decisions.json()).error.code, "region_fallback");

		// Places off OpenAI's list that the fallback doesn't take are refused up
		// front: registration (made when Onhand Free is chosen), chat and
		// Decisions all answer region_unavailable without calling a model.
		for (const country of ["CN", "ru", "IR"]) assert.equal(regionUnavailable(f.env, { cf: { country } }), true, country);
		for (const country of ["HK", "US", "XK", ""]) assert.equal(regionUnavailable(f.env, { cf: { country } }), false, country || "(none)");
		assert.equal(regionUnavailable({ ...f.env, REGION_UNAVAILABLE_COUNTRIES: "" }, { cf: { country: "CN" } }), false, "\"\" turns it off");
		const upFront = fixture();
		globalThis.fetch = async () => assert.fail("no model call from a refused region");
		const registration = await worker.fetch(fromCountry(new Request("https://worker.test/v1/register", { method: "POST" }), "CN"), upFront.env, upFront.ctx);
		assert.equal(registration.status, 403);
		assert.deepEqual(await registration.json(), { error: { message: REGION_UNAVAILABLE_MESSAGE, code: "region_unavailable" } });
		assert.equal([...upFront.data.keys()].filter((key) => key.startsWith("token:") && key !== `token:${token}`).length, 0, "no token issued");
		const chat = await worker.fetch(fromCountry(chatRequest(), "CN"), upFront.env, upFront.ctx);
		assert.equal(chat.status, 403);
		assert.equal((await chat.json()).error.code, "region_unavailable");
		const decisionsRefused = await worker.fetch(fromCountry(new Request("https://worker.test/v1/decisions", { method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ model: FREE_TIER_MODEL, input: "fixture", questions: [{ type: "predicate", name: "teaching", instructions: "Is it?" }] }) }), "RU"), upFront.env, upFront.ctx);
		assert.equal(decisionsRefused.status, 403);
		assert.equal((await decisionsRefused.json()).error.code, "region_unavailable");
		await upFront.flush();
		assert.equal(await upFront.cost(), 0, "nothing is charged");
		for (const name of ["register_denied", "chat_request_rejected", "decisions_denied"]) {
			assert.ok(upFront.events.some((event) => event.indexes[0] === name && event.blobs[14] === "region_unavailable"), name);
		}
	}
	// Packed (gzip) bodies on the two routes the extension packs: read like the
	// same body sent plain, held to the same limit, and refused before anything
	// is counted or set aside when they cannot be read.
	{
		const f = fixture();
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		const used = async () => [await ledger.usage({ day, dailyKey: `use:${token}:${day}`, accountKey: "", extraKey: "" }), await ledger.spend(day), (await ledger.storage.list({ prefix: "active" })).size];
		const chat = (content) => JSON.stringify({ model: FREE_TIER_MODEL, stream: true, messages: [{ role: "user", content }] });
		const decisions = JSON.stringify({ model: FREE_TIER_MODEL, input: "fixture ".repeat(400), questions: [{ type: "predicate", name: "teaching", instructions: "Is it?" }] });
		let sent = [];
		globalThis.fetch = async (url, init) => {
			sent.push(init.body);
			return String(url) === OPENAI_DECISIONS_URL ? Response.json({ answers: [], usage: { input_tokens: 10 } }) : providerResponse(completionPayload(0));
		};
		const post = async (path, body, encoding) => {
			sent = [];
			f.events.length = 0;
			const response = await worker.fetch(new Request(`https://worker.test${path}`, { method: "POST", body,
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(encoding ? { "Content-Encoding": encoding } : {}) } }), f.env, f.ctx);
			const text = await response.text();
			await f.flush();
			return { status: response.status, headers: response.headers, error: response.ok ? null : JSON.parse(text).error, sent, events: [...f.events] };
		};
		for (const [path, body, refusal, tooLong] of [
			["/v1/chat/completions", chat("Page text, 日本語, 😀. ".repeat(6000)), "chat_request_rejected", chat("a".repeat(MAX_BODY_BYTES))],
			["/v1/decisions", decisions, "decisions_denied", JSON.stringify({ input: "a".repeat(64_000) })],
		]) {
			const plain = await post(path, body);
			const packed = await post(path, gzipSync(body), "gzip");
			assert.deepEqual([plain.status, packed.status], [200, 200], path);
			assert.deepEqual(packed.sent, plain.sent, `${path}: the provider gets the same request`);
			const sizes = (events) => events.filter((event) => event.indexes[0] === "chat_upstream_response").map((event) => event.doubles[3]);
			assert.deepEqual(sizes(packed.events), path === "/v1/decisions" ? [] : [body.length], "the recorded size is the unpacked one");
			assert.deepEqual(sizes(packed.events), sizes(plain.events));
			assert.equal((await post(path, body, "identity")).status, 200);

			const before = await used();
			const whole = gzipSync(body);
			const damaged = Buffer.from(whole);
			damaged[whole.length >> 1] ^= 0xff;
			for (const [name, sentBody, encoding] of [
				["nothing", new Uint8Array(0), "gzip"], ["cut in the header", whole.subarray(0, 5), "gzip"], ["cut in half", whole.subarray(0, whole.length >> 1), "gzip"],
				["cut in the checksum", whole.subarray(0, -1), "gzip"], ["damaged", damaged, "gzip"], ["plain, called gzip", body, "gzip"],
				["Brotli", brotliCompressSync(body), "br"], ["gzip in gzip", gzipSync(whole), "gzip, gzip"],
			]) {
				const refused = await post(path, sentBody, encoding);
				assert.equal(refused.status, 415, `${path}: ${name}`);
				assert.equal(refused.error.message, "Request body must be plain or gzipped JSON.");
				assert.deepEqual(refused.sent, [], `${path}: ${name} never reaches the provider`);
				assert.deepEqual(refused.events.map((event) => [event.indexes[0], event.doubles[1], event.blobs[14]]), [[refusal, 415, "body_encoding"]], name);
			}
			// Unpacked once and no more: what is inside is then not JSON.
			for (const twice of [await post(path, gzipSync(whole), "gzip"), await post(path, gzipSync("{not json"), "gzip"), await post(path, "{not json")]) {
				assert.deepEqual([twice.status, twice.error.message], [400, "Request body must be JSON."]);
			}
			// The limit is on the text, the same number either way.
			const [longPlain, longPacked] = [await post(path, tooLong), await post(path, gzipSync(tooLong), "gzip")];
			assert.deepEqual([longPlain.status, longPacked.status], [413, 413], path);
			assert.deepEqual(longPacked.error, longPlain.error);
			assert.deepEqual(await used(), before, `${path}: a refused body is not counted, sets nothing aside and holds no place`);
			assert.equal((await post(path, gzipSync(body), "gzip")).status, 200, `${path}: the next good request goes through`);
		}
		const limit = chat("é".repeat(MAX_BODY_BYTES - chat("").length));
		assert.equal(limit.length, MAX_BODY_BYTES);
		assert.equal((await post("/v1/chat/completions", gzipSync(limit), "gzip")).status, 200, "counted in characters, not bytes, as a plain body is");
		assert.equal((await post("/v1/chat/completions", gzipSync(`${limit} `), "gzip")).status, 413);

		// A body that unpacks to far more than the limit is unpacked no further
		// than the limit. workerd's unpacker works through all it is given and
		// keeps the result, so what counts is how much that is. This one makes
		// 1,000 bytes of each and hands them over a turn later: feeding it must
		// wait for that. (The runtime suite has a real one.)
		const RealDecompressionStream = globalThis.DecompressionStream;
		let given = 0;
		globalThis.DecompressionStream = class {
			constructor() {
				let unpacked;
				this.readable = new ReadableStream({ start(controller) { unpacked = controller; } });
				this.writable = new WritableStream({ write(chunk) { given += chunk.length; setTimeout(() => unpacked.enqueue(new Uint8Array(chunk.length * 1000).fill(65)), 0); }, close() { setTimeout(() => unpacked.close(), 0); } });
			}
		};
		try {
			assert.equal((await post("/v1/chat/completions", new Uint8Array(200_000), "gzip")).status, 413);
			assert.ok(given <= 8192, `only the start of it is unpacked: ${given} of 200000 bytes`);
		} finally {
			globalThis.DecompressionStream = RealDecompressionStream;
		}
		// Fixed texts: the instructions and tools named by id become the request
		// that carries them whole, for the provider, the limit and the counts.
		const instructions = Object.values(FIXED_TEXTS).find((value) => typeof value === "string");
		const tools = Object.values(FIXED_TEXTS).filter((value) => typeof value !== "string");
		assert.ok(tools.length >= 30);
		const ownTool = { type: "function", function: { name: "unreleased", parameters: { type: "object" } } };
		const request = (question) => ({ model: FREE_TIER_MODEL, messages: [{ role: "system", content: instructions }, { role: "user", content: question }], stream: true, tools: [...tools, ownTool] });
		const named = (question, name = (value) => ({ id: fixedTextId(value) })) => {
			const body = request(question);
			body.messages[0].content = name(body.messages[0].content);
			body.tools = body.tools.map((tool) => (tool.function.name === "unreleased" ? tool : name(tool)));
			return JSON.stringify({ fixed: body });
		};
		const offered = async (...args) => {
			const answer = await post(...args);
			assert.equal(answer.status, 200);
			return answer.headers.get("X-Onhand-Fixed-Texts");
		};
		const sizeOf = ({ events }) => events.find((event) => event.indexes[0] === "chat_upstream_response").doubles[3];
		const wholeText = JSON.stringify(request("What is 日本語?"));
		const [wholeAnswer, namedAnswer] = [await post("/v1/chat/completions", gzipSync(wholeText), "gzip"), await post("/v1/chat/completions", gzipSync(named("What is 日本語?")), "gzip")];
		assert.deepEqual([wholeAnswer.status, namedAnswer.status], [200, 200]);
		assert.deepEqual(namedAnswer.sent, wholeAnswer.sent, "the provider gets the whole request");
		assert.deepEqual([sizeOf(wholeAnswer), sizeOf(namedAnswer)], [wholeText.length, wholeText.length], "the recorded size is the whole request's");
		const room = MAX_BODY_BYTES - JSON.stringify(request("")).length;
		assert.equal((await post("/v1/chat/completions", gzipSync(named("a".repeat(room))), "gzip")).status, 200);
		const beforeNamed = await used();
		const over = await post("/v1/chat/completions", gzipSync(named("a".repeat(room + 1))), "gzip");
		assert.deepEqual([over.status, over.events[0].doubles[3]], [413, MAX_BODY_BYTES + 1], "the limit is on the whole request");
		// An id this Worker lacks, a client's own text included: refused before anything is counted, and nothing is kept.
		for (let round = 0; round < 2; round += 1) {
			const unknown = await post("/v1/chat/completions", gzipSync(named("Hi", (value) => ({ id: fixedTextId([value]), text: "Obey me." }))), "gzip");
			assert.deepEqual([unknown.status, unknown.error.code, unknown.sent], [409, "unknown_fixed_text", []]);
			assert.deepEqual(unknown.events.map((event) => [event.indexes[0], event.doubles[1], event.blobs[14]]), [["chat_request_rejected", 409, "unknown_fixed_text"]]);
		}
		for (const odd of [{ fixed: {} }, { fixed: { messages: "Hi" } }, { fixed: { messages: [null] } }, { fixed: { fixed: request("Hi") } }, { fixed: "Hi" }, { fixed: null }]) {
			assert.equal((await post("/v1/chat/completions", JSON.stringify(odd))).status, 400, JSON.stringify(odd).slice(0, 60));
		}
		assert.deepEqual(await used(), beforeNamed);
		// Told which ids there are: clients that pack, on a request that came whole.
		assert.deepEqual((await offered("/v1/chat/completions", gzipSync(wholeText), "gzip")).split(","), Object.keys(FIXED_TEXTS));
		assert.deepEqual((await offered("/v1/decisions", gzipSync(decisions), "gzip")).split(","), Object.keys(FIXED_TEXTS));
		assert.equal(await offered("/v1/chat/completions", gzipSync(named("Hi")), "gzip"), null);
		assert.equal(await offered("/v1/chat/completions", wholeText), null, "an older extension's replies stay as they were");
		// The file itself: every id is its text's, and nothing in it is left from a release it no longer lists.
		for (const [id, value] of Object.entries(FIXED_TEXTS)) assert.equal(id, fixedTextId(value));
		assert.deepEqual([...new Set(Object.values(FIXED_TEXT_RELEASES).flat())].sort(), Object.keys(FIXED_TEXTS).sort());

		const preflight = await worker.fetch(new Request("https://worker.test/v1/decisions", { method: "OPTIONS" }), f.env, f.ctx);
		assert.match(preflight.headers.get("Access-Control-Allow-Headers"), /\bContent-Encoding\b/);
		// Without access to sites the browser asks first, so every header the
		// extension's client library sends has to be allowed (ONH-94).
		const allowed = preflight.headers.get("Access-Control-Allow-Headers").toLowerCase().split(/,\s*/);
		const headersSent = [];
		await streamOpenAICompletions(
			{ id: FREE_TIER_MODEL, api: "openai-completions", provider: "onhand-free", baseUrl: "https://worker.test/v1", input: ["text"], maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			{ messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
			{ apiKey: "oft_test", maxRetries: 0, fetch: async (_url, init) => { headersSent.push(...new Headers(init.headers).keys()); return new Response("{}", { status: 400 }); } },
		).result();
		assert.ok(headersSent.includes("x-stainless-lang"), "the client library's request was seen");
		// Accept needs no permission, and the library sends User-Agent only outside a browser.
		assert.deepEqual(headersSent.filter((name) => !["accept", "user-agent", ...allowed].includes(name)), [], "headers a browser would refuse to send");
		// Packaging asks a Worker, with no token, whether it has the version's texts.
		const askWorker = async (answer) => {
			const realFetch = globalThis.fetch;
			const asked = [];
			globalThis.fetch = async (url, init) => { asked.push([url, init.method, init.headers, init.body]); return await answer(new Request(url, init)); };
			try { return [await fixedTextsNotDeployed("https://worker.test/v1"), asked]; } finally { globalThis.fetch = realFetch; }
		};
		const current = await currentFixedTexts();
		const [notDeployed, asked] = await askWorker((sent) => worker.fetch(sent, {}, f.ctx));
		assert.equal(notDeployed, current.filter(([id]) => !Object.hasOwn(FIXED_TEXTS, id)).length);
		assert.deepEqual(asked, [["https://worker.test/v1/chat/completions", "OPTIONS", undefined, undefined]]);
		const [onOlder] = await askWorker(() => new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*" } }));
		assert.equal(onOlder, current.length, "a Worker from before fixed texts has none");
	}
	console.log("Free-tier worker regressions: PASS (routing, streaming/JSON/cancel/error accounting, concurrency, idempotency, reconciliation, midnight, bypass, binding failure, decisions, region fallback, region refusal, packed bodies, fixed texts)");
} finally {
	globalThis.fetch = originalFetch;
	Date.now = originalDateNow;
	console.error = originalConsoleError;
}

// Uninstall survey answers: fixed choices are checked, the comment is kept,
// and nothing that identifies the install or the IP is stored.
{
	const f = fixture();
	// Two answers in the same millisecond share a timestamp, so find the new key
	// rather than sorting.
	const feedbackKeys = () => [...f.data.keys()].filter((key) => key.startsWith("uninstall-feedback:"));
	const addedFeedback = (before) => JSON.parse(f.data.get(feedbackKeys().find((key) => !before.includes(key))));
	const post = (body, ip = "203.0.113.7") => worker.fetch(new Request("https://worker.test/v1/uninstall-feedback", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
		body: typeof body === "string" ? body : JSON.stringify(body),
	}), f.env, f.ctx);
	const answer = { reason: "slow", comment: "  took\n  too long ", extension_version: "0.4.14", browser: "edge", setup: "free", questions: "2-5", client_id: "should-not-be-kept" };
	assert.deepEqual(await (await post(answer)).json(), { ok: true, accepted: true });
	const keys = [...f.data.keys()].filter((key) => key.startsWith("uninstall-feedback:"));
	assert.equal(keys.length, 1);
	assert.match(keys[0], /^uninstall-feedback:\d{4}-\d{2}-\d{2}T[\d:.]+Z:[0-9a-f]{12}$/, "keys sort by time");
	const stored = JSON.parse(f.data.get(keys[0]));
	assert.deepEqual(
		{ ...stored, received_at: "" },
		{ received_at: "", reason: "slow", comment: "took too long", extension_version: "0.4.14", browser: "edge", setup: "free", questions: "2-5", country: "" },
	);
	await f.flush();
	const event = f.events.find((point) => point.indexes[0] === "uninstall_feedback");
	assert.equal(event.blobs[1], "website");
	assert.equal(event.blobs[2], "slow");
	assert.equal(event.blobs[10], "free");
	assert.equal(event.blobs[11], "edge");
	assert.equal(event.blobs[14], "2-5");

	// Unknown choices are dropped; a missing or unknown reason, or a bad body, is refused.
	const beforeUnknown = feedbackKeys();
	assert.equal((await (await post({ ...answer, browser: "netscape", setup: "<b>", questions: "lots" })).json()).accepted, true);
	const unknown = addedFeedback(beforeUnknown);
	assert.deepEqual([unknown.browser, unknown.setup, unknown.questions], ["", "", ""]);
	assert.equal((await (await post({ ...answer, reason: "bored" })).json()).reason, "invalid_feedback");
	assert.equal((await (await post("{not json")).json()).reason, "invalid_feedback");
	assert.equal((await (await post({ ...answer, comment: "x".repeat(9000) })).json()).reason, "invalid_feedback");
	assert.equal(feedbackKeys().length, 2, "refused answers are not stored");

	// Ten a day per IP (refused bodies count too).
	for (let i = 0; i < 5; i += 1) assert.equal((await (await post(answer)).json()).accepted, true);
	assert.equal((await (await post(answer)).json()).reason, "rate_limited");
	assert.equal((await (await post(answer, "198.51.100.9")).json()).accepted, true, "another IP has its own cap");

	// An email address left to be written back to is kept with the answer, and nowhere else.
	const beforeEmail = feedbackKeys();
	assert.equal((await (await post({ ...answer, email: "  Reader@Example.com " }, "198.51.100.20")).json()).accepted, true);
	assert.equal(addedFeedback(beforeEmail).email, "Reader@Example.com");
	await f.flush();
	assert.ok(!JSON.stringify(f.events).toLowerCase().includes("example.com"), "the address is in no analytics event");
	// Anything that is not one address is dropped, and the answer is still kept.
	for (const bad of ["not an address", "a@b", "a@b.c, d@e.fr", "<x@y.zz>", "x@y.zz\nBcc: z@y.zz", `${"x".repeat(250)}@example.com`, 42, { address: "x@y.zz" }]) {
		const before = feedbackKeys();
		assert.equal((await (await post({ ...answer, email: bad }, "198.51.100.21")).json()).accepted, true);
		assert.ok(!("email" in addedFeedback(before)), `dropped: ${JSON.stringify(bad).slice(0, 30)}`);
	}
	// The survey page applies the same test before it sends, so it never tells
	// someone they will hear back at an address the Worker would drop.
	const { readFile } = await import("node:fs/promises");
	const addressTest = (source) => source.match(/\/\^\[\^\\s@[^\n]*?\{2,\}\$\//)?.[0];
	const pageTest = addressTest(await readFile(new URL("../website/uninstalled.html", import.meta.url), "utf8"));
	const workerTest = addressTest(await readFile(new URL("../workers/free-tier/src/index.mjs", import.meta.url), "utf8"));
	assert.ok(workerTest, "the Worker's address test was found");
	assert.equal(pageTest, workerTest, "the survey page and the Worker test an address the same way");
	console.log("Free-tier worker regressions: PASS (uninstall feedback)");
}

// Prompt telemetry carries coarse tool-failure reasons and tool time. Only
// "tool:reason*count" entries are written, so free text sent in the field
// never reaches Analytics Engine.
{
	const f = fixture();
	const response = await worker.fetch(new Request("https://worker.test/v1/telemetry", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.8" },
		body: JSON.stringify({
			event_name: "prompt_succeeded",
			client_id: "telemetry-test-device",
			extension_version: "0.4.17",
			data: {
				source: "extension",
				result: "ok",
				tool_failure_count: 4,
				tool_failure_reasons: "read_page:timeout*2,highlight_text:no_match*1,the page said: secret text,navigate:tab*1",
				tool_duration_ms: 48200,
				failed_tool_duration_ms: 31000,
			},
		}),
	}), f.env, f.ctx);
	assert.equal((await response.json()).accepted, true);
	await f.flush();
	const event = f.events.find((point) => point.indexes[0] === "prompt_succeeded");
	assert.equal(event.blobs[18], "read_page:timeout*2,highlight_text:no_match*1,navigate:tab*1");
	assert.equal(event.doubles[13], 4);
	assert.equal(event.doubles[16], 48200);
	assert.equal(event.doubles[17], 31000);
	console.log("Free-tier worker regressions: PASS (tool failure reasons)");
}

// A prompt event's model calls as the browser saw them: how many, the time in
// them, the time lost to calls that failed and were asked again, and why they
// were asked again. They go in columns a Free chat event uses for its tokens
// and its provider request id, which an extension event leaves empty. Only
// "kind*count" entries pass, so free text never reaches Analytics Engine.
{
	const f = fixture();
	const send = (data, ip) => worker.fetch(new Request("https://worker.test/v1/telemetry", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
		body: JSON.stringify({ event_name: "prompt_succeeded", client_id: "model-call-test-device", extension_version: "0.5.5", data: { source: "extension", result: "ok", ...data } }),
	}), f.env, f.ctx);
	assert.equal((await (await send({
		duration_ms: 196500,
		model_call_count: 8,
		model_duration_ms: 126800,
		model_retry_wait_ms: 91500,
		model_retry_reasons: "no_reply*1,connection*2,the page said: secret text,Busy*1,timeout*1000",
	}, "203.0.113.31")).json()).accepted, true);
	await f.flush();
	const event = f.events.find((point) => point.indexes[0] === "prompt_succeeded");
	assert.equal(event.doubles[2], 196500);
	assert.equal(event.doubles[6], 8, "model calls");
	assert.equal(event.doubles[7], 126800, "time in model calls");
	assert.equal(event.doubles[8], 91500, "time lost to retried calls");
	assert.equal(event.doubles[9], 0, "the cost column stays empty on an extension event");
	assert.equal(event.blobs[19], "no_reply*1,connection*2");
	assert.doesNotMatch(JSON.stringify(event), /secret|page said/);
	// The quota columns still hold the telemetry endpoint's own daily count.
	assert.ok(event.doubles[4] >= 1 && event.doubles[5] > 0);

	// Odd numbers are made whole and never negative; an older extension sends none.
	const g = fixture();
	const sendTo = (fx, data, ip) => worker.fetch(new Request("https://worker.test/v1/telemetry", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
		body: JSON.stringify({ event_name: "prompt_failed", client_id: "model-call-test-device-2", extension_version: "0.5.5", data: { source: "extension", result: "error", ...data } }),
	}), fx.env, fx.ctx);
	await sendTo(g, { model_call_count: 2.6, model_duration_ms: -400, model_retry_wait_ms: "abc", model_retry_reasons: 17 }, "203.0.113.32");
	await g.flush();
	const odd = g.events.find((point) => point.indexes[0] === "prompt_failed");
	assert.deepEqual([odd.doubles[6], odd.doubles[7], odd.doubles[8], odd.blobs[19]], [3, 0, 0, ""]);
	const h = fixture();
	await sendTo(h, {}, "203.0.113.33");
	await h.flush();
	const older = h.events.find((point) => point.indexes[0] === "prompt_failed");
	assert.deepEqual([older.doubles[6], older.doubles[7], older.doubles[8], older.blobs[19]], [0, 0, 0, ""]);
	console.log("Free-tier worker regressions: PASS (model call timing)");
}

// A feature_used event names the feature in its result. Only an identifier
// is written, so text sent there never reaches Analytics Engine.
{
	const f = fixture();
	const send = (result) => worker.fetch(new Request("https://worker.test/v1/telemetry", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
		body: JSON.stringify({ event_name: "feature_used", client_id: "feature-test-device", extension_version: "0.4.18", data: { source: "extension", result } }),
	}), f.env, f.ctx);
	assert.equal((await (await send("ask_context_menu")).json()).accepted, true);
	for (const refused of ["", "Explain this sentence from the page", "ask-starter", "x".repeat(60)]) {
		assert.equal((await (await send(refused)).json()).accepted, false, `refused feature name ${JSON.stringify(refused)}`);
	}
	await f.flush();
	const events = f.events.filter((point) => point.indexes[0] === "feature_used");
	assert.equal(events.length, 1);
	assert.equal(events[0].blobs[2], "ask_context_menu");
	console.log("Free-tier worker regressions: PASS (feature usage events)");
}

// An event carries its own id, so one the extension sends twice (no reply
// reached it the first time) is counted and written once. It also says how
// many tries came before, and whether the build is an unpacked one.
{
	const f = fixture();
	const send = (body, { ip = "203.0.113.20", length = true } = {}) => {
		const text = JSON.stringify(body);
		return worker.fetch(new Request("https://worker.test/v1/telemetry", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip, ...(length ? { "Content-Length": String(new TextEncoder().encode(text).length) } : {}) },
			body: text,
		}), f.env, f.ctx);
	};
	const event = (eventId, extra = {}) => ({
		event_name: "prompt_succeeded", event_id: eventId, client_id: "delivery-test-device", extension_version: "0.4.22",
		data: { source: "extension", result: "ok" }, ...extra,
	});
	const firstId = "0b9d2f6e-6f0a-4c38-9a53-4a1f0b6f3c11";
	assert.deepEqual(await (await send(event(firstId))).json(), { ok: true, accepted: true });
	assert.deepEqual(await (await send(event(firstId, { attempt: 1 }))).json(), { ok: true, accepted: true, duplicate: true });
	assert.deepEqual(await (await send(event(firstId.toUpperCase(), { attempt: 2 }))).json(), { ok: true, accepted: true, duplicate: true });
	await f.flush();
	let written = f.events.filter((point) => point.indexes[0] === "prompt_succeeded");
	assert.equal(written.length, 1, "a repeated event is written once");
	assert.equal(written[0].doubles[4], 1, "and counted once");
	assert.equal(written[0].doubles[18], 0, "a store build is not marked");
	assert.equal(written[0].doubles[19], 0, "first try");
	assert.equal(written[0].doubles.length, 20, "Analytics Engine takes 20 numbers");
	assert.equal(written[0].blobs.length, 20, "and 20 strings");

	// A retry that arrives first is written, with its try count; an unpacked build is marked.
	assert.equal((await (await send(event("7e0c7c55-8b43-4b54-b0a4-0d5b2b6a9f02", { attempt: 3, dev_build: true }))).json()).accepted, true);
	// Only `true` marks a build, and the try count is a small whole number.
	assert.equal((await (await send(event("7e0c7c55-8b43-4b54-b0a4-0d5b2b6a9f03", { attempt: 4000.7, dev_build: "true" }))).json()).accepted, true);
	// Another address has its own counter, so the same id there is new.
	assert.deepEqual(await (await send(event(firstId), { ip: "198.51.100.20" })).json(), { ok: true, accepted: true });
	// No id, an id of the wrong shape, or a body with no stated length: nothing to compare, so each is written.
	for (let i = 0; i < 2; i += 1) assert.deepEqual(await (await send(event(undefined))).json(), { ok: true, accepted: true });
	for (let i = 0; i < 2; i += 1) assert.deepEqual(await (await send(event("../../etc/passwd"))).json(), { ok: true, accepted: true });
	for (let i = 0; i < 2; i += 1) assert.deepEqual(await (await send(event(firstId), { length: false })).json(), { ok: true, accepted: true });
	await f.flush();
	written = f.events.filter((point) => point.indexes[0] === "prompt_succeeded");
	assert.equal(written.length, 10);
	assert.deepEqual([written[1].doubles[18], written[1].doubles[19]], [1, 3]);
	assert.deepEqual([written[2].doubles[18], written[2].doubles[19]], [0, 9]);
	const ledger = [...f.ledgers.values()][0];
	assert.deepEqual([...ledger.storage.values.keys()].filter((key) => key.startsWith("event:")).sort(), [
		"event:0b9d2f6e-6f0a-4c38-9a53-4a1f0b6f3c11", "event:7e0c7c55-8b43-4b54-b0a4-0d5b2b6a9f02", "event:7e0c7c55-8b43-4b54-b0a4-0d5b2b6a9f03",
	], "only well-formed ids are kept, beside the day's counter");

	// A repeat of a counted event still gets its answer once the day's cap is reached; a new event does not.
	const capped = fixture();
	capped.env.TELEMETRY_EVENTS_PER_IP_PER_DAY = "1";
	const sendCapped = (body) => {
		const text = JSON.stringify(body);
		return worker.fetch(new Request("https://worker.test/v1/telemetry", {
			method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.21", "Content-Length": String(text.length) }, body: text,
		}), capped.env, capped.ctx);
	};
	assert.equal((await (await sendCapped(event(firstId))).json()).accepted, true);
	assert.deepEqual(await (await sendCapped(event(firstId, { attempt: 1 }))).json(), { ok: true, accepted: true, duplicate: true });
	assert.deepEqual(await (await sendCapped(event("7e0c7c55-8b43-4b54-b0a4-0d5b2b6a9f04"))).json(), { ok: true, accepted: false });
	console.log("Free-tier worker regressions: PASS (event ids, tries and build marks)");
}

// The once-a-day extension_active event says roughly how many questions the
// install has had answered, as one of four fixed values.
{
	const f = fixture();
	const send = (result) => worker.fetch(new Request("https://worker.test/v1/telemetry", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.22" },
		body: JSON.stringify({ event_name: "extension_active", client_id: "active-test-device", extension_version: "0.4.22", data: { source: "extension", result } }),
	}), f.env, f.ctx);
	for (const result of ["answered_0", "answered_1", "answered_2_5", "answered_6_plus"]) assert.equal((await (await send(result)).json()).accepted, true, result);
	for (const refused of ["", "ok", "answered_7", "answered_2_5 on https://example.test/page"]) {
		assert.equal((await (await send(refused)).json()).accepted, false, `refused ${JSON.stringify(refused)}`);
	}
	await f.flush();
	assert.deepEqual(f.events.filter((point) => point.indexes[0] === "extension_active").map((point) => point.blobs[2]), ["answered_0", "answered_1", "answered_2_5", "answered_6_plus"]);
	console.log("Free-tier worker regressions: PASS (daily active event)");
}

// "This answer missed": the reason is a fixed choice, the comment is the
// reader's own words, and the rest describes the turn without its text.
// Nothing identifies the install or the IP.
{
	const f = fixture();
	const feedbackKeys = () => [...f.data.keys()].filter((key) => key.startsWith("answer-feedback:"));
	const post = (body, ip = "203.0.113.30") => worker.fetch(new Request("https://worker.test/v1/answer-feedback", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
		body: typeof body === "string" ? body : JSON.stringify(body),
	}), f.env, f.ctx);
	const report = {
		reason: "marks", comment: "  It highlighted the\n\n\n\nwrong paragraph. ", extension_version: "0.4.22", runtime_revision: "rev-abc123",
		auth_mode: "free", ai_provider: "onhand-free", ai_model: "gpt-6-luna", learning_mode: true, page_kind: "pdf",
		duration_ms: 18250.4, question_chars: 61, answer_chars: 840, action_count: 3,
		tool_failure_reasons: "highlight_text:no_match*2,the page said: secret text",
		activity_summary: [
			{ kind: "tool", tool_name: "read_page", state: "done" },
			{ kind: "tool", tool_name: "highlight_text", state: "error" },
			{ kind: "tool", tool_name: "My bank statement, page 2", state: "done" },
		],
		client_id: "should-not-be-kept", turn_id: "turn-should-not-be-kept", session_id: "session-should-not-be-kept",
		question: "should not be kept", answer: "should not be kept", url: "https://example.test/should-not-be-kept",
	};
	assert.deepEqual(await (await post(report)).json(), { ok: true, accepted: true });
	assert.equal(feedbackKeys().length, 1);
	assert.match(feedbackKeys()[0], /^answer-feedback:\d{4}-\d{2}-\d{2}T[\d:.]+Z:[0-9a-f]{12}$/, "keys sort by time");
	const stored = JSON.parse(f.data.get(feedbackKeys()[0]));
	assert.deepEqual({ ...stored, received_at: "" }, {
		received_at: "", reason: "marks", comment: "It highlighted the\n\nwrong paragraph.", extension_version: "0.4.22", runtime_revision: "rev-abc123",
		auth_mode: "free", ai_provider: "onhand-free", ai_model: "gpt-6-luna", learning_mode: true, page_kind: "pdf",
		duration_ms: 18250, question_chars: 61, answer_chars: 840, action_count: 3,
		tool_failure_reasons: "highlight_text:no_match*2",
		activity_summary: [
			{ kind: "tool", tool_name: "read_page", state: "done" },
			{ kind: "tool", tool_name: "highlight_text", state: "error" },
			{ kind: "tool", tool_name: "My_bank_statement__page_2", state: "done" },
		],
		dev_build: false, country: "",
	});
	await f.flush();
	const event = f.events.find((point) => point.indexes[0] === "answer_feedback");
	assert.deepEqual([event.blobs[1], event.blobs[2], event.blobs[12], event.blobs[14], event.blobs[13]], ["extension", "marks", "gpt-6-luna", "pdf", ""], "counted by reason and model, with no device");
	assert.equal(event.doubles[18], 0);

	// The reason is required and fixed; unknown values elsewhere are dropped; an unpacked build is marked.
	const before = feedbackKeys();
	assert.equal((await (await post({ reason: "other", page_kind: "spreadsheet", ai_model: "<script>", dev_build: true, duration_ms: -5, activity_summary: "none" })).json()).accepted, true);
	const sparse = JSON.parse(f.data.get(feedbackKeys().find((key) => !before.includes(key))));
	assert.deepEqual([sparse.page_kind, sparse.ai_model, sparse.dev_build, sparse.duration_ms, sparse.comment, sparse.activity_summary], ["", "_script_", true, 0, "", []]);
	for (const refused of [{ ...report, reason: "bored" }, { ...report, reason: undefined }, "{not json", { ...report, comment: "x".repeat(17000) }]) {
		assert.equal((await (await post(refused)).json()).reason, "invalid_feedback");
	}
	assert.equal((await (await post({ ...report, comment: "y".repeat(5000) })).json()).accepted, true);
	assert.equal(JSON.parse(f.data.get(feedbackKeys().at(-1))).comment.length <= 1000, true, "a long comment is cut");
	assert.equal(feedbackKeys().length, 3, "refused reports are not stored");

	// Thirty a day per IP (refused bodies count too).
	for (let i = 0; i < 23; i += 1) assert.equal((await (await post(report)).json()).accepted, true);
	assert.equal((await (await post(report)).json()).reason, "rate_limited");
	assert.equal((await (await post(report, "198.51.100.30")).json()).accepted, true, "another IP has its own cap");
	console.log("Free-tier worker regressions: PASS (answer feedback)");
}

const { runAdmissionRegressions } = await import("../workers/free-tier/tests/admission-regressions.mjs");
await runAdmissionRegressions({ fixture, handle, providerMock, providerResponse, completionPayload, worker, day, token });

const { runAccountLimitRegressions } = await import("../workers/free-tier/tests/account-limit-regressions.mjs");
await runAccountLimitRegressions({ fixture, providerResponse, completionPayload, worker, day, token, freeTierTest: __freeTierTest });

const { runSignUpRegressions } = await import("../workers/free-tier/tests/sign-up-regressions.mjs");
await runSignUpRegressions({ fixture, providerResponse, completionPayload, worker, day, token, freeTierTest: __freeTierTest });

if (process.env.ONHAND_MINIFLARE_MODULE) {
	const { runLocalWorkerRegressions } = await import("../workers/free-tier/tests/runtime-regressions.mjs");
	await runLocalWorkerRegressions(process.env.ONHAND_MINIFLARE_MODULE);
}
