// The usage dashboard's page: the model from scripts/lib/usage-dashboard.mjs
// drawn as HTML on the server. The only script it carries shows a chart's
// values on hover; everything else, the tables under each chart included, is
// plain markup. Every value from the data goes through esc().
import { DASHBOARD_RANGES, zonedDate } from "../../../scripts/lib/usage-dashboard.mjs";
import { ANSWER_FEEDBACK_REASON_LABELS, FEATURE_LABELS, QUESTION_BUCKET_LABELS, UNINSTALL_REASON_LABELS } from "./digest.mjs";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const BROWSER_NAMES = { chrome: "Chrome", edge: "Edge", firefox: "Firefox", safari: "Safari", opera: "Opera", other: "Other", unknown: "Unknown browser" };
const OS_NAMES = { windows: "Windows", mac: "Mac", linux: "Linux", chromeos: "ChromeOS", android: "Android", ios: "iOS", other: "another system" };

export function esc(value) {
	return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

// ---------------------------------------------------------------------------
// Words and numbers

function plural(count, one, many = `${one}s`) {
	return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function clock(ms, timeZone) {
	const date = zonedDate(ms, timeZone);
	const hour = date.getUTCHours();
	return `${hour % 12 || 12}:${String(date.getUTCMinutes()).padStart(2, "0")} ${hour < 12 ? "am" : "pm"}`;
}

function dayLabel(ms, timeZone) {
	const date = zonedDate(ms, timeZone);
	return `${WEEKDAYS[date.getUTCDay()]}, ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

// "2026-11-28" as a day, without going through a time zone.
function dayKeyLabel(dayKey, { weekday = true } = {}) {
	const [year, month, day] = dayKey.split("-").map(Number);
	const date = new Date(Date.UTC(year, month - 1, day));
	return `${weekday ? `${WEEKDAYS[date.getUTCDay()]}, ` : ""}${MONTHS[month - 1]} ${day}`;
}

// When an install asked: its first question, and its last on a second line.
function whenLines(firstMs, lastMs, timeZone) {
	if (!firstMs) return [];
	const day = (ms) => dayLabel(ms, timeZone).replace(",", "");
	const first = `${day(firstMs)}, ${clock(firstMs, timeZone)}`;
	if (!lastMs || lastMs - firstMs < 60_000) return [first];
	if (day(firstMs) === day(lastMs)) return [first, `to ${clock(lastMs, timeZone)}`];
	return [first, `to ${day(lastMs)}, ${clock(lastMs, timeZone)}`];
}

function lines(first, ...rest) {
	return `${esc(first)}${rest.filter(Boolean).map((line) => `<span class="line">${esc(line)}</span>`).join("")}`;
}

// "Eastern Time" for America/New_York.
function zoneName(timeZone) {
	try {
		const part = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" }).formatToParts(new Date()).find((entry) => entry.type === "timeZoneName");
		return part?.value || timeZone;
	} catch {
		return timeZone;
	}
}

function duration(ms) {
	if (!ms) return "";
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
	return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

function money(amount) {
	if (!amount) return "$0";
	return amount < 0.01 ? "under $0.01" : `$${amount.toFixed(2)}`;
}

let regionNames;
function countryName(code) {
	if (!code || code === "unknown" || code === "XX") return "Unknown country";
	if (code === "T1") return "Tor";
	try {
		regionNames ||= new Intl.DisplayNames(["en"], { type: "region" });
		return regionNames.of(code) || code;
	} catch {
		return code;
	}
}

function countriesLabel(codes) {
	if (!codes.length) return { text: "Unknown country", title: "" };
	const names = codes.map(countryName);
	if (names.length <= 2) return { text: names.join(", "), title: "" };
	return { text: `${names[0]} and ${names.length - 1} more`, title: names.join(", ") };
}

function browserLabel(userAgent) {
	const [browser, os] = String(userAgent || "unknown").split("/");
	const name = BROWSER_NAMES[browser] || browser;
	return os ? `${name} on ${OS_NAMES[os] || os}` : name;
}

// Orders dotted versions: 0.4.9 comes before 0.4.21.
export function compareVersions(a, b) {
	const left = String(a).split(".").map(Number);
	const right = String(b).split(".").map(Number);
	for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
		const difference = (left[index] || 0) - (right[index] || 0);
		if (difference) return difference;
	}
	return 0;
}

// The axis top: a round number at or above the tallest column, with a whole middle tick.
function axisMax(value) {
	if (value <= 2) return 2;
	const magnitude = 10 ** Math.floor(Math.log10(value));
	for (const step of [1, 2, 4, 6, 8, 10]) if (step * magnitude >= value) return step * magnitude;
	return 10 * magnitude;
}

function percent(part, whole) {
	return whole > 0 ? Math.max(0, Math.min(100, Math.round((part / whole) * 100))) : 0;
}

// ---------------------------------------------------------------------------
// Pieces

function tile(label, value, note) {
	return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${esc(value)}</div><div class="tile-note">${esc(note)}</div></div>`;
}

function chip(text, { alert = false, title = "" } = {}) {
	return `<span class="chip${alert ? " chip-alert" : ""}"${title ? ` title="${esc(title)}"` : ""}>${alert ? '<span class="chip-mark" aria-hidden="true">!</span>' : ""}${esc(text)}</span>`;
}

function table(headers, rows, { className = "" } = {}) {
	const classOf = (header) => [header?.numeric ? "num" : "", header?.className || ""].filter(Boolean).join(" ");
	const head = headers.map((header) => `<th${classOf(header) ? ` class="${classOf(header)}"` : ""} scope="col">${esc(header.label)}</th>`).join("");
	const body = rows.map((cells) => `<tr>${cells.map((cell, index) => `<td${classOf(headers[index]) ? ` class="${classOf(headers[index])}"` : ""}>${cell}</td>`).join("")}</tr>`).join("");
	return `<div class="table-wrap"><table${className ? ` class="${className}"` : ""}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function card(title, body, { note = "" } = {}) {
	return `<section class="card"><h2>${esc(title)}</h2>${note ? `<p class="card-note">${esc(note)}</p>` : ""}${body}</section>`;
}

function empty(text) {
	return `<p class="empty">${esc(text)}</p>`;
}

// A column per day, stacked by series. The table under it carries every value.
function columnChart({ title, note, days, series, tableColumns }) {
	const totals = days.map((day) => series.reduce((sum, item) => sum + item.value(day), 0));
	const top = axisMax(Math.max(0, ...totals));
	const labelEvery = Math.ceil(days.length / 7);
	const showCaps = days.length <= 14;
	const columns = days.map((day, index) => {
		const present = series.filter((item) => item.value(day) > 0);
		const segments = present.map((item, position) => `<i class="seg ${item.className}${position === present.length - 1 ? " seg-top" : ""} h${Math.max(1, percent(item.value(day), top))}"></i>`).join("");
		const rows = series.map((item) => `${item.value(day)}|${item.label}|${item.className}`).join(";");
		const label = index % labelEvery === 0 ? dayKeyLabel(day.day, { weekday: days.length <= 7 }).replace(",", "") : "";
		const cap = showCaps && totals[index] > 0 ? `<span class="cap">${totals[index]}</span>` : "";
		return `<div class="col" tabindex="0" data-tip-title="${esc(dayKeyLabel(day.day))}" data-tip-rows="${esc(rows)}"><div class="bars">${segments}${cap}</div><span class="col-label">${esc(label)}</span></div>`;
	}).join("");
	const legend = series.length > 1 ? `<ul class="legend">${series.map((item) => `<li><i class="swatch ${item.className}"></i>${esc(item.label)}</li>`).join("")}</ul>` : "";
	const rows = days.map((day) => [esc(dayKeyLabel(day.day)), ...tableColumns.map((column) => String(column.value(day)))]);
	return `<figure class="card chart">
<figcaption><h2>${esc(title)}</h2>${note ? `<p class="card-note">${esc(note)}</p>` : ""}${legend}</figcaption>
<div class="plot">
<div class="axis"><span class="tick tick-top">${top}</span><span class="tick tick-mid">${top / 2}</span><span class="tick tick-zero">0</span></div>
<div class="cols"><i class="rule rule-top"></i><i class="rule rule-mid"></i><i class="rule rule-zero"></i>${columns}</div>
</div>
<details class="table-view"><summary>Show as a table</summary>${table([{ label: "Day" }, ...tableColumns.map((column) => ({ label: column.label, numeric: true }))], rows)}</details>
</figure>`;
}

function outcomeCell(install) {
	const parts = [
		[install.answered, "answered", "s1"],
		[install.failed, "failed", "s2"],
		[install.stopped, "stopped", "s0"],
		[install.unknown, install.usageDataOff ? "not reported" : "no ending", "s0"],
	].filter(([count]) => count > 0);
	const bar = parts.map(([count, , className]) => `<i class="${className} w${Math.max(1, percent(count, install.asked))}"></i>`).join("");
	return `<b class="count">${install.asked}</b><div class="split" aria-hidden="true">${bar}</div><div class="split-text wrap">${esc(parts.map(([count, label]) => `${count} ${label}`).join(", "))}</div>`;
}

function freeCell(install) {
	if (!install.freePeak || !install.freePeak.cap) return install.freeCalls ? esc(plural(install.freeCalls, "call")) : "";
	const { used, cap } = install.freePeak;
	const full = used >= cap;
	return `<div class="meter${full ? " meter-full" : ""}" aria-hidden="true"><i class="w${percent(used, cap)}"></i></div><div class="split-text">${esc(`${used} of ${cap}`)}</div>`;
}

function askerNotes(install, model) {
	const chips = [];
	if (install.firstAskDay >= model.range.dayKeys[0]) chips.push(chip("First time"));
	if (install.cameBack) chips.push(chip("Came back", { title: `Asked on ${plural(install.daysAsked.length, "day")} in this range` }));
	for (const denial of install.denials) {
		const names = { daily_request_cap: "Daily limit", turn_model_call_cap: "Turn limit", daily_cost_cap: "Cost limit", new_device_cost_cap: "New-install cost limit", region_unavailable: "Region refused" };
		chips.push(chip(names[denial.label] || denial.label, { alert: true, title: plural(denial.count, "request") }));
	}
	if (install.countries.length > 2) chips.push(chip("Several countries", { title: "Requests came from more than two countries, as with a VPN" }));
	if (install.features.some((feature) => feature.label === "rating_clicked")) chips.push(chip("Clicked Rate Onhand"));
	if (install.features.some((feature) => feature.label === "chatgpt_notice_clicked")) chips.push(chip("Clicked Add to ChatGPT"));
	if (install.voice) chips.push(chip("Voice"));
	if (install.usageDataOff) chips.push(chip("Usage data off", { title: "Only the Free service's own counts are known for this install" }));
	return chips.join(" ");
}

function installCell(install) {
	return `<code${install.freeId ? ` title="Free device ${esc(install.freeId)}"` : ""}>${esc(install.id)}</code>`;
}

function whereCell(codes) {
	const { text, title } = countriesLabel(codes);
	return title ? `<span title="${esc(title)}">${esc(text)}</span>` : esc(text);
}

function askersCard(model) {
	if (!model.askers.length) return card("Who asked", empty("Nobody asked a question in this range."));
	const timeZone = model.timeZone;
	const rows = model.askers.map((install) => [
		lines(...whenLines(install.firstAskMs, install.lastAskMs, timeZone)),
		installCell(install),
		whereCell(install.countries),
		lines(browserLabel(install.userAgents[0]), install.versions.join(", then ")),
		esc(install.setups.join(", then ")),
		outcomeCell(install),
		esc(duration(install.medianMs)),
		install.toolFailures ? `<span title="${esc(install.reasons.slice(0, 6).map((reason) => `${reason.label} ${reason.count}`).join(", "))}">${install.toolFailures}</span>` : "",
		freeCell(install),
		askerNotes(install, model),
	]);
	return card("Who asked", table([
		{ label: "When", className: "nowrap" }, { label: "Install" }, { label: "Where" }, { label: "Browser and version", className: "nowrap" }, { label: "Setup", className: "setup" },
		{ label: "Questions", className: "ended" }, { label: "Typical answer", numeric: true },
		{ label: "Failed page actions", numeric: true }, { label: "Free calls, busiest day" }, { label: "Notes", className: "notes" },
	], rows, { className: "wide" }), { note: "One row per install, most recent first. The install code is the first characters of its anonymous id." });
}

function problemsCard(model) {
	if (!model.problemTurns.length) return card("Questions that failed or were stopped", empty("None in this range."));
	const rows = model.problemTurns.map((turn) => [
		esc(`${dayLabel(turn.startMs, model.timeZone)}, ${clock(turn.startMs, model.timeZone)}`),
		`<code>${esc(turn.install)}</code>`,
		esc(countryName(turn.country)),
		esc(browserLabel(turn.userAgent)),
		esc(turn.version),
		esc(turn.setup),
		esc(turn.why),
		esc(duration(turn.durationMs)),
		turn.steps ? String(turn.steps) : "",
		esc(turn.reasons.map(([name, calls]) => `${name} ${calls}`).join(", ")),
	]);
	return card("Questions that failed or were stopped", table([
		{ label: "When", className: "nowrap" }, { label: "Install" }, { label: "Where" }, { label: "Browser", className: "nowrap" }, { label: "Version" }, { label: "Setup", className: "nowrap" },
		{ label: "What happened" }, { label: "After", numeric: true, className: "nowrap" }, { label: "Steps", numeric: true }, { label: "Failed page actions" },
	], rows, { className: "wide" }));
}

function toolFailuresCard(model) {
	const { totals } = model;
	if (!model.toolFailures.length) return card("Page actions that failed", empty("No page action failed in this range."));
	const most = model.toolFailures[0].calls;
	const rows = model.toolFailures.map((failure) => [
		`<code>${esc(failure.reason)}</code>`,
		String(failure.calls),
		`<span class="rank" aria-hidden="true"><i class="s1 w${Math.max(1, percent(failure.calls, most))}"></i></span>`,
		String(failure.turns),
		String(failure.installs),
		esc(failure.versions.join(", ")),
	]);
	const note = `${plural(totals.failedToolCalls, "failed call")} in ${totals.turnsWithFailedTool} of ${plural(totals.questions, "question")}. A typical answer took ${duration(totals.medianCleanMs) || "no time"} without one and ${duration(totals.medianWithFailureMs) || "no time"} with one.`;
	return card("Page actions that failed", table([
		{ label: "Action and reason" }, { label: "Calls", numeric: true }, { label: "", className: "bar-cell" }, { label: "Questions", numeric: true }, { label: "Installs", numeric: true }, { label: "Versions" },
	], rows), { note });
}

function freeCard(model) {
	const { free } = model;
	const parts = [];
	if (free.days.length) {
		parts.push(table([
			{ label: "Day (UTC)" }, { label: "Model calls", numeric: true }, { label: "Cost", numeric: true }, { label: "Installs", numeric: true }, { label: "Busiest install" },
		], free.days.map((day) => [
			esc(dayKeyLabel(day.day)),
			day.calls.toLocaleString("en-US"),
			esc(money(day.cost)),
			String(day.installs),
			day.cap ? `<div class="meter${day.peakUsed >= day.cap ? " meter-full" : ""}" aria-hidden="true"><i class="w${percent(day.peakUsed, day.cap)}"></i></div><div class="split-text">${esc(`${day.peakUsed} of ${day.cap}`)}</div>` : "",
		])));
	} else {
		parts.push(empty("No Free model calls in this range."));
	}
	const lines = [];
	if (free.signups.length) lines.push(`<li><b>${plural(free.signups.reduce((sum, entry) => sum + entry.count, 0), "sign-up")}</b>: ${esc(free.signups.map((entry) => `${countryName(entry.label)} ${entry.count}`).join(", "))}</li>`);
	for (const refusal of free.refusedSignups) lines.push(`<li><b>${plural(refusal.count, "sign-up")} refused</b>: ${esc(`${countryName(refusal.country)}, ${refusal.label.toLowerCase()}`)}</li>`);
	for (const denial of free.denials) lines.push(`<li><b>${esc(denial.label)}</b>: ${esc(`${plural(denial.requests, "request")} from ${plural(denial.installs, "install")}`)}</li>`);
	if (lines.length) parts.push(`<ul class="facts">${lines.join("")}</ul>`);
	return card("Free service", parts.join(""), { note: "The daily limit counts model calls per install per UTC day, so these days are UTC." });
}

function featuresCard(model) {
	if (!model.features.length) return card("Features used", empty("None recorded in this range."));
	return card("Features used", table([
		{ label: "Feature" }, { label: "Installs", numeric: true }, { label: "Times", numeric: true },
	], model.features.map((feature) => [esc(FEATURE_LABELS[feature.feature] || feature.feature), String(feature.installs), String(feature.uses)])));
}

function breakdownCard(model) {
	if (!model.askers.length) return "";
	const line = (label, entries, name) => `<li><b>${esc(label)}</b>: ${esc(entries.map((entry) => `${name(entry.label)} ${entry.count}`).join(", "))}</li>`;
	const { breakdowns } = model;
	return card("People who asked, by", `<ul class="facts">${[
		line("Browser", breakdowns.browsers, browserLabel),
		line("Setup", breakdowns.setups, (label) => label),
		line("Version", breakdowns.versions, (label) => label),
		line("Country", breakdowns.countries, countryName),
	].join("")}</ul>`);
}

function quietCard(model) {
	const { engaged, passive } = model.quiet;
	const parts = [];
	if (engaged.length) {
		parts.push(table([
			{ label: "Last seen", className: "nowrap" }, { label: "Install" }, { label: "Where" }, { label: "Browser", className: "nowrap" }, { label: "Version" }, { label: "What they did" },
		], engaged.map((install) => [
			esc(`${dayLabel(install.lastMs, model.timeZone)}, ${clock(install.lastMs, model.timeZone)}`),
			installCell(install),
			whereCell(install.countries),
			esc(browserLabel(install.userAgents[0])),
			esc(install.versions.join(", then ")),
			esc(`${install.activity}${install.isNew ? " (first seen in this range)" : ""}`),
		])));
	} else {
		parts.push(empty("Every install that opened Onhand in this range asked something."));
	}
	if (passive.length) {
		const versions = new Map();
		for (const install of passive) versions.set(install.versions.at(-1) || "unknown", (versions.get(install.versions.at(-1) || "unknown") || 0) + 1);
		parts.push(`<p class="card-note">${esc(`${plural(passive.length, "more install")} only took an update or reported still being installed: ${[...versions].sort((a, b) => b[1] - a[1]).map(([version, count]) => `${version} ${count}`).join(", ")}.`)}</p>`);
	}
	return card("Opened or set up, did not ask", parts.join(""));
}

function uninstallCard(model) {
	if (!model.uninstallFeedback.length) return card("Uninstall survey", empty("No answers in this range."));
	// The last column is the address someone left to be written back to.
	return card("Uninstall survey", table([
		{ label: "When" }, { label: "Reason" }, { label: "About them" }, { label: "Comment" }, { label: "Write back to" },
	], model.uninstallFeedback.map((answer) => [
		esc(dayLabel(Date.parse(answer.received_at), model.timeZone)),
		esc(UNINSTALL_REASON_LABELS[answer.reason] || answer.reason),
		esc([answer.browser, answer.setup && answer.setup !== "none" ? answer.setup : "never set up", QUESTION_BUCKET_LABELS[answer.questions], answer.extension_version, countryName(answer.country)].filter(Boolean).join(", ")),
		esc(answer.comment || ""),
		answer.email ? `<a href="mailto:${esc(encodeURIComponent(answer.email))}">${esc(answer.email)}</a>` : "",
	])));
}

function answerFeedbackCard(model) {
	if (!model.answerFeedback.length) return card("Answers marked not helpful", empty("None in this range."));
	return card("Answers marked not helpful", table([
		{ label: "When" }, { label: "Reason" }, { label: "About the answer" }, { label: "Comment" },
	], model.answerFeedback.map((report) => [
		esc(dayLabel(Date.parse(report.received_at), model.timeZone)),
		esc(ANSWER_FEEDBACK_REASON_LABELS[report.reason] || report.reason),
		esc([report.ai_model, report.page_kind, report.duration_ms ? duration(report.duration_ms) : "", report.tool_failure_reasons, report.extension_version, countryName(report.country)].filter(Boolean).join(", ")),
		esc(report.comment || ""),
	])));
}

function storesCard(model) {
	const stores = model.stores;
	if (!stores?.listings?.length) return "";
	const rows = stores.listings.map((listing) => {
		const behind = listing.version && stores.latest && compareVersions(listing.version, stores.latest) < 0;
		return [
			listing.url ? `<a href="${esc(listing.url)}" rel="noreferrer">${esc(listing.name)}</a>` : esc(listing.name),
			esc(listing.version || "not available"),
			behind ? chip(`Behind ${stores.latest}`, { alert: true }) : listing.version ? "Up to date" : "",
			listing.users == null ? "" : esc(listing.users.toLocaleString("en-US")),
		];
	});
	return card("Stores", table([{ label: "Store" }, { label: "Live version" }, { label: "" }, { label: "Users", numeric: true }], rows), {
		note: stores.latest ? `The latest release on GitHub is ${stores.latest}. User counts are what each store shows on its public listing.` : "User counts are what each store shows on its public listing.",
	});
}

function oursCard(model) {
	const { ours } = model;
	if (!ours.installs) return "";
	const list = ours.list.map((install) => `<li><code>${esc(install.id)}</code> ${esc([browserLabel(install.userAgents[0]), plural(install.asked, "question"), install.why].join(", "))}</li>`).join("");
	return `<section class="card"><h2>Left out as ours</h2><p class="card-note">${esc(`${plural(ours.installs, "install")} and ${plural(ours.questions, "question")}: development builds, test runs and the devices listed in TEST_DEVICE_HASHES.`)}</p><details class="table-view"><summary>Show them</summary><ul class="facts">${list}</ul></details></section>`;
}

// ---------------------------------------------------------------------------
// Style and script

function percentClasses() {
	const rules = [];
	for (let value = 0; value <= 100; value += 1) rules.push(`.h${value}{height:${value}%}.w${value}{width:${value}%}`);
	return rules.join("");
}

const STYLE = `
:root{color-scheme:light;--page:#f9f9f9;--surface:#ffffff;--ink:#191919;--ink-2:#666666;--rule:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,0.10);--wash:rgba(11,11,11,0.04);--s0:#a8a8a8;--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--track:#cce3fd;--alert:#dc3c3d;--alert-wash:rgba(220,60,61,0.08);--link:#1b64be}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--page:#0b0b0b;--surface:#191919;--ink:#efefef;--ink-2:#9c9c9c;--rule:#303030;--axis:#474747;--border:rgba(255,255,255,0.10);--wash:rgba(255,255,255,0.05);--s0:#6a6a6a;--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--track:#0e3d7e;--alert:#eb6263;--alert-wash:rgba(235,98,99,0.12);--link:#84b9f3}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.page{max-width:1240px;margin:0 auto;padding:24px 16px 48px}
a{color:var(--link)}
h1{font-size:22px;line-height:1.2;margin:0}
h2{font-size:15px;line-height:1.3;margin:0}
code{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--ink-2)}
.top{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:flex-start;justify-content:space-between}
.sub{margin:4px 0 0;color:var(--ink-2)}
.top form{margin:0}
button,.button{font:inherit;color:var(--ink);background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:6px 12px;cursor:pointer}
button:hover,.button:hover{background:var(--wash)}
.ranges{display:flex;flex-wrap:wrap;gap:4px;margin:16px 0}
.range{display:inline-block;padding:6px 12px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--ink);text-decoration:none}
.range:hover{background:var(--wash)}
.range[aria-current]{background:var(--ink);color:var(--surface);border-color:var(--ink);font-weight:600}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.tile,.card{background:var(--surface);border:1px solid var(--border);border-radius:12px}
.tile{padding:14px 16px}
.tile-label{color:var(--ink-2)}
.tile-value{font-size:28px;line-height:1.2;font-weight:600;margin:2px 0}
.tile-note{color:var(--ink-2);font-size:13px}
.card{padding:16px;margin-top:12px;min-width:0}
.card-note{margin:4px 0 0;color:var(--ink-2);font-size:13px}
.empty{margin:12px 0 0;color:var(--ink-2)}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:12px}
.pair>.card{margin-top:12px}
figure{margin:0}
.legend{display:flex;flex-wrap:wrap;gap:4px 16px;list-style:none;margin:8px 0 0;padding:0;color:var(--ink-2);font-size:13px}
.legend li{display:flex;align-items:center;gap:6px}
.swatch{display:inline-block;width:10px;height:10px;border-radius:2px}
.s0{background:var(--s0)}.s1{background:var(--s1)}.s2{background:var(--s2)}.s3{background:var(--s3)}.s4{background:var(--s4)}
.plot{display:flex;gap:8px;margin-top:12px}
.axis{position:relative;width:28px;height:180px;margin-top:20px;color:var(--ink-2);font-size:12px;font-variant-numeric:tabular-nums}
.tick{position:absolute;right:0;line-height:1;transform:translateY(-50%)}
.tick-top{top:0}.tick-mid{top:50%}.tick-zero{top:100%}
.cols{position:relative;flex:1;display:flex;height:224px;padding-top:20px;min-width:0}
.rule{position:absolute;left:0;right:0;height:1px;background:var(--rule)}
.rule-top{top:20px}.rule-mid{top:110px}.rule-zero{top:200px;background:var(--axis)}
.col{position:relative;flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;border-radius:6px;outline:none}
.col:hover,.col:focus-visible{background:var(--wash)}
.col:focus-visible{box-shadow:0 0 0 2px var(--s1)}
.bars{height:180px;width:100%;display:flex;flex-direction:column-reverse;align-items:center;gap:2px}
.seg{display:block;width:min(24px,62%);min-height:2px;flex:none}
.seg-top{border-radius:4px 4px 0 0}
.col:hover .seg,.col:focus-visible .seg{filter:brightness(1.1)}
.cap{font-size:12px;line-height:1;color:var(--ink);font-variant-numeric:tabular-nums;margin-bottom:2px}
.col-label{height:24px;padding-top:8px;font-size:12px;line-height:1;color:var(--ink-2);white-space:nowrap}
.table-view{margin-top:8px}
.table-view summary{cursor:pointer;color:var(--ink-2);font-size:13px}
.table-wrap{overflow-x:auto;margin-top:10px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:600;color:var(--ink-2);padding:6px 12px 6px 0;border-bottom:1px solid var(--axis);vertical-align:bottom}
td{padding:8px 12px 8px 0;border-bottom:1px solid var(--rule);vertical-align:top}
th:last-child,td:last-child{padding-right:0}
td.nowrap{white-space:nowrap}
.line{display:block;color:var(--ink-2);font-size:12px}
td.num{white-space:nowrap}
.notes{min-width:190px}
.setup{min-width:84px}
.ended{min-width:150px}
.count{font-weight:600}
.split-text.wrap{white-space:normal}
.bar-cell{width:170px}
tr:last-child td{border-bottom:0}
.num{text-align:right;font-variant-numeric:tabular-nums}
.wide{min-width:1000px}
.split,.meter,.rank{display:flex;gap:2px;height:4px;width:110px;max-width:100%;border-radius:2px;overflow:hidden;margin:6px 0 4px}
.split i,.meter i,.rank i{display:block;height:100%;flex:0 1 auto;border-radius:2px}
.meter{background:var(--track)}
.meter i{background:var(--s1)}
.meter-full i{background:var(--alert)}
.rank{margin:7px 0 0;width:150px}
.split-text{color:var(--ink-2);font-size:12px;white-space:nowrap}
.chip{display:inline-block;margin:0 4px 4px 0;padding:1px 8px;border-radius:999px;border:1px solid var(--border);font-size:12px;white-space:nowrap;color:var(--ink-2)}
.chip-alert{color:var(--ink);border-color:var(--alert);background:var(--alert-wash)}
.chip-mark{display:inline-block;margin-right:4px;font-weight:700;color:var(--alert)}
.facts{margin:10px 0 0;padding:0;list-style:none}
.facts li{padding:4px 0;color:var(--ink-2)}
.facts b{color:var(--ink);font-weight:600}
.foot{margin:24px 0 0;color:var(--ink-2);font-size:13px}
.tip{position:absolute;z-index:10;pointer-events:none;background:var(--surface);color:var(--ink);border:1px solid var(--border);border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,0.16);padding:8px 10px;font-size:12px;min-width:120px}
.tip[hidden]{display:none}
.tip-title{color:var(--ink-2);margin-bottom:4px}
.tip-row{display:flex;align-items:center;gap:6px;line-height:1.5}
.tip-row b{font-weight:600;min-width:20px;text-align:right;font-variant-numeric:tabular-nums}
.tip-row span{color:var(--ink-2)}
.key{display:inline-block;width:10px;height:2px;border-radius:1px}
.sign{max-width:360px;margin:12vh auto 0;padding:0 16px}
.sign .card{padding:24px}
.sign label{display:block;margin:16px 0 6px;color:var(--ink-2)}
.sign input{width:100%;font:inherit;color:var(--ink);background:var(--page);border:1px solid var(--axis);border-radius:8px;padding:8px 10px}
.sign button{margin-top:16px;width:100%;background:var(--ink);color:var(--surface);border-color:var(--ink);font-weight:600}
.sign button:hover{background:var(--ink);opacity:0.9}
.error{margin:12px 0 0;color:var(--alert)}
${percentClasses()}`;

// Runs in the page: shows a chart column's values on hover and on keyboard focus.
function tooltipScript() {
	const tip = document.getElementById("tip");
	if (!tip) return;
	const show = (target) => {
		tip.replaceChildren();
		const title = document.createElement("div");
		title.className = "tip-title";
		title.textContent = target.dataset.tipTitle || "";
		tip.append(title);
		for (const part of (target.dataset.tipRows || "").split(";")) {
			const [value, label, key] = part.split("|");
			if (!label) continue;
			const row = document.createElement("div");
			row.className = "tip-row";
			const swatch = document.createElement("i");
			swatch.className = /^s\d$/.test(key || "") ? `key ${key}` : "key";
			const figure = document.createElement("b");
			figure.textContent = value;
			const name = document.createElement("span");
			name.textContent = label;
			row.append(swatch, figure, name);
			tip.append(row);
		}
		tip.hidden = false;
		const box = target.getBoundingClientRect();
		const left = Math.max(8, Math.min(box.left + box.width / 2 - tip.offsetWidth / 2, document.documentElement.clientWidth - tip.offsetWidth - 8));
		tip.style.left = `${left + window.scrollX}px`;
		tip.style.top = `${Math.max(8, box.top - tip.offsetHeight - 6) + window.scrollY}px`;
	};
	const hide = () => {
		tip.hidden = true;
	};
	for (const target of document.querySelectorAll("[data-tip-title]")) {
		target.addEventListener("pointerenter", () => show(target));
		target.addEventListener("pointerleave", hide);
		target.addEventListener("focus", () => show(target));
		target.addEventListener("blur", hide);
	}
}

function shell({ title, body, nonce, script = "" }) {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style nonce="${esc(nonce)}">${STYLE}</style>
</head>
<body>
${body}
${script ? `<script nonce="${esc(nonce)}">${script}</script>` : ""}
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Pages

const RANGE_NAMES = { 1: "Today", 3: "3 days", 7: "7 days", 14: "14 days", 30: "30 days" };

export function renderDashboardPage(model, { nonce = "", signOut = true } = {}) {
	const { totals, range, timeZone } = model;
	const share = totals.questions ? ` (${Math.round((totals.answered / totals.questions) * 100)}%)` : "";
	const ended = [`${totals.answered} answered${share}`, totals.failed ? `${totals.failed} failed` : "", totals.stopped ? `${totals.stopped} stopped` : "", totals.unknown ? `${totals.unknown} with no ending` : ""].filter(Boolean).join(", ");
	const busiest = Math.max(0, ...model.free.days.map((day) => day.peakUsed));
	const cap = Math.max(0, ...model.free.days.map((day) => day.cap));
	const tiles = [
		tile("People who asked", totals.askers.toLocaleString("en-US"), `${totals.firstTimeAskers} for the first time, ${totals.cameBack} came back on a later day`),
		tile("Questions", totals.questions.toLocaleString("en-US"), totals.questions ? ended : "None in this range"),
		tile("Typical answer time", duration(totals.medianMs) || "None", totals.medianWithFailureMs ? `${duration(totals.medianWithFailureMs)} when a page action failed` : "No page action failed"),
		tile("Installs seen", totals.installsSeen.toLocaleString("en-US"), `${totals.newInstalls} for the first time, ${plural(totals.freeSignups, "Free sign-up")}`),
		tile("Free model calls", totals.freeCalls.toLocaleString("en-US"), `${money(totals.freeCost)}${cap ? `, busiest install ${busiest} of ${cap} in a day` : ""}`),
		tile("Uninstall answers", String(model.uninstallFeedback.length), model.answerFeedback.length ? `${plural(model.answerFeedback.length, "answer")} marked not helpful` : "No answers marked not helpful"),
	].join("");
	const ranges = DASHBOARD_RANGES.map((days) => `<a class="range" href="?days=${days}"${days === range.days ? ' aria-current="page"' : ""}>${RANGE_NAMES[days]}</a>`).join("");
	const period = range.dayKeys.length > 1 ? `${dayKeyLabel(range.dayKeys[0])} to ${dayKeyLabel(range.dayKeys.at(-1))}` : dayKeyLabel(range.dayKeys[0]);
	const questionsChart = columnChart({
		title: "Questions per day",
		days: model.days,
		series: [
			{ label: "Answered", className: "s1", value: (day) => day.answered },
			{ label: "Failed", className: "s2", value: (day) => day.failed },
			{ label: "Stopped or no ending", className: "s0", value: (day) => day.stopped + day.unknown },
		],
		tableColumns: [
			{ label: "Questions", value: (day) => day.questions },
			{ label: "Answered", value: (day) => day.answered },
			{ label: "Failed", value: (day) => day.failed },
			{ label: "Stopped", value: (day) => day.stopped },
			{ label: "No ending", value: (day) => day.unknown },
		],
	});
	const peopleChart = columnChart({
		title: "People asking per day",
		days: model.days,
		series: [
			{ label: "First day asking", className: "s3", value: (day) => day.firstTime },
			{ label: "Came back", className: "s4", value: (day) => day.cameBack },
		],
		tableColumns: [
			{ label: "People", value: (day) => day.askers },
			{ label: "First day asking", value: (day) => day.firstTime },
			{ label: "Came back", value: (day) => day.cameBack },
		],
	});
	const body = `<main class="page">
<header class="top">
<div><h1>Onhand usage</h1><p class="sub">${esc(`${period}. Days and times are in ${zoneName(timeZone)}. Updated ${clock(model.generatedMs, timeZone)}.`)}</p></div>
${signOut ? '<form method="post" action="/logout"><button type="submit">Sign out</button></form>' : ""}
</header>
<nav class="ranges" aria-label="Range">${ranges}</nav>
<section class="tiles">${tiles}</section>
<div class="pair">${questionsChart}${peopleChart}</div>
${askersCard(model)}
${problemsCard(model)}
${toolFailuresCard(model)}
<div class="pair">${freeCard(model)}${featuresCard(model)}</div>
${quietCard(model)}
<div class="pair">${uninstallCard(model)}${answerFeedbackCard(model)}</div>
<div class="pair">${breakdownCard(model)}${storesCard(model)}</div>
${oursCard(model)}
<p class="foot">These counts are a floor. An install on ChatGPT sign-in or its own key with usage data off sends nothing, and one on Onhand Free with usage data off shows only its model calls. Onhand's usage events carry names, counts and timings, never page or prompt text.</p>
</main>
<div id="tip" class="tip" role="tooltip" hidden></div>`;
	return shell({ title: "Onhand usage", body, nonce, script: `(${tooltipScript.toString()})();` });
}

export function renderLoginPage({ nonce = "", wrong = false } = {}) {
	const body = `<main class="sign"><section class="card"><h1>Onhand usage</h1>
<form method="post" action="/login">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
${wrong ? '<p class="error" role="alert">That password is not right.</p>' : ""}
<button type="submit">Sign in</button>
</form></section></main>`;
	return shell({ title: "Onhand usage", body, nonce });
}

export function renderErrorPage({ nonce = "", message = "" } = {}) {
	const body = `<main class="sign"><section class="card"><h1>Onhand usage</h1><p class="error" role="alert">The usage data could not be loaded.</p><p class="card-note">${esc(message)}</p><p><a href="/">Try again</a></p></section></main>`;
	return shell({ title: "Onhand usage", body, nonce });
}
