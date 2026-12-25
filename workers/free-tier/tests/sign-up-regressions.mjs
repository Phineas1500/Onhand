// What bounds a program that signs up devices: sign-ups counted for a
// network and not for one address, a few a day from callers that are not a
// browser, and a part of the day's budget that new devices cannot use
// (src/index.mjs: clientNetwork, handleRegister, deviceIsNew; the ledger's
// newDevice). The addresses here are the ones reserved for examples.
import assert from "node:assert/strict";
import { DailyCostLedger } from "../src/daily-cost-ledger.mjs";

const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const DAY_MS = 86_400_000;

// GOOD TEST: failed on each sign-up limit broken on purpose, 2026-12.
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

		// A hold (the classifier's): set aside with the checks, then the charge.
		const h = fixture();
		const held = h.env.FREE_TIER_COST_LEDGER.getByName(day);
		const kept = (key) => held.storage.get(key);
		const near = (value, expected) => Math.abs(value - expected) < 1e-9;
		const hold = (id, extra = {}) => held.hold({ day, id, reserve: 0.01, costCap: 1, newDevice: true, newDeviceCostCap: 0.05, ...extra });
		// Twenty at once against room for five: five pass, and no more.
		const holds = await Promise.all(Array.from({ length: 20 }, (_, index) => hold(`h${index}`)));
		assert.equal(holds.filter((result) => result.allowed).length, 5);
		assert.ok(holds.filter((result) => !result.allowed).every((result) => result.reason === "new_device_cost_cap" && near(result.current, 0.05) && result.cap === 0.05));
		assert.ok(near(await kept("reserved"), 0.05) && near(await kept("newReserved"), 0.05));
		assert.deepEqual(await held.spend(day), { total: 0, newDevices: await kept("newReserved") });
		// A hold takes no place among the requests running at once.
		assert.equal(await kept("active"), undefined);
		// The same hold asked for again is the one it has, not a second.
		const first = holds.findIndex((result) => result.allowed);
		assert.equal((await hold(`h${first}`)).replayed, true);
		assert.ok(near(await kept("reserved"), 0.05));
		// Settled: the real cost replaces the hold in both sums, above or below it, or nothing at all.
		const passed = holds.map((result, index) => (result.allowed ? `h${index}` : "")).filter(Boolean);
		await held.settle({ day, id: passed[0], cost: 0.002, resolved: true });
		await held.settle({ day, id: passed[1], cost: 0.03, resolved: true });
		await held.settle({ day, id: passed[2], cost: 0, resolved: true });
		assert.ok(near(await kept("reserved"), 0.02) && near(await kept("newReserved"), 0.02));
		assert.ok(near(await kept("total"), 0.032) && near(await kept("newTotal"), 0.032));
		await held.settle({ day, id: passed[1], cost: 0.03, resolved: true });
		assert.ok(near(await kept("total"), 0.032), "settled twice, charged once");
		assert.equal(await kept("active"), undefined, "settling a hold takes nothing from the requests running");
		// A device that is not new is held to the day alone, and the day counts every hold.
		assert.equal((await hold("old", { newDevice: false })).allowed, true);
		assert.ok(near(await kept("reserved"), 0.03) && near(await kept("newReserved"), 0.02));
		const dayFull = await hold("big", { newDevice: false, reserve: 0.95 });
		assert.equal(dayFull.allowed, false);
		assert.equal(dayFull.reason, "daily_cost_cap");
		assert.ok(near(dayFull.current, 0.062));
		// A chat request running beside it keeps its own count through all of this.
		await held.admit({ day, id: "chat", deviceHash: "device-chat", dailyKey: "daily-chat", turnKey: "", dailyCap: 100, turnCap: 100, costCap: 1, reserve: 0.1, concurrencyCap: 100, deviceConcurrencyCap: 2 });
		await held.settle({ day, id: "old", cost: 0.001, resolved: true });
		assert.deepEqual([await kept("active"), await kept("active:device-chat")], [1, 1]);
		// A hold whose call never reported back: when its lease runs out it stays
		// held for the day, its lease is gone, and the alarm does not come back for it.
		const realNow = Date.now;
		try {
			Date.now = () => realNow() + 6 * 60_000;
			await held.alarm();
			assert.equal(await kept(`lease:${passed[3]}`), undefined);
			assert.equal(await kept(`lease:${passed[4]}`), undefined);
			assert.ok(near(await kept("newReserved"), 0.02), "what was not heard of is still held");
			assert.equal((await kept(`unresolved:${passed[3]}`))?.reserve, 0.01);
			assert.equal((await hold("late")).allowed, false, "and still counts against new devices");
		} finally { Date.now = realNow; }
		await assert.rejects(held.hold({ day, id: "none", reserve: 0, costCap: 1 }), /Invalid hold/);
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
			// A new device's classifier calls are marked as its chat calls are; an older device's are not.
			const answeredKinds = (device) => f.events.filter((point) => point.indexes[0] === "decisions_response").map((point) => point.blobs[10]);
			assert.ok(answeredKinds().includes("new") && answeredKinds().includes(""));

			// Calls that arrive together. New devices have 0.0001 of their part
			// left, which is what one call of this size sets aside: one of twenty
			// is sent. Read first and charged afterwards, all twenty were. The
			// classifier here takes a moment to answer, so that every call has
			// asked the ledger before the first is charged; with an answer at
			// once this fixture runs the calls one after another.
			const g = setUp();
			const gLedger = g.env.FREE_TIER_COST_LEDGER.getByName(day);
			await gLedger.record({ day, id: "decisions:used", cost: 0.9999, newDevice: true });
			decisionsCalls = 0;
			const answerAtOnce = globalThis.fetch;
			let waiting = 0;
			let mostWaiting = 0;
			globalThis.fetch = async (url, init) => {
				mostWaiting = Math.max(mostWaiting, ++waiting);
				await new Promise((resolve) => setTimeout(resolve, 60));
				waiting -= 1;
				return answerAtOnce(url, init);
			};
			const together = await Promise.all(Array.from({ length: 20 }, (_, index) => worker.fetch(new Request("https://worker.test/v1/decisions", {
				method: "POST", headers: { Authorization: `Bearer ${index % 2 ? NEW_A : NEW_B}`, "Content-Type": "application/json" },
				body: JSON.stringify({ model: "gpt-6-luna", input: "fixture", questions: [{ type: "predicate", name: "teaching", instructions: "Is this a request to be taught?" }] }),
			}), g.env, g.ctx)));
			await g.flush();
			assert.deepEqual(together.map((response) => response.status).sort(), [200, ...Array(19).fill(429)]);
			assert.equal(decisionsCalls, 1, "one call sent, not twenty");
			// The same twenty from older devices are all in flight together: the calls do overlap here.
			mostWaiting = 0;
			const olderTogether = await Promise.all(Array.from({ length: 20 }, () => worker.fetch(new Request("https://worker.test/v1/decisions", {
				method: "POST", headers: { Authorization: `Bearer ${OLD}`, "Content-Type": "application/json" },
				body: JSON.stringify({ model: "gpt-6-luna", input: "fixture", questions: [{ type: "predicate", name: "teaching", instructions: "Is this a request to be taught?" }] }),
			}), g.env, g.ctx)));
			await g.flush();
			assert.ok(olderTogether.every((response) => response.status === 200));
			assert.equal(mostWaiting, 20, "twenty calls waiting on the classifier at once");
			globalThis.fetch = answerAtOnce;
			const afterBurst = await gLedger.spend(day);
			assert.ok(Math.abs(afterBurst.newDevices - 1.0002) < 1e-9, JSON.stringify(afterBurst));
			assert.equal(await gLedger.storage.get("reserved"), 0, "nothing left set aside once the call is charged");

			// What a call is charged, by how it ended (the fixture's call sets 0.0001 aside).
			const k = setUp();
			const kLedger = k.env.FREE_TIER_COST_LEDGER.getByName(day);
			const kSpend = async () => { const spend = await kLedger.spend(day); return [Math.round(spend.total * 1e6) / 1e6, Math.round(spend.newDevices * 1e6) / 1e6, await kLedger.storage.get("reserved") || 0]; };
			const decideOn = async (device) => {
				const response = await worker.fetch(new Request("https://worker.test/v1/decisions", {
					method: "POST", headers: { Authorization: `Bearer ${device}`, "Content-Type": "application/json" },
					body: JSON.stringify({ model: "gpt-6-luna", input: "fixture", questions: [{ type: "predicate", name: "teaching", instructions: "Is this a request to be taught?" }] }),
				}), k.env, k.ctx);
				await response.text();
				await k.flush();
				return response.status;
			};
			// No answer at all: it may have been billed, so what was set aside is charged.
			globalThis.fetch = async () => { throw new Error("connection lost"); };
			assert.equal(await decideOn(NEW_A), 502);
			assert.deepEqual(await kSpend(), [0.0001, 0.0001, 0]);
			// An error answer with no usage: not billed, nothing charged, nothing left held.
			globalThis.fetch = async () => Response.json({ error: { message: "busy" } }, { status: 503 });
			assert.equal(await decideOn(NEW_A), 503);
			assert.deepEqual(await kSpend(), [0.0001, 0.0001, 0]);
			// An answer whose usage cannot be read: charged what was set aside.
			globalThis.fetch = async () => Response.json({ answers: [] });
			assert.equal(await decideOn(OLD), 200);
			assert.deepEqual(await kSpend(), [0.0002, 0.0001, 0]);
			// An answer that says it used nothing is charged nothing.
			globalThis.fetch = async () => Response.json({ answers: [], usage: { input_tokens: 0 } });
			assert.equal(await decideOn(OLD), 200);
			assert.deepEqual(await kSpend(), [0.0002, 0.0001, 0]);
			// A larger body sets more aside: its length as tokens at the classifier's price.
			let seenReserved = 0;
			globalThis.fetch = async () => { seenReserved = await kLedger.storage.get("reserved"); return Response.json({ answers: [], usage: { input_tokens: 5000 } }); };
			const large = JSON.stringify({ model: "gpt-6-luna", input: "x".repeat(20_000), questions: [{ type: "predicate", name: "teaching", instructions: "Is this a request to be taught?" }] });
			const largeResponse = await worker.fetch(new Request("https://worker.test/v1/decisions", { method: "POST", headers: { Authorization: `Bearer ${OLD}`, "Content-Type": "application/json" }, body: large }), k.env, k.ctx);
			await largeResponse.text();
			await k.flush();
			assert.ok(Math.abs(seenReserved - large.length * 0.10 / 1_000_000) < 1e-12, String(seenReserved));
			assert.deepEqual(await kSpend(), [0.0007, 0.0001, 0]);
		}

		console.log("Free-tier worker regressions: PASS (sign-ups: network counts, callers that are not a browser, new devices' part of the day)");
	} finally {
		globalThis.fetch = originalFetch;
		forgetAccountChecks();
	}
}
