import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

// GOOD TEST: fails when a method is missing from the Durable Object, 2026-12.
export async function runLocalWorkerRegressions(modulePath) {
	const day = new Date().toISOString().slice(0, 10);
	try {
		await runLocalWorkerAttempt(modulePath, day);
	} catch (error) {
		const retryDay = new Date().toISOString().slice(0, 10);
		if (retryDay === day) throw error;
		// Chat accounting uses the real current UTC day, while assertions inspect
		// the day's seeded ledger. If midnight split the attempt, rerun every
		// assertion with fresh storage after disposal; keep workerd's own alarm.
		console.warn(`Workerd integration crossed UTC midnight (${day} -> ${retryDay}); retrying once with a fresh ledger. Initial failure: ${error?.message || error}`);
		await runLocalWorkerAttempt(modulePath, retryDay);
	}
}

// The ledger asks a provider for a missing cost 15 s after the answer, through a
// Durable Object alarm. The alarm here is workerd's own; only the wait before
// it is shorter in the copy of the Worker that this test builds.
const RECONCILIATION_DELAY = /^const RECONCILIATION_DELAY_MS = 15_000;$/m;
const shorterAlarmWait = {
	name: "shorter-alarm-wait",
	setup(bundle) {
		bundle.onLoad({ filter: /daily-cost-ledger\.mjs$/ }, async ({ path }) => {
			const source = await readFile(path, "utf8");
			assert.match(source, RECONCILIATION_DELAY, "the ledger's reconciliation delay is where this test expects it");
			return { contents: source.replace(RECONCILIATION_DELAY, "const RECONCILIATION_DELAY_MS = 3_000;"), loader: "js" };
		});
	},
};

async function runLocalWorkerAttempt(modulePath, day) {
	const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(modulePath).href);
	const entry = fileURLToPath(new URL("../src/worker.mjs", import.meta.url));
	const { outputFiles } = await build({
		stdin: {
			contents: `import worker from ${JSON.stringify(entry)};
				export { FreeTierCostLedger } from ${JSON.stringify(entry)};
				const events = [];
				export default { async fetch(request, env, ctx) {
					if (new URL(request.url).pathname === "/fixture-events") {
						return Response.json(events);
					}
					if (new URL(request.url).pathname === "/fixture-ledger") {
						const input = await request.json();
						const stub = env.FREE_TIER_COST_LEDGER.getByName(input.day);
						if (["admit", "hold", "settle", "observe", "increment"].includes(input.op)) return Response.json((await stub[input.op](input)) ?? null);
						if (input.op === "spend") return Response.json(await stub.spend(input.day));
						return Response.json(input.id ? await stub.record(input) : { total: await stub.total(input.day) });
					}
					return worker.fetch(request, {
						...env,
						ONHAND_ANALYTICS: { writeDataPoint(point) { events.push(point.indexes[0]); } },
					}, ctx);
				} };`,
			resolveDir: process.cwd(), sourcefile: "worker-accounting-fixture.mjs",
		},
		bundle: true, format: "esm", platform: "browser", external: ["cloudflare:workers"], write: false, plugins: [shorterAlarmWait],
	});
	let generation = 0;
	const options = (cap = "5", extra = {}) => {
		const v4 = {
			modules: true, script: outputFiles[0].text, compatibilityDate: "2026-05-01",
			compatibilityFlags: ["enable_request_signal"],
			unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }],
			kvNamespaces: ["FREE_TIER_KV"],
			durableObjects: { FREE_TIER_COST_LEDGER: { className: "FreeTierCostLedger", useSQLite: true } },
			bindings: { OPENAI_API_KEY: "test-openai", OPENROUTER_API_KEY: "test-only", DAILY_COST_CAP_USD: cap, ...extra },
			outboundService: async (request) => {
				const url = new URL(request.url);
				assert.ok(["api.openai.com", "openrouter.ai"].includes(url.host), "all upstream requests are intercepted locally");
				if (url.pathname.endsWith("/generation")) return Response.json({ data: { id: url.searchParams.get("id"), total_cost: 0.25 } });
				const input = await request.json();
				assert.equal(url.host, "api.openai.com");
				assert.equal(input.model, "gpt-6-luna");
				const payload = { id: `chatcmpl-runtime-${++generation}`, usage: { prompt_tokens: 0, completion_tokens: 500000 }, choices: [] };
				if (input.messages?.[0]?.content === "slow-headers-fixture") await new Promise((resolve) => setTimeout(resolve, 3000));
				if (input.messages?.[0]?.content === "free-usage-fixture") payload.usage = { prompt_tokens: 0, completion_tokens: 0 };
				if (input.messages?.[0]?.content === "disconnect-fixture") {
					let cancelled = false;
					let remainingChunks = 20;
					return new Response(new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: payload.id, choices: [{ delta: { content: "first" } }] })}\n\n`));
						},
						async pull(controller) {
							await new Promise((resolve) => setTimeout(resolve, 50));
							if (cancelled) return;
							if (--remainingChunks === 0) { controller.close(); return; }
							controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: payload.id, choices: [{ delta: { content: "next" } }] })}\n\n`));
						},
						cancel() { cancelled = true; },
					}), { headers: { "Content-Type": "text/event-stream" } });
				}
				return input.stream ? new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { "Content-Type": "text/event-stream" } }) : Response.json(payload);
			},
		};
		return convertV4MiniflareOptions ? convertV4MiniflareOptions(v4) : v4;
	};
	const mf = new Miniflare(options());
	async function ledger(input = {}) {
		const response = await mf.dispatchFetch("https://fixture.test/fixture-ledger", { method: "POST", body: JSON.stringify({ day, ...input }) });
		assert.equal(response.status, 200, await response.clone().text());
		return response.json();
	}
	async function expectCost(expected, timeoutMs = 5000) {
		const expires = Date.now() + timeoutMs;
		let actual;
		do {
			actual = (await ledger()).total;
			if (Math.abs(actual - expected) < 1e-10) return;
			await new Promise((resolve) => setTimeout(resolve, 100));
		} while (Date.now() < expires);
		assert.fail(`Expected ledger total ${expected}, got ${actual}`);
	}
	const request = (stream = true) => ({
		method: "POST", headers: { Authorization: "Bearer oft_fixture", "Content-Type": "application/json" },
		body: JSON.stringify({ model: "openai/gpt-5.6-luna", stream, messages: [{ role: "user", content: "fixture" }] }),
	});
	try {
		const kv = await mf.getKVNamespace("FREE_TIER_KV");
		await kv.put(`cost:${day}`, "4.6");
		await kv.put("token:oft_fixture", "{}");
		assert.equal((await ledger()).total, 4.6);
		await Promise.all(Array.from({ length: 50 }, (_, i) => ledger({ id: "gen-dupe", cost: i % 2 ? 0.25 : 0.20 })));
		await expectCost(4.85);
		await Promise.all([ledger({ id: "gen-one", cost: 0.1 }), ledger({ id: "gen-two", cost: 0.15 })]);
		await expectCost(5.1);
		assert.equal((await mf.dispatchFetch("https://fixture.test/v1/chat/completions", request())).status, 429);

		// Recreating the Worker runtime must retain the durable balance and dedupe.
		await mf.setOptions(options("6"));
		await ledger({ id: "gen-dupe", cost: 0.25 });
		await expectCost(5.1);
		for (const stream of [true, false]) {
			const response = await mf.dispatchFetch("https://fixture.test/v1/chat/completions", request(stream));
			assert.equal(response.status, 200);
			assert.match(await response.text(), /chatcmpl-runtime-/);
		}
		await expectCost(5.6);

		// A real HTTP disconnect cancels the request context in workerd. Calling
		// reader.cancel() on a directly returned fixture response misses this.
		const disconnectRequest = request();
		disconnectRequest.body = JSON.stringify({ model: "openai/gpt-5.6-luna", stream: true, messages: [{ role: "user", content: "disconnect-fixture" }] });
		const disconnect = new AbortController();
		// Miniflare's public proxy is another Worker and can mask cancellation;
		// hit this Worker's own workerd socket, just as production ingress does.
		const response = await fetch(new URL("/v1/chat/completions", await mf.unsafeGetDirectURL()), { ...disconnectRequest, signal: disconnect.signal });
		assert.equal(response.status, 200);
		const reader = response.body.getReader();
		assert.match(new TextDecoder().decode((await reader.read()).value), /chatcmpl-runtime-/);
		disconnect.abort();
		await reader.cancel().catch(() => {});
		await expectCost(5.6); // Missing terminal usage retains a hold, not a fabricated cost.
		// Missing OpenAI usage leaves cost unchanged, so expectCost cannot wait
		// for the asynchronous disconnect finalizer. Await its observable event.
		let events = [];
		const cancelDeadline = Date.now() + 5000;
		do {
			const eventsResponse = await mf.dispatchFetch("https://fixture.test/fixture-events");
			assert.equal(eventsResponse.status, 200);
			events = await eventsResponse.json();
			if (events.includes("chat_stream_cancelled")) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		} while (Date.now() < cancelDeadline);
		assert.equal(events.filter((event) => event === "chat_stream_cancelled").length, 1,
			"real HTTP disconnect must finalize as cancellation exactly once, not natural EOF");

		// Allow a real SQLite-backed alarm to reconcile a generation after the
		// originating request and its Worker have finished.
		await ledger({ id: "gen-alarm", generationId: "gen-alarm", cost: 0.20, reconcile: true });
		await expectCost(5.8);
		await expectCost(5.85, 25_000);
		await ledger({ id: "gen-alarm", cost: 0.25 });
		await expectCost(5.85);

		// Run admission against actual SQLite and RPC, not the Node storage mock.
		const admissionDay = new Date(Date.now() + 24 * 60 * 60_000).toISOString().slice(0, 10);
		const admission = (id, overrides = {}) => ({ day: admissionDay, op: "admit", id, deviceHash: id,
			dailyKey: `daily-${id}`, turnKey: `turn-${id}`, dailyCap: 100, turnCap: 100,
			costCap: 1, reserve: 0.25, concurrencyCap: 4, deviceConcurrencyCap: 2, ...overrides });
		const admissions = await Promise.all(Array.from({ length: 20 }, (_, i) => ledger(admission(`runtime-${i}`))));
		assert.equal(admissions.filter((result) => result.allowed).length, 4);
		assert.equal((await ledger({ day: admissionDay })).total, 0, "reservations are distinct from actual cost");
		await mf.setOptions(options("6"));
		assert.equal((await ledger(admission("after-restart"))).allowed, false, "reservations survive a runtime restart");
		const allowedIds = admissions.flatMap((result, i) => result.allowed ? [`runtime-${i}`] : []);
		await Promise.all(allowedIds.map((id) => ledger({ day: admissionDay, op: "settle", id, noCharge: true })));
		assert.equal((await ledger(admission("after-release"))).allowed, true);
		const quotaResults = await Promise.all(Array.from({ length: 20 }, () => ledger({ day: admissionDay, op: "increment", key: "atomic-quota", cap: 3 })));
		assert.equal(quotaResults.filter((result) => result.allowed).length, 3);
		await ledger({ day: admissionDay, op: "settle", id: "after-release", cost: 0.1 });
		await ledger({ day: admissionDay, op: "observe", id: "after-release", generationId: "gen-runtime-late" });
		await ledger({ day: admissionDay, op: "settle", id: "after-release", generationId: "gen-runtime-late", cost: 0.25, resolved: true });
		assert.equal((await ledger({ day: admissionDay })).total, 0.25, "late provider ID must not re-add provisional usage");

		// A client that disconnects before the provider returns headers (Onhand
		// cancelling its hedged classifier call) cancels the Worker's request
		// context. Its admission must still release the device's concurrency slot:
		// two leaked slots filled the per-device cap of 2 for the 5-minute lease.
		await mf.setOptions(options("100"));
		const chatBody = (content) => ({ ...request(), body: JSON.stringify({ model: "openai/gpt-5.6-luna", stream: true, messages: [{ role: "user", content }] }) });
		const directUrl = new URL("/v1/chat/completions", await mf.unsafeGetDirectURL());
		const eventsSoFar = async () => (await (await mf.dispatchFetch("https://fixture.test/fixture-events")).json());
		const terminalEvents = async () => (await eventsSoFar()).filter((event) => ["chat_stream_cancelled", "chat_stream_error"].includes(event)).length;
		const terminalBefore = await terminalEvents();
		for (const waitMs of [100, 400]) {
			const early = new AbortController();
			const pending = fetch(directUrl, { ...chatBody("slow-headers-fixture"), signal: early.signal }).catch(() => null);
			await new Promise((resolve) => setTimeout(resolve, waitMs));
			early.abort();
			assert.equal(await pending, null, "the slow provider has not answered before the client leaves");
		}
		const earlyDeadline = Date.now() + 8000;
		while (await terminalEvents() - terminalBefore < 2 && Date.now() < earlyDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(await terminalEvents() - terminalBefore, 2, "each disconnect before provider headers is finalized once");
		const afterEarly = await fetch(directUrl, chatBody("free-usage-fixture"));
		assert.equal(afterEarly.status, 200, `disconnects before provider headers must release their concurrency slots: ${await afterEarly.clone().text()}`);
		await afterEarly.text();
		// A diagnostics event the extension sends twice is written once. The id is
		// in the body, which the Worker reads early only when the request states
		// its length; a real HTTP client does that without being told to.
		const telemetryUrl = new URL("/v1/telemetry", await mf.unsafeGetDirectURL());
		const telemetryEvent = (attempt) => fetch(telemetryUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ event_name: "session_started", event_id: "5f0b8f52-7f4e-4f0e-9a5e-1c2d3e4f5a6b", attempt, client_id: "fixture-device", data: { source: "extension", result: "ok" } }),
		}).then((response) => response.json());
		assert.deepEqual(await telemetryEvent(0), { ok: true, accepted: true });
		assert.deepEqual(await telemetryEvent(1), { ok: true, accepted: true, duplicate: true });
		assert.equal((await eventsSoFar()).filter((event) => event === "session_started").length, 1, "a repeated diagnostics event is written once");

		// New devices' part of the day, in real SQLite and over RPC: twenty
		// admissions at once, then a new device's calls through the Worker.
		const newDeviceDay = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString().slice(0, 10);
		const newAdmissions = await Promise.all(Array.from({ length: 20 }, (_, i) => ledger({ day: newDeviceDay, op: "admit", id: `new-${i}`, deviceHash: `new-${i}`,
			dailyKey: `daily-new-${i}`, turnKey: "", dailyCap: 100, turnCap: 100, costCap: 100, reserve: 0.25, concurrencyCap: 100, deviceConcurrencyCap: 2,
			newDevice: true, newDeviceCostCap: 1 })));
		assert.equal(newAdmissions.filter((result) => result.allowed).length, 4);
		assert.ok(newAdmissions.filter((result) => !result.allowed).every((result) => result.reason === "new_device_cost_cap"));
		assert.deepEqual(await ledger({ day: newDeviceDay, op: "spend" }), { total: 0, newDevices: 1 });
		await ledger({ day: newDeviceDay, op: "settle", id: `new-${newAdmissions.findIndex((result) => result.allowed)}`, cost: 0.1, resolved: true });
		assert.deepEqual(await ledger({ day: newDeviceDay, op: "spend" }), { total: 0.1, newDevices: 0.85 });
		// The day's budget is 100 and new devices may use 0.3 of it: one answer
		// at 0.25, and the next is refused while an older device goes on.
		await mf.setOptions(options("100", { NEW_DEVICE_COST_SHARE: "0.003" }));
		// A handle from before setOptions can no longer be used.
		await (await mf.getKVNamespace("FREE_TIER_KV")).put("token:oft_new_fixture", JSON.stringify({ createdAt: new Date().toISOString() }));
		const fromNewDevice = (init) => ({ ...init, headers: { ...init.headers, Authorization: "Bearer oft_new_fixture" } });
		const firstFromNew = await mf.dispatchFetch("https://fixture.test/v1/chat/completions", fromNewDevice(request()));
		assert.equal(firstFromNew.status, 200, await firstFromNew.clone().text());
		await firstFromNew.text();
		const secondFromNew = await mf.dispatchFetch("https://fixture.test/v1/chat/completions", fromNewDevice(request()));
		assert.equal(secondFromNew.status, 429);
		assert.equal((await secondFromNew.json()).error.code, "new_device_cost_cap");
		const fromOlder = await mf.dispatchFetch("https://fixture.test/v1/chat/completions", request());
		assert.equal(fromOlder.status, 200, await fromOlder.clone().text());
		await fromOlder.text();
		// A hold (the classifier's) in real SQLite and over RPC: twenty at once
		// against room for five, then the charge in place of the hold.
		const holdDay = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString().slice(0, 10);
		const holds = await Promise.all(Array.from({ length: 20 }, (_, i) => ledger({ day: holdDay, op: "hold", id: `hold-${i}`, reserve: 0.01, costCap: 100, newDevice: true, newDeviceCostCap: 0.05 })));
		assert.equal(holds.filter((result) => result.allowed).length, 5);
		assert.ok(holds.filter((result) => !result.allowed).every((result) => result.reason === "new_device_cost_cap"));
		const afterHolds = await ledger({ day: holdDay, op: "spend" });
		assert.ok(afterHolds.total === 0 && Math.abs(afterHolds.newDevices - 0.05) < 1e-9, JSON.stringify(afterHolds));
		await ledger({ day: holdDay, op: "settle", id: `hold-${holds.findIndex((result) => result.allowed)}`, cost: 0.002, resolved: true });
		const afterCharge = await ledger({ day: holdDay, op: "spend" });
		assert.ok(Math.abs(afterCharge.total - 0.002) < 1e-9 && Math.abs(afterCharge.newDevices - 0.042) < 1e-9, JSON.stringify(afterCharge));
		// Through the Worker, the classifier sets its cost aside the same way.
		const decisions = (init) => mf.dispatchFetch("https://fixture.test/v1/decisions", { ...init,
			body: JSON.stringify({ model: "gpt-6-luna", input: "fixture", questions: [{ type: "predicate", name: "teaching", instructions: "Is this a request to be taught?" }] }) });
		assert.equal((await decisions(fromNewDevice(request()))).status, 200, "0.25 of 0.3 used: a new device's classifier call still goes");
		await ledger({ id: "decisions:runtime-top-up", cost: 0.1, newDevice: true });
		const refusedDecision = await decisions(fromNewDevice(request()));
		assert.equal(refusedDecision.status, 429);
		assert.equal((await refusedDecision.json()).error.code, "new_device_cost_cap");
		assert.equal((await decisions(request())).status, 200);
		// Packed bodies through workerd's own unpacker, over its own socket. 200 MB
		// packed into 194 KB gets the answer a plain body over the limit gets, on
		// a connection that then carries the next request.
		const packed = (path, body) => fetch(new URL(path, directUrl), { method: "POST", body,
			headers: { Authorization: "Bearer oft_fixture", "Content-Type": "application/json", "Content-Encoding": "gzip" } });
		const chatText = chatBody(`free-usage-fixture ${"page text, 日本語 ".repeat(20_000)}`).body;
		const decisionsText = JSON.stringify({ model: "gpt-6-luna", input: "fixture ".repeat(400), questions: [{ type: "predicate", name: "teaching", instructions: "Is it?" }] });
		const bomb = gzipSync(Buffer.alloc(200_000_000, 65));
		assert.ok(bomb.length < 200_000);
		for (const [path, text] of [["/v1/chat/completions", chatText], ["/v1/decisions", decisionsText]]) {
			const whole = gzipSync(text);
			for (const [name, body, status] of [["a good one", whole, 200], ["cut in half", whole.subarray(0, whole.length >> 1), 415], ["cut in the checksum", whole.subarray(0, -1), 415],
				["plain, called gzip", text, 415], ["200 MB in 194 KB", bomb, 413], ["the next good one", whole, 200]]) {
				const answered = await packed(path, body);
				assert.equal(answered.status, status, `${path}: ${name}: ${await answered.clone().text()}`);
				await answered.text();
			}
		}
		console.log("Local workerd SQLite Durable Object integration: PASS (parallel updates, idempotency, legacy import, restart persistence, RPC, cap enforcement, SSE/JSON accounting, HTTP disconnect accounting, repeated diagnostics events, new devices' part of the day, pre-header disconnect slot release, alarm reconciliation, packed bodies)");
	} finally {
		await mf.dispose();
	}
}
