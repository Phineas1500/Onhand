// Regressions for the weekly Onhand Free digest (workers/weekly-digest).
import assert from "node:assert/strict";
import { buildDigest } from "../workers/weekly-digest/src/digest.mjs";
import { MODEL_CALL_ALERT_STATE_KEY, buildModelCallAlert, checkModelCalls, modelCallAlertReason, modelCallsSql, summarizeModelCalls } from "../workers/weekly-digest/src/model-call-alert.mjs";
import { SIGN_UP_ALERT_STATE_KEY, budgetUseSql, buildSignUpAlert, checkSignUps, signUpAlertDue, signUpAlertReasons, signUpAlertThresholds, summarizeSignUps } from "../workers/weekly-digest/src/sign-up-alert.mjs";

const now = new Date("2026-10-26T13:00:00Z");
const row = (fields) => ({ events: "1", auth_mode: "api-key", ai_provider: "onhand-free", ai_model: "unknown", turn_id: "unknown", session_id: "", user_agent: "chrome/chromeos", extension_version: "", country: "US", first_seen: "2026-10-24 15:00:00", last_seen: "2026-10-24 15:05:00", ...fields });
const rows = [
	// A new ChromeOS student: the extension and Worker hashes share a turn id.
	row({ device_hash: "ext-student", source: "extension", event: "register_success", extension_version: "0.4.10" }),
	row({ device_hash: "ext-student", source: "extension", event: "prompt_succeeded", turn_id: "turn-1", extension_version: "0.4.10", events: "2" }),
	row({ device_hash: "worker-student", source: "free-tier", event: "chat_stream_complete", turn_id: "turn-1", ai_provider: "unknown", events: "5" }),
	// A Windows install that only opened the panel, first seen weeks ago.
	row({ device_hash: "ext-windows", source: "extension", event: "sidepanel_opened", user_agent: "chrome/windows", country: "IN", extension_version: "0.4.9", first_seen: "2026-10-01 10:00:00", last_seen: "2026-10-22 10:00:00" }),
	// Our own test traffic.
	row({ device_hash: "ext-test", source: "extension-cli", event: "prompt_succeeded", turn_id: "turn-test" }),
	row({ device_hash: "worker-test", source: "free-tier", event: "chat_stream_complete", turn_id: "turn-test", events: "7" }),
	// Seen only before this week.
	row({ device_hash: "ext-old", source: "extension", event: "extension_updated", first_seen: "2026-10-02 10:00:00", last_seen: "2026-10-03 10:00:00" }),
];
const { subject, text } = buildDigest(rows, { now });
assert.equal(subject, "Onhand Free, 2026-10-19 to 2026-10-26: 1 new, 1 asked");
assert.match(text, /Real installs seen this week: 2 \(new this week: 1\)/);
assert.match(text, /Asked at least one question: 1 \(answers: 5, questions: 2\)/);
assert.match(text, /On ChromeOS: 1 seen, 1 asked/);
assert.match(text, /By OS: chromeos 1, windows 1/);
assert.match(text, /- 2026-10-24 NEW {2}chromeos {2}US {2}0\.4\.10 {2}registered, asked \(2 questions, 5 answers\)/);
assert.match(text, /- 2026-10-01 {2}windows {2}IN {2}0\.4\.9 {2}opened the panel/);
assert.match(text, /Left out as tests: 1 installs, 7 answers\./);
assert.doesNotMatch(text, /ext-old|2026-10-02/);
assert.match(text, /Uninstall survey: no answers this week\./);

// Uninstall survey answers: reasons tallied, each answer listed with its comment.
const withFeedback = buildDigest(rows, {
	now,
	feedback: [
		{ received_at: "2026-10-24T09:00:00.000Z", reason: "slow", comment: "", browser: "chrome", setup: "free", questions: "1", extension_version: "0.4.14", country: "US" },
		{ received_at: "2026-10-25T10:00:00.000Z", reason: "not_working", comment: "my course site is blank", browser: "edge", setup: "none", questions: "0", extension_version: "0.4.14", country: "IN", email: "reader@example.com" },
		{ received_at: "2026-10-25T11:00:00.000Z", reason: "slow", comment: "", browser: "", setup: "", questions: "", extension_version: "", country: "" },
	],
}).text;
assert.match(withFeedback, /Uninstall survey: 3 answers\nReasons: too slow 2, didn't work on their page or PDF 1/);
assert.match(withFeedback, /- 2026-10-24 {2}too slow \(chrome, free, 1 question, 0\.4\.14, US\)\n/);
assert.match(withFeedback, /- 2026-10-25 {2}didn't work on their page or PDF \(edge, none, 0 questions, 0\.4\.14, IN\): "my course site is blank"\n {2}Write back to: reader@example\.com\n/);
assert.match(withFeedback, /- 2026-10-25 {2}too slow\n/);
// Only the answer that left an address gets a line for it.
assert.equal(withFeedback.match(/Write back to:/g).length, 1);
assert.match(text, /Features used: none recorded this week/);

// Feature use: installs and times per feature, most-used first, tests left out.
const withFeatures = buildDigest(rows, {
	now,
	featureRows: [
		{ feature: "ask_context_menu", device_hash: "ext-student", source: "extension", ai_model: "gpt-6-luna", uses: "3" },
		{ feature: "ask_context_menu", device_hash: "ext-windows", source: "extension", ai_model: "gpt-6-luna", uses: "1" },
		{ feature: "notes_copied", device_hash: "ext-student", source: "extension", ai_model: "gpt-6-luna", uses: "1" },
		{ feature: "ask_starter", device_hash: "ext-test", source: "extension-cli", ai_model: "gpt-6-luna", uses: "9" },
		{ feature: "voice_started", device_hash: "ext-test", source: "extension", ai_model: "gpt-6-luna", uses: "2" },
	],
}).text;
assert.match(withFeatures, /Features used \(installs, times\):\n- used right-click Explain: 2 installs, 4 times\n- copied notes: 1 install, 1 time\n\n/);
assert.doesNotMatch(withFeatures, /starter question|started voice/, "test devices are left out of feature use");

// The daily "still installed" event: such an install is seen but did nothing.
// An unpacked build's events are marked and left out with its Worker rows.
const laterRows = [
	...rows,
	row({ device_hash: "ext-quiet", source: "extension", event: "extension_active", user_agent: "edge/windows", country: "MA", extension_version: "0.4.22", first_seen: "2026-10-20 08:00:00", last_seen: "2026-10-26 08:00:00" }),
	// Asked three weeks ago, and only still installed since.
	row({ device_hash: "ext-lapsed", source: "extension", event: "prompt_succeeded", turn_id: "turn-lapsed", user_agent: "chrome/mac", country: "TR", extension_version: "0.4.20", first_seen: "2026-10-03 08:00:00", last_seen: "2026-10-03 08:10:00" }),
	row({ device_hash: "ext-lapsed", source: "extension", event: "extension_active", user_agent: "chrome/mac", country: "TR", extension_version: "0.4.22", first_seen: "2026-10-21 08:00:00", last_seen: "2026-10-25 08:00:00" }),
	row({ device_hash: "ext-dev", source: "extension", event: "prompt_succeeded", turn_id: "turn-dev", dev_build: "1" }),
	row({ device_hash: "worker-dev", source: "free-tier", event: "chat_stream_complete", turn_id: "turn-dev", events: "11" }),
];
const later = buildDigest(laterRows, { now }).text;
assert.match(later, /Real installs seen this week: 4 \(new this week: 2\)/);
assert.match(later, /Opened Onhand, set it up or asked: 2\. Only still installed: 2/);
assert.match(later, /- 2026-10-20 NEW {2}windows {2}MA {2}0\.4\.22 {2}still installed\n/);
assert.match(later, /- 2026-10-03 {2}mac {2}TR {2}0\.4\.20\/0\.4\.22 {2}asked \(1 questions, 0 answers\)/);
assert.match(later, /Left out as tests: 2 installs, 18 answers\./);
assert.match(text, /Opened Onhand, set it up or asked: 2\. Only still installed: 0/);
assert.match(text, /Answers marked not helpful: none this week\./);

// "Not helpful" reports: reasons tallied, each listed with what the turn looked like.
const withAnswerFeedback = buildDigest(rows, {
	now,
	answerFeedback: [
		{ received_at: "2026-10-24T09:00:00.000Z", reason: "marks", comment: "It highlighted the wrong paragraph.", extension_version: "0.4.22", ai_model: "gpt-6-luna", learning_mode: true, page_kind: "pdf", duration_ms: 18250, tool_failure_reasons: "highlight_text:no_match*2", activity_summary: [{ kind: "tool", tool_name: "read_page", state: "complete" }, { kind: "tool", tool_name: "highlight_text", state: "error" }], dev_build: false, country: "US" },
		{ received_at: "2026-10-25T09:00:00.000Z", reason: "wrong", comment: "", extension_version: "", ai_model: "", learning_mode: false, page_kind: "", duration_ms: 0, tool_failure_reasons: "", activity_summary: [], dev_build: false, country: "" },
		{ received_at: "2026-10-25T10:00:00.000Z", reason: "slow", comment: "our own test", ai_model: "gpt-6-luna", dev_build: true, country: "US" },
	],
}).text;
assert.match(withAnswerFeedback, /Answers marked not helpful: 2\nReasons: highlights were off 1, wrong or made up 1\n/);
assert.match(withAnswerFeedback, /- 2026-10-24 {2}highlights were off \(gpt-6-luna, pdf, Learning Mode, 18 s, 2 tool steps, 1 failed, highlight_text:no_match\*2, 0\.4\.22, US\): "It highlighted the wrong paragraph\."\n/);
assert.match(withAnswerFeedback, /- 2026-10-25 {2}wrong or made up\n/);
assert.doesNotMatch(withAnswerFeedback, /our own test/, "reports from unpacked builds are left out");
console.log("Weekly digest: counts, ChromeOS split, install list, test exclusion, still-installed installs, feature use, answer feedback and uninstall answers passed");

// --- The hourly look at sign-ups (sign-up-alert.mjs) ------------------------
{
	const signUp = (fields) => ({ country: "US", client: "chrome/windows", event: "register_success", code: "", events: "1", ...fields });
	const use = (fields) => ({ device_hash: "aaaaaaaa11111111", kind: "new", event: "chat_stream_complete", code: "", events: "1", cost: "0.001", ...fields });
	const thresholds = signUpAlertThresholds({});
	assert.deepEqual(thresholds, { signUps: 20, otherClients: 3 });
	assert.deepEqual(signUpAlertThresholds({ SIGN_UP_ALERT_SIGN_UPS: "50", SIGN_UP_ALERT_OTHER_CLIENTS: "0" }), { signUps: 50, otherClients: 0 });
	assert.deepEqual(signUpAlertThresholds({ SIGN_UP_ALERT_SIGN_UPS: "many", SIGN_UP_ALERT_OTHER_CLIENTS: "" }), { signUps: 20, otherClients: 3 });

	// A usual day: a handful of sign-ups, all from browsers. Nothing to say.
	const usual = summarizeSignUps([signUp({ events: "4" }), signUp({ country: "IN", client: "firefox/windows", events: "2" })], [use({ events: "30" })]);
	assert.deepEqual([usual.signUps, usual.otherClientSignUps, usual.newDevices, usual.newDeviceCalls], [6, 0, 1, 30]);
	assert.deepEqual(signUpAlertReasons(usual, thresholds), []);
	assert.equal(signUpAlertDue(null, usual, [], 0), false);

	// The day a program signed up devices: mostly one country, not a browser.
	const burstRows = [
		signUp({ country: "NL", client: "other", events: "36" }),
		signUp({ country: "NL", client: "chrome/linux" }),
		signUp({ events: "8" }),
		signUp({ country: "NL", client: "other", event: "register_rate_limited", code: "other_clients_cap", events: "40" }),
		signUp({ country: "DE", client: "firefox/windows", event: "register_rate_limited", code: "network_cap", events: "2" }),
	];
	const burstUse = [
		use({ device_hash: "bbbbbbbb22222222", events: "120", cost: "0.4" }),
		use({ device_hash: "cccccccc33333333", events: "70", cost: "0.1" }),
		use({ device_hash: "cccccccc33333333", event: "chat_cost_quota_denied", code: "new_device_cost_cap", events: "9", cost: "0" }),
		use({ device_hash: "dddddddd44444444", event: "chat_cost_quota_denied", code: "new_device_cost_cap", events: "3", cost: "0" }),
		// Our own test device: left out.
		use({ device_hash: "eeeeeeee55555555", events: "500", cost: "2" }),
	];
	const burst = summarizeSignUps(burstRows, burstUse, { testDeviceHashes: ["eeeeeeee"] });
	assert.deepEqual([burst.signUps, burst.otherClientSignUps, burst.refusedOtherClients, burst.refusedNetwork], [45, 36, 40, 2]);
	assert.deepEqual(burst.byCountry, [["NL", 37], ["US", 8]]);
	assert.deepEqual([burst.newDevices, burst.newDeviceCalls, burst.refusedNewDevices, burst.refusedNewDeviceCount, burst.refusedDay], [2, 190, 12, 2, 0]);
	assert.ok(Math.abs(burst.newDeviceCost - 0.5) < 1e-9);
	const reasons = signUpAlertReasons(burst, thresholds);
	assert.deepEqual(reasons, ["new_device_budget", "sign_ups", "other_clients"]);
	const email = buildSignUpAlert(burst, reasons, thresholds);
	assert.equal(email.subject, "Onhand Free is refusing new installs: their part of today's budget is used up");
	assert.match(email.text, /Refused for the new devices' part of the budget: 12 model calls from 2 devices\. Devices from before, and signed-in ones, are still answered\./);
	assert.match(email.text, /Sign-ups: 45 \(an email is sent from 20\)\n {2}from callers that are not a browser: 36 let through, 40 refused\n {2}refused for their network's daily limit: 2\n {2}by country: NL 37, US 8\n {2}by browser: other 36, chrome\/windows 8, chrome\/linux 1\n/);
	assert.match(email.text, /190 model calls from 2 devices, \$0\.50/);
	for (const hash of ["bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee"]) assert.equal(email.text.includes(hash), false, "the email names no device");
	// Each reason on its own, and the subject the first of them gives.
	const only = (fields) => ({ ...usual, ...fields });
	assert.deepEqual(signUpAlertReasons(only({ signUps: 20 }), thresholds), ["sign_ups"]);
	assert.deepEqual(signUpAlertReasons(only({ signUps: 19 }), thresholds), []);
	assert.deepEqual(signUpAlertReasons(only({ otherClientSignUps: 1, refusedOtherClients: 2 }), thresholds), ["other_clients"]);
	assert.deepEqual(signUpAlertReasons(only({ otherClientSignUps: 2 }), thresholds), []);
	assert.deepEqual(signUpAlertReasons(only({ signUps: 500, otherClientSignUps: 9 }), { signUps: 0, otherClients: 0 }), [], "0 turns a reason off");
	assert.deepEqual(signUpAlertReasons(only({ refusedDay: 1 }), { signUps: 0, otherClients: 0 }), ["day_budget"], "a refusal for the budget is always said");
	// The classifier's calls count as model calls: a new device's use, and a
	// refusal for either budget. Its refusals for other reasons are not the
	// budget's, even if a row of one were to come back.
	const classified = summarizeSignUps([signUp({ events: "2" })], [
		use({ device_hash: "ffffffff66666666", event: "decisions_response", events: "40", cost: "0.01" }),
		use({ device_hash: "ffffffff66666666", event: "decisions_denied", code: "new_device_cost_cap", events: "6", cost: "0" }),
		use({ device_hash: "gggggggg77777777", event: "decisions_denied", code: "new_device_cost_cap", events: "1", cost: "0" }),
		use({ device_hash: "hhhhhhhh88888888", kind: "", event: "decisions_denied", code: "daily_cost_cap", events: "4", cost: "0" }),
		use({ device_hash: "hhhhhhhh88888888", kind: "", event: "decisions_denied", code: "decisions_daily_cap", events: "90", cost: "0" }),
	]);
	assert.deepEqual([classified.newDevices, classified.newDeviceCalls, classified.refusedNewDevices, classified.refusedNewDeviceCount, classified.refusedDay, classified.refusedDayDevices], [1, 40, 7, 2, 4, 1]);
	assert.ok(Math.abs(classified.newDeviceCost - 0.01) < 1e-9);
	assert.deepEqual(signUpAlertReasons(classified, thresholds), ["day_budget", "new_device_budget"], "a classifier call refused for the budget is enough for an email");
	// The question asked of the usage data names both kinds of call, and only the budget's refusals.
	const asked = budgetUseSql("onhand_events");
	assert.match(asked, /blob1 IN \('chat_cost_quota_denied', 'decisions_denied'\) AND blob15 IN \('new_device_cost_cap', 'daily_cost_cap'\)/);
	assert.match(asked, /blob11 = 'new' AND blob1 IN \('chat_stream_complete', 'chat_response_complete', 'decisions_response'\)/);
	assert.equal(buildSignUpAlert(only({ signUps: 31 }), ["sign_ups"]).subject, "Onhand Free: 31 sign-ups in the last 24 hours");
	assert.equal(buildSignUpAlert(only({ otherClientSignUps: 3, refusedOtherClients: 4 }), ["other_clients"]).subject, "Onhand Free: sign-ups from outside a browser (3 let through, 4 refused)");
	assert.match(buildSignUpAlert(only({ refusedDay: 7, refusedDayDevices: 3 }), ["day_budget"]).text, /Refused for the whole day's budget: 7 model calls from 3 devices\./);

	// When an email is due: once, then daily while it lasts, sooner if it doubles or a new reason joins.
	const hour = 3_600_000;
	const sentAt = Date.parse("2026-11-03T03:17:00Z");
	const last = { at: sentAt, reasons: ["sign_ups"], signUps: 25 };
	assert.equal(signUpAlertDue(null, burst, reasons, sentAt), true);
	assert.equal(signUpAlertDue(last, only({ signUps: 30 }), ["sign_ups"], sentAt + hour), false);
	assert.equal(signUpAlertDue(last, only({ signUps: 50 }), ["sign_ups"], sentAt + hour), true, "doubled since the last email");
	assert.equal(signUpAlertDue(last, only({ signUps: 30 }), ["sign_ups", "other_clients"], sentAt + hour), true, "a reason the last email did not have");
	assert.equal(signUpAlertDue(last, only({ signUps: 30 }), ["sign_ups"], sentAt + 24 * hour), true, "still going a day later");
	assert.equal(signUpAlertDue(last, usual, [], sentAt + 24 * hour), false);

	// One whole check, with stand-ins for the queries, the note and the email.
	const setUp = ({ signUps = burstRows, usage = burstUse, failUse = false, failSend = false } = {}) => {
		const state = { sent: [], notes: new Map(), queries: 0 };
		return { state, args: {
			env: {}, dataset: "onhand_events", testDeviceHashes: ["eeeeeeee"],
			query: async (sql) => {
				state.queries += 1;
				assert.match(sql, /FROM onhand_events/);
				if (/register_success/.test(sql)) return signUps;
				if (failUse) throw new Error("query failed");
				return usage;
			},
			kv: { async get(key, type) { assert.equal(type, "json"); return state.notes.has(key) ? JSON.parse(state.notes.get(key)) : null; }, async put(key, value, options) { assert.ok(options.expirationTtl > 86_400); state.notes.set(key, value); } },
			send: async (message) => { if (failSend) throw new Error("send failed"); state.sent.push(message); },
		} };
	};
	const first = setUp();
	const now = new Date(sentAt);
	assert.deepEqual((await checkSignUps({ ...first.args, now })).sent, true);
	assert.equal(first.state.sent.length, 1);
	assert.deepEqual(JSON.parse(first.state.notes.get(SIGN_UP_ALERT_STATE_KEY)), { at: sentAt, reasons: ["new_device_budget", "sign_ups", "other_clients"], signUps: 45 });
	assert.equal((await checkSignUps({ ...first.args, now: new Date(sentAt + hour) })).sent, false, "the next hour says nothing new");
	assert.equal((await checkSignUps({ ...first.args, now: new Date(sentAt + 25 * hour) })).sent, true);
	assert.equal(first.state.sent.length, 2);
	// A quiet day sends nothing and notes nothing.
	const quiet = setUp({ signUps: [signUp({ events: "4" })], usage: [use({ events: "30" })] });
	assert.deepEqual(await checkSignUps({ ...quiet.args, now }).then((result) => [result.sent, result.reasons]), [false, []]);
	assert.deepEqual([quiet.state.sent.length, quiet.state.notes.size], [0, 0]);
	// The sign-up count stands when the second query fails.
	const half = setUp({ failUse: true });
	const halfResult = await checkSignUps({ ...half.args, now });
	assert.deepEqual([halfResult.sent, halfResult.reasons], [true, ["sign_ups", "other_clients"]]);
	// An email that did not go is tried again: nothing is noted.
	const unsent = setUp({ failSend: true });
	await assert.rejects(checkSignUps({ ...unsent.args, now }), /send failed/);
	assert.equal(unsent.state.notes.size, 0);
	// A note that cannot be read does not stop the email.
	const unread = setUp();
	unread.args.kv.get = async () => { throw new Error("kv down"); };
	assert.equal((await checkSignUps({ ...unread.args, now })).sent, true);
	console.log("Sign-up alert: counts, reasons, wording, when an email is due, and a whole check passed");
}

// --- The hourly look at refused model calls (model-call-alert.mjs) ----------
{
	const minute = 60_000;
	const hour = 60 * minute;
	const start = Date.parse("2026-11-03T03:17:00Z");
	// Rows as Analytics Engine answers them, `ago` minutes before the check.
	const calls = (ago, events, code = "", device = "aaaaaaaa11111111") => ({ minute: new Date(start - ago * minute).toISOString().slice(0, 16).replace("T", " ") + ":00", result: code ? "error" : "ok", code, device_hash: device, events: String(events) });
	const CREDIT = "account_credit_balance_exhausted";
	const reasonFor = (...rows) => modelCallAlertReason(summarizeModelCalls(rows));

	assert.equal(reasonFor(), "", "no calls, nothing to say");
	assert.equal(reasonFor(calls(5, 40)), "");
	// The credit runs out half-way through a busy hour: more calls were
	// answered in it than refused, and the email still goes.
	const outage = [calls(70, 90), calls(35, 60), calls(30, 2, CREDIT), calls(12, 9, CREDIT, "bbbbbbbb22222222"), calls(3, 6, CREDIT)];
	const numbers = summarizeModelCalls(outage);
	assert.deepEqual([numbers.answered, numbers.refused, numbers.refusedDevices, numbers.latestAnswered, numbers.latestRefused], [150, 17, 2, 0, 15]);
	assert.equal(modelCallAlertReason(numbers), "credit");
	// The order the rows come in does not matter.
	assert.deepEqual(summarizeModelCalls([...outage].reverse()), numbers);
	assert.equal(reasonFor(calls(4, 1, CREDIT)), "credit", "one reader at night is enough");
	assert.equal(reasonFor(calls(4, 1, "account_insufficient_quota")), "credit");
	assert.equal(reasonFor(calls(4, 1, "account_project_spend_limit_exceeded")), "limit");
	assert.equal(reasonFor(calls(4, 1, "account_key_refused")), "key");
	assert.equal(reasonFor(calls(40, 30, CREDIT), calls(4, 12)), "", "credit was added, and calls are answered again");
	assert.equal(reasonFor(calls(60, 20, "account_project_spend_limit_exceeded"), calls(30, 12), calls(4, 10, "account_key_refused")), "key", "the reason is the latest trouble's, not an earlier one's");
	// Rate limits pass: a few among answered calls say nothing, most calls do.
	assert.equal(reasonFor(calls(4, 2, "upstream_429")), "");
	assert.equal(reasonFor(calls(5, 20), calls(4, 3, "upstream_429"), calls(3, 8)), "");
	assert.equal(reasonFor(calls(20, 50), calls(4, 9, "upstream_429"), calls(3, 2)), "refused");
	// Errors that are not refusals are no sign of one, nor of an answer.
	for (const code of ["upstream_400", "upstream_500", "region_unavailable"]) assert.equal(reasonFor(calls(4, 50, code)), "", code);

	const asked = modelCallsSql("onhand_events");
	assert.match(asked, /FROM onhand_events\nWHERE timestamp >= NOW\(\) - INTERVAL '75' MINUTE\n {2}AND blob1 = 'chat_upstream_response'\n {2}AND blob5 = 'openai'/);

	const email = buildModelCallAlert(numbers, "credit", { timeZone: "America/New_York" });
	assert.equal(email.subject, "Onhand Free is down: its OpenAI account is out of credit");
	assert.match(email.text, /Refused by OpenAI: 17 model calls from 2 devices, the first at Nov 2, 9:47\sPM EST, the last at Nov 2, 10:14\sPM EST\n {2}as recorded: account_credit_balance_exhausted 17\nAnswered: 150 model calls, the last at Nov 2, 9:42\sPM EST\n/);
	assert.match(email.text, /Add credit: https:\/\/platform\.openai\.com\/settings\/organization\/billing\/overview/);
	assert.doesNotMatch(email.text, /aaaaaaaa|bbbbbbbb/, "the email names no device");
	const never = summarizeModelCalls([calls(4, 1, "account_key_refused")]);
	assert.match(buildModelCallAlert(never, "key").text, /Refused by OpenAI: 1 model call from 1 device, .*UTC\n.*\nAnswered: 0 model calls\n/);

	// Whole checks: one email, a day's rest, and a fresh start once it is over.
	const state = { rows: outage, sent: [], notes: new Map(), failSend: false };
	const check = (at) => checkModelCalls({
		dataset: "onhand_events", query: async () => state.rows, now: new Date(at),
		kv: {
			async get(key, type) { assert.equal(type, "json"); return state.notes.has(key) ? JSON.parse(state.notes.get(key)) : null; },
			async put(key, value, options) { assert.ok(options.expirationTtl > 86_400); state.notes.set(key, value); },
			async delete(key) { state.notes.delete(key); },
		},
		send: async (message) => { if (state.failSend) throw new Error("send failed"); state.sent.push(message.subject); },
	});
	state.failSend = true;
	await assert.rejects(check(start), /send failed/);
	assert.equal(state.notes.size, 0, "an email that did not go is tried again");
	state.failSend = false;
	assert.equal((await check(start)).sent, true);
	assert.deepEqual(JSON.parse(state.notes.get(MODEL_CALL_ALERT_STATE_KEY)), { at: start, reason: "credit" });
	assert.equal((await check(start + hour)).sent, false, "the next hour says nothing new");
	state.rows = [];
	await check(start + 2 * hour);
	assert.equal(state.notes.size, 1, "an hour without a question does not mean it is over");
	state.rows = outage;
	assert.equal((await check(start + 24 * hour)).sent, true, "still going a day later");
	state.rows = [calls(3, 4, "account_key_refused")];
	assert.equal((await check(start + 25 * hour)).sent, true, "another reason is news");
	state.rows = [calls(3, 12)];
	assert.deepEqual(await check(start + 26 * hour).then((result) => [result.sent, result.reason]), [false, ""]);
	assert.equal(state.notes.size, 0);
	state.rows = outage;
	assert.equal((await check(start + 27 * hour)).sent, true, "out of credit again on the same day");
	assert.equal(state.sent.length, 4);
	console.log("Model call alert: which refusals count, wording, when an email is due, and whole checks passed");
}
