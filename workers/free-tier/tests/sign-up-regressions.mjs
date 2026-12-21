// What bounds a program that signs up devices: sign-ups counted for a
// network and not for one address, a few a day from callers that are not a
// browser, and a part of the day's budget that new devices cannot use
// (src/index.mjs: clientNetwork, handleRegister, deviceIsNew; the ledger's
// newDevice). The addresses here are the ones reserved for examples.
import assert from "node:assert/strict";
import { DailyCostLedger } from "../src/daily-cost-ledger.mjs";

const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const DAY_MS = 86_400_000;

export async function runSignUpRegressions({ fixture, providerResponse, completionPayload, worker, day, token, freeTierTest }) {
	const { ACCOUNT_HEADER, clientNetwork, forgetAccountChecks } = freeTierTest;
	const originalFetch = globalThis.fetch;

	// --- The network an address belongs to ------------------------------------
	const network = (ip) => clientNetwork(new Request("https://worker.test/", { headers: ip === null ? {} : { "CF-Connecting-IP": ip } }));
	for (const [ip, expected] of [
		["203.0.113.7", "203.0.113.0/24"],
		["203.0.113.250", "203.0.113.0/24"],
		["::ffff:203.0.113.7", "203.0.113.0/24"],
		["2001:db8:aa:bb:1:2:3:4", "2001:db8:aa:bb::/64"],
		["2001:db8:aa:bb::9", "2001:db8:aa:bb::/64"],
		["2001:0DB8:00aa:00bb:ffff:ffff:ffff:ffff", "2001:db8:aa:bb::/64"],
		["2001:db8::1", "2001:db8:0:0::/64"],
		["2001:db8:aa:bc::9", "2001:db8:aa:bc::/64"],
		["::1", "0:0:0:0::/64"],
		// Not read as an address: used as it is, so it still has a count.
		["2001:db8:::1", "2001:db8:::1"],
		["2001:db8:aa:bb:1:2:3", "2001:db8:aa:bb:1:2:3"],
		["not-an-address", "not-an-address"],
		[null, "unknown"],
	]) assert.equal(network(ip), expected, `network of ${ip}`);

	const signUp = async (f, { ip = "203.0.113.7", agent = BROWSER } = {}) => {
		const response = await worker.fetch(new Request("https://worker.test/v1/register", {
			method: "POST", headers: { "CF-Connecting-IP": ip, ...(agent ? { "User-Agent": agent } : {}) },
		}), f.env, f.ctx);
		const body = await response.json();
		await f.flush();
		return { status: response.status, token: body.token || "", code: body?.error?.code || "" };
	};
	const refusals = (f, code) => f.events.filter((point) => point.indexes[0] === "register_rate_limited" && point.blobs[14] === code);

	// --- Sign-ups are counted for the network ---------------------------------
	{
		const f = fixture();
		Object.assign(f.env, { REGISTRATIONS_PER_IP_PER_DAY: "3" });
		// Four addresses of one IPv6 network: the fourth is one too many.
		const sameV6 = [];
		for (const host of ["a", "b", "c", "d"]) sameV6.push((await signUp(f, { ip: `2001:db8:1:2::${host}` })).status);
		assert.deepEqual(sameV6, [200, 200, 200, 429], "another address of the same IPv6 network does not start a new count");
		assert.equal((await signUp(f, { ip: "2001:db8:1:2:ffff:1:2:3" })).status, 429);
		assert.equal((await signUp(f, { ip: "2001:db8:1:3::a" })).status, 200, "the network next to it has its own count");
		// The same for IPv4.
		const sameV4 = [];
		for (const host of [1, 2, 3, 4]) sameV4.push((await signUp(f, { ip: `198.51.100.${host}` })).status);
		assert.deepEqual(sameV4, [200, 200, 200, 429]);
		assert.equal((await signUp(f, { ip: "198.51.101.1" })).status, 200);
		assert.equal(refusals(f, "network_cap").length, 3);
		assert.equal(refusals(f, "other_clients_cap").length, 0, "a browser is never counted as another kind of caller");
		// Neither the address nor its network is kept or recorded as written.
		const written = JSON.stringify([[...f.ledgers.keys()], [...f.data.keys()], f.events]);
		for (const part of ["2001:db8", "198.51.100", "198.51.101"]) assert.equal(written.includes(part), false, `${part} is not written anywhere`);
		// A token is kept with the date of its sign-up, which is what makes a device new.
		const made = await signUp(f, { ip: "192.0.2.1" });
		assert.match(made.token, /^oft_[0-9a-f]{32}$/);
		assert.ok(Math.abs(Date.parse(JSON.parse(f.data.get(`token:${made.token}`)).createdAt) - Date.now()) < 60_000);
	}

	// --- Callers that are not a browser ---------------------------------------
	{
		const f = fixture();
		Object.assign(f.env, { REGISTRATIONS_PER_IP_PER_DAY: "25", REGISTRATIONS_OTHER_CLIENTS_PER_DAY: "2" });
		// Ten networks, one program: two sign-ups in all.
		const seen = [];
		for (let index = 0; index < 10; index += 1) seen.push(await signUp(f, { ip: `198.51.${index}.9`, agent: "python-requests/2.32.3" }));
		assert.deepEqual(seen.map((result) => result.status), [200, 200, 429, 429, 429, 429, 429, 429, 429, 429], "sign-ups from outside a browser are counted together, from everywhere");
		assert.deepEqual(seen.slice(2).map((result) => [result.token, result.code]), Array(8).fill(["", "other_clients_cap"]));
		assert.equal((await signUp(f, { ip: "198.51.200.9", agent: "" })).status, 429, "a caller with no user agent is one of them");
		assert.equal((await signUp(f, { ip: "198.51.201.9", agent: "curl/8.7.1" })).status, 429);
		assert.equal(refusals(f, "other_clients_cap").length, 10);
		assert.ok(refusals(f, "other_clients_cap").every((point) => point.doubles[4] === 2 && point.doubles[5] === 2), "the refusal says the count and the limit");
		// Browsers are not held to it: every kind the extension runs in signs up.
		for (const agent of [
			BROWSER,
			"Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
			"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
		]) assert.equal((await signUp(f, { ip: "198.51.0.9", agent })).status, 200, agent);
		assert.equal(f.events.filter((point) => point.indexes[0] === "register_success").length, 6);

		// Twenty at once: no more get through than the limit.
		const burst = fixture();
		Object.assign(burst.env, { REGISTRATIONS_PER_IP_PER_DAY: "25", REGISTRATIONS_OTHER_CLIENTS_PER_DAY: "2" });
		const together = await Promise.all(Array.from({ length: 20 }, (_, index) => signUp(burst, { ip: `198.51.${index}.9`, agent: "node" })));
		assert.equal(together.filter((result) => result.status === 200).length, 2);

		// 0 lets none through. Unset, a few are.
		const none = fixture();
		Object.assign(none.env, { REGISTRATIONS_OTHER_CLIENTS_PER_DAY: "0" });
		assert.equal((await signUp(none, { agent: "node" })).status, 429);
		assert.equal((await signUp(none, {})).status, 200);
		const unset = fixture();
		Object.assign(unset.env, { REGISTRATIONS_PER_IP_PER_DAY: "25" });
		const byDefault = [];
		for (let index = 0; index < 5; index += 1) byDefault.push((await signUp(unset, { ip: `198.51.${index}.9`, agent: "node" })).status);
		assert.deepEqual(byDefault, [200, 200, 200, 429, 429]);
	}

	// --- The ledger: what new devices may use of the day ----------------------
	{
		const f = fixture();
		const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
		const stored = (key) => ledger.storage.get(key);
		const admit = (id, extra = {}) => ledger.admit({ day, id, deviceHash: `device-${id}`, dailyKey: `daily-${id}`, turnKey: "", dailyCap: 100, turnCap: 100,
			costCap: 10, reserve: 0.25, concurrencyCap: 100, deviceConcurrencyCap: 2, newDevice: true, newDeviceCostCap: 0.5, ...extra });
		// Requests still running hold their part of it.
		assert.equal((await admit("n1")).allowed, true);
		assert.equal((await admit("n2")).allowed, true);
		assert.deepEqual(await admit("n3"), { allowed: false, reason: "new_device_cost_cap", current: 0.5, cap: 0.5 });
		assert.deepEqual(await ledger.spend(day), { total: 0, newDevices: 0.5 });
		// A device that is not new is not held to it, and its hold is not counted in it.
		assert.equal((await admit("old1", { newDevice: false })).allowed, true);
		assert.deepEqual([await stored("reserved"), await stored("newReserved")], [0.75, 0.5]);
		// A request that cost nothing gives its hold back; one that cost something leaves its cost.
		await ledger.settle({ day, id: "n1", noCharge: true });
		assert.deepEqual(await ledger.spend(day), { total: 0, newDevices: 0.25 });
		assert.equal((await admit("n3b")).allowed, true);
		await ledger.settle({ day, id: "n2", cost: 0.1, resolved: true });
		await ledger.settle({ day, id: "n3b", cost: 0.15, resolved: true });
		await ledger.settle({ day, id: "old1", cost: 0.3, resolved: true });
		assert.deepEqual([await stored("reserved"), await stored("newReserved")], [0, 0]);
		const settled = await ledger.spend(day);
		assert.ok(Math.abs(settled.total - 0.55) < 1e-9 && Math.abs(settled.newDevices - 0.25) < 1e-9, JSON.stringify(settled));
		// The same answer settled twice is charged once, to both sums.
		await ledger.settle({ day, id: "n2", cost: 0.1, resolved: true });
		assert.ok(Math.abs((await ledger.spend(day)).newDevices - 0.25) < 1e-9);
		// A request whose cost never became known keeps its hold in both sums.
		assert.equal((await admit("n4")).allowed, true);
		await ledger.settle({ day, id: "n4" });
		assert.deepEqual([await stored("reserved"), await stored("newReserved")], [0.25, 0.25]);
		assert.equal((await admit("n5")).allowed, false, "an unknown cost is still held against new devices");
		// Spend recorded without an admission (the classifier's) is added for a new device only.
		await ledger.record({ day, id: "decisions:a", cost: 0.01, newDevice: true });
		await ledger.record({ day, id: "decisions:b", cost: 0.02 });
		const recorded = await ledger.spend(day);
		assert.ok(Math.abs(recorded.total - 0.58) < 1e-9 && Math.abs(recorded.newDevices - 0.51) < 1e-9, JSON.stringify(recorded));
		// With no limit given, a new device is held to the day's alone.
		assert.equal((await admit("n6", { newDeviceCostCap: undefined })).allowed, true);

		// Twenty at once: the limit holds.
		const burst = fixture();
		const burstLedger = burst.env.FREE_TIER_COST_LEDGER.getByName(day);
		const results = await Promise.all(Array.from({ length: 20 }, (_, index) => burstLedger.admit({ day, id: `b${index}`, deviceHash: `device-b${index}`,
			dailyKey: `daily-b${index}`, turnKey: "", dailyCap: 100, turnCap: 100, costCap: 100, reserve: 0.25, concurrencyCap: 100, deviceConcurrencyCap: 2,
			newDevice: true, newDeviceCostCap: 1 })));
		assert.equal(results.filter((result) => result.allowed).length, 4);
		assert.ok(results.filter((result) => !result.allowed).every((result) => result.reason === "new_device_cost_cap"));
		assert.ok(ledger instanceof DailyCostLedger);
	}

	// --- Through the service --------------------------------------------------
	const NEW_A = "oft_sign_up_new_device_a";
	const NEW_B = "oft_sign_up_new_device_b";
	const OLD = "oft_sign_up_old_device";
	const browser = "a".repeat(32);
	const signedIn = { [ACCOUNT_HEADER]: `${browser}.${"a".repeat(64)}` };
	function setUp(extra = {}) {
		forgetAccountChecks();
		const f = fixture();
		const signedUp = (daysAgo) => JSON.stringify({ createdAt: new Date(Date.now() - daysAgo * DAY_MS).toISOString() });
		f.data.set(`token:${NEW_A}`, signedUp(0));
		f.data.set(`token:${NEW_B}`, signedUp(2));
		f.data.set(`token:${OLD}`, signedUp(30));
		// The day's budget is 5 (the fixture's): new devices may use 1 of it.
		Object.assign(f.env, { NEW_DEVICE_COST_SHARE: "0.2", CONCURRENT_REQUEST_CAP: "20",
			ONHAND_ACCOUNTS: { async account(browserId) { return browserId === browser ? { account: "1".repeat(32) } : null; } }, ...extra });
		return f;
	}
	let turn = 0;
	async function ask(f, { device = token, headers = {} } = {}) {
		const response = await worker.fetch(new Request("https://worker.test/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: `Bearer ${device}`, "Content-Type": "application/json", "X-Onhand-Turn-Id": `sign-up-${++turn}`, ...headers },
			body: JSON.stringify({ model: "gpt-6-luna", stream: true, messages: [{ role: "user", content: "fixture" }] }),
		}), f.env, f.ctx);
		const text = await response.text();
		await f.flush();
		const error = response.status === 200 ? null : JSON.parse(text)?.error;
		return { status: response.status, code: error?.code || "", message: error?.message || "" };
	}
	const statuses = async (f, count, options) => {
		const seen = [];
		for (let index = 0; index < count; index += 1) seen.push((await ask(f, options)).status);
		return seen;
	};
	const chatEvents = (f) => f.events.filter((point) => point.indexes[0].startsWith("chat_"));

	try {
		// Each answer costs 0.25.
		globalThis.fetch = async (url) => (String(url).includes("/generation") ? Response.json({ data: { total_cost: 0.25 } }) : providerResponse(completionPayload(0.25)));

		{
			const f = setUp();
			// Four answers use up what new devices have, whichever of them asks.
			assert.deepEqual(await statuses(f, 3, { device: NEW_A }), [200, 200, 200]);
			assert.deepEqual(await statuses(f, 2, { device: NEW_B }), [200, 429]);
			const refused = await ask(f, { device: NEW_A });
			assert.deepEqual([refused.status, refused.code], [429, "new_device_cost_cap"]);
			assert.match(refused.message, /new installs/);
			assert.match(refused.message, /Sign in to a free Onhand account/, "the message says what gets a new install going again");
			assert.match(refused.message, /your own API key/);
			// The rest of the day is still there for a device that was there before,
			// for one from before sign-up dates were kept, and for a signed-in one.
			assert.deepEqual(await statuses(f, 2, { device: OLD }), [200, 200]);
			assert.equal((await ask(f)).status, 200);
			assert.equal((await ask(f, { device: NEW_A, headers: signedIn })).status, 200, "signing in takes a new device out of the new devices' part");
			assert.equal((await ask(f, { device: NEW_A })).status, 429, "and signed out again it is back in it");
			// What is recorded: the kind of device on each request, and the refusal with its own reason.
			const chats = chatEvents(f);
			const denied = chats.filter((point) => point.indexes[0] === "chat_cost_quota_denied");
			assert.equal(denied.length, 3);
			assert.ok(denied.every((point) => point.blobs[14] === "new_device_cost_cap" && point.blobs[10] === "new" && point.doubles[5] === 1));
			assert.ok(chats.some((point) => point.blobs[10] === "new" && point.indexes[0] === "chat_stream_complete"));
			assert.ok(chats.some((point) => point.blobs[10] === "account" && point.indexes[0] === "chat_stream_complete"));
			assert.ok(chats.some((point) => point.blobs[10] === "" && point.indexes[0] === "chat_stream_complete"));
			// The whole day's limit is still everyone's: 2 spent so far of 5.
			assert.equal(await f.cost(), 2);
			assert.deepEqual(await statuses(f, 13, { device: OLD }), [...Array(12).fill(200), 429]);
			const dayOver = await ask(f, { device: OLD });
			assert.deepEqual([dayOver.status, dayOver.code], [429, "daily_cost_cap"]);
			assert.equal((await ask(f, { device: NEW_A })).code, "daily_cost_cap", "with the day spent, that is what a new device is told too");
		}

		// With no share set, new devices have the whole day, as before.
		{
			const f = setUp({ NEW_DEVICE_COST_SHARE: undefined });
			assert.deepEqual(await statuses(f, 21, { device: NEW_A }), [...Array(20).fill(200), 429]);
			assert.equal((await ask(f, { device: NEW_A })).code, "daily_cost_cap");
			for (const share of ["1", "0", "-1", "7", "nonsense"]) {
				const other = setUp({ NEW_DEVICE_COST_SHARE: share });
				assert.deepEqual(await statuses(other, 5, { device: NEW_A }), [200, 200, 200, 200, 200], `a share of ${share} keeps nothing back`);
			}
		}

		// How long a device is new.
		{
			const f = setUp();
			const at = (daysAgo) => { f.data.set(`token:${NEW_A}`, JSON.stringify({ createdAt: new Date(Date.now() - daysAgo * DAY_MS).toISOString() })); };
			assert.deepEqual(await statuses(f, 5, { device: NEW_B }), [200, 200, 200, 200, 429]);
			at(6.9);
			assert.equal((await ask(f, { device: NEW_A })).status, 429, "new for seven days, unless set otherwise");
			at(7.1);
			assert.equal((await ask(f, { device: NEW_A })).status, 200);
			at(2);
			f.env.NEW_DEVICE_DAYS = "1";
			assert.equal((await ask(f, { device: NEW_A })).status, 200);
			at(0.5);
			assert.equal((await ask(f, { device: NEW_A })).status, 429);
			f.env.NEW_DEVICE_DAYS = "0";
			assert.equal((await ask(f, { device: NEW_A })).status, 200, "0 days: no device is new");
			// A record that cannot be read as a date is an old device's.
			f.env.NEW_DEVICE_DAYS = "7";
			for (const record of ["{}", "not json", JSON.stringify({ createdAt: "soon" }), "null"]) {
				f.data.set(`token:${NEW_A}`, record);
				assert.equal((await ask(f, { device: NEW_A })).status, 200, record);
			}
		}

		// The classifier's calls are a new device's spend too.
		{
			const f = setUp();
			const decide = async (device) => {
				const response = await worker.fetch(new Request("https://worker.test/v1/decisions", {
					method: "POST", headers: { Authorization: `Bearer ${device}`, "Content-Type": "application/json" },
					body: JSON.stringify({ model: "gpt-6-luna", input: "fixture", questions: [{ type: "predicate", name: "teaching", instructions: "Is this a request to be taught?" }] }),
				}), f.env, f.ctx);
				const body = await response.json();
				await f.flush();
				return { status: response.status, code: body?.error?.code || "" };
			};
			let decisionsCalls = 0;
			globalThis.fetch = async (url) => {
				if (!String(url).includes("/decisions")) return providerResponse(completionPayload(0.25));
				decisionsCalls += 1;
				return Response.json({ model: "gpt-6-luna", answers: [{ type: "predicate", name: "teaching", probability: 0.9 }], usage: { input_tokens: 3000, output_tokens: 0 } });
			};
			const ledger = f.env.FREE_TIER_COST_LEDGER.getByName(day);
			assert.equal((await decide(NEW_A)).status, 200);
			assert.equal((await decide(OLD)).status, 200);
			const spent = await ledger.spend(day);
			assert.ok(Math.abs(spent.total - 0.0006) < 1e-9 && Math.abs(spent.newDevices - 0.0003) < 1e-9, JSON.stringify(spent));
			assert.deepEqual(await statuses(f, 4, { device: NEW_A }), [200, 200, 200, 429], "what the classifier cost a new device counts against new devices");
			await ledger.record({ day, id: "decisions:top-up", cost: 0.25, newDevice: true });
			decisionsCalls = 0;
			assert.deepEqual(await decide(NEW_A), { status: 429, code: "new_device_cost_cap" });
			assert.deepEqual(await decide(NEW_B), { status: 429, code: "new_device_cost_cap" });
			assert.equal(decisionsCalls, 0, "no classifier call once new devices have used their part");
			assert.equal((await decide(OLD)).status, 200);
			assert.equal((await decide(token)).status, 200);
			assert.ok(f.events.some((point) => point.indexes[0] === "decisions_denied" && point.blobs[14] === "new_device_cost_cap" && point.blobs[10] === "new"));
		}

		console.log("Free-tier worker regressions: PASS (sign-ups: network counts, callers that are not a browser, new devices' part of the day)");
	} finally {
		globalThis.fetch = originalFetch;
		forgetAccountChecks();
	}
}
