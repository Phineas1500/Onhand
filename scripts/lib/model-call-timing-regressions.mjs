import assert from "node:assert/strict";

// GOOD TEST: failed on each of sixteen faults put in on purpose, 2026-12.
// On 2026-12-16 an answer on a phone took 197 seconds. The Free service saw
// seven model calls and the answer's tools took 21 seconds; 110 seconds sat in
// one stretch that nothing recorded (ONH-74). A model call that gets no reply
// waits out the silent-call limit and is asked again, and neither the wait nor
// the retry was written anywhere. Each model call now reports how long it ran
// and how it ended, and the answer's usage event carries the totals.
export async function runModelCallTimingRegressions({ installChromeStorageStub }) {
	installChromeStorageStub();
	const { __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const model = { api: "openai-completions", provider: "onhand-free", id: "gpt-6-luna" };
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const collect = async (stream) => {
		const events = [];
		for await (const event of stream) events.push(event);
		return events;
	};
	const done = { type: "done", reason: "stop", message: { role: "assistant", content: [], stopReason: "stop" } };
	const failed = (errorMessage) => ({ type: "error", reason: "error", error: { role: "assistant", content: [], stopReason: "error", errorMessage } });
	const answer = { status: 200, headers: { "content-type": "text/event-stream" } };
	// Runs one call through the wrapper every model call goes through and
	// returns what it reported.
	const call = async (start, options = {}, idleMs = 500) => {
		const told = [];
		const stream = test.withModelStreamIdleTimeoutForTest(model, { ...options, onhandModelCall: (record) => told.push(record) }, start, idleMs);
		const events = await collect(stream);
		return { told, events };
	};

	// An answered call: told once, with its time.
	const answered = await call((options) => (async function* () {
		await options.onResponse?.(answer, model);
		await wait(40);
		yield done;
	})());
	assert.equal(answered.told.length, 1, "one call is reported once");
	assert.equal(answered.told[0].outcome, "ok");
	assert.equal(answered.told[0].silent, false);
	assert.equal(answered.told[0].replied, true);
	assert.ok(answered.told[0].durationMs >= 35 && answered.told[0].durationMs < 400, `the call's own time is reported (${answered.told[0].durationMs} ms)`);

	// A call the provider fails, whichever way the failure arrives.
	const errored = await call(() => (async function* () { yield failed("503 Service Unavailable"); })());
	assert.deepEqual([errored.told.length, errored.told[0].outcome, errored.told[0].silent], [1, "error", false]);
	const thrown = await call(() => (async function* () { throw new Error("Connection error."); })());
	assert.deepEqual([thrown.told.length, thrown.told[0].outcome, thrown.told[0].replied], [1, "error", false], "a connection that never opened had no reply");
	const ended = await call((options) => (async function* () { await options.onResponse?.(answer, model); })());
	assert.deepEqual([ended.told.length, ended.told[0].outcome, ended.told[0].replied], [1, "error", true], "a stream that just stops is a failed call");

	// No reply at all: the call waits out the silent-call limit. This is the
	// wait that was invisible.
	const silent = await call((options) => (async function* () {
		await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
	})(), {}, 60);
	assert.equal(silent.told.length, 1);
	assert.deepEqual([silent.told[0].outcome, silent.told[0].silent, silent.told[0].replied], ["error", true, false]);
	assert.ok(silent.told[0].durationMs >= 55, `the silent wait is the call's time (${silent.told[0].durationMs} ms)`);
	assert.match(silent.events.at(-1).error.errorMessage, /^The model did not reply: nothing came back for /, "a call that heard nothing says so");

	// A reply that began and then went silent.
	const stalled = await call((options) => (async function* () {
		await options.onResponse?.(answer, model);
		yield { type: "start", partial: { role: "assistant", content: [] } };
		await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
	})(), {}, 60);
	assert.deepEqual([stalled.told.length, stalled.told[0].outcome, stalled.told[0].silent, stalled.told[0].replied], [1, "error", true, true]);
	assert.match(stalled.events.at(-1).error.errorMessage, /^The model stopped responding: no data for /, "a reply that stalls keeps its message");

	// A call that has heard nothing is not given the stalled-reply limit: on
	// 2026-12-20 two questions each failed after 192 seconds, two waits of 90
	// seconds for requests that never reached the service (ONH-74). Its limit
	// comes from the size of the request the client library reports.
	const hang = (options) => new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
	const timed = async (start, { idleMs = 1500, limit = () => 80, options = {} } = {}) => {
		const told = [];
		const startedAt = Date.now();
		const stream = test.withModelStreamIdleTimeoutForTest(model, { ...options, onhandModelCall: (record) => told.push(record) }, start, idleMs, limit);
		const events = await collect(stream);
		return { told, events, ms: Date.now() - startedAt, message: events.at(-1)?.error?.errorMessage || "" };
	};
	const small = { model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] };

	const unanswered = await timed((options) => (async function* () {
		await options.onPayload?.(small, model);
		await hang(options);
	})());
	assert.ok(unanswered.ms >= 70 && unanswered.ms < 700, `a call that hears nothing ends at its own limit, not the stalled-reply one (${unanswered.ms} ms)`);
	assert.match(unanswered.message, /^The model did not reply: nothing came back for /);
	assert.deepEqual([unanswered.told.length, unanswered.told[0].outcome, unanswered.told[0].silent, unanswered.told[0].replied], [1, "error", true, false]);

	// A response's arrival ends that limit, whatever follows: from there the
	// stalled-reply limit runs.
	const headersThenSilence = await timed((options) => (async function* () {
		await options.onPayload?.(small, model);
		await wait(30);
		await options.onResponse?.(answer, model);
		await hang(options);
	})(), { idleMs: 400 });
	assert.ok(headersThenSilence.ms >= 400, `a call that was answered is not cut off at the first-reply limit (${headersThenSilence.ms} ms)`);
	assert.match(headersThenSilence.message, /^The model stopped responding: no data for /);
	assert.equal(headersThenSilence.told[0].replied, true);

	const rawEventThenSilence = await timed((options) => (async function* () {
		await options.onPayload?.(small, model);
		await wait(30);
		await options.onProviderStreamEvent?.({ type: "response.created" }, model);
		await hang(options);
	})(), { idleMs: 400 });
	assert.ok(rawEventThenSilence.ms >= 400, `a provider's first event ends the first-reply limit (${rawEventThenSilence.ms} ms)`);

	const slowButAnswered = await timed((options) => (async function* () {
		await options.onPayload?.(small, model);
		await wait(40);
		await options.onResponse?.(answer, model);
		yield { type: "start", partial: { role: "assistant", content: [] } };
		await wait(150);
		yield done;
	})());
	assert.deepEqual([slowButAnswered.events.at(-1).type, slowButAnswered.told[0].outcome], ["done", "ok"], "a slow answer that started in time is left alone");

	// No size, no hurry: a call whose request was never reported, and a
	// provider with no first-reply limit, keep the stalled-reply limit.
	const sizeUnknown = await timed((options) => (async function* () { await hang(options); })(), { idleMs: 400 });
	assert.ok(sizeUnknown.ms >= 400, `a call that reported no request keeps the stalled-reply limit (${sizeUnknown.ms} ms)`);
	const noLimit = await timed((options) => (async function* () {
		await options.onPayload?.(small, model);
		await hang(options);
	})(), { idleMs: 400, limit: null });
	assert.ok(noLimit.ms >= 400, `a provider without a first-reply limit keeps the stalled-reply limit (${noLimit.ms} ms)`);
	// Never longer than the stalled-reply limit.
	const capped = await timed((options) => (async function* () {
		await options.onPayload?.(small, model);
		await hang(options);
	})(), { idleMs: 120, limit: () => 60_000 });
	assert.ok(capped.ms >= 110 && capped.ms < 900, `the first-reply limit is capped at the stalled-reply limit (${capped.ms} ms)`);

	// The limit is asked for with the request's size in bytes as it goes on
	// the wire, and a caller's own hook still has the last word on the request.
	const sizes = [];
	const measure = async (payload, options = {}) => {
		await timed((streamOptions) => (async function* () {
			passedOn = await streamOptions.onPayload?.(payload, model);
			await streamOptions.onResponse?.(answer, model);
			yield done;
		})(), { limit: (bytes) => { sizes.push(bytes); return 80; }, options });
		return sizes.at(-1);
	};
	let passedOn = "unset";
	assert.equal(await measure({ a: "x".repeat(1000) }), JSON.stringify({ a: "x".repeat(1000) }).length);
	assert.equal(passedOn, undefined, "the request is left as the client library built it");
	assert.equal(await measure({ a: "日本語".repeat(100) }), '{"a":""}'.length + 900, "text outside ASCII is counted in bytes");
	const replaced = { b: "y".repeat(5000) };
	assert.equal(await measure({ a: 1 }, { onPayload: () => replaced }), JSON.stringify(replaced).length, "a request the caller replaced is the one measured");
	assert.equal(passedOn, replaced, "and the one the client library is given");
	const circular = {};
	circular.self = circular;
	assert.equal(test.modelRequestBytesForTest(circular), Number.POSITIVE_INFINITY, "a request that cannot be measured is not hurried");

	// The limit itself: 30 seconds, more for a large request (15 seconds
	// plus the upload at 4 KB a second), 90 at most.
	const limitFor = test.modelFirstReplyTimeoutMsForTest;
	assert.deepEqual(
		[0, 2_000, 60_000, 100_000, 150_000, 200_000, 300_000, 5_000_000, Number.POSITIVE_INFINITY, Number.NaN, -5].map((bytes) => limitFor(bytes)),
		[30_000, 30_000, 30_000, 40_000, 52_500, 65_000, 90_000, 90_000, 90_000, 30_000, 30_000],
	);
	// Onhand Free, where the timings behind it were measured, and nowhere else.
	assert.equal(test.firstReplyLimitForTest({ provider: "onhand-free" }), limitFor);
	for (const provider of ["openai", "anthropic", "google", "openrouter", "openai-codex", "", undefined]) {
		assert.equal(test.firstReplyLimitForTest({ provider }), null, `${provider} keeps the stalled-reply limit`);
	}
	assert.equal(test.firstReplyLimitForTest(null), null);

	// What the reader is told when both tries heard nothing.
	const noReply = new Error("The model did not reply: nothing came back for 30s, so the request timed out.");
	assert.equal(test.isTransientProviderErrorForTest(noReply), true, "a call that heard nothing is asked once more");
	const readerSees = (settings) => test.buildFinalAssistantReplyForTest("", noReply, { settings });
	assert.equal(readerSees({ authMode: "api-key", aiProvider: "onhand-free" }), "Error: Onhand's service did not reply. Check your internet connection, then ask again.");
	assert.equal(readerSees({ authMode: "oauth", aiProvider: "openai-codex" }), "Error: ChatGPT did not reply. Check your internet connection, then ask again.");
	assert.equal(readerSees({}), "Error: The model service did not reply. Check your internet connection, then ask again.");
	assert.equal(
		test.buildFinalAssistantReplyForTest("", new Error("The model stopped responding: no data for 90s, so the request timed out."), { settings: { authMode: "api-key", aiProvider: "onhand-free" } }),
		"Error: The model stopped responding: no data for 90s, so the request timed out.",
		"a reply that stalled keeps its message",
	);

	// The reader's stop is not a failed call.
	const stopper = new AbortController();
	const stopping = call((options) => (async function* () {
		await options.onResponse?.(answer, model);
		await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
		yield { type: "error", reason: "aborted", error: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted." } };
	})(), { signal: stopper.signal }, 2000);
	await wait(20);
	stopper.abort();
	const stopped = await stopping;
	assert.deepEqual([stopped.told.length, stopped.told[0].outcome, stopped.told[0].silent], [1, "stopped", false]);

	// A caller that does not ask is not told, and the option stays out of
	// what the provider is given.
	let providerSaw = null;
	await collect(test.withModelStreamIdleTimeoutForTest(model, {}, (options) => {
		providerSaw = options;
		return (async function* () { yield done; })();
	}, 500));
	assert.equal(typeof providerSaw.onResponse, "function");
	// A hook that throws never breaks the call.
	const hookThrows = test.withModelStreamIdleTimeoutForTest(model, { onhandModelCall: () => { throw new Error("hook"); } }, () => (async function* () { yield done; })(), 500);
	assert.equal((await collect(hookThrows)).at(-1).type, "done");

	// The turn's totals.
	const empty = test.summarizeModelCallsForTest({});
	assert.deepEqual(empty, { model_call_count: 0, model_duration_ms: 0, model_retry_wait_ms: 0, model_retry_reasons: "" }, "a turn with no model call reports zeros");
	assert.deepEqual(test.summarizeModelCallsForTest(null), empty);

	// The answer of 2026-12-16 as it would now be recorded, if the silent
	// stretch was a call that got no reply: five answered calls, one that
	// waited 90 seconds for nothing, the pause, then two more.
	const request = {};
	const ok = (durationMs) => ({ durationMs, outcome: "ok", silent: false, replied: true });
	for (const ms of [2900, 2800, 3600, 4100, 3300]) test.recordModelCallForTest(request, ok(ms));
	test.recordModelCallForTest(request, { durationMs: 90000, outcome: "error", silent: true, replied: false });
	test.noteModelRetryForTest(request, new Error("The model stopped responding: no data for 90s, so the request timed out."), 1500);
	for (const ms of [17500, 2600]) test.recordModelCallForTest(request, ok(ms));
	assert.deepEqual(test.summarizeModelCallsForTest(request), {
		model_call_count: 8,
		model_duration_ms: 126800,
		model_retry_wait_ms: 91500,
		model_retry_reasons: "no_reply*1",
	});

	// Each kind of retry, by its fixed word.
	const kindOf = (error, last) => {
		const turn = {};
		if (last) test.recordModelCallForTest(turn, last);
		test.noteModelRetryForTest(turn, error, 0);
		return test.summarizeModelCallsForTest(turn).model_retry_reasons;
	};
	const failedCall = (extra = {}) => ({ durationMs: 400, outcome: "error", silent: false, replied: false, ...extra });
	assert.equal(kindOf(new Error("Connection error."), failedCall()), "connection*1");
	assert.equal(kindOf(new Error("TypeError: Failed to fetch"), failedCall()), "connection*1");
	assert.equal(kindOf(new Error("The model stopped responding: no data for 90s, so the request timed out."), failedCall({ silent: true })), "no_reply*1");
	assert.equal(kindOf(new Error("The model did not reply: nothing came back for 30s, so the request timed out."), failedCall({ silent: true })), "no_reply*1");
	assert.equal(kindOf(new Error("The model did not reply: nothing came back for 30s, so the request timed out."), null), "timeout*1", "with no call recorded it is still a timeout");
	assert.equal(kindOf(new Error("The model stopped responding: no data for 90s, so the request timed out."), failedCall({ silent: true, replied: true })), "timeout*1");
	assert.equal(kindOf(new Error("Request timed out."), failedCall({ replied: true })), "timeout*1", "a provider's own timeout");
	assert.equal(kindOf(new Error("529 Overloaded"), failedCall({ replied: true })), "busy*1");
	assert.equal(kindOf(new Error("429 Too Many Requests. Please try again in 6s."), failedCall({ replied: true })), "busy*1");
	assert.equal(kindOf(new Error("The response was filtered: finish_reason content_filter"), failedCall({ replied: true })), "filter*1");
	assert.equal(kindOf(new Error("502 Bad Gateway"), null), "busy*1", "a retry with no call recorded still counts");

	// A dropped connection tried twice: each failed call and each pause adds
	// to the wait, and the kinds keep a fixed order.
	const dropped = {};
	test.recordModelCallForTest(dropped, ok(3000));
	test.recordModelCallForTest(dropped, failedCall({ durationMs: 300 }));
	test.noteModelRetryForTest(dropped, new Error("Connection error."), 2500);
	test.recordModelCallForTest(dropped, failedCall({ durationMs: 12000 }));
	test.noteModelRetryForTest(dropped, new Error("Connection error."), 8000);
	test.recordModelCallForTest(dropped, failedCall({ durationMs: 200, replied: true }));
	test.noteModelRetryForTest(dropped, new Error("503 Service Unavailable"), 1500);
	test.recordModelCallForTest(dropped, ok(4000));
	assert.deepEqual(test.summarizeModelCallsForTest(dropped), {
		model_call_count: 5,
		model_duration_ms: 19500,
		model_retry_wait_ms: 300 + 2500 + 12000 + 8000 + 200 + 1500,
		model_retry_reasons: "connection*2,busy*1",
	});

	// One failed call is one retry's wait: a second retry noted with no call
	// in between adds only its pause.
	const twice = {};
	test.recordModelCallForTest(twice, failedCall({ durationMs: 5000 }));
	test.noteModelRetryForTest(twice, new Error("Connection error."), 100);
	test.noteModelRetryForTest(twice, new Error("Connection error."), 100);
	assert.equal(test.summarizeModelCallsForTest(twice).model_retry_wait_ms, 5200);
	// An answered call before a retry is not that retry's wait (the failure
	// was reported another way, such as a cut-off answer).
	const after = {};
	test.recordModelCallForTest(after, ok(7000));
	test.noteModelRetryForTest(after, new Error("content_filter"), 0);
	assert.deepEqual([test.summarizeModelCallsForTest(after).model_retry_wait_ms, test.summarizeModelCallsForTest(after).model_retry_reasons], [0, "filter*1"]);

	// Nothing but fixed words and numbers leaves the browser: an error's text
	// never reaches the summary.
	const leaky = {};
	test.recordModelCallForTest(leaky, failedCall());
	test.noteModelRetryForTest(leaky, new Error("500 the page said: private sentence about account 812"), 0);
	const summary = test.summarizeModelCallsForTest(leaky);
	assert.equal(summary.model_retry_reasons, "busy*1");
	assert.doesNotMatch(JSON.stringify(summary), /private|812|page said/);
	for (const value of Object.values(summary)) assert.ok(typeof value === "number" ? Number.isInteger(value) && value >= 0 : /^(?:[a-z_]{1,16}\*\d{1,3}(?:,|$))*$/.test(value), `${value} is a whole number or fixed words`);

	// Odd input is ignored.
	test.recordModelCallForTest(null, ok(5));
	test.noteModelRetryForTest(null, new Error("x"), 5);
	const odd = {};
	test.recordModelCallForTest(odd, { durationMs: -50, outcome: "ok", silent: false, replied: true });
	test.recordModelCallForTest(odd, { durationMs: "abc", outcome: "ok", silent: false, replied: true });
	assert.deepEqual([test.summarizeModelCallsForTest(odd).model_call_count, test.summarizeModelCallsForTest(odd).model_duration_ms], [2, 0]);

	console.log("Model call timing regressions: PASS");
}
