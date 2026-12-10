// Regressions for the weekly Onhand Free digest (workers/weekly-digest).
import assert from "node:assert/strict";
import { buildDigest } from "../workers/weekly-digest/src/digest.mjs";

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
