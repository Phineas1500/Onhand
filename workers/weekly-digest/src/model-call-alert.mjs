// An email when OpenAI refuses Onhand Free's model calls: the account's credit
// or a spending limit is used up, its key is not accepted, or it is held back
// for its rate. Checked every hour beside the sign-ups (wrangler.toml);
// docs/FREE_TIER_OPS.md says what to do about one.
//
// The sign-up check only knows the refusals for Onhand's own budget, so without
// this one every question can fail and nothing says so. The email holds counts
// and times, and nothing that says who.

// A little more than the hour between two checks, so that no call is missed.
const WINDOW_MINUTES = 75;
// The state of the service is read from its latest calls, this many of them.
// Calls answered before the trouble began would hide it, and so would a count
// of the whole window.
const LATEST_CALLS = 10;
// Refusals for the account are certain and do not pass by themselves, so one
// is enough. Any other (a rate limit) has to come this often.
const OTHER_REFUSALS = 3;
// While it lasts, one email a day, and one sooner if the reason changes.
const REPEAT_AFTER_MS = 24 * 60 * 60 * 1000;
const STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MODEL_CALL_ALERT_STATE_KEY = "alert:model-calls";

// The Free service records a refusal of its account as "account_..."
// (accountRefusal in workers/free-tier/src/openai-upstream.mjs) and any other
// error by its status. Errors about one request (400, 404, 413) and OpenAI's
// own failures (5xx) are not refusals.
const OTHER_REFUSAL_CODES = new Set(["upstream_401", "upstream_402", "upstream_403", "upstream_429"]);
const ofAccount = (code) => String(code || "").startsWith("account_");

export function modelCallsSql(dataset) {
	return `
SELECT toStartOfMinute(timestamp) AS minute, blob3 AS result, blob15 AS code, blob14 AS device_hash, SUM(_sample_interval) AS events
FROM ${dataset}
WHERE timestamp >= NOW() - INTERVAL '${WINDOW_MINUTES}' MINUTE
  AND blob1 = 'chat_upstream_response'
  AND blob5 = 'openai'
GROUP BY minute, result, code, device_hash
ORDER BY minute DESC
LIMIT 5000`.trim();
}

const count = (value) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : 0; };
// Analytics Engine writes a time as "2026-12-31 00:46:00", in UTC.
const minuteMs = (value) => Date.parse(`${String(value || "").trim().replace(" ", "T").replace(/Z$/, "")}Z`);

export function summarizeModelCalls(rows = []) {
	const calls = rows
		.map((row) => ({ at: minuteMs(row.minute), code: String(row.code || ""), device: row.device_hash, events: count(row.events),
			answered: row.result === "ok", refused: row.result !== "ok" && (ofAccount(row.code) || OTHER_REFUSAL_CODES.has(row.code)) }))
		.filter((call) => Number.isFinite(call.at) && call.events > 0 && (call.answered || call.refused))
		.sort((a, b) => b.at - a.at);
	const sum = (list) => list.reduce((total, call) => total + call.events, 0);
	const answered = calls.filter((call) => call.answered);
	const refused = calls.filter((call) => call.refused);
	// Whole minutes, newest first, until they hold enough calls.
	const latest = [];
	for (const call of calls) {
		if (sum(latest) >= LATEST_CALLS && call.at !== latest.at(-1).at) break;
		latest.push(call);
	}
	// Refusals by code: the account's first, then the most common.
	const byCode = (list) => {
		const codes = new Map();
		for (const call of list) codes.set(call.code, (codes.get(call.code) || 0) + call.events);
		return [...codes].sort((a, b) => ofAccount(b[0]) - ofAccount(a[0]) || b[1] - a[1] || a[0].localeCompare(b[0]));
	};
	const latestRefused = latest.filter((call) => call.refused);
	return {
		answered: sum(answered),
		refused: sum(refused),
		refusedDevices: new Set(refused.map((call) => call.device)).size,
		codes: byCode(refused),
		firstRefusedAt: refused.at(-1)?.at ?? null,
		lastRefusedAt: refused[0]?.at ?? null,
		lastAnsweredAt: answered[0]?.at ?? null,
		latestAnswered: sum(latest.filter((call) => call.answered)),
		latestRefused: sum(latestRefused),
		// What is wrong now: the window may hold an earlier trouble too.
		latestCode: byCode(latestRefused)[0]?.[0] || "",
	};
}

// Why an email is due: "credit", "limit", "key" or "refused"; "" for none.
export function modelCallAlertReason(numbers) {
	if (numbers.latestRefused <= numbers.latestAnswered) return "";
	if (!ofAccount(numbers.latestCode)) return numbers.latestRefused >= OTHER_REFUSALS ? "refused" : "";
	if (numbers.latestCode === "account_key_refused") return "key";
	return numbers.latestCode.endsWith("_limit_exceeded") ? "limit" : "credit";
}

// previous: what the last email was sent for ({ at, reason }).
export function modelCallAlertDue(previous, reason, now = Date.now()) {
	if (!reason) return false;
	return !previous || !Number.isFinite(previous.at) || now - previous.at >= REPEAT_AFTER_MS || previous.reason !== reason;
}

const SUBJECTS = {
	credit: "Onhand Free is down: its OpenAI account is out of credit",
	limit: "Onhand Free is down: its OpenAI account reached a spending limit",
	key: "Onhand Free is down: OpenAI does not accept its key",
	refused: "Onhand Free: OpenAI is refusing most of its model calls",
};
const NEXT_STEPS = {
	credit: "Add credit: https://platform.openai.com/settings/organization/billing/overview",
	limit: "Raise the limit, or wait for its reset: https://platform.openai.com/settings/organization/limits",
	key: "Check the key: https://platform.openai.com/api-keys",
	refused: "upstream_429 is a rate limit: https://platform.openai.com/settings/organization/limits",
};
const plural = (number, one, many = `${one}s`) => `${number.toLocaleString("en-US")} ${number === 1 ? one : many}`;

export function buildModelCallAlert(numbers, reason, { timeZone = "UTC" } = {}) {
	const time = (at) => new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(at);
	const lines = [
		`The last ${WINDOW_MINUTES} minutes of Onhand Free.`,
		"",
		`Refused by OpenAI: ${plural(numbers.refused, "model call")} from ${plural(numbers.refusedDevices, "device")}, the first at ${time(numbers.firstRefusedAt)}, the last at ${time(numbers.lastRefusedAt)}`,
		`  as recorded: ${numbers.codes.map(([code, number]) => `${code} ${number}`).join(", ")}`,
		`Answered: ${plural(numbers.answered, "model call")}${numbers.lastAnsweredAt === null ? "" : `, the last at ${time(numbers.lastAnsweredAt)}`}`,
		"",
		NEXT_STEPS[reason],
		"More: docs/FREE_TIER_OPS.md, \"OpenAI refuses the service\".",
	];
	return { subject: SUBJECTS[reason], text: lines.join("\n") };
}

// One check, with the same query, kv and send as checkSignUps. The note is
// written after the email has gone, so a failed send is tried again the next
// hour. It is removed once calls are answered again: the next time the credit
// runs out is news, even on the same day.
export async function checkModelCalls({ dataset, query, kv, send, now = new Date(), timeZone = "UTC" }) {
	const numbers = summarizeModelCalls(await query(modelCallsSql(dataset)));
	const reason = modelCallAlertReason(numbers);
	let previous = null;
	try { previous = kv ? await kv.get(MODEL_CALL_ALERT_STATE_KEY, "json") : null; } catch {}
	if (!modelCallAlertDue(previous, reason, now.getTime())) {
		if (previous && !reason && numbers.latestAnswered > 0) await kv.delete(MODEL_CALL_ALERT_STATE_KEY);
		return { sent: false, reason, numbers };
	}
	const { subject, text } = buildModelCallAlert(numbers, reason, { timeZone });
	await send({ subject, text });
	if (kv) await kv.put(MODEL_CALL_ALERT_STATE_KEY, JSON.stringify({ at: now.getTime(), reason }), { expirationTtl: STATE_TTL_SECONDS });
	return { sent: true, reason, numbers, subject };
}
