// Builds the weekly Onhand Free digest from Analytics Engine usage rows.
// Kept separate from index.mjs so Node tests can run it without the Workers
// email module.
import { featureUsageSql, findLikelyTestDevices, summarizeFeatureUse, summarizeRealInstalls, usageDevicesSql } from "../../../scripts/lib/free-tier-usage.mjs";

const DAY_MS = 86_400_000;
// Five weeks of history tells new installs from returning ones.
const LOOKBACK_DAYS = 35;
const MAX_LISTED = 25;

export function digestSql(dataset) {
	return usageDevicesSql({ dataset, days: LOOKBACK_DAYS });
}

export function featureDigestSql(dataset) {
	return featureUsageSql({ dataset, days: 7 });
}

// What each feature_used name means (ONHAND_FEATURE_NAMES in browser-runtime.ts).
export const FEATURE_LABELS = {
	ask_starter: "asked a starter question",
	ask_followup: "sent the suggested follow-up",
	ask_context_menu: "used right-click Explain",
	ask_web_search: "tapped Search the web under an answer",
	ask_learning: "asked in Learning Mode",
	ask_attachment: "asked with a file attached",
	ask_selection: "asked about selected text",
	ask_on_pdf: "asked on a PDF",
	ask_on_doc: "asked on a Google Doc",
	voice_started: "started voice",
	learning_on: "turned Learning Mode on",
	learning_off: "turned Learning Mode off",
	answer_copied: "copied an answer",
	mark_jumped: "jumped to a highlight",
	notes_copied: "copied notes",
	notes_downloaded: "downloaded notes",
	rating_shown: "saw the rating prompt",
	rating_clicked: "clicked Rate Onhand",
	rating_snoozed: "clicked Not now on the rating prompt",
	feedback_opened: "opened Not helpful on an answer",
	feedback_sent: "sent Not helpful feedback",
	chatgpt_notice_shown: "saw the notice about Onhand in ChatGPT",
	chatgpt_notice_clicked: "clicked Add to ChatGPT",
	chatgpt_notice_dismissed: "clicked Not now on the ChatGPT notice",
	usage_more_shown: "was offered more Onhand Free calls near the account limit",
	usage_more_added: "added more Onhand Free calls for the day",
	plan_asked: "was asked whether they would pay for more usage",
	plan_no: "answered: would not pay",
	plan_usd5: "answered: would pay $5 a month",
	plan_usd10: "answered: would pay $10 a month",
	plan_usd20: "answered: would pay $20 a month",
	plan_usd20_plus: "answered: would pay over $20 a month",
	plan_skipped: "skipped the question about paying",
	// Another AI app used Onhand through the connector (connector.js, usageFeatureName).
	...Object.fromEntries(
		[
			["read", "read a page"],
			["highlight", "highlighted a page"],
			["tabs", "listed the open pages"],
		].flatMap(([tool, did]) =>
			[
				["claude", "Claude"],
				["chatgpt", "ChatGPT"],
				["claude_code", "Claude Code"],
				["codex", "Codex"],
				["other", "another app"],
			].map(([app, name]) => [`connector_${tool}_${app}`, `${name} ${did} through the connector`]),
		),
	),
};

function featureLines(features) {
	if (!features.length) return ["Features used: none recorded this week (Onhand 0.4.18 and later send these, from installs that share usage data).", ""];
	const lines = ["Features used (installs, times):"];
	for (const { feature, installs, uses } of features) lines.push(`- ${FEATURE_LABELS[feature] || feature}: ${installs} ${installs === 1 ? "install" : "installs"}, ${uses} ${uses === 1 ? "time" : "times"}`);
	lines.push("");
	return lines;
}

// Analytics Engine timestamps are UTC without a zone: "2026-10-18 07:55:14".
function parseTimestamp(value) {
	const time = Date.parse(`${String(value || "").replace(" ", "T")}Z`);
	return Number.isFinite(time) ? time : 0;
}

function tally(installs, key) {
	const counts = new Map();
	for (const install of installs) {
		const values = [...install[key]];
		for (const value of values.length ? values : ["unknown"]) counts.set(value, (counts.get(value) || 0) + 1);
	}
	return [...counts].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).map(([value, count]) => `${value} ${count}`).join(", ") || "none";
}

function activity(install) {
	const steps = [];
	if (install.events.has("extension_installed")) steps.push("installed");
	if (install.events.has("extension_updated")) steps.push("updated");
	if (install.events.has("sidepanel_opened")) steps.push("opened the panel");
	if (install.events.has("register_success")) steps.push("registered");
	if (install.questions || install.answers) steps.push("asked");
	if (!steps.length && install.events.has("extension_active")) return "still installed";
	return steps.join(", ") || "seen";
}

// "Not helpful" reports readers sent on answers (handleAnswerFeedback in the
// free-tier Worker). They carry no install, so they cannot be matched to the
// installs above; reports from unpacked builds are ours and are left out.
export const ANSWER_FEEDBACK_REASON_LABELS = {
	wrong: "wrong or made up",
	off_topic: "didn't answer the question",
	unclear: "hard to follow",
	marks: "highlights were off",
	slow: "too slow",
	other: "something else",
};

function answerFeedbackLines(reports) {
	const real = reports.filter((report) => !report.dev_build);
	if (!real.length) return ["Answers marked not helpful: none this week.", ""];
	const counts = new Map();
	for (const report of real) counts.set(report.reason, (counts.get(report.reason) || 0) + 1);
	const lines = [
		`Answers marked not helpful: ${real.length}`,
		`Reasons: ${[...counts].sort((a, b) => b[1] - a[1]).map(([reason, count]) => `${ANSWER_FEEDBACK_REASON_LABELS[reason] || reason} ${count}`).join(", ")}`,
	];
	for (const report of real) {
		const tools = Array.isArray(report.activity_summary) ? report.activity_summary : [];
		const failed = tools.filter((tool) => tool.state === "error").length;
		const details = [
			report.ai_model,
			report.page_kind,
			report.learning_mode ? "Learning Mode" : "",
			report.duration_ms ? `${Math.round(report.duration_ms / 1000)} s` : "",
			tools.length ? `${tools.length} tool ${tools.length === 1 ? "step" : "steps"}${failed ? `, ${failed} failed` : ""}` : "",
			report.tool_failure_reasons,
			report.extension_version,
			report.country,
		].filter(Boolean).join(", ");
		lines.push(`- ${String(report.received_at || "").slice(0, 10)}  ${ANSWER_FEEDBACK_REASON_LABELS[report.reason] || report.reason}${details ? ` (${details})` : ""}${report.comment ? `: "${report.comment}"` : ""}`);
	}
	lines.push("");
	return lines;
}

// Answers from the uninstall survey (website/uninstalled.html).
export const UNINSTALL_REASON_LABELS = {
	not_working: "didn't work on their page or PDF",
	answers: "answers not good enough",
	slow: "too slow",
	unclear: "not sure what to use it for",
	setup: "setup was confusing",
	limit: "ran out of Free questions",
	privacy: "privacy worries",
	trying: "only trying it out",
	other: "something else",
};
export const QUESTION_BUCKET_LABELS = { 0: "0 questions", 1: "1 question", "2-5": "2-5 questions", "6+": "6+ questions" };

function feedbackLines(feedback) {
	if (!feedback.length) return ["Uninstall survey: no answers this week.", ""];
	const counts = new Map();
	for (const answer of feedback) counts.set(answer.reason, (counts.get(answer.reason) || 0) + 1);
	const lines = [
		`Uninstall survey: ${feedback.length} ${feedback.length === 1 ? "answer" : "answers"}`,
		`Reasons: ${[...counts].sort((a, b) => b[1] - a[1]).map(([reason, count]) => `${UNINSTALL_REASON_LABELS[reason] || reason} ${count}`).join(", ")}`,
	];
	for (const answer of feedback) {
		const details = [answer.browser, answer.setup, QUESTION_BUCKET_LABELS[answer.questions], answer.extension_version, answer.country].filter(Boolean).join(", ");
		lines.push(`- ${String(answer.received_at || "").slice(0, 10)}  ${UNINSTALL_REASON_LABELS[answer.reason] || answer.reason}${details ? ` (${details})` : ""}${answer.comment ? `: "${answer.comment}"` : ""}`);
		// They left an address to be written back to.
		if (answer.email) lines.push(`  Write back to: ${answer.email}`);
	}
	lines.push("");
	return lines;
}

export function buildDigest(rows, { now = new Date(), testDeviceHashes = [], feedback = [], answerFeedback = [], featureRows = [] } = {}) {
	const { installs, testInstalls, testAnswers } = summarizeRealInstalls(rows, testDeviceHashes);
	const weekStart = now.getTime() - 7 * DAY_MS;
	const day = (time) => new Date(time).toISOString().slice(0, 10);
	const active = installs.filter((install) => parseTimestamp(install.lastSeen) >= weekStart);
	const fresh = new Set(installs.filter((install) => parseTimestamp(install.firstSeen) >= weekStart));
	const answered = active.filter((install) => install.answers > 0 || install.questions > 0);
	const used = active.filter((install) => parseTimestamp(install.lastUsed) >= weekStart);
	const chromeos = active.filter((install) => install.os.has("chromeos"));
	const subject = `Onhand Free, ${day(weekStart)} to ${day(now.getTime())}: ${fresh.size} new, ${answered.length} asked`;
	const lines = [
		`Onhand Free, ${day(weekStart)} to ${day(now.getTime())} (UTC)`,
		"",
		`Real installs seen this week: ${active.length} (new this week: ${fresh.size})`,
		`Opened Onhand, set it up or asked: ${used.length}. Only still installed: ${active.length - used.length}`,
		`Asked at least one question: ${answered.length} (answers: ${active.reduce((sum, install) => sum + install.answers, 0)}, questions: ${active.reduce((sum, install) => sum + install.questions, 0)})`,
		`On ChromeOS: ${chromeos.length} seen, ${chromeos.filter((install) => answered.includes(install)).length} asked`,
		"",
		`By OS: ${tally(active, "os")}`,
		`By country: ${tally(active, "countries")}`,
		`By version: ${tally(active, "versions")}`,
		"",
	];
	if (active.length) {
		lines.push("Installs (first seen, OS, country, version, what they did):");
		for (const install of active.slice(-MAX_LISTED).reverse()) {
			const os = [...install.os].join("/") || "unknown OS";
			const country = [...install.countries].join("/") || "--";
			const version = [...install.versions].join("/") || "--";
			const counts = install.answers || install.questions ? ` (${install.questions} questions, ${install.answers} answers)` : "";
			lines.push(`- ${install.firstSeen.slice(0, 10)}${fresh.has(install) ? " NEW" : ""}  ${os}  ${country}  ${version}  ${activity(install)}${counts}`);
		}
		if (active.length > MAX_LISTED) lines.push(`  ...and ${active.length - MAX_LISTED} more`);
		lines.push("");
	}
	lines.push(...featureLines(summarizeFeatureUse(featureRows, findLikelyTestDevices(rows, testDeviceHashes))));
	lines.push(...answerFeedbackLines(answerFeedback));
	lines.push(...feedbackLines(feedback));
	lines.push(
		`Left out as tests: ${testInstalls} installs, ${testAnswers} answers.`,
		"",
		"OS is known for events since 2026-10-18; older ones show \"unknown OS\". Installs that never pick Onhand Free, or whose network blocks it, don't appear here: compare with installs in the Chrome Web Store dashboard.",
		"\"Only still installed\" counts the once-a-day event Onhand 0.5.0 and later send while the browser runs, and automatic updates. Older versions are seen only when they do something.",
		"Full report: npm run ops:free-tier -- --days=7",
	);
	return { subject, text: lines.join("\n") };
}
