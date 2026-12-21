// An email when sign-ups to Onhand Free jump, or when the service starts
// refusing questions for the day's budget. Checked every hour (wrangler.toml);
// docs/FREE_TIER_OPS.md says what to do about one.
//
// A program that signs up devices looks like this from here: far more
// sign-ups in a day than usual, most from a caller that is not a browser.
// The email holds counts by country and by kind of browser, and nothing that
// says who: no address, no device.

const WINDOW_HOURS = 24;
// Sign-ups in 24 hours from which an email is sent (SIGN_UP_ALERT_SIGN_UPS),
// and sign-ups tried from callers that are not a browser, let through or not
// (SIGN_UP_ALERT_OTHER_CLIENTS). 0 turns that reason off.
const DEFAULT_SIGN_UPS = 20;
const DEFAULT_OTHER_CLIENTS = 3;
// While a reason lasts, one email a day, and one sooner if sign-ups have
// doubled since the last or a new reason has joined.
const REPEAT_AFTER_MS = 24 * 60 * 60 * 1000;
const STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_LISTED = 8;
export const SIGN_UP_ALERT_STATE_KEY = "alert:sign-ups";

// Sign-ups and refused sign-ups, by country and kind of browser.
export function signUpsSql(dataset) {
	return `
SELECT blob6 AS country, blob8 AS client, blob1 AS event, blob15 AS code, SUM(_sample_interval) AS events
FROM ${dataset}
WHERE timestamp >= NOW() - INTERVAL '${WINDOW_HOURS}' HOUR
  AND blob1 IN ('register_success', 'register_rate_limited')
GROUP BY country, client, event, code
ORDER BY events DESC
LIMIT 1000`.trim();
}

// What new devices used (the Free service marks their model calls "new"), and
// every model call refused for a budget: the new devices' part of the day, or
// the whole day. Both kinds of model call count: answers, and the short
// classifier calls made before them (the Free service's Decisions endpoint),
// which has refusals of its own for other reasons.
const BUDGET_CODES = ["new_device_cost_cap", "daily_cost_cap"];
const REFUSED_EVENTS = ["chat_cost_quota_denied", "decisions_denied"];
const ANSWERED_EVENTS = ["chat_stream_complete", "chat_response_complete", "decisions_response"];
const quoted = (values) => values.map((value) => `'${value}'`).join(", ");
export function budgetUseSql(dataset) {
	return `
SELECT blob14 AS device_hash, blob11 AS kind, blob1 AS event, blob15 AS code, SUM(_sample_interval) AS events, SUM(_sample_interval * double10) AS cost
FROM ${dataset}
WHERE timestamp >= NOW() - INTERVAL '${WINDOW_HOURS}' HOUR
  AND ((blob1 IN (${quoted(REFUSED_EVENTS)}) AND blob15 IN (${quoted(BUDGET_CODES)}))
    OR (blob11 = 'new' AND blob1 IN (${quoted(ANSWERED_EVENTS)})))
GROUP BY device_hash, kind, event, code
ORDER BY events DESC
LIMIT 5000`.trim();
}

const count = (value) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : 0; };
const notABrowser = (client) => client === "other" || client === "unknown";

function tally(rows, key) {
	const counts = new Map();
	for (const row of rows) counts.set(String(row[key] || "") || "unknown", (counts.get(String(row[key] || "") || "unknown") || 0) + count(row.events));
	return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// The numbers the email gives. Our own test devices' model calls are left out
// (testDeviceHashes: whole hashes or their first characters).
export function summarizeSignUps(signUpRows = [], useRows = [], { testDeviceHashes = [] } = {}) {
	const made = signUpRows.filter((row) => row.event === "register_success");
	const refused = signUpRows.filter((row) => row.event === "register_rate_limited");
	const sum = (rows) => rows.reduce((total, row) => total + count(row.events), 0);
	const ours = (row) => testDeviceHashes.some((hash) => hash && String(row.device_hash || "").startsWith(hash));
	const use = useRows.filter((row) => !ours(row));
	const answered = use.filter((row) => row.kind === "new" && ANSWERED_EVENTS.includes(row.event));
	const denied = (code) => use.filter((row) => REFUSED_EVENTS.includes(row.event) && row.code === code);
	return {
		signUps: sum(made),
		otherClientSignUps: sum(made.filter((row) => notABrowser(row.client))),
		refusedOtherClients: sum(refused.filter((row) => row.code === "other_clients_cap")),
		refusedNetwork: sum(refused.filter((row) => row.code !== "other_clients_cap")),
		byCountry: tally(made, "country"),
		byClient: tally(made, "client"),
		newDevices: new Set(answered.map((row) => row.device_hash)).size,
		newDeviceCalls: sum(answered),
		newDeviceCost: answered.reduce((total, row) => total + count(row.cost), 0),
		refusedNewDevices: sum(denied("new_device_cost_cap")),
		refusedNewDeviceCount: new Set(denied("new_device_cost_cap").map((row) => row.device_hash)).size,
		refusedDay: sum(denied("daily_cost_cap")),
		refusedDayDevices: new Set(denied("daily_cost_cap").map((row) => row.device_hash)).size,
	};
}

export function signUpAlertThresholds(env = {}) {
	const read = (name, fallback) => { const number = Number(env[name]); return env[name] !== undefined && env[name] !== "" && Number.isFinite(number) && number >= 0 ? number : fallback; };
	return { signUps: read("SIGN_UP_ALERT_SIGN_UPS", DEFAULT_SIGN_UPS), otherClients: read("SIGN_UP_ALERT_OTHER_CLIENTS", DEFAULT_OTHER_CLIENTS) };
}

// Why an email is due, most serious first; none: nothing to say.
export function signUpAlertReasons(numbers, thresholds = signUpAlertThresholds()) {
	const reasons = [];
	if (numbers.refusedDay > 0) reasons.push("day_budget");
	if (numbers.refusedNewDevices > 0) reasons.push("new_device_budget");
	if (thresholds.signUps > 0 && numbers.signUps >= thresholds.signUps) reasons.push("sign_ups");
	if (thresholds.otherClients > 0 && numbers.otherClientSignUps + numbers.refusedOtherClients >= thresholds.otherClients) reasons.push("other_clients");
	return reasons;
}

// previous: what the last email was sent for ({ at, reasons, signUps }).
export function signUpAlertDue(previous, numbers, reasons, now = Date.now()) {
	if (!reasons.length) return false;
	if (!previous || !Number.isFinite(previous.at) || now - previous.at >= REPEAT_AFTER_MS) return true;
	if (reasons.some((reason) => !(previous.reasons || []).includes(reason))) return true;
	return numbers.signUps >= 2 * Math.max(1, count(previous.signUps));
}

const plural = (number, one, many = `${one}s`) => `${number.toLocaleString("en-US")} ${number === 1 ? one : many}`;
const listed = (pairs) => {
	const shown = pairs.slice(0, MAX_LISTED).map(([name, number]) => `${name} ${number}`);
	const rest = pairs.slice(MAX_LISTED).reduce((total, [, number]) => total + number, 0);
	return [...shown, ...(rest ? [`others ${rest}`] : [])].join(", ") || "none";
};
const dollars = (value) => `$${value < 0.995 ? value.toFixed(2) : value.toFixed(value < 10 ? 2 : 0)}`;

export function buildSignUpAlert(numbers, reasons, thresholds = signUpAlertThresholds()) {
	const subject = reasons[0] === "day_budget" ? `Onhand Free is refusing questions: today's budget is used up`
		: reasons[0] === "new_device_budget" ? `Onhand Free is refusing new installs: their part of today's budget is used up`
		: reasons[0] === "sign_ups" ? `Onhand Free: ${plural(numbers.signUps, "sign-up")} in the last ${WINDOW_HOURS} hours`
		: `Onhand Free: sign-ups from outside a browser (${numbers.otherClientSignUps} let through, ${numbers.refusedOtherClients} refused)`;
	const lines = [`The last ${WINDOW_HOURS} hours of Onhand Free.`, ""];
	if (reasons.includes("day_budget")) lines.push(`Refused for the whole day's budget: ${plural(numbers.refusedDay, "model call")} from ${plural(numbers.refusedDayDevices, "device")}. Every reader is refused until the UTC day ends, or until DAILY_COST_CAP_USD is raised.`, "");
	if (reasons.includes("new_device_budget")) lines.push(`Refused for the new devices' part of the budget: ${plural(numbers.refusedNewDevices, "model call")} from ${plural(numbers.refusedNewDeviceCount, "device")}. Devices from before, and signed-in ones, are still answered.`, "");
	lines.push(
		`Sign-ups: ${numbers.signUps}${thresholds.signUps > 0 ? ` (an email is sent from ${thresholds.signUps})` : ""}`,
		`  from callers that are not a browser: ${numbers.otherClientSignUps} let through, ${numbers.refusedOtherClients} refused`,
		`  refused for their network's daily limit: ${numbers.refusedNetwork}`,
		`  by country: ${listed(numbers.byCountry)}`,
		`  by browser: ${listed(numbers.byClient)}`,
		"",
		`New devices (signed up in the last days, not signed in to an account): ${plural(numbers.newDeviceCalls, "model call")} from ${plural(numbers.newDevices, "device")}, ${dollars(numbers.newDeviceCost)}`,
		"",
		"A closer look: npm run ops:free-tier -- --days=2, and the usage page.",
		"What to do about it: docs/FREE_TIER_OPS.md, \"A jump in sign-ups\".",
	);
	return { subject, text: lines.join("\n") };
}

// One check. query(sql) answers rows, kv is where the last email is noted,
// send({ subject, text }) sends one. The note is written after the email has
// gone, so a failed send is tried again the next hour.
export async function checkSignUps({ env = {}, dataset, query, kv, send, now = new Date(), testDeviceHashes = [] }) {
	const [signUpRows, useRows] = await Promise.all([
		query(signUpsSql(dataset)),
		// The sign-up count still stands if this one fails.
		query(budgetUseSql(dataset)).catch(() => []),
	]);
	const thresholds = signUpAlertThresholds(env);
	const numbers = summarizeSignUps(signUpRows, useRows, { testDeviceHashes });
	const reasons = signUpAlertReasons(numbers, thresholds);
	let previous = null;
	try { previous = kv ? await kv.get(SIGN_UP_ALERT_STATE_KEY, "json") : null; } catch {}
	if (!signUpAlertDue(previous, numbers, reasons, now.getTime())) return { sent: false, reasons, numbers };
	const { subject, text } = buildSignUpAlert(numbers, reasons, thresholds);
	await send({ subject, text });
	if (kv) await kv.put(SIGN_UP_ALERT_STATE_KEY, JSON.stringify({ at: now.getTime(), reasons, signUps: numbers.signUps }), { expirationTtl: STATE_TTL_SECONDS });
	return { sent: true, reasons, numbers, subject };
}
