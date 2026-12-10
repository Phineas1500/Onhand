// Regressions for the usage dashboard (workers/weekly-digest/src/dashboard.mjs
// and scripts/lib/usage-dashboard.mjs). Every hash, turn and host here is made up.
import assert from "node:assert/strict";
import { handleDashboardRequest, loadStores } from "../workers/weekly-digest/src/dashboard.mjs";
import { renderDashboardPage } from "../workers/weekly-digest/src/dashboard-page.mjs";
import { buildDashboardModel, dashboardEventsSql, dashboardHistorySql, dashboardRange, dayKeyOf, nameEventRows, zonedMidnightMs } from "./lib/usage-dashboard.mjs";

const ZONE = "America/New_York";
const hash = (prefix) => prefix.padEnd(32, "0");

// --- Days in the dashboard's time zone ---------------------------------------
{
	// Sunday 3 pm Eastern.
	const range = dashboardRange({ now: new Date("2026-11-29T20:00:00Z"), days: 3, timeZone: ZONE });
	assert.deepEqual(range.dayKeys, ["2026-11-27", "2026-11-28", "2026-11-29"]);
	assert.equal(range.startSql, "2026-11-27 05:00:00");
	// 11:30 pm Eastern is still the same day, though UTC has moved on.
	assert.equal(dayKeyOf(Date.parse("2026-11-28T04:30:00Z"), ZONE), "2026-11-27");
	// Midnight on and around the days the clocks change.
	assert.equal(new Date(zonedMidnightMs("2026-11-01", ZONE)).toISOString(), "2026-11-01T04:00:00.000Z");
	assert.equal(new Date(zonedMidnightMs("2026-11-02", ZONE)).toISOString(), "2026-11-02T05:00:00.000Z");
	assert.equal(new Date(zonedMidnightMs("2026-03-08", ZONE)).toISOString(), "2026-03-08T05:00:00.000Z");
	assert.equal(new Date(zonedMidnightMs("2026-03-09", ZONE)).toISOString(), "2026-03-09T04:00:00.000Z");
	// A range the page does not offer falls back to a week; today starts at midnight.
	assert.equal(dashboardRange({ now: new Date("2026-11-29T20:00:00Z"), days: 400, timeZone: ZONE }).days, 7);
	assert.equal(dashboardRange({ now: new Date("2026-11-29T20:00:00Z"), days: 1, timeZone: ZONE }).startSql, "2026-11-29 05:00:00");

	const sql = dashboardEventsSql({ dataset: "onhand_events", range });
	assert.match(sql, /FROM onhand_events/);
	assert.match(sql, /timestamp >= toDateTime\('2026-11-27 05:00:00'\)/);
	assert.match(dashboardHistorySql({ dataset: "onhand_events" }), /INTERVAL '90' DAY/);
	assert.throws(() => dashboardEventsSql({ dataset: "events; DROP", range }), /dataset name/);
	assert.throws(() => dashboardEventsSql({ dataset: "onhand_events", range: { ...range, startSql: "now" } }), /UTC time/);
}

// --- The model ---------------------------------------------------------------
const NOW = new Date("2026-11-29T20:00:00Z");
const RANGE = dashboardRange({ now: NOW, days: 3, timeZone: ZONE });
const row = (fields) => {
	const time = fields.at || "2026-11-28 12:00:00";
	return { device_hash: "", source: "extension", event: "", result: "ok", code: "", turn_id: "unknown", session_id: "", user_agent: "chrome/windows", extension_version: "0.4.21", country: "US", auth_mode: "api-key", ai_provider: "onhand-free", ai_model: "gpt-6-luna", detail: "", dev_build: 0, events: "1", first_seen: time, last_seen: time, duration_ms: 0, cost: 0, cap_used: 0, cap: 0, tool_steps: 0, tool_failures: 0, failed_tool_ms: 0, ...fields };
};
const worker = (fields) => row({ source: "free-tier", extension_version: "", auth_mode: "unknown", ai_provider: "unknown", ai_model: "unknown", ...fields });

const A = hash("a1a1a1a1");
const A_FREE = hash("b2b2b2b2");
const B = hash("c3c3c3c3");
const C = hash("d4d4d4d4");
const D = hash("e5e5e5e5");
const DEV = hash("f6f6f6f6");
const LISTED = hash("0a0a0a0a");
const EVAL = hash("1b1b1b1b");
const QUIET_FREE = hash("2c2c2c2c");

const eventRows = [
	// A: three questions on Friday (the last two late in the evening, already
	// Saturday in UTC), then back on Saturday. The third ran into the daily limit.
	row({ device_hash: A, event: "prompt_submitted", turn_id: "t-a1", at: "2026-11-27 15:00:00" }),
	row({ device_hash: A, event: "prompt_succeeded", turn_id: "t-a1", at: "2026-11-27 15:00:12", duration_ms: 12000, tool_steps: 6, tool_failures: 2, failed_tool_ms: 3000, detail: "highlight_text:guard*2" }),
	row({ device_hash: A, event: "prompt_submitted", turn_id: "t-a2", at: "2026-11-28 04:30:00" }),
	row({ device_hash: A, event: "prompt_succeeded", turn_id: "t-a2", at: "2026-11-28 04:30:20", duration_ms: 20000 }),
	row({ device_hash: A, event: "prompt_submitted", turn_id: "t-a3", at: "2026-11-28 04:40:00" }),
	row({ device_hash: A, event: "prompt_failed", result: "error", code: "quota", turn_id: "t-a3", at: "2026-11-28 04:40:05", duration_ms: 5000 }),
	row({ device_hash: A, event: "prompt_submitted", turn_id: "t-a4", at: "2026-11-29 01:00:00" }),
	row({ device_hash: A, event: "prompt_succeeded", turn_id: "t-a4", at: "2026-11-29 01:00:08", duration_ms: 8000 }),
	row({ device_hash: A, event: "feature_used", result: "rating_clicked", at: "2026-11-29 01:01:00" }),
	worker({ device_hash: A_FREE, event: "chat_stream_complete", turn_id: "t-a1", at: "2026-11-27 15:00:01", events: "6", cost: 0.01, cap_used: 6, cap: 300 }),
	worker({ device_hash: A_FREE, event: "chat_stream_complete", turn_id: "t-a2", at: "2026-11-28 04:30:01", events: "294", cost: 0.12, cap_used: 300, cap: 300 }),
	worker({ device_hash: A_FREE, event: "chat_quota_denied", result: "denied", code: "daily_request_cap", turn_id: "t-a3", at: "2026-11-28 04:40:01" }),
	worker({ device_hash: A_FREE, event: "chat_stream_complete", turn_id: "t-a4", at: "2026-11-29 01:00:01", events: "5", cost: 0.002, cap_used: 5, cap: 300 }),
	// The suggested follow-up is a Free call of its own, not a question.
	worker({ device_hash: A_FREE, event: "chat_stream_complete", turn_id: "t-a4-followup", session_id: "s-a", at: "2026-11-29 01:00:09", events: "1", cost: 0.001, cap_used: 6, cap: 300 }),
	row({ device_hash: A, event: "session_started", session_id: "s-a", at: "2026-11-29 00:59:00" }),
	// B: on ChatGPT sign-in, first asked weeks ago, stopped one question on Saturday.
	row({ device_hash: B, event: "prompt_submitted", result: "started", turn_id: "t-b1", at: "2026-11-28 16:00:00", auth_mode: "oauth", ai_provider: "openai-codex", user_agent: "firefox/linux", country: "NL" }),
	row({ device_hash: B, event: "prompt_stopped", result: "stopped", turn_id: "t-b1", at: "2026-11-28 16:00:03", duration_ms: 3000, auth_mode: "oauth", ai_provider: "openai-codex", user_agent: "firefox/linux", country: "NL" }),
	// C: installed and opened the panel. D: only took an update.
	row({ device_hash: C, event: "extension_installed", at: "2026-11-29 10:00:00", auth_mode: "oauth", ai_provider: "openai-codex", user_agent: "firefox/windows", country: "PK" }),
	row({ device_hash: C, event: "sidepanel_opened", at: "2026-11-29 10:01:00", auth_mode: "oauth", ai_provider: "openai-codex", user_agent: "firefox/windows", country: "PK" }),
	row({ device_hash: D, event: "extension_updated", at: "2026-11-28 09:00:00" }),
	// Ours: a development build, a listed device and an eval run.
	row({ device_hash: DEV, event: "prompt_submitted", turn_id: "t-dev", dev_build: 1 }),
	row({ device_hash: DEV, event: "prompt_succeeded", turn_id: "t-dev", dev_build: 1, duration_ms: 1000 }),
	row({ device_hash: LISTED, event: "prompt_submitted", turn_id: "t-listed" }),
	row({ device_hash: LISTED, event: "prompt_succeeded", turn_id: "t-listed", duration_ms: 1000 }),
	row({ device_hash: EVAL, source: "extension-prompt-eval:baseline", event: "prompt_submitted", turn_id: "t-eval" }),
	row({ device_hash: EVAL, source: "extension-prompt-eval:baseline", event: "prompt_succeeded", turn_id: "t-eval", duration_ms: 1000 }),
	// On Free with usage data off: only the service's own calls are known.
	worker({ device_hash: QUIET_FREE, event: "chat_stream_complete", turn_id: "t-h1", at: "2026-11-29 12:00:00", events: "4", cost: 0.004, cap_used: 4, cap: 300, user_agent: "chrome/mac", country: "JP" }),
	worker({ device_hash: QUIET_FREE, event: "chat_stream_complete", turn_id: "t-h2", at: "2026-11-29 12:05:00", events: "3", cost: 0.003, cap_used: 7, cap: 300, user_agent: "chrome/mac", country: "JP" }),
	// Sign-ups carry no device.
	worker({ event: "register_success", events: "2", at: "2026-11-28 10:00:00" }),
	worker({ event: "register_denied", result: "denied", code: "region_unavailable", country: "IR", at: "2026-11-28 11:00:00" }),
];
const historyRows = [
	{ device_hash: A, kind: "seen", first_seen: "2026-11-27 14:58:00", events: "9" },
	{ device_hash: A, kind: "asked", first_seen: "2026-11-27 15:00:00", events: "4" },
	{ device_hash: B, kind: "asked", first_seen: "2026-11-10 12:00:00", events: "6" },
	{ device_hash: C, kind: "seen", first_seen: "2026-11-29 10:00:00", events: "2" },
	{ device_hash: D, kind: "seen", first_seen: "2026-10-01 09:00:00", events: "3" },
];
const uninstallFeedback = [
	{ received_at: "2026-11-01T10:00:00.000Z", reason: "slow", comment: "before the range" },
	{ received_at: "2026-11-28T10:00:00.000Z", reason: "unclear", comment: "<script>alert(1)</script>", browser: "chrome", setup: "free", questions: "0", extension_version: "0.4.21", country: "DE", email: "reader+onhand@example.com" },
];
const stores = { latest: "0.4.21", listings: [{ name: "Chrome Web Store", url: "https://example.test/chrome", version: "0.4.21", users: 76 }, { name: "Edge Add-ons", url: "https://example.test/edge", version: "0.4.20", users: 5 }] };

const model = buildDashboardModel({ eventRows, historyRows, uninstallFeedback, stores, range: RANGE, testDeviceHashes: ["0a0a0a0a"], now: NOW });
{
	const { totals } = model;
	assert.deepEqual(
		{ askers: totals.askers, firstTime: totals.firstTimeAskers, cameBack: totals.cameBack, questions: totals.questions, answered: totals.answered, failed: totals.failed, stopped: totals.stopped, unknown: totals.unknown },
		{ askers: 3, firstTime: 2, cameBack: 2, questions: 7, answered: 3, failed: 1, stopped: 1, unknown: 2 },
	);
	assert.equal(totals.medianMs, 12000);
	assert.deepEqual({ seen: totals.installsSeen, fresh: totals.newInstalls, signups: totals.freeSignups, calls: totals.freeCalls }, { seen: 5, fresh: 3, signups: 2, calls: 313 });
	assert.deepEqual({ failed: totals.failedToolCalls, turns: totals.turnsWithFailedTool }, { failed: 2, turns: 1 });

	// Friday's late questions count on Friday, and coming back is counted per day.
	assert.deepEqual(model.days.map((day) => [day.day, day.questions, day.answered, day.failed, day.stopped, day.unknown, day.askers, day.firstTime, day.cameBack]), [
		["2026-11-27", 3, 2, 1, 0, 0, 1, 1, 0],
		["2026-11-28", 2, 1, 0, 1, 0, 2, 0, 2],
		["2026-11-29", 2, 0, 0, 0, 2, 1, 1, 0],
	]);

	// Most recent first; the Free device is linked to its install by turn id.
	assert.deepEqual(model.askers.map((install) => install.id), ["2c2c2c2c", "a1a1a1a1", "c3c3c3c3"]);
	const [quietFree, a, b] = model.askers;
	assert.deepEqual({ free: a.freeId, asked: a.asked, answered: a.answered, failed: a.failed, back: a.cameBack, fresh: a.isNew, days: a.daysAsked, setups: a.setups }, { free: "b2b2b2b2", asked: 4, answered: 3, failed: 1, back: true, fresh: true, days: ["2026-11-27", "2026-11-28"], setups: ["Free"] });
	assert.deepEqual(a.freePeak, { used: 300, cap: 300 });
	assert.deepEqual(a.denials, [{ label: "daily_request_cap", count: 1 }]);
	assert.deepEqual({ asked: b.asked, stopped: b.stopped, back: b.cameBack, fresh: b.isNew, first: b.firstAskDay, setups: b.setups }, { asked: 1, stopped: 1, back: true, fresh: false, first: "2026-11-10", setups: ["ChatGPT sign-in"] });
	assert.deepEqual({ asked: quietFree.asked, unknown: quietFree.unknown, off: quietFree.usageDataOff }, { asked: 2, unknown: 2, off: true });

	assert.deepEqual(model.problemTurns.map((turn) => [turn.install, turn.why]), [["c3c3c3c3", "Stopped by the reader"], ["a1a1a1a1", "Daily Free limit reached"]]);
	assert.deepEqual(model.toolFailures, [{ reason: "highlight_text:guard", calls: 2, turns: 1, installs: 1, versions: ["0.4.21"] }]);
	assert.deepEqual(model.quiet.engaged.map((install) => [install.id, install.activity, install.isNew]), [["d4d4d4d4", "installed, opened the panel", true]]);
	assert.deepEqual(model.quiet.passive.map((install) => [install.id, install.isNew]), [["e5e5e5e5", false]]);
	assert.deepEqual(model.free.days.map((day) => [day.day, day.calls, day.installs, day.peakUsed]), [["2026-11-29", 13, 2, 7], ["2026-11-28", 294, 1, 300], ["2026-11-27", 6, 1, 6]]);
	assert.deepEqual(model.free.denials, [{ code: "daily_request_cap", label: "Daily Free limit reached", requests: 1, installs: 1 }]);
	assert.deepEqual(model.free.refusedSignups, [{ country: "IR", code: "region_unavailable", label: "Region not served", count: 1 }]);
	assert.deepEqual(model.features, [{ feature: "rating_clicked", installs: 1, uses: 1 }]);
	assert.deepEqual(model.uninstallFeedback.map((answer) => answer.reason), ["unclear"]);
	// Ours are counted apart, with the reason each was left out.
	assert.deepEqual({ installs: model.ours.installs, questions: model.ours.questions }, { installs: 3, questions: 3 });
	assert.deepEqual(model.ours.list.map((install) => [install.id, install.why]).sort(), [["0a0a0a0a", "listed as ours"], ["1b1b1b1b", "test run"], ["f6f6f6f6", "development build"]]);
}

// --- The page ----------------------------------------------------------------
{
	const html = renderDashboardPage(model, { nonce: "n0nce" });
	for (const text of ["Onhand usage", "People who asked", "Who asked", "Came back", "Daily limit", "Usage data off", "Clicked Rate Onhand", "Daily Free limit reached", "2 Free sign-ups", "Behind 0.4.21", "3 installs and 3 questions", "Fri, Nov 27 to Sun, Nov 29", "Eastern Time"]) assert.ok(html.includes(text), `page should say "${text}"`);
	// A reader's comment is text, never markup, and the only script is ours.
	assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
	assert.ok(!html.includes("<script>alert(1)"));
	// The address someone left in the uninstall survey, as a link to write to.
	assert.ok(html.includes('<a href="mailto:reader%2Bonhand%40example.com">reader+onhand@example.com</a>'));
	assert.equal(html.match(/<script/g).length, 1);
	assert.ok(html.includes('<script nonce="n0nce">') && html.includes('<style nonce="n0nce">'));
	assert.ok(!/ style="/.test(html), "inline style attributes would be blocked by the page's own policy");
	// Whole hashes stay out of the page: installs show their first 8 characters.
	assert.ok(!html.includes(A) && html.includes("a1a1a1a1"));
	// An empty range still renders.
	const quiet = renderDashboardPage(buildDashboardModel({ range: RANGE, now: NOW }), { nonce: "n" });
	assert.ok(quiet.includes("Nobody asked a question in this range."));
}

// --- Signing in --------------------------------------------------------------
const PASSWORD = "correct horse battery staple";
const HOST = "stats.example.test";
const TOKEN = "made-up-api-token";
// The events query asks for columns under short names; find out which is which.
const shortNames = nameEventRows([Object.fromEntries(Array.from({ length: 40 }, (_, index) => [[`k${index}`, `k${index}`], [`a${index}`, `a${index}`]]).flat())])[0];
const shortRows = eventRows.map((named) => Object.fromEntries(Object.entries(named).filter(([name]) => shortNames[name]).map(([name, value]) => [shortNames[name], value])));
const calls = [];
const fetchImpl = async (url, init = {}) => {
	calls.push(String(url));
	if (String(url).includes("/analytics_engine/sql")) {
		assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
		return Response.json({ data: String(init.body).includes("GROUP BY k0") ? shortRows : historyRows });
	}
	return new Response("unavailable", { status: 503 });
};
const kv = {
	async list({ prefix }) {
		return { keys: prefix === "uninstall-feedback:" ? [{ name: "uninstall-feedback:2026-11-28T10:00:00.000Z:x" }] : [], list_complete: true };
	},
	async get() {
		return uninstallFeedback[1];
	},
};
const env = { DASHBOARD_HOST: HOST, DASHBOARD_PASSWORD: PASSWORD, CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_API_TOKEN: TOKEN, TEST_DEVICE_HASHES: "0a0a0a0a", FREE_TIER_KV: kv };
const ask = (path, init = {}, overrides = {}) => handleDashboardRequest(new Request(`https://${overrides.host || HOST}${path}`, init), { ...env, ...overrides.env }, { now: overrides.now || NOW, fetchImpl });
const login = (password, headers = {}) => ask("/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ password }).toString() });
{
	// Off without a password, with a short one, and on any other host.
	assert.equal(await ask("/", {}, { env: { DASHBOARD_PASSWORD: "" } }), null);
	assert.equal(await ask("/", {}, { env: { DASHBOARD_PASSWORD: "short" } }), null);
	assert.equal(await ask("/", {}, { env: { DASHBOARD_HOST: "" } }), null);
	assert.equal(await ask("/", {}, { host: "digest.example.test" }), null);

	// Plain http is sent to https, and a password posted over it is not looked at.
	const plain = (path, init) => handleDashboardRequest(new Request(`http://${HOST}${path}`, init), env, { now: NOW, fetchImpl });
	const upgraded = await plain("/?days=3");
	assert.equal(upgraded.status, 308);
	assert.equal(upgraded.headers.get("Location"), `https://${HOST}/?days=3`);
	const plainLogin = await plain("/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: PASSWORD }).toString() });
	assert.equal(plainLogin.status, 303);
	assert.equal(plainLogin.headers.get("Location"), `https://${HOST}/`);
	assert.equal(plainLogin.headers.get("Set-Cookie"), null);

	// Signed out: the sign-in form, and nothing is read.
	const signedOut = await ask("/?days=3");
	assert.equal(signedOut.status, 200);
	const form = await signedOut.text();
	assert.ok(form.includes('action="/login"') && !form.includes("Who asked"));
	assert.equal(calls.length, 0);
	assert.equal(signedOut.headers.get("Cache-Control"), "no-store");
	assert.match(signedOut.headers.get("Content-Security-Policy"), /^default-src 'none'; style-src 'nonce-[0-9a-f]{32}'; script-src 'nonce-[0-9a-f]{32}';/);
	assert.equal(signedOut.headers.get("X-Robots-Tag"), "noindex, nofollow");
	assert.equal(signedOut.headers.get("Strict-Transport-Security"), "max-age=31536000");

	const wrong = await login("correct horse battery stapl");
	assert.equal(wrong.status, 401);
	assert.equal(wrong.headers.get("Set-Cookie"), null);
	assert.ok((await wrong.text()).includes("That password is not right."));
	// A form on another site cannot sign anyone in or out, whatever it says its origin is.
	for (const headers of [{ Origin: "https://elsewhere.example.test" }, { Origin: "null" }, { Origin: `https://${HOST}`, "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }]) {
		const foreign = await login(PASSWORD, headers);
		assert.deepEqual([foreign.status, foreign.headers.get("Location"), foreign.headers.get("Set-Cookie")], [303, "/", null], JSON.stringify(headers));
	}
	const foreignSignOut = await ask("/logout", { method: "POST", headers: { Origin: "https://elsewhere.example.test", "Sec-Fetch-Site": "cross-site" } });
	assert.deepEqual([foreignSignOut.status, foreignSignOut.headers.get("Set-Cookie")], [303, null]);
	// The page's own form signs in. A browser on a page that hides its referrer sends "Origin: null" with it.
	assert.equal((await login("correct horse battery stapl", { Origin: "null", "Sec-Fetch-Site": "same-origin" })).status, 401);
	const fromHiddenReferrer = await login(PASSWORD, { Origin: "null", "Sec-Fetch-Site": "same-origin" });
	assert.equal(fromHiddenReferrer.status, 303);
	assert.match(fromHiddenReferrer.headers.get("Set-Cookie"), /^__Host-onhand_usage=\d+\./);
	assert.equal(signedOut.headers.get("Referrer-Policy"), "same-origin");

	const right = await login(PASSWORD, { Origin: `https://${HOST}` });
	assert.equal(right.status, 303);
	assert.equal(right.headers.get("Location"), "/");
	const setCookie = right.headers.get("Set-Cookie");
	assert.match(setCookie, /^__Host-onhand_usage=\d+\.[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
	const cookie = setCookie.split(";")[0];

	// Signed in: the page, built from both queries and the feedback store.
	const page = await ask("/?days=3", { headers: { Cookie: `other=1; ${cookie}` } });
	assert.equal(page.status, 200);
	const html = await page.text();
	assert.ok(html.includes("Who asked") && html.includes("a1a1a1a1") && html.includes("Fri, Nov 27 to Sun, Nov 29") && html.includes("&lt;script&gt;alert(1)"));
	assert.ok(html.includes('action="/logout"'));
	assert.equal(calls.filter((url) => url.includes("/analytics_engine/sql")).length, 2);
	// The credentials never reach the page.
	assert.ok(!html.includes(TOKEN) && !html.includes(PASSWORD));

	// A changed, expired or differently signed session is signed out.
	const [expires, signature] = cookie.split("=")[1].split(".");
	const signedOutPage = async (value, overrides) => (await (await ask("/", { headers: { Cookie: `__Host-onhand_usage=${value}` } }, overrides)).text()).includes('action="/login"');
	assert.ok(await signedOutPage(`${Number(expires) + 1}.${signature}`));
	assert.ok(await signedOutPage(`${expires}.${"0".repeat(64)}`));
	assert.ok(await signedOutPage(`${expires}.${signature}`, { now: new Date(Number(expires) + 1) }));
	assert.ok(await signedOutPage(`${expires}.${signature}`, { env: { DASHBOARD_PASSWORD: "another long password here" } }));
	assert.ok(!(await signedOutPage(`${expires}.${signature}`)));

	const out = await ask("/logout", { method: "POST" });
	assert.equal(out.status, 303);
	assert.match(out.headers.get("Set-Cookie"), /^__Host-onhand_usage=; .*Max-Age=0$/);
	assert.equal((await ask("/anything-else", { headers: { Cookie: cookie } })).status, 404);
	assert.match(await (await ask("/robots.txt")).text(), /Disallow: \//);

	// A failed query is reported without the token.
	const failing = await handleDashboardRequest(new Request(`https://${HOST}/`, { headers: { Cookie: cookie } }), env, { now: NOW, fetchImpl: async () => new Response(`denied for ${TOKEN.slice(0, 4)}`, { status: 403 }) });
	assert.equal(failing.status, 502);
	const failure = await failing.text();
	assert.ok(failure.includes("The usage data could not be loaded.") && failure.includes("Analytics Engine SQL failed (403)") && !failure.includes(TOKEN));
}

// --- Store listings ----------------------------------------------------------
{
	const answers = {
		"api.github.com": () => new Response("rate limited", { status: 403 }),
		"clients2.google.com": () => new Response('<gupdate><app><updatecheck status="ok" version="0.4.21"/></app></gupdate>'),
		"chromewebstore.google.com": () => new Response("<div>1,076 users</div>"),
		"microsoftedge.microsoft.com": () => Response.json({ version: "0.4.20", activeInstallCount: 5 }),
		"addons.mozilla.org": () => {
			throw new Error("offline");
		},
	};
	const listed = await loadStores(async (url) => answers[new URL(url).hostname]());
	// With GitHub unavailable the newest store version stands in, and a store that cannot be read is left blank.
	assert.equal(listed.latest, "0.4.21");
	assert.deepEqual(listed.listings.map((listing) => [listing.name, listing.version, listing.users]), [["Chrome Web Store", "0.4.21", 1076], ["Edge Add-ons", "0.4.20", 5], ["Firefox Add-ons", null, null]]);
}

console.log("Usage dashboard: day boundaries, the model (linking, test exclusion, first-time and returning askers, limits), the page, sign-in and store listings passed");
