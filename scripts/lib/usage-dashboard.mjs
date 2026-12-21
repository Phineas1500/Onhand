// The usage dashboard's data: who used Onhand over a range of days, what they
// asked for and how it went. Shared by the dashboard in the weekly-digest
// Worker (workers/weekly-digest/src/dashboard.mjs) and its local run
// (scripts/run-usage-dashboard.mjs). It reads event names, counts, durations
// and failure reason names; Onhand's usage events carry no page or prompt
// text. Keep it free of Node APIs: the Worker bundles it.
import { expandTestDeviceHashes, findLikelyTestDevices, isLikelyTestUsageRow, linkDeviceInstalls } from "./free-tier-usage.mjs";

export const DASHBOARD_RANGES = [1, 3, 7, 14, 30];
export const DEFAULT_DASHBOARD_DAYS = 7;
export const DEFAULT_TIME_ZONE = "America/New_York";
// Analytics Engine keeps three months, which is as far back as "first seen" can look.
const HISTORY_DAYS = 90;

// ---------------------------------------------------------------------------
// Days in the dashboard's time zone

const partFormatters = new Map();

function zonedParts(ms, timeZone) {
	let formatter = partFormatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
		partFormatters.set(timeZone, formatter);
	}
	const parts = {};
	for (const part of formatter.formatToParts(new Date(ms))) if (part.type !== "literal") parts[part.type] = Number(part.value);
	return parts;
}

function zoneOffsetMs(ms, timeZone) {
	const parts = zonedParts(ms, timeZone);
	return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ms / 1000) * 1000;
}

// Zone offsets only change on a quarter hour, so one lookup serves every
// event in the same quarter hour.
const QUARTER_HOUR_MS = 900_000;
const offsetCaches = new Map();

function cachedOffsetMs(ms, timeZone) {
	let cache = offsetCaches.get(timeZone);
	if (!cache) offsetCaches.set(timeZone, (cache = new Map()));
	const quarter = Math.floor(ms / QUARTER_HOUR_MS);
	let offset = cache.get(quarter);
	if (offset === undefined) {
		offset = zoneOffsetMs(quarter * QUARTER_HOUR_MS, timeZone);
		cache.set(quarter, offset);
	}
	return offset;
}

// A Date whose UTC fields read as the wall clock in the time zone.
export function zonedDate(ms, timeZone) {
	return new Date(ms + cachedOffsetMs(ms, timeZone));
}

export function dayKeyOf(ms, timeZone) {
	return zonedDate(ms, timeZone).toISOString().slice(0, 10);
}

// The instant a calendar day starts in the time zone. The second pass corrects
// days whose midnight falls on the other side of a clock change.
export function zonedMidnightMs(dayKey, timeZone) {
	const [year, month, day] = dayKey.split("-").map(Number);
	const utcMidnight = Date.UTC(year, month - 1, day);
	const guess = utcMidnight - zoneOffsetMs(utcMidnight, timeZone);
	return utcMidnight - zoneOffsetMs(guess, timeZone);
}

export function shiftDayKey(dayKey, days) {
	const [year, month, day] = dayKey.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

// Analytics Engine timestamps are UTC without a zone: "2026-10-18 07:55:14".
export function parseTimestamp(value) {
	const time = Date.parse(`${String(value || "").replace(" ", "T")}Z`);
	return Number.isFinite(time) ? time : 0;
}

function sqlTime(ms) {
	return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

// Whole days in the time zone, ending now: 1 is today since midnight.
export function dashboardRange({ now = new Date(), days = DEFAULT_DASHBOARD_DAYS, timeZone = DEFAULT_TIME_ZONE } = {}) {
	const count = DASHBOARD_RANGES.includes(Number(days)) ? Number(days) : DEFAULT_DASHBOARD_DAYS;
	const endMs = now.getTime();
	const today = dayKeyOf(endMs, timeZone);
	const dayKeys = [];
	for (let back = count - 1; back >= 0; back -= 1) dayKeys.push(shiftDayKey(today, -back));
	const startMs = zonedMidnightMs(dayKeys[0], timeZone);
	return { days: count, timeZone, startMs, endMs, startSql: sqlTime(startMs), dayKeys };
}

// ---------------------------------------------------------------------------
// Queries

// One row per device, source, event, result, turn and session in the range.
// The response repeats every column name on every row, so columns travel under
// short names and nameEventRows() puts the real ones back.
const EVENT_COLUMNS = [
	["device_hash", "blob14"],
	["source", "if(blob2 = '', 'unknown', blob2)"],
	["event", "blob1"],
	["result", "blob3"],
	["code", "blob15"],
	["turn_id", "if(blob16 = '', 'unknown', blob16)"],
	["session_id", "blob17"],
	["user_agent", "if(blob8 = '', 'unknown', blob8)"],
	["extension_version", "blob9"],
	["country", "blob6"],
	["auth_mode", "if(blob11 = '', 'unknown', blob11)"],
	["ai_provider", "if(blob12 = '', 'unknown', blob12)"],
	["ai_model", "if(blob13 = '', 'unknown', blob13)"],
	// Tool-failure reasons on extension prompt events, the upstream model on Free chat events.
	["detail", "blob19"],
];
const EVENT_AGGREGATES = [
	["dev_build", "MAX(double19)"],
	["events", "SUM(_sample_interval)"],
	["first_seen", "MIN(timestamp)"],
	["last_seen", "MAX(timestamp)"],
	["duration_ms", "MAX(double3)"],
	["cost", "SUM(double10 * _sample_interval)"],
	["cap_used", "MAX(double5)"],
	["cap", "MAX(double6)"],
	["tool_steps", "MAX(double13)"],
	["tool_failures", "MAX(double14)"],
	["failed_tool_ms", "MAX(double18)"],
];

function checkedDataset(dataset) {
	if (!/^[A-Za-z0-9_]+$/.test(String(dataset || ""))) throw new Error("Analytics dataset name must be letters, digits and underscores");
	return dataset;
}

export function dashboardEventsSql({ dataset, range }) {
	if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(range.startSql)) throw new Error("Range start must be a UTC time");
	const columns = EVENT_COLUMNS.map(([, expression], index) => `${expression} AS k${index}`);
	const aggregates = EVENT_AGGREGATES.map(([, expression], index) => `${expression} AS a${index}`);
	return `
SELECT ${[...columns, ...aggregates].join(", ")}
FROM ${checkedDataset(dataset)}
WHERE timestamp >= toDateTime('${range.startSql}')
  AND blob1 != 'chat_upstream_response'
GROUP BY ${EVENT_COLUMNS.map((_, index) => `k${index}`).join(", ")}`;
}

const EVENT_FIELDS = [
	...EVENT_COLUMNS.map(([name], index) => [name, `k${index}`]),
	...EVENT_AGGREGATES.map(([name], index) => [name, `a${index}`]),
];

export function nameEventRows(rows) {
	const named = [];
	for (const row of Array.isArray(rows) ? rows : []) {
		const entry = {};
		for (let index = 0; index < EVENT_FIELDS.length; index += 1) entry[EVENT_FIELDS[index][0]] = row[EVENT_FIELDS[index][1]];
		named.push(entry);
	}
	return named;
}

// When each install was first seen and first asked, over as long as the data
// goes back: it tells a first-time asker from one who came back.
export function dashboardHistorySql({ dataset }) {
	return `
SELECT
  blob14 AS device_hash,
  if(blob1 = 'prompt_submitted', 'asked', 'seen') AS kind,
  MIN(timestamp) AS first_seen,
  SUM(_sample_interval) AS events
FROM ${checkedDataset(dataset)}
WHERE timestamp >= NOW() - INTERVAL '${HISTORY_DAYS}' DAY
  AND blob14 != ''
  AND startsWith(blob2, 'extension')
GROUP BY device_hash, kind`;
}

// ---------------------------------------------------------------------------
// Labels

const PROVIDER_NAMES = { openai: "OpenAI", anthropic: "Anthropic", google: "Gemini", gemini: "Gemini", openrouter: "OpenRouter" };

export function setupLabel(authMode, provider) {
	const auth = String(authMode || "");
	const name = String(provider || "");
	if (!name || name === "unknown" || name === "none") return "";
	if (name === "onhand-free") return "Free";
	if (name === "openai-codex") return "ChatGPT sign-in";
	if (auth === "oauth") return `${PROVIDER_NAMES[name] || name} sign-in`;
	return `Own key (${PROVIDER_NAMES[name] || name})`;
}

// Why the Free service refused a request (errorCode on its denial events).
export const DENIAL_LABELS = {
	daily_request_cap: "Daily Free limit reached",
	turn_model_call_cap: "Turn limit reached",
	daily_cost_cap: "Daily cost limit reached",
	new_device_cost_cap: "New installs' cost limit reached",
	region_unavailable: "Region not served",
};

// The error class the extension reports when a question fails.
const FAILURE_CODE_LABELS = {
	network: "Network error",
	quota: "Out of quota with their provider",
	auth: "Sign-in or key refused",
	provider: "Provider error",
	timeout: "Timed out",
};

function failureLabel(turn) {
	if (turn.denial) return DENIAL_LABELS[turn.denial] || turn.denial;
	if (turn.outcome === "stopped") return "Stopped by the reader";
	return FAILURE_CODE_LABELS[turn.code] || turn.code || "Failed";
}

// ---------------------------------------------------------------------------
// The model

const ENDING_OUTCOMES = { prompt_succeeded: "answered", prompt_failed: "failed", prompt_stopped: "stopped", prompt_cancelled: "stopped" };
// Events that only say the install exists.
const PASSIVE_EVENTS = new Set(["extension_active", "extension_updated"]);
const DENIAL_EVENTS = new Set(["chat_quota_denied", "chat_turn_quota_denied", "chat_cost_quota_denied", "chat_request_rejected"]);
const COMPLETION_EVENTS = new Set(["chat_stream_complete", "chat_response_complete"]);

function number(value) {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function median(values) {
	const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
	if (!sorted.length) return 0;
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function bump(map, key, amount = 1) {
	map.set(key, (map.get(key) || 0) + amount);
}

// Remembers when each value was first seen, so lists read in the order things happened.
function noteFirst(map, value, ms) {
	if (!value || value === "unknown") return;
	if (!map.has(value) || ms < map.get(value)) map.set(value, ms);
}

function inOrder(map) {
	return [...map].sort((a, b) => a[1] - b[1]).map(([value]) => value);
}

function ranked(map) {
	return [...map].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).map(([label, count]) => ({ label, count }));
}

function sideOf(source) {
	if (String(source).startsWith("extension")) return "extension";
	if (String(source).startsWith("free-tier")) return "worker";
	return "other";
}

function parseReasons(detail) {
	const reasons = [];
	for (const part of String(detail || "").split(",")) {
		const [name, count] = part.trim().split("*");
		if (name) reasons.push([name, number(count) || 1]);
	}
	return reasons;
}

function newInstall(id) {
	return {
		id,
		extHashes: new Map(),
		freeHashes: new Map(),
		countries: new Map(),
		userAgents: new Map(),
		versions: new Map(),
		askSetups: new Map(),
		seenSetups: new Map(),
		turns: new Map(),
		eventCounts: new Map(),
		features: new Map(),
		firstMs: Infinity,
		lastMs: 0,
		lastUsedMs: 0,
		freeCalls: 0,
		freeCost: 0,
		freeDays: new Map(),
		denials: new Map(),
		testReasons: new Set(),
	};
}

function turnOf(install, row, firstMs) {
	const known = row.turn_id && row.turn_id !== "unknown";
	// A prompt event without a turn id still counts as its own question.
	const key = known ? row.turn_id : `${row.device_hash}:${row.event}:${row.first_seen}`;
	let turn = install.turns.get(key);
	if (!turn) {
		turn = { startMs: 0, endMs: 0, outcome: "", code: "", denial: "", durationMs: 0, steps: 0, toolFailures: 0, failedToolMs: 0, reasons: [], setup: "", country: "", userAgent: "", version: "", voice: false, reported: false, freeCalls: 0, firstMs };
		install.turns.set(key, turn);
	}
	if (firstMs < turn.firstMs) turn.firstMs = firstMs;
	return turn;
}

function addExtensionRow(install, row, firstMs, lastMs) {
	const events = number(row.events);
	const event = String(row.event || "");
	noteFirst(install.extHashes, row.device_hash, firstMs);
	noteFirst(install.userAgents, row.user_agent, firstMs);
	noteFirst(install.versions, row.extension_version, firstMs);
	bump(install.eventCounts, event, events);
	if (!PASSIVE_EVENTS.has(event)) install.lastUsedMs = Math.max(install.lastUsedMs, lastMs);
	const setup = setupLabel(row.auth_mode, row.ai_provider);
	// A fresh install reports its default setup before the reader has chosen one.
	if (setup && !PASSIVE_EVENTS.has(event) && event !== "extension_installed") noteFirst(install.seenSetups, setup, firstMs);
	if (event === "feature_used") bump(install.features, String(row.result || ""), events);
	if (!event.startsWith("prompt_")) return;
	const turn = turnOf(install, row, firstMs);
	turn.reported = true;
	if (String(row.source).includes("voice")) turn.voice = true;
	if (event === "prompt_submitted") {
		turn.startMs = firstMs;
		turn.setup = setup;
		noteFirst(install.askSetups, setup, firstMs);
	}
	const outcome = ENDING_OUTCOMES[event];
	if (outcome && lastMs >= turn.endMs) {
		turn.outcome = outcome;
		turn.endMs = lastMs;
		turn.code = String(row.code || "");
		turn.durationMs = number(row.duration_ms);
		turn.steps = number(row.tool_steps);
		turn.toolFailures = number(row.tool_failures);
		turn.failedToolMs = number(row.failed_tool_ms);
		turn.reasons = parseReasons(row.detail);
		if (!turn.setup) turn.setup = setup;
	}
	turn.country = turn.country || String(row.country || "");
	turn.userAgent = turn.userAgent || String(row.user_agent || "");
	turn.version = turn.version || String(row.extension_version || "");
}

function addWorkerRow(install, row, firstMs, lastMs) {
	const events = number(row.events);
	const event = String(row.event || "");
	noteFirst(install.freeHashes, row.device_hash, firstMs);
	// Scripts and old Firefox chat calls report "other"; the extension side knows better.
	if (!["other", "unknown"].includes(String(row.user_agent))) noteFirst(install.userAgents, row.user_agent, firstMs);
	bump(install.eventCounts, event, events);
	install.lastUsedMs = Math.max(install.lastUsedMs, lastMs);
	const hasTurn = row.turn_id && row.turn_id !== "unknown";
	if (COMPLETION_EVENTS.has(event)) {
		install.freeCalls += events;
		install.freeCost += number(row.cost);
		// The Free limit counts calls per UTC day.
		const utcDay = String(row.first_seen || "").slice(0, 10);
		const day = install.freeDays.get(utcDay) || { calls: 0, cost: 0, used: 0, cap: 0 };
		day.calls += events;
		day.cost += number(row.cost);
		day.used = Math.max(day.used, number(row.cap_used));
		day.cap = Math.max(day.cap, number(row.cap));
		install.freeDays.set(utcDay, day);
		if (hasTurn) turnOf(install, row, firstMs).freeCalls += events;
	}
	if (DENIAL_EVENTS.has(event)) {
		const code = String(row.code || event);
		bump(install.denials, code, events);
		if (hasTurn) turnOf(install, row, firstMs).denial = code;
	}
}

function testReason(row, knownTestHashes) {
	if (knownTestHashes.has(row.device_hash)) return "listed as ours";
	if (number(row.dev_build) > 0) return "development build";
	if (isLikelyTestUsageRow(row)) return "test run";
	return "";
}

function activityOf(install) {
	const has = (event) => install.eventCounts.has(event);
	const steps = [];
	if (has("extension_installed")) steps.push("installed");
	const setups = inOrder(install.seenSetups);
	if (setups.length && (has("settings_saved") || has("diagnostics_enabled"))) steps.push(`set up ${setups.join(", then ")}`);
	if (has("sidepanel_opened")) steps.push("opened the panel");
	if (install.freeCalls && !install.extHashes.size) steps.push("used Free");
	if (!steps.length && has("extension_updated")) steps.push("took an update");
	if (!steps.length && has("extension_active")) steps.push("still installed");
	return steps.join(", ") || "seen";
}

function summarizeInstall(install, { range, history, testDevices }) {
	const timeZone = range.timeZone;
	const extHashes = inOrder(install.extHashes);
	const freeHashes = inOrder(install.freeHashes);
	const reportedAny = [...install.turns.values()].some((turn) => turn.reported);
	// With usage data on, the extension's own events are the questions. With it
	// off, the Free service's turns are all there is to count.
	const turns = [...install.turns.values()]
		.filter((turn) => turn.reported || !reportedAny)
		.map((turn) => {
			const startMs = turn.startMs || (turn.endMs && turn.durationMs ? turn.endMs - turn.durationMs : 0) || turn.endMs || turn.firstMs;
			return { ...turn, startMs, outcome: turn.outcome || "unknown", day: dayKeyOf(startMs, timeZone) };
		})
		.sort((a, b) => a.startMs - b.startMs);
	const count = (outcome) => turns.filter((turn) => turn.outcome === outcome).length;
	const reasons = new Map();
	for (const turn of turns) for (const [name, calls] of turn.reasons) bump(reasons, name, calls);
	let firstSeenEver = install.firstMs;
	let firstAskedEver = turns.length ? turns[0].startMs : Infinity;
	for (const hash of extHashes) {
		const past = history.get(hash);
		if (past?.seen) firstSeenEver = Math.min(firstSeenEver, past.seen);
		if (past?.asked) firstAskedEver = Math.min(firstAskedEver, past.asked);
	}
	const firstAskDay = Number.isFinite(firstAskedEver) ? dayKeyOf(firstAskedEver, timeZone) : "";
	const daysAsked = [...new Set(turns.map((turn) => turn.day))];
	const peak = [...install.freeDays.values()].sort((a, b) => b.used - a.used || b.calls - a.calls)[0];
	const countries = inOrder(install.countries);
	const setups = inOrder(install.askSetups).length ? inOrder(install.askSetups) : inOrder(install.seenSetups);
	return {
		id: (extHashes[0] || freeHashes[0] || install.id).slice(0, 8),
		freeId: extHashes.length && freeHashes.length ? freeHashes[0].slice(0, 8) : "",
		test: [...install.extHashes.keys(), ...install.freeHashes.keys()].some((hash) => testDevices.has(hash)),
		testReasons: [...install.testReasons],
		countries,
		userAgents: inOrder(install.userAgents),
		versions: inOrder(install.versions),
		setups,
		usageDataOff: Boolean(turns.length) && !reportedAny,
		firstMs: install.firstMs,
		lastMs: install.lastMs,
		lastUsedMs: install.lastUsedMs,
		firstSeenEver,
		firstAskDay,
		isNew: firstSeenEver >= range.startMs,
		turns,
		asked: turns.length,
		answered: count("answered"),
		failed: count("failed"),
		stopped: count("stopped"),
		unknown: count("unknown"),
		daysAsked,
		cameBack: daysAsked.some((day) => day > firstAskDay),
		firstAskMs: turns.length ? turns[0].startMs : 0,
		lastAskMs: turns.length ? turns[turns.length - 1].startMs : 0,
		medianMs: median(turns.filter((turn) => turn.outcome === "answered").map((turn) => turn.durationMs)),
		toolFailures: turns.reduce((sum, turn) => sum + turn.toolFailures, 0),
		failedToolMs: turns.reduce((sum, turn) => sum + turn.failedToolMs, 0),
		reasons: ranked(reasons),
		features: ranked(install.features),
		freeCalls: install.freeCalls,
		freeCost: install.freeCost,
		freePeak: peak ? { used: peak.used, cap: peak.cap } : null,
		freeDays: [...install.freeDays].map(([day, value]) => ({ day, ...value })),
		denials: ranked(install.denials),
		voice: turns.some((turn) => turn.voice),
		activity: activityOf(install),
	};
}

function tally(installs, valuesOf) {
	const counts = new Map();
	for (const install of installs) for (const value of new Set(valuesOf(install))) bump(counts, value || "unknown");
	return ranked(counts);
}

function feedbackInRange(answers, range) {
	return (Array.isArray(answers) ? answers : [])
		.filter((answer) => answer && Date.parse(answer.received_at) >= range.startMs)
		.sort((a, b) => String(b.received_at).localeCompare(String(a.received_at)));
}

export function buildDashboardModel({ eventRows = [], historyRows = [], uninstallFeedback = [], answerFeedback = [], stores = null, range, testDeviceHashes = [], now = new Date() } = {}) {
	const rows = (Array.isArray(eventRows) ? eventRows : []).filter(Boolean);
	const timeZone = range.timeZone;
	const knownTestHashes = new Set(expandTestDeviceHashes([...rows, ...historyRows], testDeviceHashes));
	const installOf = linkDeviceInstalls(rows);
	const testDevices = findLikelyTestDevices(rows, [...knownTestHashes]);

	const history = new Map();
	for (const row of Array.isArray(historyRows) ? historyRows : []) {
		const entry = history.get(row.device_hash) || {};
		entry[row.kind === "asked" ? "asked" : "seen"] = parseTimestamp(row.first_seen);
		// The first question is also the first time the install was seen doing anything.
		if (row.kind === "asked") entry.seen = Math.min(entry.seen || Infinity, entry.asked);
		history.set(row.device_hash, entry);
	}

	const installs = new Map();
	const registrations = { success: new Map(), denied: new Map() };
	for (const row of rows) {
		const firstMs = parseTimestamp(row.first_seen);
		const lastMs = parseTimestamp(row.last_seen) || firstMs;
		if (!row.device_hash) {
			// Sign-ups carry no device: the Free token does not exist yet.
			if (row.event === "register_success") bump(registrations.success, String(row.country || "unknown"), number(row.events));
			if (row.event === "register_denied") bump(registrations.denied, `${row.country || "unknown"}|${row.code || "denied"}`, number(row.events));
			continue;
		}
		const side = sideOf(row.source);
		if (side === "other") continue;
		const id = installOf(row.device_hash);
		const install = installs.get(id) || newInstall(id);
		installs.set(id, install);
		install.firstMs = Math.min(install.firstMs, firstMs);
		install.lastMs = Math.max(install.lastMs, lastMs);
		noteFirst(install.countries, row.country, firstMs);
		const why = testReason(row, knownTestHashes);
		if (why) install.testReasons.add(why);
		if (side === "extension") addExtensionRow(install, row, firstMs, lastMs);
		else addWorkerRow(install, row, firstMs, lastMs);
	}

	const all = [...installs.values()].map((install) => summarizeInstall(install, { range, history, testDevices }));
	const real = all.filter((install) => !install.test);
	const ours = all.filter((install) => install.test);
	const askers = real.filter((install) => install.asked > 0).sort((a, b) => b.lastAskMs - a.lastAskMs);
	const quiet = real.filter((install) => install.asked === 0).sort((a, b) => b.lastMs - a.lastMs);
	const turns = askers.flatMap((install) => install.turns.map((turn) => ({ ...turn, install: install.id })));
	const sum = (key) => askers.reduce((total, install) => total + install[key], 0);

	const days = range.dayKeys.map((day) => ({ day, answered: 0, failed: 0, stopped: 0, unknown: 0, questions: 0, firstTime: 0, cameBack: 0, askers: 0 }));
	const dayOf = new Map(days.map((entry) => [entry.day, entry]));
	for (const turn of turns) {
		const entry = dayOf.get(turn.day);
		if (!entry) continue;
		entry[turn.outcome] += 1;
		entry.questions += 1;
	}
	for (const install of askers) {
		for (const day of install.daysAsked) {
			const entry = dayOf.get(day);
			if (!entry) continue;
			entry.askers += 1;
			if (day > install.firstAskDay) entry.cameBack += 1;
			else entry.firstTime += 1;
		}
	}

	const toolFailures = new Map();
	for (const install of askers) {
		for (const turn of install.turns) {
			for (const [name, calls] of turn.reasons) {
				const entry = toolFailures.get(name) || { reason: name, calls: 0, turns: 0, installs: new Set(), versions: new Set() };
				entry.calls += calls;
				entry.turns += 1;
				entry.installs.add(install.id);
				if (turn.version) entry.versions.add(turn.version);
				toolFailures.set(name, entry);
			}
		}
	}

	const features = new Map();
	for (const install of real) {
		for (const { label, count } of install.features) {
			const entry = features.get(label) || { feature: label, installs: 0, uses: 0 };
			entry.installs += 1;
			entry.uses += count;
			features.set(label, entry);
		}
	}

	const freeDays = new Map();
	const denials = new Map();
	for (const install of real) {
		for (const day of install.freeDays) {
			const entry = freeDays.get(day.day) || { day: day.day, calls: 0, cost: 0, installs: 0, peakUsed: 0, cap: 0 };
			entry.calls += day.calls;
			entry.cost += day.cost;
			entry.installs += 1;
			entry.peakUsed = Math.max(entry.peakUsed, day.used);
			entry.cap = Math.max(entry.cap, day.cap);
			freeDays.set(day.day, entry);
		}
		for (const { label, count } of install.denials) {
			const entry = denials.get(label) || { code: label, label: DENIAL_LABELS[label] || label, requests: 0, installs: 0 };
			entry.requests += count;
			entry.installs += 1;
			denials.set(label, entry);
		}
	}

	const answeredTurns = turns.filter((turn) => turn.outcome === "answered");
	const questions = turns.length;
	return {
		generatedMs: now.getTime(),
		range,
		totals: {
			askers: askers.length,
			firstTimeAskers: askers.filter((install) => install.firstAskDay >= range.dayKeys[0]).length,
			cameBack: askers.filter((install) => install.cameBack).length,
			questions,
			answered: sum("answered"),
			failed: sum("failed"),
			stopped: sum("stopped"),
			unknown: sum("unknown"),
			medianMs: median(answeredTurns.map((turn) => turn.durationMs)),
			medianCleanMs: median(answeredTurns.filter((turn) => !turn.toolFailures).map((turn) => turn.durationMs)),
			medianWithFailureMs: median(answeredTurns.filter((turn) => turn.toolFailures > 0).map((turn) => turn.durationMs)),
			failedToolCalls: sum("toolFailures"),
			turnsWithFailedTool: turns.filter((turn) => turn.toolFailures > 0).length,
			newInstalls: real.filter((install) => install.isNew).length,
			installsSeen: real.length,
			freeSignups: [...registrations.success.values()].reduce((total, count) => total + count, 0),
			freeCalls: real.reduce((total, install) => total + install.freeCalls, 0),
			freeCost: real.reduce((total, install) => total + install.freeCost, 0),
		},
		days,
		askers,
		problemTurns: turns
			.filter((turn) => turn.outcome === "failed" || turn.outcome === "stopped")
			.sort((a, b) => b.startMs - a.startMs)
			.map((turn) => ({ ...turn, why: failureLabel(turn) })),
		toolFailures: [...toolFailures.values()]
			.map((entry) => ({ reason: entry.reason, calls: entry.calls, turns: entry.turns, installs: entry.installs.size, versions: [...entry.versions].sort() }))
			.sort((a, b) => b.calls - a.calls || a.reason.localeCompare(b.reason)),
		quiet: {
			engaged: quiet.filter((install) => install.lastUsedMs > 0),
			passive: quiet.filter((install) => !install.lastUsedMs),
		},
		breakdowns: {
			browsers: tally(askers, (install) => install.userAgents.slice(0, 1)),
			setups: tally(askers, (install) => install.setups),
			versions: tally(askers, (install) => install.versions.slice(-1)),
			countries: tally(askers, (install) => install.countries.slice(0, 1)),
		},
		free: {
			days: [...freeDays.values()].sort((a, b) => b.day.localeCompare(a.day)),
			denials: [...denials.values()].sort((a, b) => b.requests - a.requests),
			signups: ranked(registrations.success),
			refusedSignups: ranked(registrations.denied).map(({ label, count }) => {
				const [country, code] = label.split("|");
				return { country, code, label: DENIAL_LABELS[code] || code, count };
			}),
		},
		features: [...features.values()].sort((a, b) => b.installs - a.installs || b.uses - a.uses || a.feature.localeCompare(b.feature)),
		uninstallFeedback: feedbackInRange(uninstallFeedback, range),
		answerFeedback: feedbackInRange(answerFeedback, range).filter((report) => !report.dev_build),
		stores,
		ours: {
			installs: ours.length,
			questions: ours.reduce((total, install) => total + install.asked, 0),
			list: ours
				.sort((a, b) => b.lastMs - a.lastMs)
				.map((install) => ({ id: install.id, freeId: install.freeId, asked: install.asked, userAgents: install.userAgents, why: install.testReasons.join(", ") || "script or probe" })),
		},
		timeZone,
	};
}
