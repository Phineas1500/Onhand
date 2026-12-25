import assert from "node:assert/strict";
import { classifyQuotaRows, evaluateChecks, findLikelyTestDevices, summarizeSignUpDays, summarizeUsageDevices } from "./run-free-tier-ops-report.mjs";
import { usageDevicesSql } from "./lib/free-tier-usage.mjs";

// Worker rows carry the Free token hash; extension rows carry the diagnostics client hash.
const worker = (device, session, turn, events, extra = {}) => ({
	device_hash: device, source: "free-tier", event: "chat_stream_complete", ai_provider: "unknown", ai_model: "unknown",
	turn_id: turn, session_id: session, user_agent: "chrome", events: String(events),
	first_seen: "2026-10-08 01:00:00", last_seen: "2026-10-08 01:05:00", ...extra,
});
const extension = (device, source, event, session, turn) => ({
	device_hash: device, source, event, ai_provider: "onhand-free", ai_model: "gpt-6-luna",
	turn_id: turn, session_id: session, user_agent: "chrome", events: "1",
	first_seen: "2026-10-08 01:00:00", last_seen: "2026-10-08 01:05:00",
});

const rows = [
	// Trajectory run in a fresh profile: only the extension's prompt rows carry the test tag.
	worker("w-trajectory", "session_a", "turn_a", 79),
	extension("e-trajectory", "extension", "session_started", "session_a", "unknown"),
	extension("e-trajectory", "extension-agent-trajectory", "prompt_succeeded", "session_a", "turn_a"),
	// Prompt eval: the source has a variant suffix.
	worker("w-eval", "session_b", "turn_b", 37),
	extension("e-eval", "extension-prompt-eval:baseline", "prompt_succeeded", "session_b", "turn_b"),
	// A script calling the Worker directly.
	worker("w-script", "", "unknown", 1, { event: "chat_response_complete", user_agent: "other" }),
	// A real user: one install under two hashes.
	worker("w-user", "session_c", "turn_c", 12),
	extension("e-user", "extension", "session_started", "session_c", "unknown"),
	extension("e-user", "extension", "prompt_succeeded", "session_c", "turn_c"),
	// A real voice turn is a product source, not a test.
	worker("w-voice", "session_d", "turn_d", 5),
	extension("e-voice", "extension-live-voice", "prompt_succeeded", "session_d", "turn_d"),
	// A real install that updated but never asked anything.
	extension("e-idle", "extension", "extension_updated", "", "unknown"),
	// A test profile's install event shares the client hash with its tagged turns.
	extension("e-trajectory", "extension", "extension_installed", "", "unknown"),
];

const testDevices = findLikelyTestDevices(rows);
for (const hash of ["w-trajectory", "e-trajectory", "w-eval", "e-eval", "w-script"]) assert.ok(testDevices.has(hash), `${hash} is a test device`);
for (const hash of ["w-user", "e-user", "w-voice", "e-voice"]) assert.ok(!testDevices.has(hash), `${hash} is a real device`);

const [usage] = summarizeUsageDevices(rows, [], 7);
assert.equal(usage.raw_free_tier_devices, 6, "the two hashes of one install count once");
assert.equal(usage.excluded_likely_test_devices, 3);
assert.equal(usage.estimated_non_test_free_tier_devices, 3);
assert.equal(usage.non_test_worker_chat_devices, 2);
assert.equal(usage.non_test_worker_chat_completions, 17);
assert.equal(usage.excluded_test_worker_chat_completions, 117);
assert.equal(usage.non_test_extension_prompt_succeeded_devices, 1);

// An unpacked build of the extension marks its events, whatever its source
// says. Its Worker rows carry no mark and are tied to it by turn and session.
{
	const devRows = [
		worker("w-dev", "session_dev", "turn_dev", 40),
		{ ...extension("e-dev", "extension", "prompt_succeeded", "session_dev", "turn_dev"), dev_build: "1" },
		{ ...extension("e-dev", "extension", "extension_active", "", "unknown"), dev_build: 1 },
		worker("w-store", "session_store", "turn_store", 3),
		{ ...extension("e-store", "extension", "prompt_succeeded", "session_store", "turn_store"), dev_build: "0" },
		// A store install that is only still there counts as a Free install.
		{ ...extension("e-quiet", "extension", "extension_active", "", "unknown"), dev_build: 0 },
	];
	const devDevices = findLikelyTestDevices(devRows);
	assert.deepEqual([...devDevices].sort(), ["e-dev", "w-dev"]);
	const [devUsage] = summarizeUsageDevices(devRows, [], 7);
	assert.equal(devUsage.estimated_non_test_free_tier_devices, 2);
	assert.equal(devUsage.excluded_test_worker_chat_completions, 40);
	const sql = usageDevicesSql({ dataset: "onhand_events", days: 7 });
	assert.match(sql, /MAX\(double19\) AS dev_build/);
	assert.match(sql, /'extension_active'/);
}

// Firefox chat calls logged as "other" are not a script when the install's
// Decisions or extension calls carry the real browser.
assert.match(usageDevicesSql({ dataset: "onhand_events", days: 7 }), /'decisions_response'/);
const firefoxTestDevices = findLikelyTestDevices([
	worker("w-firefox", "session_f", "turn_f", 28, { user_agent: "other" }),
	worker("w-firefox", "session_f", "turn_f", 7, { event: "decisions_response", user_agent: "firefox/windows" }),
	worker("w-firefox-linked", "session_g", "turn_g", 8, { user_agent: "other" }),
	{ ...extension("e-firefox-linked", "extension", "prompt_succeeded", "session_g", "turn_g"), user_agent: "firefox/windows" },
	worker("w-script", "", "unknown", 1, { event: "chat_response_complete", user_agent: "other" }),
]);
for (const hash of ["w-firefox", "w-firefox-linked", "e-firefox-linked"]) assert.ok(!firefoxTestDevices.has(hash), `${hash} is a real Firefox device`);
assert.ok(firefoxTestDevices.has("w-script"));

// A known hash still marks its install, and the cap hits of tagged test devices are not health alerts.
assert.ok(findLikelyTestDevices(rows, ["e-user"]).has("w-user"));
// A script is not a user, but its cap hits still alert.
const alertTestDevices = findLikelyTestDevices(rows, [], { scripts: false });
assert.ok(!alertTestDevices.has("w-script"));
const quota = classifyQuotaRows(
	[
		{ source: "free-tier", event: "chat_quota_denied", device_hash: "w-trajectory", events: "2" },
		{ source: "free-tier", event: "chat_quota_denied", device_hash: "w-user", events: "1" },
		{ source: "free-tier", event: "chat_quota_denied", device_hash: "w-script", events: "1" },
	],
	[...alertTestDevices],
);
assert.deepEqual(quota.map((row) => row.classification), ["test_device_quota_denial", "health_quota_denial", "health_quota_denial"]);

// Sign-ups by day, and the two checks on them.
{
	const signUp = (day, fields) => ({ day: `${day} 00:00:00`, country: "US", user_agent: "chrome/windows", event: "register_success", error_code: "", events: "1", ...fields });
	const signUps = [
		signUp("2026-11-03", { country: "NL", user_agent: "other", events: "36" }),
		signUp("2026-11-03", { events: "8" }),
		signUp("2026-11-03", { country: "NL", user_agent: "chrome/linux" }),
		signUp("2026-11-03", { country: "NL", user_agent: "other", event: "register_rate_limited", error_code: "other_clients_cap", events: "40" }),
		signUp("2026-11-03", { country: "DE", event: "register_rate_limited", error_code: "network_cap", events: "2" }),
		// From before refusals said why: a network's limit.
		signUp("2026-11-02", { event: "register_rate_limited", events: "3" }),
		signUp("2026-11-02", { country: "CN", event: "register_denied", error_code: "region_unavailable", events: "4" }),
		signUp("2026-11-02", { events: "6" }),
		signUp("2026-11-02", { user_agent: "unknown" }),
	];
	const days = summarizeSignUpDays(signUps);
	assert.deepEqual(days, [
		{ day: "2026-11-03", sign_ups: 45, other_client_sign_ups: 36, refused_other_clients: 40, refused_network: 2, refused_region: 0, top_country: "NL", top_country_sign_ups: 37 },
		{ day: "2026-11-02", sign_ups: 7, other_client_sign_ups: 1, refused_other_clients: 0, refused_network: 3, refused_region: 4, top_country: "US", top_country_sign_ups: 7 },
	]);
	assert.deepEqual(summarizeSignUpDays(undefined), []);
	const checked = (rows, thresholds = {}) => Object.fromEntries(evaluateChecks({ plan: { days: 2 }, sections: { sign_ups: rows } },
		{ maxSignUpsPerDay: 20, maxOtherClientSignUps: 0, ...thresholds }).map((check) => [check.metric, [check.status, check.actual]]));
	const burst = checked(signUps);
	assert.deepEqual(burst.most_sign_ups_in_a_day, ["warn", 45], "the busiest day of the range, not their sum");
	assert.deepEqual(burst.other_client_sign_ups, ["warn", 37]);
	const usual = checked([signUp("2026-11-01", { events: "6" }), signUp("2026-10-31", { events: "20" })]);
	assert.deepEqual([usual.most_sign_ups_in_a_day, usual.other_client_sign_ups], [["ok", 20], ["ok", 0]]);
	assert.deepEqual(checked(signUps, { maxSignUpsPerDay: 100, maxOtherClientSignUps: 60 }).most_sign_ups_in_a_day, ["ok", 45]);
	assert.deepEqual(checked([]).most_sign_ups_in_a_day, ["ok", 0]);
}

console.log("free-tier ops report regressions passed");
