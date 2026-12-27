// Diagnostics delivery: each event has its own id and says whether the build
// is an unpacked one; an event that did not arrive waits in storage and is
// sent again, for a bounded time, and never after sharing is turned off.
// Also the once-a-day "still installed" event and the "this answer missed"
// report.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const TELEMETRY_URL = "https://free.test/v1/telemetry";
const FEEDBACK_URL = "https://free.test/v1/answer-feedback";
const QUEUE_KEY = "onhandDiagnosticsQueue";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const accepted = () => Response.json({ ok: true, accepted: true }, { status: 202 });

export async function runDiagnosticsDeliveryRegressions({ installChromeStorageStub, createReplayHost }) {
	installChromeStorageStub();
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const storage = globalThis.chrome.storage.local;
	const data = storage.data;
	const originalFetch = globalThis.fetch;
	const originalNow = Date.now;
	// A runtime whose event did not arrive tries again later, with the storage
	// that all of them share here. The cases below end the earlier ones first.
	const originalSetTimeout = globalThis.setTimeout;
	const timers = [];
	globalThis.setTimeout = (...args) => {
		const timer = originalSetTimeout(...args);
		timers.push(timer);
		return timer;
	};
	const endEarlierRuntimes = async () => {
		await settle();
		for (const timer of timers.splice(0)) clearTimeout(timer);
	};
	let now = Date.parse("2026-11-24T12:00:00Z");
	Date.now = () => now;
	data.onhandFreeTierBaseUrl = "https://free.test/v1";
	const baseSettings = data.onhandBrowserRuntime.settings;
	const share = (enabled) => { data.onhandBrowserRuntime.settings = { ...data.onhandBrowserRuntime.settings, diagnosticsEnabled: enabled }; };
	const queue = () => data[QUEUE_KEY];
	const sent = [];
	// What the "Worker" does with the next requests; the last entry repeats.
	let answers = [accepted];
	globalThis.fetch = async (url, init = {}) => {
		if (String(url) !== TELEMETRY_URL) throw new Error(`unexpected request to ${url}`);
		sent.push(JSON.parse(String(init.body || "{}")));
		assert.ok(init.signal instanceof AbortSignal, "a try that hangs is given up on");
		const answer = answers.length > 1 ? answers.shift() : answers[0];
		return answer();
	};
	const newRuntime = (host = {}, bundle = { createOnhandBrowserRuntime }) => bundle.createOnhandBrowserRuntime({ ...createReplayHost(), ...host });
	const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
	const offline = () => { throw new TypeError("Failed to fetch"); };
	try {
		share(true);
		let runtime = newRuntime();

		// An event that arrives: its own id, no earlier tries, nothing kept.
		assert.deepEqual(await runtime.trackEvent("session_started", { result: "ok" }), { tracked: true });
		await settle();
		assert.equal(sent.length, 1);
		assert.match(sent[0].event_id, UUID);
		assert.equal(sent[0].dev_build, false);
		assert.equal(Object.hasOwn(sent[0], "attempt"), false);
		assert.equal(queue(), undefined);
		await runtime.trackEvent("session_started", { result: "ok" });
		assert.notEqual(sent[1].event_id, sent[0].event_id, "every event has its own id");

		// An unpacked build says so.
		sent.length = 0;
		const devRuntime = newRuntime({ getInstallType: async () => "development" });
		await devRuntime.trackEvent("session_started", { result: "ok" });
		assert.equal(sent[0].dev_build, true);
		const storeRuntime = newRuntime({ getInstallType: async () => "normal" });
		await storeRuntime.trackEvent("session_started", { result: "ok" });
		assert.equal(sent[1].dev_build, false);

		// What the Worker refuses for good is not kept. Everything else that is
		// not a plain "accepted" waits: no connection, a Worker error, a Worker
		// that says "not now", and a page served in the Worker's place.
		for (const [label, answer, waits] of [
			["refused", () => Response.json({ ok: true, accepted: false }, { status: 202 }), false],
			["no connection", offline, true],
			["Worker error", () => new Response("upstream error", { status: 502 }), true],
			["not now", () => Response.json({ ok: true, accepted: false, reason: "temporarily_unavailable" }, { status: 202 }), true],
			["sign-in portal page", () => new Response("<html>Sign in to the network</html>", { status: 200, headers: { "Content-Type": "text/html" } }), true],
			["blocked by a filter", () => new Response("Blocked", { status: 403 }), true],
		]) {
			sent.length = 0;
			delete data[QUEUE_KEY];
			answers = [answer];
			runtime = newRuntime();
			assert.deepEqual(await runtime.trackEvent("session_started", { result: "ok" }), { tracked: true }, label);
			await settle();
			assert.equal(sent.length, 1, `${label}: one try`);
			assert.equal(queue()?.events.length || 0, waits ? 1 : 0, `${label}: ${waits ? "waits" : "dropped"}`);
			if (waits) {
				assert.equal(queue().events[0].payload.event_id, sent[0].event_id, "the waiting copy keeps the id");
				assert.equal(queue().events[0].tries, 1);
				assert.equal(queue().retryAt, now + 30_000);
			}
		}

		// The next event that gets through takes the waiting ones with it, each
		// with its first id and its count of earlier tries.
		sent.length = 0;
		delete data[QUEUE_KEY];
		answers = [offline];
		runtime = newRuntime();
		await runtime.trackEvent("prompt_submitted", { result: "started" });
		await runtime.trackEvent("prompt_succeeded", { result: "ok" });
		const [firstId, secondId] = sent.map((event) => event.event_id);
		assert.deepEqual(queue().events.map((entry) => entry.payload.event_id), [firstId, secondId]);
		answers = [accepted];
		await runtime.trackEvent("session_started", { result: "ok" });
		await settle();
		assert.deepEqual(sent.slice(3).map((event) => [event.event_name, event.event_id, event.attempt]), [
			["prompt_submitted", firstId, 1],
			["prompt_succeeded", secondId, 1],
		]);
		assert.equal(Object.hasOwn(data, QUEUE_KEY), false, "an emptied queue leaves nothing in storage");

		// Without a new event, waiting ones go out when their wait is over, and
		// a failed try lengthens the wait. One failure stops the run: the rest
		// of the queue is not thrown at a connection that is down.
		sent.length = 0;
		answers = [offline];
		for (let i = 0; i < 3; i += 1) await runtime.trackEvent("session_started", { result: "ok" });
		sent.length = 0;
		assert.deepEqual(await runtime.sendQueuedDiagnostics(), { sent: 0, waiting: 3 });
		assert.equal(sent.length, 0, "not before the wait is over");
		const delays = [];
		for (let i = 0; i < 3; i += 1) {
			now = queue().retryAt;
			const before = now;
			assert.deepEqual(await runtime.sendQueuedDiagnostics(), { sent: 0, waiting: 3 });
			delays.push(queue().retryAt - before);
		}
		assert.deepEqual(delays, [2 * 60_000, 10 * 60_000, 30 * 60_000]);
		assert.equal(sent.length, 3, "one try per run");
		assert.deepEqual(queue().events.map((entry) => entry.tries), [4, 1, 1]);
		assert.deepEqual(sent.map((event) => event.attempt), [1, 2, 3]);

		// A new runtime (the service worker was stopped) finds the queue in storage.
		now = queue().retryAt;
		answers = [accepted];
		sent.length = 0;
		runtime = newRuntime();
		assert.deepEqual(await runtime.sendQueuedDiagnostics(), { sent: 3, waiting: 0 });
		assert.deepEqual(sent.map((event) => event.attempt), [4, 1, 1]);
		assert.equal(Object.hasOwn(data, QUEUE_KEY), false);

		// Giving up: six tries, or a day. And the queue holds 40, newest kept.
		answers = [offline];
		await runtime.trackEvent("session_started", { result: "ok" });
		for (let i = 0; i < 5; i += 1) {
			now = queue().retryAt;
			await runtime.sendQueuedDiagnostics();
		}
		assert.equal(queue().events[0].tries, 6);
		sent.length = 0;
		now = queue().retryAt;
		assert.deepEqual(await runtime.sendQueuedDiagnostics(), { sent: 0, waiting: 0 });
		assert.equal(sent.length, 0, "an event tried six times is dropped, not sent a seventh");
		assert.equal(Object.hasOwn(data, QUEUE_KEY), false);

		await runtime.trackEvent("session_started", { result: "ok" });
		now += 24 * 60 * 60 * 1000;
		sent.length = 0;
		assert.deepEqual(await runtime.sendQueuedDiagnostics(), { sent: 0, waiting: 0 });
		assert.equal(sent.length, 0, "a day-old event is dropped");

		sent.length = 0;
		for (let i = 0; i < 45; i += 1) await runtime.trackEvent("session_started", { result: "ok" });
		assert.equal(queue().events.length, 40);
		assert.deepEqual(queue().events.map((entry) => entry.payload.event_id), sent.slice(5).map((event) => event.event_id), "the oldest five went");

		// Sharing turned off: waiting events are thrown away, not sent.
		sent.length = 0;
		answers = [accepted];
		await runtime.updateSettings({ diagnosticsEnabled: false });
		await settle();
		assert.equal(sent.length, 0, "nothing is sent after sharing is turned off");
		assert.equal(Object.hasOwn(data, QUEUE_KEY), false);
		assert.deepEqual(await runtime.trackEvent("session_started", { result: "ok" }), { tracked: false });
		// The same when the setting changed while the worker was stopped.
		share(true);
		runtime = newRuntime();
		answers = [offline];
		await runtime.trackEvent("session_started", { result: "ok" });
		share(false);
		answers = [accepted];
		sent.length = 0;
		now = queue().retryAt;
		runtime = newRuntime();
		assert.deepEqual(await runtime.sendQueuedDiagnostics(), { sent: 0, waiting: 0 });
		assert.equal(sent.length, 0);
		assert.equal(Object.hasOwn(data, QUEUE_KEY), false);

		await assertSharingEndsWhileSending({ storage, newRuntime, share, settle, endEarlierRuntimes, sent, now, answerWith: (answer) => { answers = [answer]; } });
		await assertActiveDay();
		await assertAnswerFeedback({ data, newRuntime, share, settle });
	} finally {
		await endEarlierRuntimes();
		globalThis.setTimeout = originalSetTimeout;
		globalThis.fetch = originalFetch;
		Date.now = originalNow;
		delete data.onhandFreeTierBaseUrl;
		delete data[QUEUE_KEY];
		data.onhandBrowserRuntime.settings = baseSettings;
	}
	await assertSharingEndsDuringAnswer({ data, newRuntime, share, settle });
	console.log("Diagnostics delivery: event ids, build marks, retries, giving up, sharing turned off, the daily event and answer feedback passed");
}

// Sharing is turned off while an event is on its way. That one can't be called
// back, but no other is sent, and it is not kept to be sent again. In Chrome it
// is Onhand's own setting, in Firefox the browser's, which is read as the
// runtime's file loads.
async function assertSharingEndsWhileSending({ storage, newRuntime, share, settle, endEarlierRuntimes, sent, now, answerWith }) {
	const { data } = storage;
	const hadBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");
	const originalSet = storage.set;
	let granted = true;
	let onRemoved;
	globalThis.browser = {
		runtime: { getBrowserInfo: async () => ({ name: "Firefox" }) },
		permissions: {
			getAll: async () => ({ data_collection: granted ? ["technicalAndInteraction"] : [] }),
			onAdded: { addListener() {} },
			onRemoved: { addListener(listener) { onRemoved = listener; } },
		},
	};
	try {
		// Until Firefox has said whether it is shared, what waits stays: it is neither sent nor thrown away.
		let answer;
		const answered = new Promise((resolve) => { answer = resolve; });
		const { getAll } = globalThis.browser.permissions;
		globalThis.browser.permissions.getAll = async () => { await answered; return await getAll(); };
		const firefox = await import("../../packages/browser-extension/onhand-runtime.bundle.js?diagnostics-firefox");
		await endEarlierRuntimes();
		data[QUEUE_KEY] = { events: [{ payload: { event_name: "session_started", event_id: "e1" }, queuedAt: now, tries: 1 }], failures: 0, retryAt: 0 };
		sent.length = 0;
		answerWith(accepted);
		const early = newRuntime({}, firefox).sendQueuedDiagnostics();
		await settle();
		assert.equal(sent.length, 0);
		assert.equal(data[QUEUE_KEY].events.length, 1);
		answer();
		assert.deepEqual(await early, { sent: 1, waiting: 0 });
		for (const [browser, start, turnOff] of [
			["Chrome", () => newRuntime(), (runtime) => runtime.updateSettings({ diagnosticsEnabled: false })],
			["Firefox", () => newRuntime({}, firefox), async () => { granted = false; onRemoved(); await settle(); }],
		]) {
			for (const [label, waiting, offDuring, arrives, run, result] of [
				["in the middle of the queue", 40, 5, true, (runtime) => runtime.sendQueuedDiagnostics(), { sent: 5, waiting: 0 }],
				["during the last waiting event", 1, 1, false, (runtime) => runtime.sendQueuedDiagnostics(), { sent: 0, waiting: 0 }],
				["during a new event", 0, 1, false, (runtime) => runtime.trackEvent("session_started", { result: "ok" }), { tracked: true }],
			]) {
				await endEarlierRuntimes();
				share(true);
				granted = true;
				const runtime = start();
				onRemoved();
				await settle();
				if (waiting) data[QUEUE_KEY] = { events: Array.from({ length: waiting }, (_, i) => ({ payload: { event_name: "session_started", event_id: `e${i + 1}` }, queuedAt: now, tries: 1 })), failures: 0, retryAt: 0 };
				sent.length = 0;
				let off = false;
				const kept = [];
				storage.set = async (values) => {
					if (off && values[QUEUE_KEY]) kept.push(values[QUEUE_KEY].events.length);
					return await originalSet.call(storage, values);
				};
				answerWith(async () => {
					if (sent.length !== offDuring) return accepted();
					await turnOff(runtime);
					off = true;
					if (!arrives) throw new TypeError("Failed to fetch");
					return accepted();
				});
				assert.deepEqual(await run(runtime), result, `${browser}, ${label}`);
				assert.equal(off, true);
				await settle();
				assert.equal(sent.length, offDuring, `${browser}, ${label}: nothing is sent after sharing is turned off`);
				assert.deepEqual(kept, [], `${browser}, ${label}: nothing is kept after it either`);
				assert.equal(Object.hasOwn(data, QUEUE_KEY), false, `${browser}, ${label}: nothing waits`);
			}
		}
		// It ends while a new event is still being put together: that one stays here too.
		await endEarlierRuntimes();
		share(true);
		const runtime = newRuntime();
		sent.length = 0;
		answerWith(accepted);
		const originalGet = storage.get;
		let ending;
		storage.get = async (keys) => {
			if (!ending && keys && Object.hasOwn(Object(keys), "onhandFreeTierBaseUrl")) await (ending = runtime.updateSettings({ diagnosticsEnabled: false }));
			return await originalGet.call(storage, keys);
		};
		try {
			assert.deepEqual(await runtime.trackEvent("session_started", { result: "ok" }), { tracked: false });
		} finally {
			storage.get = originalGet;
		}
		assert.ok(ending);
		assert.equal(sent.length, 0);
	} finally {
		storage.set = originalSet;
		if (hadBrowser) Object.defineProperty(globalThis, "browser", hadBrowser);
		else delete globalThis.browser;
	}
}

// Sharing is turned off while an answer is on its way, and the answer fails:
// neither the event for it nor an error report is sent. The second time it
// stays on, and both are.
async function assertSharingEndsDuringAnswer({ data, newRuntime, share, settle }) {
	const { fetch } = globalThis;
	const { settings } = data.onhandBrowserRuntime;
	data.onhandFreeTierBaseUrl = "https://free.test/v1";
	let runtime;
	let ends = true;
	let failed = false;
	let sent = [];
	globalThis.fetch = async (url) => {
		if (!String(url).includes("openrouter.ai")) {
			if (failed) sent.push(String(url).includes("sentry.io") ? "error report" : "event");
			return accepted();
		}
		if (ends) await runtime.updateSettings({ diagnosticsEnabled: false });
		failed = true;
		return Response.json({ error: { message: "This model has a fault", code: 400 } }, { status: 400 });
	};
	try {
		// Error reporting keeps the fetch it was started with.
		const bundle = await import("../../packages/browser-extension/onhand-runtime.bundle.js?diagnostics-answer");
		for (ends of [true, false]) {
			share(true);
			runtime = newRuntime({}, bundle);
			await runtime.updateSettings({ aiProvider: "openrouter", aiModel: "deepseek/deepseek-v4-flash", authMode: "api-key", aiApiKeys: { openrouter: "sk-or-test" }, experimentalModelLaneClassifier: false });
			failed = false;
			sent = [];
			await runtime.submitPrompt({ prompt: "What is this page about?", displayPrompt: "What is this page about?", attachments: [] });
			for (let i = 0; i < 100 && (await runtime.getState()).activeRequestId; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
			await new Promise((resolve) => setTimeout(resolve, 500));
			await settle();
			assert.deepEqual([...new Set(sent)].sort(), ends ? [] : ["error report", "event"]);
		}
	} finally {
		globalThis.fetch = fetch;
		delete data.onhandFreeTierBaseUrl;
		data.onhandBrowserRuntime.settings = settings;
	}
}

// background.js sends extension_active once a UTC day, with the uninstall
// survey's question buckets. The production function runs here against fakes.
async function assertActiveDay() {
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const cut = (startMarker, endMarker) => {
		const start = source.indexOf(startMarker);
		assert.ok(start > 0, `background.js has ${startMarker}`);
		return source.slice(start, source.indexOf(endMarker, start));
	};
	const block = [
		'const ONHAND_ANSWERED_QUESTIONS_KEY = "onhandAnsweredQuestions";',
		cut('const ONHAND_ACTIVE_DAY_KEY = "onhandDiagnosticsActiveDay";', "// Removing a store install opens"),
		cut("function answeredQuestionsBucket(count) {", "function onhandSetupKind("),
		"return trackActiveDay;",
	].join("\n");
	const stored = {};
	const events = [];
	let shares = true;
	const fakeChrome = { storage: { local: {
		async get(keys) { return Object.fromEntries(keys.filter((key) => key in stored).map((key) => [key, stored[key]])); },
		async set(values) { Object.assign(stored, values); },
	} } };
	const runtime = { async trackEvent(name, eventData) { if (shares) events.push([name, eventData]); return { tracked: shares }; } };
	const trackActiveDay = new Function("chrome", "getOnhandBrowserRuntime", block)(fakeChrome, () => runtime);
	const RealDate = Date;
	const at = (iso) => { globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [iso])); } }; };
	try {
		at("2026-11-24T23:50:00Z");
		assert.equal(await trackActiveDay(), true);
		assert.equal(await trackActiveDay(), false, "once a day");
		assert.deepEqual(await Promise.all([trackActiveDay(), trackActiveDay()]), [false, false]);
		assert.deepEqual(events, [["extension_active", { result: "answered_0" }]]);
		// A new UTC day, and each bucket of answered questions.
		for (const [day, count, result] of [["25", 1, "answered_1"], ["26", 2, "answered_2_5"], ["27", 5, "answered_2_5"], ["28", 6, "answered_6_plus"], ["29", 400, "answered_6_plus"]]) {
			stored.onhandAnsweredQuestions = count;
			at(`2026-11-${day}T00:00:05Z`);
			assert.deepEqual(await Promise.all([trackActiveDay(), trackActiveDay()]), [true, true], "two callers at once share one check");
			assert.deepEqual(events.at(-1), ["extension_active", { result }]);
		}
		assert.equal(events.length, 6);
		// Not shared: nothing is sent and the day is left open, so it is asked again later.
		shares = false;
		at("2026-11-30T08:00:00Z");
		assert.equal(await trackActiveDay(), false);
		assert.equal(stored.onhandDiagnosticsActiveDay, "2026-11-29");
		shares = true;
		assert.equal(await trackActiveDay(), true);
		assert.equal(stored.onhandDiagnosticsActiveDay, "2026-11-30");
		assert.equal(events.length, 7);
	} finally {
		globalThis.Date = RealDate;
	}
}

// The report describes the turn without its words, names the model that
// answered it, is sent whether or not diagnostics are shared, and once.
async function assertAnswerFeedback({ data, newRuntime, share, settle }) {
	const question = "What does the lease on Example Street say about pets?";
	const answer = "Pets need the landlord's written consent. ".repeat(4);
	const finished = {
		id: "turn-fine", userPrompt: question, reply: answer, pending: false, error: false, createdAt: "2026-11-24T11:00:00.000Z",
		durationMs: 18250.6, modelCalls: 3,
		activities: [
			{ id: "a1", kind: "tool", label: "Read https://example.test/lease.pdf", toolName: "browser_read_page", state: "complete" },
			{ id: "a2", kind: "reasoning", label: "Thinking about pets", text: "The lease says…" },
			{ id: "a3", kind: "tool", label: "Highlight “written consent”", toolName: "browser_highlight_text", state: "error" },
		],
		pageActions: [{ key: "highlight:1", type: "annotation", annotationId: "ann-1", url: "https://example.test/lease.pdf", title: "Lease", citationText: "written consent" }],
		toolTraces: [],
		answeredWith: { authMode: "free", aiProvider: "onhand-free", aiModel: "gpt-6-luna", learningMode: true, pageKind: "pdf" },
	};
	const legacy = { ...finished, id: "turn-legacy", answeredWith: undefined };
	const failed = { ...finished, id: "turn-failed", error: true };
	const fromChat = { ...finished, id: "turn-chat", connectorOrigin: "Claude", answeredWith: undefined };
	data.onhandBrowserRuntime = { ...data.onhandBrowserRuntime, currentSessionId: "feedback-session" };
	data.onhandBrowserSessions = { ...(data.onhandBrowserSessions || {}), "feedback-session": { id: "feedback-session", name: "Lease", turns: [finished, legacy, failed, fromChat], messages: [] } };
	// Sharing is off and the reader has since switched model: neither changes the report.
	share(false);
	data.onhandBrowserRuntime.settings = { ...data.onhandBrowserRuntime.settings, aiProvider: "anthropic", aiModel: "claude-opus-5-5", authMode: "apiKey" };
	const posts = [];
	let reply = () => Response.json({ ok: true, accepted: true }, { status: 202 });
	globalThis.fetch = async (url, init = {}) => {
		posts.push([String(url), JSON.parse(String(init.body || "{}"))]);
		return reply();
	};
	const runtime = newRuntime({ extensionVersion: "0.4.22", runtimeRevision: "rev-test", getInstallType: async () => "normal" });

	const { report: preview } = await runtime.previewAnswerFeedback({ turnId: "turn-fine" });
	assert.equal(posts.length, 0, "looking at the report sends nothing");
	assert.deepEqual(preview, {
		reason: "", comment: "", extension_version: "0.4.22", runtime_revision: "rev-test",
		auth_mode: "free", ai_provider: "onhand-free", ai_model: "gpt-6-luna", learning_mode: true, page_kind: "pdf",
		duration_ms: 18251, question_chars: question.length, answer_chars: answer.length, action_count: 1,
		tool_failure_reasons: "",
		activity_summary: [
			{ kind: "tool", tool_name: "browser_read_page", state: "complete" },
			{ kind: "tool", tool_name: "browser_highlight_text", state: "error" },
		],
		dev_build: false,
	});

	await assert.rejects(runtime.submitAnswerFeedback({ turnId: "turn-fine", reason: "It was bad" }), /Choose what went wrong/);
	await assert.rejects(runtime.submitAnswerFeedback({ turnId: "turn-failed", reason: "wrong" }), /Only a finished answer/);
	await assert.rejects(runtime.submitAnswerFeedback({ turnId: "no-such-turn", reason: "wrong" }), /Could not find that answer/);
	// Marks a chat app made through the connector are not an Onhand answer.
	await assert.rejects(runtime.previewAnswerFeedback({ turnId: "turn-chat" }), /Only Onhand's own answers/);
	await assert.rejects(runtime.submitAnswerFeedback({ turnId: "turn-chat", reason: "marks" }), /Only Onhand's own answers/);
	assert.equal(posts.length, 0);

	// A refused or failed send is an error the card shows; the answer can be reported again.
	reply = () => Response.json({ ok: true, accepted: false, reason: "rate_limited" }, { status: 202 });
	await assert.rejects(runtime.submitAnswerFeedback({ turnId: "turn-fine", reason: "marks" }), /Try again tomorrow/);
	reply = () => { throw new TypeError("Failed to fetch"); };
	await assert.rejects(runtime.submitAnswerFeedback({ turnId: "turn-fine", reason: "marks" }), /Could not send feedback/);
	reply = () => Response.json({ ok: true, accepted: true }, { status: 202 });
	posts.length = 0;

	assert.deepEqual(await runtime.submitAnswerFeedback({ turnId: "turn-fine", reason: "marks", comment: `  ${"x".repeat(1200)}  ` }), { sent: true, alreadySent: false });
	await settle();
	assert.equal(posts.length, 1, "one request, and no diagnostics event while sharing is off");
	assert.equal(posts[0][0], FEEDBACK_URL);
	assert.deepEqual(posts[0][1], { ...preview, reason: "marks", comment: "x".repeat(1000) });
	const storedTurn = data.onhandBrowserSessions["feedback-session"].turns.find((turn) => turn.id === "turn-fine");
	assert.equal(storedTurn.answerFeedback.reason, "marks");
	assert.ok(storedTurn.answerFeedback.sentAt);
	assert.deepEqual(await runtime.submitAnswerFeedback({ turnId: "turn-fine", reason: "slow" }), { sent: true, alreadySent: true });
	assert.equal(posts.length, 1, "an answer is reported once");

	// An answer saved before turns recorded their model names none, rather than today's.
	await runtime.submitAnswerFeedback({ turnId: "turn-legacy", reason: "other" });
	assert.deepEqual([posts[1][1].auth_mode, posts[1][1].ai_provider, posts[1][1].ai_model, posts[1][1].page_kind], ["", "", "", ""]);

	// With sharing on, sending is also counted as a feature use.
	share(true);
	// (The stored turn is the object above, so it carries the feedback just recorded.)
	data.onhandBrowserSessions["feedback-session"].turns.push({ ...finished, id: "turn-shared", answerFeedback: undefined });
	data.onhandBrowserSessions["feedback-session"].updatedAt = new Date().toISOString();
	posts.length = 0;
	const sharing = newRuntime({ getInstallType: async () => "development" });
	await sharing.submitAnswerFeedback({ turnId: "turn-shared", reason: "wrong" });
	await settle();
	assert.equal(posts[0][1].dev_build, true);
	assert.deepEqual(posts.slice(1).map(([url, body]) => [url, body.event_name, body.data.result]), [[TELEMETRY_URL, "feature_used", "feedback_sent"]]);
}
