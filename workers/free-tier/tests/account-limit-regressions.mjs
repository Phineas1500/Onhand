// The higher daily limit for a browser signed in to an Onhand account, and
// the calls it can add to a day it has nearly used up (src/index.mjs:
// signedInAccount, handleUsage, handleUsageMore; the ledger's account count).
// The relay is a stand-in here: workers/connector has the real check and its
// own tests (scripts/run-connector-account-regressions.mjs).
import assert from "node:assert/strict";

export async function runAccountLimitRegressions({ fixture, providerResponse, completionPayload, worker, day, token, freeTierTest }) {
	const { ACCOUNT_HEADER, forgetAccountChecks, QUOTA_BYPASS_HEADER } = freeTierTest;
	const originalFetch = globalThis.fetch;
	const SECOND_DEVICE = "oft_account_limit_second_device";
	const browser = (letter) => letter.repeat(32);
	const proof = (letter) => letter.repeat(64);
	const sent = (letter) => ({ [ACCOUNT_HEADER]: `${browser(letter)}.${proof(letter)}` });
	const ACCOUNT_X = "1".repeat(32);
	const ACCOUNT_Y = "2".repeat(32);

	// A stand-in for the relay: browsers a, b and c are signed in (a and b to
	// one account), nothing else is.
	function relay() {
		const asked = [];
		const known = new Map([[browser("a"), ACCOUNT_X], [browser("b"), ACCOUNT_X], [browser("c"), ACCOUNT_Y]]);
		return {
			asked,
			async account(browserId, signature) {
				asked.push(browserId);
				return known.has(browserId) && signature === proof(browserId[0]) ? { account: known.get(browserId) } : null;
			},
		};
	}
	function setUp(extra = {}) {
		forgetAccountChecks();
		const f = fixture();
		f.data.set(`token:${SECOND_DEVICE}`, "{}");
		f.relay = relay();
		// Adding calls is off unless a case turns it on, so the limits above are the whole of it.
		Object.assign(f.env, { DAILY_REQUEST_CAP: "3", ACCOUNT_DAILY_REQUEST_CAP: "5", ACCOUNT_EXTRA_REQUESTS: "0", ONHAND_ACCOUNTS: f.relay, ...extra });
		return f;
	}
	let turn = 0;
	async function ask(f, { device = token, headers = {} } = {}) {
		const response = await worker.fetch(new Request("https://worker.test/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: `Bearer ${device}`, "Content-Type": "application/json", "X-Onhand-Turn-Id": `account-limit-${++turn}`, ...headers },
			body: JSON.stringify({ model: "gpt-6-luna", stream: true, messages: [{ role: "user", content: "fixture" }] }),
		}), f.env, f.ctx);
		const text = await response.text();
		await f.flush();
		return { status: response.status, code: response.status === 200 ? "" : JSON.parse(text)?.error?.code, message: response.status === 200 ? "" : JSON.parse(text)?.error?.message };
	}
	async function usage(f, { device = token, headers = {} } = {}) {
		const response = await worker.fetch(new Request("https://worker.test/v1/usage", { method: "POST", headers: { Authorization: `Bearer ${device}`, ...headers } }), f.env, f.ctx);
		return { status: response.status, body: await response.json() };
	}
	async function addMore(f, { device = token, headers = {}, method = "POST" } = {}) {
		const response = await worker.fetch(new Request("https://worker.test/v1/usage/more", { method, headers: { Authorization: `Bearer ${device}`, ...headers } }), f.env, f.ctx);
		await f.flush();
		const body = await response.json();
		return { status: response.status, code: body?.error?.code || "", body };
	}
	const statuses = async (f, count, options) => {
		const seen = [];
		for (let index = 0; index < count; index += 1) seen.push((await ask(f, options)).status);
		return seen;
	};

	try {
		globalThis.fetch = async (url) => (String(url).includes("/generation") ? Response.json({ data: { total_cost: 0.0004 } }) : providerResponse(completionPayload(0.0004)));

		// Signed out: the limit and its message are what they were.
		{
			const f = setUp();
			assert.deepEqual(await statuses(f, 3), [200, 200, 200]);
			const refused = await ask(f);
			assert.deepEqual([refused.status, refused.code], [429, "daily_request_cap"]);
			assert.equal(refused.message, "You've reached today's Onhand Free limit. It resets tomorrow, or switch to your own API key in options.");
			assert.deepEqual(f.relay.asked, [], "the relay is asked nothing about a request that names no account");
			assert.deepEqual((await usage(f)).body, { used: 3, limit: 3, signedIn: false, signedInLimit: 5, more: 0 });

			// Signing in at the limit lifts it for the same device, up to the higher one.
			assert.deepEqual(await statuses(f, 3, { headers: sent("a") }), [200, 200, 429]);
			assert.deepEqual((await usage(f, { headers: sent("a") })).body, { used: 5, limit: 5, signedIn: true, signedInLimit: 5, more: 0 });
			// Signed out again, the device is over the lower limit.
			assert.equal((await ask(f)).status, 429);
			assert.deepEqual((await usage(f)).body, { used: 5, limit: 3, signedIn: false, signedInLimit: 5, more: 0 });

			// The account's count is its own: its two requests so far, on a second
			// device, leave three, whatever that device has left of its own five.
			assert.deepEqual((await usage(f, { device: SECOND_DEVICE, headers: sent("b") })).body, { used: 2, limit: 5, signedIn: true, signedInLimit: 5, more: 0 });
			assert.deepEqual(await statuses(f, 4, { device: SECOND_DEVICE, headers: sent("b") }), [200, 200, 200, 429]);
			assert.deepEqual((await usage(f, { device: SECOND_DEVICE, headers: sent("b") })).body, { used: 5, limit: 5, signedIn: true, signedInLimit: 5, more: 0 });
			// Another account on that device is held to the device's count: 3 used, 2 left.
			assert.deepEqual(await statuses(f, 3, { device: SECOND_DEVICE, headers: sent("c") }), [200, 200, 429]);

			// Asking how much is used never uses any.
			assert.deepEqual((await usage(f, { device: SECOND_DEVICE, headers: sent("c") })).body, { used: 5, limit: 5, signedIn: true, signedInLimit: 5, more: 0 });
			assert.deepEqual((await usage(f, { device: SECOND_DEVICE })).body, { used: 5, limit: 3, signedIn: false, signedInLimit: 5, more: 0 });

			// What is recorded: that a request came from a signed-in browser, and
			// never which account, which browser or its signature.
			const chats = f.events.filter((point) => String(point.indexes[0]).startsWith("chat_"));
			assert.ok(chats.some((point) => point.blobs[10] === "account" && point.indexes[0] === "chat_quota_denied"));
			assert.ok(chats.some((point) => point.blobs[10] === "account" && point.doubles[5] === 5), "a signed-in request is recorded against the higher limit");
			assert.ok(chats.some((point) => point.blobs[10] === "" && point.doubles[5] === 3));
			const written = JSON.stringify(f.events);
			for (const secret of [ACCOUNT_X, ACCOUNT_Y, browser("a"), browser("b"), proof("a"), proof("c")]) assert.equal(written.includes(secret), false, "an event holds something it must not");
			// Nor is any of it kept in the worker's key-value store.
			const stored = JSON.stringify([...f.data]);
			for (const secret of [ACCOUNT_X, browser("a"), proof("a")]) assert.equal(stored.includes(secret), false);
		}

		// The relay is asked once for a browser, not once a request.
		{
			const f = setUp();
			assert.deepEqual(await statuses(f, 4, { headers: sent("a") }), [200, 200, 200, 200]);
			await usage(f, { headers: sent("a") });
			assert.deepEqual(f.relay.asked, [browser("a")]);
		}

		// Anything short of a clear yes is a signed-out request: a header that is
		// not the two parts, a browser the relay does not know, a wrong
		// signature, a relay that fails or does not answer, and no relay at all.
		{
			const f = setUp();
			assert.deepEqual(await statuses(f, 3), [200, 200, 200]);
			const wrong = [
				{ [ACCOUNT_HEADER]: browser("a") },
				{ [ACCOUNT_HEADER]: `${browser("a")}.${proof("a")}.extra` },
				{ [ACCOUNT_HEADER]: `${browser("A")}.${proof("a")}` },
				{ [ACCOUNT_HEADER]: `${browser("d")}.${proof("d")}` },
				{ [ACCOUNT_HEADER]: `${browser("a")}.${proof("b")}` },
			];
			for (const headers of wrong) {
				assert.deepEqual([(await ask(f, { headers })).code, (await usage(f, { headers })).body.signedIn], ["daily_request_cap", false]);
			}
			assert.deepEqual(f.relay.asked, [browser("d"), browser("a")], "only well-formed ones are asked about, once each");

			forgetAccountChecks();
			// A relay that fails or hangs: the request goes on as signed out, and
			// a line is logged that names neither the browser nor its signature.
			const logged = [];
			const originalError = console.error;
			console.error = (...args) => { logged.push(args.map(String).join(" ")); };
			try {
				f.env.ONHAND_ACCOUNTS = { async account() { throw new Error(`relay down for ${browser("a")}`); } };
				assert.equal((await ask(f, { headers: sent("a") })).code, "daily_request_cap");
				f.env.ONHAND_ACCOUNTS = { account: () => new Promise(() => {}) };
				const started = Date.now();
				assert.equal((await ask(f, { headers: sent("a") })).code, "daily_request_cap");
				assert.ok(Date.now() - started < 4000, "a relay that never answers holds a request up for a moment only");
			} finally {
				console.error = originalError;
			}
			assert.deepEqual(logged.filter((line) => line.startsWith("free_tier_account_check_failed")), ["free_tier_account_check_failed error", "free_tier_account_check_failed timeout"]);
			assert.equal(logged.some((line) => line.includes(browser("a")) || line.includes(proof("a"))), false);
			// A failure is not remembered: the next request asks again.
			f.env.ONHAND_ACCOUNTS = f.relay;
			assert.equal((await ask(f, { headers: sent("a") })).status, 200);
			// A relay that answers with something else is not believed.
			forgetAccountChecks();
			for (const answer of [{ account: "someone@example.com" }, { account: 7 }, "yes", { account: "AB".repeat(16) }, { account: "ab".repeat(15) }, null]) {
				f.env.ONHAND_ACCOUNTS = { account: async () => answer };
				assert.equal((await usage(f, { headers: sent("a") })).body.signedIn, false);
				forgetAccountChecks();
			}
			delete f.env.ONHAND_ACCOUNTS;
			assert.equal((await usage(f, { headers: sent("a") })).body.signedIn, false);
		}

		// An account limit set below the ordinary one never lowers it, and an
		// equal one offers nothing.
		{
			const f = setUp({ ACCOUNT_DAILY_REQUEST_CAP: "2" });
			assert.deepEqual(await statuses(f, 4, { headers: sent("a") }), [200, 200, 200, 429]);
			assert.deepEqual((await usage(f)).body, { used: 3, limit: 3, signedIn: false, signedInLimit: 3, more: 0 });
		}
		// With neither set, 300 and 1,000.
		{
			const f = setUp({ DAILY_REQUEST_CAP: undefined, ACCOUNT_DAILY_REQUEST_CAP: undefined });
			assert.deepEqual((await usage(f)).body, { used: 0, limit: 300, signedIn: false, signedInLimit: 1000, more: 0 });
			assert.deepEqual((await usage(f, { headers: sent("a") })).body, { used: 0, limit: 1000, signedIn: true, signedInLimit: 1000, more: 0 });
		}

		// Usage is told only to a registered device, and a device the limits do
		// not apply to is told so.
		{
			const f = setUp();
			const post = (headers) => worker.fetch(new Request("https://worker.test/v1/usage", { method: "POST", headers }), f.env, f.ctx);
			assert.equal((await post({})).status, 401);
			assert.equal((await post({ Authorization: "Bearer oft_never_registered" })).status, 401);
			assert.equal((await post({ Authorization: "Bearer not-a-token" })).status, 401);
			assert.equal((await worker.fetch(new Request("https://worker.test/v1/usage", { headers: { Authorization: `Bearer ${token}` } }), f.env, f.ctx)).status, 404, "a GET is not answered");
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
			const deviceHash = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
			Object.assign(f.env, { ONHAND_FREE_QUOTA_BYPASS_SECRET: "bypass-secret-for-usage-test", ONHAND_FREE_QUOTA_BYPASS_DEVICE_HASHES: deviceHash, ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT: String(Date.now() + 60_000) });
			assert.deepEqual((await usage(f, { headers: { [QUOTA_BYPASS_HEADER]: "bypass-secret-for-usage-test" } })).body, { used: 0, limit: null, signedIn: false, signedInLimit: null, more: 0 });
			assert.equal(f.ledgers.size, 0, "asking opened no ledger for a device outside the limits");

			// A browser page may send the header.
			const preflight = await worker.fetch(new Request("https://worker.test/v1/usage", { method: "OPTIONS" }), f.env, f.ctx);
			assert.match(preflight.headers.get("Access-Control-Allow-Headers"), new RegExp(`\\b${ACCOUNT_HEADER}\\b`));
		}

		// More calls for a signed-in browser that has used half of its day: 4
		// more here, once a day, from half of the limit of 5.
		{
			const f = setUp({ ACCOUNT_EXTRA_REQUESTS: "4" });
			const a = { headers: sent("a") };
			assert.deepEqual(await statuses(f, 2, a), [200, 200]);
			// Under half used: nothing is offered, and nothing given to a browser that asks anyway.
			assert.deepEqual((await usage(f, a)).body, { used: 2, limit: 5, signedIn: true, signedInLimit: 5, more: 0 });
			const early = await addMore(f, a);
			assert.deepEqual([early.status, early.code, early.body.limit, early.body.more], [409, "not_near", 5, 0]);
			assert.equal(early.body.error.message, "More calls can be added once more of today's have been used.");
			// Half used: offered, to the signed-in browser only.
			assert.equal((await ask(f, a)).status, 200);
			assert.deepEqual((await usage(f, a)).body, { used: 3, limit: 5, signedIn: true, signedInLimit: 5, more: 4 });
			assert.deepEqual((await usage(f)).body, { used: 3, limit: 3, signedIn: false, signedInLimit: 5, more: 0 });
			assert.deepEqual([(await addMore(f)).status, (await addMore(f)).code], [403, "account_required"]);
			assert.equal((await addMore(f, { headers: { [ACCOUNT_HEADER]: `${browser("d")}.${proof("d")}` } })).code, "account_required", "a browser the relay does not know is signed out");
			// Taken: the limit is 4 higher, for the device and for its account.
			assert.deepEqual(await addMore(f, a), { status: 200, code: "", body: { used: 3, limit: 9, signedIn: true, signedInLimit: 5, more: 0, added: 4 } });
			assert.deepEqual(await statuses(f, 7, a), [200, 200, 200, 200, 200, 200, 429]);
			assert.deepEqual((await usage(f, a)).body, { used: 9, limit: 9, signedIn: true, signedInLimit: 5, more: 0 });
			// Once a day, however it is asked for.
			const again = await addMore(f, a);
			assert.deepEqual([again.status, again.code, again.body.limit, again.body.more], [409, "none_left", 9, 0]);
			assert.equal((await ask(f, a)).code, "daily_request_cap");
			// The account's browsers share the added calls as they share the limit:
			// a second device finds all nine used and no more to add.
			const second = { device: SECOND_DEVICE, headers: sent("b") };
			assert.deepEqual((await usage(f, second)).body, { used: 9, limit: 9, signedIn: true, signedInLimit: 5, more: 0 });
			assert.equal((await ask(f, second)).code, "daily_request_cap");
			assert.equal((await addMore(f, second)).code, "none_left");
			// Signed out, the device is back at the ordinary limit.
			assert.deepEqual((await usage(f)).body, { used: 9, limit: 3, signedIn: false, signedInLimit: 5, more: 0 });
			// Another account on the first device adds its own calls and still gains
			// nothing there: the device has used as many as any account can reach.
			const other = { headers: sent("c") };
			assert.equal((await addMore(f, other)).status, 200);
			assert.deepEqual((await usage(f, other)).body, { used: 9, limit: 9, signedIn: true, signedInLimit: 5, more: 0 });
			assert.equal((await ask(f, other)).code, "daily_request_cap");

			// What is recorded: that calls were added, from which device, and
			// never which account, which browser or its signature.
			const added = f.events.filter((point) => point.indexes[0] === "usage_more_added");
			assert.equal(added.length, 2);
			assert.equal(added[0].blobs[10], "account");
			const written = JSON.stringify(f.events);
			for (const secret of [ACCOUNT_X, ACCOUNT_Y, browser("a"), browser("c"), proof("a")]) assert.equal(written.includes(secret), false, "an event holds something it must not");
			const stored = JSON.stringify([...f.data]);
			for (const secret of [ACCOUNT_X, browser("a"), proof("a")]) assert.equal(stored.includes(secret), false);
		}
		// Twice a day when set so: the second is offered at half of the raised limit.
		{
			const f = setUp({ ACCOUNT_EXTRA_REQUESTS: "4", ACCOUNT_EXTRA_PER_DAY: "2" });
			const a = { headers: sent("a") };
			assert.deepEqual(await statuses(f, 4, a), [200, 200, 200, 200]);
			assert.equal((await addMore(f, a)).body.limit, 9);
			assert.equal((await addMore(f, a)).code, "not_near", "the second waits until half of the raised limit is used");
			assert.deepEqual(await statuses(f, 4, a), [200, 200, 200, 200]);
			assert.deepEqual((await usage(f, a)).body, { used: 8, limit: 9, signedIn: true, signedInLimit: 5, more: 4 });
			assert.deepEqual((await addMore(f, a)).body, { used: 8, limit: 13, signedIn: true, signedInLimit: 5, more: 0, added: 4 });
			assert.equal((await addMore(f, a)).code, "none_left");
			assert.deepEqual(await statuses(f, 6, a), [200, 200, 200, 200, 200, 429]);
		}
		// Off (either setting at 0): nothing offered, nothing given, limits as before.
		for (const off of [{ ACCOUNT_EXTRA_REQUESTS: "0" }, { ACCOUNT_EXTRA_REQUESTS: "4", ACCOUNT_EXTRA_PER_DAY: "0" }]) {
			const f = setUp(off);
			const a = { headers: sent("a") };
			assert.deepEqual(await statuses(f, 6, a), [200, 200, 200, 200, 200, 429]);
			assert.deepEqual((await usage(f, a)).body, { used: 5, limit: 5, signedIn: true, signedInLimit: 5, more: 0 });
			assert.deepEqual([(await addMore(f, a)).status, (await addMore(f, a)).code], [409, "none_left"]);
			assert.equal((await ask(f, a)).code, "daily_request_cap");
		}
		// With nothing set: 1,000 more, once a day, from 500 used.
		{
			const f = setUp({ DAILY_REQUEST_CAP: undefined, ACCOUNT_DAILY_REQUEST_CAP: undefined, ACCOUNT_EXTRA_REQUESTS: undefined });
			const a = { headers: sent("a") };
			const early = await addMore(f, a);
			assert.deepEqual([early.code, early.body.limit, early.body.more], ["not_near", 1000, 0]);
			const ledger = [...f.ledgers.values()][0];
			const used = async (count) => ledger.storage.put(await ledger.counterStorageKey(`account:${ACCOUNT_X}:${day}`), count);
			await used(499);
			assert.deepEqual((await usage(f, a)).body, { used: 499, limit: 1000, signedIn: true, signedInLimit: 1000, more: 0 });
			await used(500);
			assert.deepEqual((await usage(f, a)).body, { used: 500, limit: 1000, signedIn: true, signedInLimit: 1000, more: 1000 });
			assert.deepEqual((await addMore(f, a)).body, { used: 500, limit: 2000, signedIn: true, signedInLimit: 1000, more: 0, added: 1000 });
		}
		// How much of the day must be used first is a setting; one that is not a
		// share of the day (0, more than 1, not a number) is read as a half.
		{
			const f = setUp({ ACCOUNT_EXTRA_REQUESTS: "4", ACCOUNT_EXTRA_NEAR_SHARE: "0.8" });
			const a = { headers: sent("a") };
			assert.deepEqual(await statuses(f, 3, a), [200, 200, 200]);
			assert.equal((await usage(f, a)).body.more, 0, "three of five is under four fifths");
			assert.equal((await addMore(f, a)).code, "not_near");
			assert.equal((await ask(f, a)).status, 200);
			assert.equal((await usage(f, a)).body.more, 4);
			for (const share of ["0", "1.5", "-1", "most", ""]) {
				f.env.ACCOUNT_EXTRA_NEAR_SHARE = share;
				assert.equal((await usage(f, a)).body.more, 4, `"${share}" is read as a half`);
			}
			f.env.ACCOUNT_EXTRA_NEAR_SHARE = "1";
			assert.equal((await usage(f, a)).body.more, 0, "at 1, only a day that is used up");
			assert.equal((await ask(f, a)).status, 200);
			assert.equal((await usage(f, a)).body.more, 4);
		}
		// Asked for only by a registered device, by POST; a device the limits do
		// not apply to is told so and opens no ledger.
		{
			const f = setUp({ ACCOUNT_EXTRA_REQUESTS: "4" });
			assert.equal((await addMore(f, { device: "oft_never_registered", headers: sent("a") })).status, 401);
			assert.equal((await addMore(f, { device: "not-a-token", headers: sent("a") })).status, 401);
			assert.equal((await addMore(f, { method: "GET", headers: sent("a") })).status, 404);
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
			const deviceHash = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
			Object.assign(f.env, { ONHAND_FREE_QUOTA_BYPASS_SECRET: "bypass-secret-for-usage-test", ONHAND_FREE_QUOTA_BYPASS_DEVICE_HASHES: deviceHash, ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT: String(Date.now() + 60_000) });
			assert.deepEqual((await addMore(f, { headers: { ...sent("a"), [QUOTA_BYPASS_HEADER]: "bypass-secret-for-usage-test" } })).body, { used: 0, limit: null, signedIn: false, signedInLimit: null, more: 0, added: 0 });
			assert.equal(f.ledgers.size, 0);
		}

		console.log("Free-tier worker regressions: PASS (account limit: both counts, relay answers, usage, added calls)");
	} finally {
		globalThis.fetch = originalFetch;
		forgetAccountChecks();
	}
}
