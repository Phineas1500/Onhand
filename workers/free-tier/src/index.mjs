// Onhand free tier proxy.
//
// Proxies text, image, and function-calling requests to OpenAI's official API.
// POST /v1/register issues an anonymous token; /v1/chat/completions streams
// completions; /v1/decisions answers the extension's request classifier;
// /v1/telemetry and /v1/error-reports collect diagnostics; /v1/answer-feedback
// takes a reader's "this answer missed" report; /v1/uninstall-feedback takes
// answers from the survey page that opens when Onhand is removed.
// Per-device, per-turn, concurrency, and shared cost controls stay server-side.
// Places OpenAI doesn't serve get a different model through OpenRouter; see
// region-fallback.mjs.
// Secrets/bindings: OPENAI_API_KEY, OPENROUTER_API_KEY, FREE_TIER_KV, FREE_TIER_COST_LEDGER.

import { fetchOpenRouterGenerationMetadata, reportedGenerationCost } from "./generation-metadata.mjs";
import { ALLOWED_CLIENT_MODELS, OPENAI_CHAT_URL, OPENAI_DECISIONS_URL, SERVICE_UNAVAILABLE_MESSAGE, accountRefusal, decisionsUsageCost, prepareDecisionsRequestBody, prepareOpenAIRequestBody, openAIUsageCost } from "./openai-upstream.mjs";
import { FIXED_TEXTS } from "./fixed-texts.mjs";
import { OPENROUTER_CHAT_URL, REGION_UNAVAILABLE_MESSAGE, isOpenAIRegionRefusal, openRouterUsageCost, prepareRegionFallbackRequestBody, regionFallbackModel, regionUnavailable } from "./region-fallback.mjs";

// Of a body's text, unpacked: see readBodyText.
const MAX_BODY_BYTES = 2_500_000;
const UNREADABLE_BODY_MESSAGE = "Request body must be plain or gzipped JSON.";
const MAX_TELEMETRY_BODY_BYTES = 32_000;
const MAX_ERROR_REPORT_BODY_BYTES = 64_000;
const DEFAULT_DAILY_COST_CAP_USD = 10;
const DEFAULT_REQUEST_COST_RESERVATION_USD = 0.25;
const DEFAULT_CONCURRENT_REQUEST_CAP = 4;
const DEFAULT_DEVICE_CONCURRENT_REQUEST_CAP = 2;
// Shorter than the durable five-minute admission lease, including stream time.
const UPSTREAM_REQUEST_TIMEOUT_MS = 4 * 60_000;
// How long a disconnected request waits for its interrupted admission call
// before releasing the admission by id instead.
const ADMISSION_DISCONNECT_WAIT_MS = 3_000;
const DEFAULT_DAILY_REQUEST_CAP = 300;
// The daily limit for a browser signed in to an Onhand account (the header
// below, checked by the relay). Equal to DAILY_REQUEST_CAP, an account gives
// nothing more and the extension offers nothing.
const DEFAULT_ACCOUNT_DAILY_REQUEST_CAP = 1000;
// More calls for a signed-in browser that has used most of its day: how many
// each time it asks, and how many times a day it may. Either at 0 turns it off.
const DEFAULT_ACCOUNT_EXTRA_REQUESTS = 1000;
const DEFAULT_ACCOUNT_EXTRA_PER_DAY = 1;
// How much of the day must be used before more is given, and before the
// extension is told there is more to offer (ACCOUNT_EXTRA_NEAR_SHARE, above 0
// and at most 1). Half: the owner's choice of 2026-12-11, so a heavy reader
// is offered more well before a question is refused.
const DEFAULT_ACCOUNT_EXTRA_NEAR_SHARE = 0.5;
// A device is new for this many days after it signs up, unless its browser is
// signed in to an Onhand account (NEW_DEVICE_DAYS; 0 means no device is new).
// New devices together may use this share of the day's cost cap
// (NEW_DEVICE_COST_SHARE, above 0 and at most 1; 1 keeps nothing back). The
// rest stays for the devices that were there before and for signed-in ones,
// however many devices are signed up in a day.
const DEFAULT_NEW_DEVICE_DAYS = 7;
const DEFAULT_NEW_DEVICE_COST_SHARE = 1;
// Sign-ups in a day, from everywhere, by callers that do not say they are a
// browser (REGISTRATIONS_OTHER_CLIENTS_PER_DAY). The extension signs up from
// a browser, so none of these is an install.
const DEFAULT_REGISTRATIONS_OTHER_CLIENTS_PER_DAY = 3;
const DEFAULT_TURN_MODEL_CALL_CAP = 50;
const DEFAULT_HEAVY_TURN_MODEL_CALLS = 10;
const DEFAULT_HEAVY_TURN_COST_USD = 0.01;
const DEFAULT_HEAVY_TURN_TOKENS = 100_000;
const ERROR_REPORT_TTL_SECONDS = 60 * 60 * 24 * 90;
const MAX_UNINSTALL_FEEDBACK_BODY_BYTES = 8_000;
const MAX_UNINSTALL_FEEDBACK_COMMENT_CHARS = 1000;
const MAX_UNINSTALL_FEEDBACK_EMAIL_CHARS = 254;
const UNINSTALL_FEEDBACK_TTL_SECONDS = 60 * 60 * 24 * 365;
const MAX_ANSWER_FEEDBACK_BODY_BYTES = 16_000;
const MAX_ANSWER_FEEDBACK_COMMENT_CHARS = 1000;
const ANSWER_FEEDBACK_TTL_SECONDS = 60 * 60 * 24 * 90;
// What a reader can say went wrong with an answer (sidebar.js).
const ANSWER_FEEDBACK_REASONS = new Set(["wrong", "off_topic", "unclear", "marks", "slow", "other"]);
const ANSWER_FEEDBACK_PAGE_KINDS = new Set(["web", "pdf", "doc"]);
// Answers on website/uninstalled.html, and the details the extension passes it.
const UNINSTALL_REASONS = new Set(["not_working", "answers", "slow", "unclear", "setup", "limit", "privacy", "trying", "other"]);
const UNINSTALL_BROWSERS = new Set(["chrome", "edge", "firefox", "opera"]);
const UNINSTALL_SETUPS = new Set(["free", "signin", "key", "none"]);
const UNINSTALL_QUESTION_BUCKETS = new Set(["0", "1", "2-5", "6+"]);
const MAX_COMPLETION_BODY_BYTES = 8 * 1024 * 1024;
const QUOTA_BYPASS_HEADER = "X-Onhand-Quota-Bypass";
const QUOTA_BYPASS_SOURCE = "free-tier-bypass";
// What a signed-in browser sends: its id on its Onhand account and a
// signature only it can make. Neither is its key, and neither says who the
// person is. The relay, which keeps the accounts, says whether they are good
// (signedInAccount below). The name ends in "Auth" on purpose: Cloudflare
// blanks, in the request records it keeps for a Worker, the value of any
// header whose name contains "auth", as it does for Authorization.
const ACCOUNT_HEADER = "X-Onhand-Account-Auth";
const ACCOUNT_HEADER_PATTERN = /^([a-f0-9]{32})\.([a-f0-9]{64})$/;
const ACCOUNT_NAME_PATTERN = /^[a-f0-9]{32}$/;
const ACCOUNT_CHECK_TIMEOUT_MS = 1500;
// How long a yes from the relay is believed (ACCOUNT_KNOWN_SECONDS), and a
// no. A browser signed out on the account's page keeps the higher limit for
// at most the first.
const DEFAULT_ACCOUNT_KNOWN_SECONDS = 300;
const ACCOUNT_UNKNOWN_MS = 60_000;
const ACCOUNT_CACHE_ENTRIES = 500;
const TELEMETRY_EVENT_NAMES = new Set([
	"diagnostics_enabled",
	"extension_installed",
	"extension_updated",
	"options_opened",
	"settings_saved",
	"sidepanel_opened",
	"sidepanel_closed",
	"prompt_submitted",
	"prompt_succeeded",
	"prompt_failed",
	"prompt_stopped",
	"session_started",
	"session_restored",
	"session_restore_failed",
	"browser_run_js_started",
	"browser_run_js_succeeded",
	"browser_run_js_failed",
	"feature_used",
	"extension_active",
]);
// An extension_active event is sent once a day while the browser runs with
// Onhand installed. Its result says roughly how many questions the install
// has had answered, in the uninstall survey's buckets.
const TELEMETRY_ACTIVE_RESULTS = new Set(["answered_0", "answered_1", "answered_2_5", "answered_6_plus"]);
const TELEMETRY_EVENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A feature_used event names the feature in its result ("ask_starter",
// "notes_copied"). Only an identifier passes, so free text sent there never
// reaches Analytics Engine; the extension keeps the list of names.
const TELEMETRY_FEATURE_NAME_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
const ERROR_REPORT_TYPES = new Set(["prompt_error", "runtime_error", "voice_error", "options_error"]);

const FIXED_TEXTS_HEADER = "X-Onhand-Fixed-Texts";
// The extension's client library adds these to every model request. A browser
// that withholds the extension's access to sites asks before sending them, and
// sends nothing when one is missing here (ONH-94).
const CLIENT_LIBRARY_HEADERS = [
	"X-Stainless-Lang",
	"X-Stainless-Package-Version",
	"X-Stainless-OS",
	"X-Stainless-Arch",
	"X-Stainless-Runtime",
	"X-Stainless-Runtime-Version",
	"X-Stainless-Retry-Count",
];
const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "POST, OPTIONS",
	"Access-Control-Allow-Headers": `Authorization, Content-Type, Content-Encoding, X-Onhand-Turn-Id, X-Onhand-Session-Id, ${ACCOUNT_HEADER}, ${QUOTA_BYPASS_HEADER}, ${CLIENT_LIBRARY_HEADERS.join(", ")}`,
	"Access-Control-Expose-Headers": FIXED_TEXTS_HEADER,
	"Access-Control-Max-Age": "86400",
};

function json(status, body) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...CORS_HEADERS },
	});
}

function todayKey() {
	return new Date(Date.now()).toISOString().slice(0, 10);
}

function clientIp(request) {
	return request.headers.get("CF-Connecting-IP") || "unknown";
}

// The part of a caller's address that its network shares: the first 64 bits
// of an IPv6 address (one home, phone or server is given that whole block and
// can use any address in it), the first 24 of an IPv4 address. Sign-ups are
// counted against this, so that moving to another address of the same network
// does not start a new count. Like the address, it is only used hashed
// (bumpDailyCounter), and anything not read as an address is used whole.
function clientNetwork(request) {
	const ip = clientIp(request).trim().toLowerCase();
	const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip);
	if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
	const halves = ip.split("%")[0].split("::");
	if (!ip.includes(":") || halves.length > 2) return ip;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves[1] ? halves[1].split(":") : [];
	// "::" stands for as many zero groups as make eight.
	const groups = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
	if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return ip;
	return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

// Whether a device counts as new: see DEFAULT_NEW_DEVICE_DAYS. `record` is
// what is kept for its token, with the date of its sign-up. A token with no
// date is from before dates were kept, and is not new.
function deviceIsNew(env, record) {
	const days = envNumber(env, "NEW_DEVICE_DAYS", DEFAULT_NEW_DEVICE_DAYS);
	if (!(days > 0)) return false;
	let createdAt = NaN;
	try { createdAt = Date.parse(JSON.parse(record)?.createdAt); } catch {}
	return Number.isFinite(createdAt) && Date.now() - createdAt < days * 86_400_000;
}

// What new devices together may spend of the day's cost cap.
function newDeviceCostCap(env) {
	const costCap = envNumber(env, "DAILY_COST_CAP_USD", DEFAULT_DAILY_COST_CAP_USD);
	const set = Number(env?.NEW_DEVICE_COST_SHARE);
	return costCap * (set > 0 && set <= 1 ? set : DEFAULT_NEW_DEVICE_COST_SHARE);
}

function compactString(value, maxLength = 120) {
	return String(value || "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function compactIdentifier(value, maxLength = 120) {
	return String(value || "")
		.trim()
		.replace(/[^A-Za-z0-9_.:-]/g, "_")
		.slice(0, maxLength);
}

function compactStructuredString(value, maxLength = 1200) {
	const text = String(value || "")
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function finiteNumber(value, fallback = 0) {
	const number = Number(value);
	return Number.isFinite(number) ? number : fallback;
}

function telemetryToolStepCount(data) {
	const explicitCount = finiteNumber(data.tool_step_count ?? data.toolStepCount);
	const actionCount = finiteNumber(data.action_count ?? data.actionCount);
	return Math.max(explicitCount, actionCount);
}

function envNumber(env, name, fallback) {
	const number = Number(env?.[name]);
	return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function timingSafeEqualText(left, right) {
	const a = String(left || "");
	const b = String(right || "");
	if (!a || !b || a.length !== b.length) return false;
	let diff = 0;
	for (let index = 0; index < a.length; index += 1) {
		diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
	}
	return diff === 0;
}

function envIdentifierSet(value) {
	return String(value || "")
		.split(/[\s,]+/g)
		.map((entry) => compactIdentifier(entry, 120))
		.filter(Boolean);
}

function envDateMs(value) {
	const text = String(value || "").trim();
	if (!text) return 0;
	const numeric = Number(text);
	if (Number.isFinite(numeric) && numeric > 0) return numeric > 10_000_000_000 ? numeric : numeric * 1000;
	const parsed = Date.parse(text);
	return Number.isFinite(parsed) ? parsed : 0;
}

function quotaBypassAuthorized(request, env, deviceHash = "") {
	const secret = String(env?.ONHAND_FREE_QUOTA_BYPASS_SECRET || "").trim();
	if (secret.length < 16) return false;
	const provided = String(request.headers.get(QUOTA_BYPASS_HEADER) || "").trim();
	if (!timingSafeEqualText(provided, secret)) return false;
	const allowedDeviceHashes = envIdentifierSet(env?.ONHAND_FREE_QUOTA_BYPASS_DEVICE_HASHES);
	if (!allowedDeviceHashes.length || !allowedDeviceHashes.includes(compactIdentifier(deviceHash, 120))) return false;
	const expiresAtMs = envDateMs(env?.ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT);
	return expiresAtMs > Date.now();
}

// The relay's name for the Onhand account a request's browser is signed in
// to, or "" for a request that is not from a signed-in browser. The name says
// nothing about the person: it is only what one account's requests share, so
// that a day's count can be kept for it.
//
// Asked over a service binding (ONHAND_ACCOUNTS, wrangler.toml), and what was
// learned is remembered for a few minutes in this isolate. Anything short of
// a clear yes counts as signed out, which costs the reader only the higher
// limit: a relay that is slow or down never holds up or fails a question.
const accountChecks = new Map();
async function signedInAccount(request, env) {
	const sent = ACCOUNT_HEADER_PATTERN.exec(String(request.headers.get(ACCOUNT_HEADER) || "").trim());
	const accounts = env?.ONHAND_ACCOUNTS;
	if (!sent || !accounts || typeof accounts.account !== "function") return "";
	const known = accountChecks.get(sent[0]);
	if (known && known.until > Date.now()) return known.account;
	let account;
	try {
		const answer = await withTimeout(Promise.resolve(accounts.account(sent[1], sent[2])), ACCOUNT_CHECK_TIMEOUT_MS);
		account = ACCOUNT_NAME_PATTERN.test(String(answer?.account || "")) ? answer.account : "";
	} catch (error) {
		// The request goes on as signed out. Logged so that a relay or a binding
		// that stops answering shows up; never with the browser's id or signature.
		console.error("free_tier_account_check_failed", error?.message === "timed out" ? "timeout" : "error");
		return "";
	}
	if (accountChecks.size >= ACCOUNT_CACHE_ENTRIES) accountChecks.clear();
	const knownMs = envNumber(env, "ACCOUNT_KNOWN_SECONDS", DEFAULT_ACCOUNT_KNOWN_SECONDS) * 1000;
	accountChecks.set(sent[0], { account, until: Date.now() + (account ? knownMs : Math.min(knownMs, ACCOUNT_UNKNOWN_MS)) });
	return account;
}

// The two daily limits, and which one a request is held to.
function dailyRequestCaps(env, account) {
	const signedOut = envNumber(env, "DAILY_REQUEST_CAP", DEFAULT_DAILY_REQUEST_CAP);
	const signedIn = Math.max(signedOut, envNumber(env, "ACCOUNT_DAILY_REQUEST_CAP", DEFAULT_ACCOUNT_DAILY_REQUEST_CAP));
	return { signedOut, signedIn, cap: account ? signedIn : signedOut };
}
const accountDailyKey = (account, day) => (account ? `account:${account}:${day}` : "");
// More calls an account can add to its day (handleUsageMore): { size, most,
// share }, and the name of the day's count of how many times it has.
function accountExtra(env) {
	const size = Math.floor(envNumber(env, "ACCOUNT_EXTRA_REQUESTS", DEFAULT_ACCOUNT_EXTRA_REQUESTS));
	const most = Math.floor(envNumber(env, "ACCOUNT_EXTRA_PER_DAY", DEFAULT_ACCOUNT_EXTRA_PER_DAY));
	const set = Number(env?.ACCOUNT_EXTRA_NEAR_SHARE);
	const share = set > 0 && set <= 1 ? set : DEFAULT_ACCOUNT_EXTRA_NEAR_SHARE;
	return size > 0 && most > 0 ? { size, most, share } : { size: 0, most: 0, share };
}
const accountExtraKey = (account, day) => (account ? `extra:${account}:${day}` : "");
// What the extension is told about a device's day. `limit` includes the calls
// the account has added; `more` is how many it could add now, or 0.
function usageAnswer(env, account, caps, counts) {
	const extra = accountExtra(env);
	const taken = account ? Math.min(Number(counts.extra) || 0, extra.most) : 0;
	const limit = caps.cap + taken * extra.size;
	const used = Math.max(counts.device, counts.account);
	const more = account && taken < extra.most && used >= limit * extra.share ? extra.size : 0;
	return { used, limit, signedIn: Boolean(account), signedInLimit: caps.signedIn, more };
}

function firstFiniteNumber(...values) {
	for (const value of values) {
		if (value == null || value === "") continue;
		const number = Number(value);
		if (Number.isFinite(number)) return number;
	}
	return undefined;
}

function finiteBoolean(value) {
	return Boolean(value);
}

// Pi stamps model calls with its own User-Agent ("pi (browser)", from 1.4
// "pi/1.4.0 (browser)"). Chromium drops it, but Firefox sends it in place of
// its own, so it marks a Firefox install's chat calls. It names no OS.
const PI_BROWSER_USER_AGENT = /^pi(\/\S+)? \(browser\)$/;

function userAgentFamily(request) {
	const ua = request.headers.get("User-Agent") || "";
	if (PI_BROWSER_USER_AGENT.test(ua)) return "firefox";
	if (/Edg\//.test(ua)) return "edge";
	if (/Chrome\//.test(ua) && !/Chromium\//.test(ua)) return "chrome";
	if (/Chromium\//.test(ua)) return "chromium";
	if (/Firefox\//.test(ua)) return "firefox";
	if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) return "safari";
	return ua ? "other" : "unknown";
}

// Coarse OS only. ChromeOS is the one that matters: most installs are on
// school Chromebooks, whose web filters may block the Worker.
function operatingSystemFamily(request) {
	const ua = request.headers.get("User-Agent") || "";
	if (/\bCrOS\b/.test(ua)) return "chromeos";
	if (/Android/.test(ua)) return "android";
	if (/iPhone|iPad|iPod/.test(ua)) return "ios";
	if (/Windows/.test(ua)) return "windows";
	if (/Macintosh|Mac OS X/.test(ua)) return "mac";
	if (/Linux|X11/.test(ua)) return "linux";
	return "other";
}

function analyticsContext(request) {
	const cf = request?.cf || {};
	const browser = request ? userAgentFamily(request) : "unknown";
	const piBrowser = Boolean(request) && PI_BROWSER_USER_AGENT.test(request.headers.get("User-Agent") || "");
	return {
		country: compactString(cf.country || "", 16),
		colo: compactString(cf.colo || "", 16),
		// Analytics Engine allows 20 blobs and all are taken, so browsers carry
		// their OS here ("chrome/chromeos"). "other" (scripts) and "unknown"
		// stay bare: the ops report matches them exactly. Pi's UA has no OS.
		userAgentFamily: browser === "other" || browser === "unknown" || piBrowser ? browser : `${browser}/${operatingSystemFamily(request)}`,
	};
}

function analyticsDataPoint(eventName, fields, context) {
	return {
		indexes: [compactString(eventName, 80)],
		blobs: [
			compactString(eventName, 80),
			compactString(fields.source || "free-tier", 48),
			compactString(fields.result || "", 48),
			compactString(fields.model || "", 120),
			compactString(fields.provider || "", 80),
			context.country,
			context.colo,
			context.userAgentFamily,
			compactString(fields.extensionVersion || "", 40),
			compactString(fields.runtimeRevision || "", 80),
			compactString(fields.authMode || "", 40),
			compactString(fields.aiProvider || "", 80),
			compactString(fields.aiModel || "", 120),
			compactString(fields.deviceHash || "", 80),
			compactString(fields.errorCode || "", 80),
			compactIdentifier(fields.turnId || "", 80),
			compactIdentifier(fields.sessionId || "", 80),
			compactIdentifier(fields.generationId || "", 120),
			// Free chat events carry the upstream model here; extension prompt
			// events carry their coarse tool-failure reasons instead.
			compactString(fields.upstreamModel || fields.toolFailureReasons || "", 160),
			// Free chat events carry the provider's request id here; extension
			// prompt events carry why model calls were asked again instead.
			compactIdentifier(fields.providerRequestId || "", 120) || compactString(fields.modelRetryReasons || "", 80),
		],
		doubles: [
			Date.now(),
			finiteNumber(fields.status),
			finiteNumber(fields.durationMs),
			finiteNumber(fields.bodyBytes),
			finiteNumber(fields.current),
			finiteNumber(fields.cap),
			// Free chat events carry a call's tokens in the next three. An
			// extension prompt event has none, and carries the turn's model
			// calls as the browser saw them instead: how many, the time in
			// them, and the time lost to calls that failed and were asked again.
			finiteNumber(fields.promptTokens || fields.modelCallCount),
			finiteNumber(fields.completionTokens || fields.modelDurationMs),
			finiteNumber(fields.totalTokens || fields.modelRetryWaitMs),
			finiteNumber(fields.cost),
			finiteNumber(fields.actionCount),
			finiteNumber(fields.artifactCount),
			finiteNumber(fields.toolStepCount),
			finiteNumber(fields.toolFailureCount),
			finiteNumber(fields.recoveredToolFailureCount),
			finiteNumber(fields.finalToolFailureCount),
			finiteNumber(fields.toolDurationMs),
			finiteNumber(fields.failedToolDurationMs),
			// 1 for an unpacked (development) build of the extension: ours, not a reader's.
			finiteNumber(fields.devBuild),
			// How many times the extension had tried to send this event before.
			finiteNumber(fields.deliveryAttempt),
		],
	};
}

function writeAnalytics(ctx, env, eventName, fields = {}, request = null) {
	const analytics = env?.ONHAND_ANALYTICS;
	if (!analytics || typeof analytics.writeDataPoint !== "function") return;
	const context = analyticsContext(request);
	const task = Promise.resolve().then(() => {
		analytics.writeDataPoint(analyticsDataPoint(eventName, fields, context));
	}).catch(() => {});
	if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
}

function writeCompletionAnalyticsAndAccounting(ctx, env, eventName, fields, request = null) {
	const analytics = env?.ONHAND_ANALYTICS;
	const context = analyticsContext(request);
	const durableUsage = recordCompletionAccounting(env, analytics, context, fields);
	const task = (async () => {
		// Persist terminal usage and recovery work before optional metadata I/O.
		await durableUsage;
		const enrichedFields = await enrichCompletionFields(env, fields);
		// Accounting must not depend on the optional analytics binding succeeding.
		await recordCompletionAccounting(env, analytics, context, enrichedFields);
		if (analytics && typeof analytics.writeDataPoint === "function") {
			try { analytics.writeDataPoint(analyticsDataPoint(eventName, enrichedFields, context)); } catch {}
		}
	})().catch((error) => {
		console.error("free_tier_accounting_failed", fields.accountingId, String(error?.message || error));
		writeAnalytics(ctx, env, "free_tier_accounting_failed", { ...fields, result: "error", errorCode: "accounting_failed" }, request);
	});
	if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
	// Release the active slot before EOF reaches the client's next model call,
	// without holding its response open for metadata retries.
	return durableUsage.catch(() => {});
}

async function hashIdentifier(value) {
	const text = compactString(value, 512);
	if (!text) return "";
	const bytes = new TextEncoder().encode(text);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("")
		.slice(0, 32);
}

async function bumpDailyCounter(env, key, cap, eventId = "") {
	// IP quotas do not compete for the daily cost object: each key has its own
	// small durable counter. The raw IP is not exposed in the object name.
	const name = `quota:${await hashIdentifier(key)}`;
	try { return await dailyCostLedger(env, name).increment({ day: todayKey(), key, cap, ...(eventId ? { eventId } : {}) }); }
	catch {
		console.error("free_tier_quota_unavailable", name);
		return { allowed: false, current: 0, unavailable: true };
	}
}

async function ledgerOperation(env, day, method, entry) {
	for (let attempt = 1; ; attempt += 1) {
		try { return await dailyCostLedger(env, day)[method](entry); }
		catch (error) {
			if (attempt === 3) throw error;
			await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
		}
	}
}

function withTimeout(promise, ms) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), ms); }),
	]).finally(() => clearTimeout(timer));
}

// A disconnect cut off the admission call, so its outcome is unknown: settle
// the id if the ledger admitted it. "Unknown admission" means it has not, or
// not yet, so look again briefly before giving up to the lease alarm.
async function releaseInterruptedAdmission(env, day, id) {
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		try {
			await dailyCostLedger(env, day).settle({ day, id, noCharge: true });
			return;
		} catch (error) {
			if (!/Unknown admission/.test(String(error?.message || error))) return;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
}

function dailyCostLedger(env, day) {
	if (!env.FREE_TIER_COST_LEDGER) throw new Error("FREE_TIER_COST_LEDGER binding is required");
	return env.FREE_TIER_COST_LEDGER.getByName(day);
}

function turnModelCallKey(deviceHash, telemetryIds, day) {
	const turnKey = compactIdentifier(telemetryIds.turnId || telemetryIds.sessionId || "", 80);
	if (!turnKey) return "";
	return `turn-call:${deviceHash}:${day}:${turnKey}`;
}

function heavyTurnReasons(env, fields) {
	const reasons = [];
	const turnModelCalls = finiteNumber(fields.actionCount);
	const totalTokens = finiteNumber(fields.totalTokens);
	const cost = finiteNumber(fields.cost);
	const modelCallThreshold = envNumber(env, "HEAVY_TURN_MODEL_CALLS", DEFAULT_HEAVY_TURN_MODEL_CALLS);
	const tokenThreshold = envNumber(env, "HEAVY_TURN_TOKENS", DEFAULT_HEAVY_TURN_TOKENS);
	const costThreshold = envNumber(env, "HEAVY_TURN_COST_USD", DEFAULT_HEAVY_TURN_COST_USD);
	if (modelCallThreshold > 0 && turnModelCalls >= modelCallThreshold) reasons.push("model_calls");
	if (tokenThreshold > 0 && totalTokens >= tokenThreshold) reasons.push("tokens");
	if (costThreshold > 0 && cost >= costThreshold) reasons.push("cost");
	return reasons;
}

async function markHeavyTurnOnce(env, fields) {
	const turnKey = compactIdentifier(fields.turnId || fields.sessionId || "", 80);
	const deviceHash = compactIdentifier(fields.deviceHash || "", 80);
	if (!turnKey || !deviceHash) return true;
	const key = `heavy-turn:${deviceHash}:${todayKey()}:${turnKey}`;
	return (await bumpDailyCounter(env, key, 1)).allowed;
}

async function recordCompletionAccounting(env, analytics, context, fields) {
	if (!fields.quotaBypassed) {
		const entry = {
			day: fields.accountingDay,
			id: fields.accountingId,
			generationId: fields.generationId,
			cost: firstFiniteNumber(fields.cost),
			resolved: Boolean(fields.costResolved),
			noCharge: Boolean(fields.noCharge) || (fields.status >= 400 && fields.status < 500 && fields.status !== 408 && !fields.generationId && firstFiniteNumber(fields.cost) === undefined),
			adjustmentPoint: analyticsDataPoint("free_tier_cost_adjustment", { ...fields, cost: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, durationMs: 0, actionCount: 0, result: "reconciled" }, context),
		};
		await ledgerOperation(env, fields.accountingDay, "settle", entry);
	}
	const reasons = heavyTurnReasons(env, fields);
	if (!reasons.length) return;
	try { if (!(await markHeavyTurnOnce(env, fields))) return; } catch { return; }
	if (!analytics || typeof analytics.writeDataPoint !== "function") return;
	const cap = envNumber(env, "TURN_MODEL_CALL_CAP", DEFAULT_TURN_MODEL_CALL_CAP);
	try { analytics.writeDataPoint(analyticsDataPoint("free_tier_heavy_turn", {
		...fields,
		result: "warn",
		current: fields.actionCount,
		cap,
		errorCode: reasons.join(","),
	}, context)); } catch {}
}

function requestTelemetryIds(request) {
	return {
		turnId: compactIdentifier(request.headers.get("X-Onhand-Turn-Id") || "", 80),
		sessionId: compactIdentifier(request.headers.get("X-Onhand-Session-Id") || "", 80),
	};
}

async function handleRegister(request, env, ctx) {
	const startedAt = Date.now();
	if (regionUnavailable(env, request)) {
		writeAnalytics(ctx, env, "register_denied", {
			result: "denied",
			status: 403,
			durationMs: Date.now() - startedAt,
			errorCode: "region_unavailable",
		}, request);
		return json(403, { error: { message: REGION_UNAVAILABLE_MESSAGE, code: "region_unavailable" } });
	}
	// Counted for the caller's network, not its one address (clientNetwork).
	const cap = envNumber(env, "REGISTRATIONS_PER_IP_PER_DAY", 5);
	const networkKey = `reg:${clientNetwork(request)}:${todayKey()}`;
	const { allowed, current, unavailable } = await bumpDailyCounter(env, networkKey, cap);
	if (unavailable) return json(503, { error: { message: "Onhand Free registration is temporarily unavailable. Please try again shortly." } });
	if (!allowed) {
		writeAnalytics(ctx, env, "register_rate_limited", {
			result: "denied",
			status: 429,
			durationMs: Date.now() - startedAt,
			current,
			cap,
			errorCode: "network_cap",
		}, request);
		return json(429, { error: { message: "Too many free-tier registrations from this network today. Try again tomorrow or use your own API key." } });
	}
	// A caller that does not say it is a browser is not the extension. A few a
	// day are let through, from everywhere together, so that a program signing
	// up devices is held to those few whatever addresses it comes from. A user
	// agent is only what the caller says, so this stops no one who looks: the
	// share of the budget kept from new devices (deviceIsNew) is what holds
	// then.
	const family = userAgentFamily(request);
	if (family === "other" || family === "unknown") {
		const otherCap = envNumber(env, "REGISTRATIONS_OTHER_CLIENTS_PER_DAY", DEFAULT_REGISTRATIONS_OTHER_CLIENTS_PER_DAY);
		const others = await bumpDailyCounter(env, `reg-other-clients:${todayKey()}`, otherCap);
		if (others.unavailable) return json(503, { error: { message: "Onhand Free registration is temporarily unavailable. Please try again shortly." } });
		if (!others.allowed) {
			writeAnalytics(ctx, env, "register_rate_limited", {
				result: "denied",
				status: 429,
				durationMs: Date.now() - startedAt,
				current: others.current,
				cap: otherCap,
				errorCode: "other_clients_cap",
			}, request);
			return json(429, { error: { message: "Onhand Free is set up by the Onhand browser extension. Install Onhand in your browser, or use your own API key.", code: "other_clients_cap" } });
		}
	}
	const token = `oft_${crypto.randomUUID().replaceAll("-", "")}`;
	await env.FREE_TIER_KV.put(`token:${token}`, JSON.stringify({ createdAt: new Date().toISOString() }));
	writeAnalytics(ctx, env, "register_success", {
		result: "ok",
		status: 200,
		durationMs: Date.now() - startedAt,
		current,
		cap,
	}, request);
	return json(200, { token });
}

function extractSsePayload(line) {
	const trimmed = line.trim();
	if (!trimmed.startsWith("data:")) return null;
	const data = trimmed.slice(5).trim();
	if (!data || data === "[DONE]") return null;
	try {
		return JSON.parse(data);
	} catch {
		return null;
	}
}

function providerFromPayload(payload) {
	const metadata = payload?.openrouter_metadata && typeof payload.openrouter_metadata === "object" ? payload.openrouter_metadata : {};
	const provider = metadata.provider_name || metadata.provider || payload?.provider_name || payload?.provider;
	return compactString(provider || "", 80);
}


async function enrichCompletionFields(env, fields) {
	if (fields.costResolved || fields.provider === "openai") return fields;
	const metadata = await fetchOpenRouterGenerationMetadata(env, fields.generationId);
	if (!metadata) return fields;
	const promptTokens = firstFiniteNumber(metadata.tokens_prompt, metadata.native_tokens_prompt, fields.promptTokens);
	const completionTokens = firstFiniteNumber(metadata.tokens_completion, metadata.native_tokens_completion, fields.completionTokens);
	const metadataTotalTokens = Number.isFinite(promptTokens) && Number.isFinite(completionTokens) ? promptTokens + completionTokens : undefined;
	const totalTokens = firstFiniteNumber(
		metadata.total_tokens,
		metadataTotalTokens,
		fields.totalTokens,
	);
	return {
		...fields,
		provider: compactString(metadata.provider_name || fields.provider || "", 80),
		generationId: compactIdentifier(metadata.id || fields.generationId || "", 120),
		upstreamModel: compactString(metadata.model || fields.upstreamModel || "", 160),
		providerRequestId: compactIdentifier(metadata.request_id || fields.providerRequestId || "", 120),
		promptTokens,
		completionTokens,
		totalTokens,
		cost: reportedGenerationCost(metadata) ?? firstFiniteNumber(fields.cost),
		costResolved: reportedGenerationCost(metadata) !== undefined,
	};
}

function instrumentCompletionBody(body, env, ctx, baseFields, request, isSse) {
	if (!body) return body;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	let usage = null;
	let generationId = "";
	let persistedGenerationId = "";
	let upstreamModel = "";
	let provider = compactString(baseFields.provider || "", 80);
	let providerRequestId = baseFields.providerRequestId || "";
	let streamedBytes = 0;
	let finished = false;
	let cancelled = false;
	let jsonTooLarge = false;
	let activeRead = null;
	let cancelTask = null;
	const onRequestAbort = () => { cancel(request.signal.reason); };
	const usageCost = baseFields.provider === "openrouter" ? openRouterUsageCost : openAIUsageCost;

	function readPayload(payload) {
		if (!payload || typeof payload !== "object") return;
		if (payload.usage && typeof payload.usage === "object") usage = { ...usage, ...payload.usage };
		if (payload.id) generationId = compactIdentifier(payload.id, 120) || generationId;
		if (payload.model) upstreamModel = compactString(payload.model, 160) || upstreamModel;
		if (payload.request_id) providerRequestId = compactIdentifier(payload.request_id, 120) || providerRequestId;
		provider = providerFromPayload(payload) || provider;
	}

	function readChunk(bytes) {
		streamedBytes += bytes.byteLength;
		if (!isSse && streamedBytes > MAX_COMPLETION_BODY_BYTES) {
			jsonTooLarge = true;
			buffered = "";
			return;
		}
		if (jsonTooLarge) return;
		buffered += decoder.decode(bytes, { stream: true });
		if (isSse) {
			const lines = buffered.split(/\r?\n/);
			buffered = lines.pop() || "";
			for (const line of lines) readPayload(extractSsePayload(line));
		}
	}

	async function persistGeneration() {
		if (baseFields.quotaBypassed || !generationId || persistedGenerationId === generationId) return;
		await ledgerOperation(env, baseFields.accountingDay, "observe", { day: baseFields.accountingDay, id: baseFields.accountingId, generationId });
		persistedGenerationId = generationId;
	}

	function finalize(result, errorCode = "") {
		if (finished) return;
		finished = true;
		request?.signal?.removeEventListener("abort", onRequestAbort);
		if (!jsonTooLarge) {
			buffered += decoder.decode();
			if (isSse) readPayload(extractSsePayload(buffered));
			else { try { readPayload(JSON.parse(buffered)); } catch {} }
		}
		const startedAt = finiteNumber(baseFields.startedAtMs);
		const fields = {
			...baseFields, result, errorCode, bodyBytes: streamedBytes,
			durationMs: startedAt > 0 ? Date.now() - startedAt : baseFields.durationMs,
			provider, generationId, upstreamModel, providerRequestId,
			promptTokens: usage?.prompt_tokens, completionTokens: usage?.completion_tokens,
			totalTokens: usage?.total_tokens, cost: usageCost(usage),
			costResolved: usageCost(usage) !== undefined,
		};
		if (!fields.costResolved && baseFields.status < 400) {
			writeAnalytics(ctx, env, "free_tier_accounting_unresolved", { ...fields, errorCode: "missing_generation_usage" }, request);
		}
		const eventName = result === "cancelled" ? "chat_stream_cancelled"
			: result === "error" ? "chat_stream_error"
				: isSse ? "chat_stream_complete" : "chat_response_complete";
		return writeCompletionAnalyticsAndAccounting(ctx, env, eventName, fields, request);
	}

	function cancel(reason) {
		if (finished) return cancelTask;
		if (cancelTask) return cancelTask;
		cancelled = true;
		cancelTask = (async () => {
			if (isSse) {
				await reader.cancel(reason).catch(() => {});
				await activeRead?.catch(() => {});
			} else {
				// JSON may not expose its generation/usage until the very last byte.
				// Finish reading this bounded model response after client disconnect.
				try {
					await activeRead;
					while (!jsonTooLarge) {
						const result = await reader.read();
						if (result.done) break;
						readChunk(result.value);
					}
				} catch {}
				await reader.cancel(reason).catch(() => {});
			}
			await finalize("cancelled", "client_cancelled");
		})();
		if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(cancelTask);
		return cancelTask;
	}

	// workerd can abandon its response pump on a real network disconnect without
	// calling the ReadableStream source's cancel hook. The incoming request signal
	// is the authoritative disconnect notification (enable_request_signal flag).
	request?.signal?.addEventListener("abort", onRequestAbort, { once: true });
	if (request?.signal?.aborted) cancel(request.signal.reason);

	return new ReadableStream({
		async pull(controller) {
			if (cancelled) return;
			// cancel can run while this read is pending. Parse any returned bytes before
			// it finalizes, and never enqueue/close an already cancelled controller.
			activeRead = (async () => {
				const result = await reader.read();
				if (!result.done) {
					readChunk(result.value);
					await persistGeneration();
				}
				return result;
			})();
			try {
				const result = await activeRead;
				if (cancelled) return;
				if (result.done) {
					await finalize(baseFields.status >= 400 ? "error" : "ok");
					controller.close();
				} else controller.enqueue(result.value);
			} catch (error) {
				if (cancelled) return;
				await reader.cancel(error).catch(() => {});
				await finalize("error", "stream_read_error");
				controller.error(error);
			}
		},
		cancel,
	});
}

// How much packed data the unpacker is given at a time. Gzip grows at most
// about 1,000 times, so one slice is at most some 4 MB of text.
const UNPACK_SLICE_BYTES = 4096;

// A request's body as text, plain or gzipped (the extension packs its longer
// ones). Null for a body that says it is packed and cannot be read: another
// encoding, or gzip that is broken or cut off.
//
// A packed body is unpacked only until its text passes `maxLength`. What comes
// back is then longer than `maxLength`, and the caller refuses it as it does a
// plain body of that size. The unpacker works through all it is given, however
// slowly its output is read, and 194 KB can unpack to 200 MB. So it gets its
// next slice only while a read is waiting for one.
async function readBodyText(request, maxLength) {
	const encoding = (request.headers.get("Content-Encoding") || "").trim().toLowerCase();
	if (!encoding || encoding === "identity") return await request.text();
	if (encoding !== "gzip" || !request.body) return null;
	const body = request.body.getReader();
	const unpacker = new DecompressionStream("gzip");
	const writer = unpacker.writable.getWriter();
	const reader = unpacker.readable.getReader();
	const decoder = new TextDecoder();
	let packed = new Uint8Array(0);
	let ended = false;
	let failed = false;
	const fail = () => { failed = true; };
	const feed = async () => {
		while (!packed.length && !ended) {
			const { done, value } = await body.read();
			if (done) ended = true;
			else packed = value;
		}
		(ended ? writer.close() : writer.write(packed.subarray(0, UNPACK_SLICE_BYTES))).catch(fail);
		packed = packed.subarray(UNPACK_SLICE_BYTES);
	};
	let text = "";
	while (text.length <= maxLength) {
		let read = null;
		const reading = reader.read().then((result) => { read = result; }, fail);
		while (!read && !failed) {
			await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, 0))]);
			if (!read && !failed && !ended) await feed();
		}
		if (failed) break;
		if (read.done) return text + decoder.decode();
		text += decoder.decode(read.value, { stream: true });
	}
	// The rest is taken in and dropped, so that the client gets to the answer.
	while (!(await body.read()).done);
	return failed ? null : text;
}

const FIXED_TEXT_LENGTHS = new Map(Object.entries(FIXED_TEXTS).map(([id, value]) => [id, JSON.stringify(value).length]));
const FIXED_TEXTS_LIST = { [FIXED_TEXTS_HEADER]: [...FIXED_TEXT_LENGTHS.keys()].join(",") };
// The ids this Worker can take, for a client that packs its bodies and sent
// this one whole. One that has never been told sends no ids.
const fixedTextsOffer = (request) => (request.headers.has("Content-Encoding") ? FIXED_TEXTS_LIST : {});

// A chat request may come as {"fixed": request}, with the instructions and
// tools that every call of an answer repeats given as {"id": ...} each. Puts
// the texts back (fixed-texts.mjs: Onhand's own, from this repo, never a
// client's) and returns the request as it would have come whole, with that
// length. Null when this Worker does not have one of them.
function withFixedTexts(sent, length) {
	const body = sent?.fixed;
	if (!body || typeof body !== "object") return { body: sent, length };
	length -= '{"fixed":}'.length;
	let missing = false;
	const whole = (value) => {
		if (typeof value?.id !== "string") return value;
		if (!FIXED_TEXT_LENGTHS.has(value.id)) { missing = true; return value; }
		length += FIXED_TEXT_LENGTHS.get(value.id) - JSON.stringify(value).length;
		return FIXED_TEXTS[value.id];
	};
	const first = body.messages?.[0];
	if (first && typeof first === "object") first.content = whole(first.content);
	if (Array.isArray(body.tools)) body.tools = body.tools.map(whole);
	return missing ? null : { body, length };
}

async function handleChatCompletions(request, env, ctx) {
	const startedAt = Date.now();
	const accountingDay = new Date(startedAt).toISOString().slice(0, 10);
	const telemetryIds = requestTelemetryIds(request);
	const auth = request.headers.get("Authorization") || "";
	const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
	if (!token || !token.startsWith("oft_")) {
		writeAnalytics(ctx, env, "chat_auth_denied", {
			...telemetryIds,
			result: "denied",
			status: 401,
			durationMs: Date.now() - startedAt,
			errorCode: "missing_token",
		}, request);
		return json(401, { error: { message: "Missing free-tier token. The Onhand extension registers one automatically; try re-selecting Onhand Free in options." } });
	}
	const deviceHash = await hashIdentifier(token);
	const known = await env.FREE_TIER_KV.get(`token:${token}`);
	if (!known) {
		writeAnalytics(ctx, env, "chat_auth_denied", {
			...telemetryIds,
			result: "denied",
			status: 401,
			durationMs: Date.now() - startedAt,
			deviceHash,
			errorCode: "unknown_token",
		}, request);
		return json(401, { error: { message: "Unknown free-tier token. Re-select Onhand Free in the extension options to register again." } });
	}

	const quotaBypassed = quotaBypassAuthorized(request, env, deviceHash);
	const source = quotaBypassed ? QUOTA_BYPASS_SOURCE : "free-tier";
	const account = quotaBypassed ? "" : await signedInAccount(request, env);
	const newDevice = !quotaBypassed && !account && deviceIsNew(env, known);
	// "account" on a chat event: the request came from a signed-in browser.
	// Which account is not recorded. "new": from a new device (deviceIsNew).
	const authMode = account ? "account" : newDevice ? "new" : "";
	const dailyRequestCap = dailyRequestCaps(env, account).cap;
	if (regionUnavailable(env, request)) {
		writeAnalytics(ctx, env, "chat_request_rejected", {
			...telemetryIds,
			source,
			result: "denied",
			status: 403,
			durationMs: Date.now() - startedAt,
			deviceHash,
			cap: dailyRequestCap,
			errorCode: "region_unavailable",
		}, request);
		return json(403, { error: { message: REGION_UNAVAILABLE_MESSAGE, code: "region_unavailable" } });
	}
	let usage = { current: 0 };
	let turnUsage = { current: 0 };

	const raw = await readBodyText(request, MAX_BODY_BYTES);
	if (raw === null) {
		writeAnalytics(ctx, env, "chat_request_rejected", {
			...telemetryIds,
			source,
			result: "denied",
			status: 415,
			durationMs: Date.now() - startedAt,
			deviceHash,
			current: usage.current,
			cap: dailyRequestCap,
			actionCount: turnUsage.current,
			errorCode: "body_encoding",
		}, request);
		return json(415, { error: { message: UNREADABLE_BODY_MESSAGE } });
	}
	const tooLarge = (bodyBytes) => {
		writeAnalytics(ctx, env, "chat_request_rejected", {
			...telemetryIds,
			source,
			result: "denied",
			status: 413,
			durationMs: Date.now() - startedAt,
			bodyBytes,
			deviceHash,
			current: usage.current,
			cap: dailyRequestCap,
			actionCount: turnUsage.current,
			errorCode: "body_too_large",
		}, request);
		return json(413, { error: { message: "Request too large for the free tier." } });
	};
	if (raw.length > MAX_BODY_BYTES) return tooLarge(raw.length);
	let body;
	try {
		body = JSON.parse(raw);
	} catch {
		writeAnalytics(ctx, env, "chat_request_rejected", {
			...telemetryIds,
			source,
			result: "denied",
			status: 400,
			durationMs: Date.now() - startedAt,
			bodyBytes: raw.length,
			deviceHash,
			current: usage.current,
			cap: dailyRequestCap,
			actionCount: turnUsage.current,
			errorCode: "invalid_json",
		}, request);
		return json(400, { error: { message: "Request body must be JSON." } });
	}
	const whole = withFixedTexts(body, raw.length);
	if (!whole) {
		writeAnalytics(ctx, env, "chat_request_rejected", {
			...telemetryIds,
			source,
			result: "denied",
			status: 409,
			durationMs: Date.now() - startedAt,
			bodyBytes: raw.length,
			deviceHash,
			current: usage.current,
			cap: dailyRequestCap,
			actionCount: turnUsage.current,
			errorCode: "unknown_fixed_text",
		}, request);
		return json(409, { error: { message: "Please send the whole request.", code: "unknown_fixed_text" } });
	}
	const sentWhole = whole.body === body;
	body = whole.body;
	const bodyBytes = whole.length;
	if (bodyBytes > MAX_BODY_BYTES) return tooLarge(bodyBytes);
	if (!body || typeof body !== "object" || !ALLOWED_CLIENT_MODELS.has(String(body.model || ""))) {
		writeAnalytics(ctx, env, "chat_request_rejected", {
			...telemetryIds,
			source,
			result: "denied",
			status: 400,
			durationMs: Date.now() - startedAt,
			bodyBytes,
			deviceHash,
			current: usage.current,
			cap: dailyRequestCap,
			actionCount: turnUsage.current,
			model: body?.model,
			errorCode: "model_not_allowed",
		}, request);
		return json(400, { error: { message: `The free tier serves ${[...ALLOWED_CLIENT_MODELS].join(", ")} only.` } });
	}

	if (!env.OPENAI_API_KEY) return json(503, { error: { message: "Onhand Free is temporarily unavailable: the OpenAI funding key is not configured." } });
	const fallbackModel = regionFallbackModel(env, request);
	const upstreamProvider = fallbackModel ? "openrouter" : "openai";

	const accountingId = crypto.randomUUID();
	let upstreamTimeoutMs = UPSTREAM_REQUEST_TIMEOUT_MS;
	if (request.signal.aborted) return json(499, { error: { message: "Request cancelled." } });
	const fieldsFor = (admission = null) => ({ ...telemetryIds, source, quotaBypassed, accountingDay, accountingId, deviceHash, authMode,
		startedAtMs: startedAt, current: admission?.current ?? usage.current, cap: dailyRequestCap,
		actionCount: admission?.turnCurrent ?? turnUsage.current });
	// Until the response body takes over its own disconnect handling, a client
	// disconnect stops this handler at whichever await it is in: production
	// records the invocation as clientDisconnected and never runs the code after
	// that await. A disconnect during admission (Onhand cancels its hedged
	// classifier call that early) then held a device concurrency slot for the
	// whole lease. The release therefore runs from ctx.waitUntil.
	const preHeaderAbort = new AbortController();
	let admissionTask = null;
	let upstreamStarted = false;
	let handedOff = false;
	let disconnectCleanup = null;
	const onEarlyDisconnect = () => {
		if (handedOff || disconnectCleanup) return;
		preHeaderAbort.abort(request.signal.reason);
		disconnectCleanup = (async () => {
			let admission = null;
			try { admission = await withTimeout(admissionTask, ADMISSION_DISCONNECT_WAIT_MS); } catch {}
			if (quotaBypassed || admission?.allowed) {
				// A dispatched provider request may still bill, so it keeps its
				// reservation as an uncertain charge; an undispatched one cannot.
				await writeCompletionAnalyticsAndAccounting(ctx, env, ...(upstreamStarted
					? ["chat_stream_error", { ...fieldsFor(admission), provider: upstreamProvider, status: 502, result: "error", errorCode: "upstream_fetch_error" }]
					: ["chat_stream_cancelled", { ...fieldsFor(admission), status: 499, noCharge: true, result: "cancelled", errorCode: "client_cancelled" }]), request);
			} else if (admissionTask && !admission) {
				await releaseInterruptedAdmission(env, accountingDay, accountingId);
				writeAnalytics(ctx, env, "chat_stream_cancelled", { ...fieldsFor(), status: 499, result: "cancelled", errorCode: "client_cancelled_during_admission" }, request);
			}
		})().catch(() => {});
		if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(disconnectCleanup);
	};
	const stopEarlyDisconnect = () => {
		handedOff = true;
		request.signal.removeEventListener("abort", onEarlyDisconnect);
	};
	request.signal.addEventListener("abort", onEarlyDisconnect, { once: true });
	if (!quotaBypassed) {
		let admission;
		try {
			admission = await (admissionTask = ledgerOperation(env, accountingDay, "admit", {
				day: accountingDay, id: accountingId, deviceHash,
				dailyKey: `use:${token}:${accountingDay}`,
				turnKey: turnModelCallKey(deviceHash, telemetryIds, accountingDay),
				dailyCap: dailyRequestCap,
				accountKey: accountDailyKey(account, accountingDay),
				accountCap: dailyRequestCap,
				extraKey: accountExtraKey(account, accountingDay),
				extraSize: accountExtra(env).size,
				turnCap: envNumber(env, "TURN_MODEL_CALL_CAP", DEFAULT_TURN_MODEL_CALL_CAP),
				costCap: envNumber(env, "DAILY_COST_CAP_USD", DEFAULT_DAILY_COST_CAP_USD),
				newDevice,
				newDeviceCostCap: newDeviceCostCap(env),
				reserve: envNumber(env, "REQUEST_COST_RESERVATION_USD", DEFAULT_REQUEST_COST_RESERVATION_USD),
				concurrencyCap: envNumber(env, "CONCURRENT_REQUEST_CAP", DEFAULT_CONCURRENT_REQUEST_CAP),
				deviceConcurrencyCap: envNumber(env, "DEVICE_CONCURRENT_REQUEST_CAP", DEFAULT_DEVICE_CONCURRENT_REQUEST_CAP),
			}));
		} catch {
			if (disconnectCleanup) return json(499, { error: { message: "Request cancelled." } });
			stopEarlyDisconnect();
			writeAnalytics(ctx, env, "free_tier_accounting_failed", { ...telemetryIds, result: "error", status: 503, errorCode: "ledger_unavailable" }, request);
			return json(503, { error: { message: "Onhand Free usage accounting is temporarily unavailable. Please try again shortly." } });
		}
		if (!admission.allowed) {
			stopEarlyDisconnect();
			const messages = {
				daily_cost_cap: "Onhand Free has reached today's shared compute allowance, including requests still running. Try again shortly, or switch to your own API key in options.",
				new_device_cost_cap: "Onhand Free has reached today's allowance for new installs, including requests still running. Sign in to a free Onhand account in Onhand's options to keep going, or switch to your own API key there.",
				daily_request_cap: "You've reached today's Onhand Free limit. It resets tomorrow, or switch to your own API key in options.",
				turn_model_call_cap: "This Onhand Free turn needs more compute than the free tier can provide. Switch to your own API key in options to continue on this page.",
				concurrency_cap: "Onhand Free is busy with requests already running. Wait for them to finish and try again.",
				admission_expired: "The request took too long to start. Please try again.",
			};
			const event = admission.reason === "daily_cost_cap" || admission.reason === "new_device_cost_cap" ? "chat_cost_quota_denied" : admission.reason === "turn_model_call_cap" ? "chat_turn_quota_denied" : "chat_quota_denied";
			writeAnalytics(ctx, env, event, { ...telemetryIds, ...admission, source, deviceHash, authMode, result: "denied", status: 429, errorCode: admission.reason }, request);
			const response = json(429, { error: { message: messages[admission.reason], code: admission.reason } });
			if (admission.reason === "concurrency_cap") response.headers.set("Retry-After", "5");
			return response;
		}
		usage.current = admission.current;
		turnUsage.current = admission.turnCurrent;
		upstreamTimeoutMs = Math.min(UPSTREAM_REQUEST_TIMEOUT_MS, admission.expiresAt - Date.now() - 60_000);
	}
	const baseFields = fieldsFor();
	if (request.signal.aborted) {
		// onEarlyDisconnect has scheduled the cancellation's accounting.
		onEarlyDisconnect();
		return json(499, { error: { message: "Request cancelled." } });
	}
	if (upstreamTimeoutMs <= 0) {
		stopEarlyDisconnect();
		await writeCompletionAnalyticsAndAccounting(ctx, env, "chat_stream_error", { ...baseFields, status: 503, noCharge: true, result: "error", errorCode: "admission_expired" }, request);
		return json(503, { error: { message: "The request took too long to start. Please try again." } });
	}
	// A disconnect before the provider returns headers aborts this request via
	// onEarlyDisconnect. Once headers arrive, the stream finalizer handles
	// disconnects (and bounded JSON drain).
	const upstreamDeadline = AbortSignal.any([AbortSignal.timeout(Math.floor(upstreamTimeoutMs)), preHeaderAbort.signal]);
	const upstreamBody = fallbackModel ? prepareRegionFallbackRequestBody(body, fallbackModel) : prepareOpenAIRequestBody(body);
	let upstream;
	upstreamStarted = true;
	try {
		upstream = await fetch(fallbackModel ? OPENROUTER_CHAT_URL : OPENAI_CHAT_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${fallbackModel ? env.OPENROUTER_API_KEY : env.OPENAI_API_KEY}` },
			body: JSON.stringify(upstreamBody), signal: upstreamDeadline,
		});
	} catch {
		if (disconnectCleanup) return json(502, { error: { message: "The model connection failed. Please try again shortly." } });
		stopEarlyDisconnect();
		await writeCompletionAnalyticsAndAccounting(ctx, env, "chat_stream_error", { ...baseFields, provider: upstreamProvider, status: 502, result: "error", errorCode: "upstream_fetch_error" }, request);
		return json(502, { error: { message: "The model connection failed. Please try again shortly." } });
	}
	if (disconnectCleanup) {
		upstream.body?.cancel().catch(() => {});
		return json(499, { error: { message: "Request cancelled." } });
	}
	stopEarlyDisconnect();
	const metricBase = {
		...baseFields, status: upstream.status, durationMs: Date.now() - startedAt,
		bodyBytes, model: upstreamBody.model, provider: upstreamProvider,
		providerRequestId: upstream.headers.get("x-request-id") || "",
	};
	// Two refusals get Onhand's own message, because the provider's gives the
	// reader no next step: OpenAI's 403 for a place it doesn't serve ("Country,
	// region, or territory not supported"), and either provider turning down
	// Onhand's account (accountRefusal), which reads as if it were the reader's.
	let refusal = null;
	if ([401, 402, 403, 429].includes(upstream.status)) {
		const text = await upstream.text().catch(() => "");
		const account = accountRefusal(upstream.status, text);
		if (!fallbackModel && isOpenAIRegionRefusal(upstream.status, text)) refusal = { status: 403, message: REGION_UNAVAILABLE_MESSAGE, code: "region_unavailable", errorCode: "region_unavailable" };
		else if (account) refusal = { status: 503, message: SERVICE_UNAVAILABLE_MESSAGE, code: "service_unavailable", errorCode: account };
		upstream = new Response(text, { status: upstream.status, headers: upstream.headers });
	}
	writeAnalytics(ctx, env, "chat_upstream_response", {
		...metricBase,
		result: upstream.ok ? "ok" : "error",
		errorCode: refusal ? refusal.errorCode : upstream.ok ? "" : `upstream_${upstream.status}`,
	}, request);
	if (refusal) {
		await writeCompletionAnalyticsAndAccounting(ctx, env, "chat_stream_error", { ...metricBase, result: "error", noCharge: true, errorCode: refusal.errorCode }, request);
		return json(refusal.status, { error: { message: refusal.message, code: refusal.code } });
	}

	const headers = new Headers({ ...CORS_HEADERS, ...(sentWhole ? fixedTextsOffer(request) : {}) });
	const contentType = upstream.headers.get("Content-Type");
	if (contentType) headers.set("Content-Type", contentType);
	if (!upstream.body) {
		await writeCompletionAnalyticsAndAccounting(ctx, env, "chat_response_complete", { ...metricBase, result: upstream.ok ? "ok" : "error" }, request);
	}
	const responseBody = instrumentCompletionBody(upstream.body, env, ctx, metricBase, request, Boolean(contentType?.includes("text/event-stream")));
	return new Response(responseBody, { status: upstream.status, headers });
}

// POST /v1/decisions: the extension asks Decisions how to handle each request
// (a few thousand input tokens, about $0.0003, no output charge). It has its
// own per-device daily cap rather than the chat-request cap, so moving the
// classifier here frees the chat request it used to cost; it stops at the
// shared daily cost cap and records its actual cost there.
// How much of today's limit this device has used, for the extension's notice
// that the limit is near and its offer of the higher one. Nothing is counted
// or recorded for asking. `signedInLimit` is what a signed-in browser gets:
// when it is no more than `limit`, signing in would add nothing. `more` is how
// many calls a signed-in browser could add to its day now (handleUsageMore).
async function handleUsage(request, env) {
	const day = todayKey();
	const auth = request.headers.get("Authorization") || "";
	const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
	if (!token || !token.startsWith("oft_")) return json(401, { error: { message: "Missing free-tier token." } });
	if (!(await env.FREE_TIER_KV.get(`token:${token}`))) return json(401, { error: { message: "Unknown free-tier token." } });
	// A device the limits do not apply to has nothing to be told.
	if (quotaBypassAuthorized(request, env, await hashIdentifier(token))) return json(200, { used: 0, limit: null, signedIn: false, signedInLimit: null, more: 0 });
	const account = await signedInAccount(request, env);
	const caps = dailyRequestCaps(env, account);
	let counts;
	try {
		counts = await ledgerOperation(env, day, "usage", { day, dailyKey: `use:${token}:${day}`, accountKey: accountDailyKey(account, day), extraKey: accountExtraKey(account, day) });
	} catch {
		return json(503, { error: { message: "Onhand Free usage accounting is temporarily unavailable." } });
	}
	return json(200, usageAnswer(env, account, caps, counts));
}

// A signed-in browser that has used enough of its day (half, by default) asks for more calls
// (the side panel's "Add ... more" button). Given ACCOUNT_EXTRA_PER_DAY times
// a day to an account, ACCOUNT_EXTRA_REQUESTS calls each time, and shared by
// the account's browsers as its limit is. Answers as handleUsage does, with
// `added`. Costs nothing by itself: the calls are charged as they are used,
// and DAILY_COST_CAP_USD still bounds the day.
async function handleUsageMore(request, env, ctx) {
	const day = todayKey();
	const auth = request.headers.get("Authorization") || "";
	const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
	if (!token || !token.startsWith("oft_")) return json(401, { error: { message: "Missing free-tier token." } });
	if (!(await env.FREE_TIER_KV.get(`token:${token}`))) return json(401, { error: { message: "Unknown free-tier token." } });
	const deviceHash = await hashIdentifier(token);
	if (quotaBypassAuthorized(request, env, deviceHash)) return json(200, { used: 0, limit: null, signedIn: false, signedInLimit: null, more: 0, added: 0 });
	const account = await signedInAccount(request, env);
	if (!account) return json(403, { error: { message: "Sign in to your Onhand account to add more calls.", code: "account_required" } });
	const caps = dailyRequestCaps(env, account);
	const extra = accountExtra(env);
	if (!extra.size) return json(409, { error: { message: "There are no more calls to add today.", code: "none_left" } });
	let result;
	try {
		result = await ledgerOperation(env, day, "addExtra", {
			day, dailyKey: `use:${token}:${day}`, accountKey: accountDailyKey(account, day), extraKey: accountExtraKey(account, day),
			cap: caps.cap, size: extra.size, most: extra.most, share: extra.share,
		});
	} catch {
		return json(503, { error: { message: "Onhand Free usage accounting is temporarily unavailable." } });
	}
	const answer = usageAnswer(env, account, caps, result);
	if (!result.added) {
		const message = result.reason === "not_near" ? "More calls can be added once more of today's have been used." : "There are no more calls to add today. The limit resets tomorrow.";
		return json(409, { error: { message, code: result.reason }, ...answer });
	}
	// Which account is not recorded: the device's hash, as on its chat events.
	writeAnalytics(ctx, env, "usage_more_added", { source: "free-tier", deviceHash, authMode: "account", result: "ok", status: 200 }, request);
	return json(200, { ...answer, added: extra.size });
}

const DEFAULT_DAILY_DECISIONS_CAP = 400;
const DECISIONS_TIMEOUT_MS = 10_000;
const MAX_DECISIONS_BODY_BYTES = 64_000;
// What a classifier call sets aside before it is sent: its body's length as
// tokens at the classifier's price. A token is seldom shorter than a
// character, so this is above what most calls cost (about four times), and
// the real cost replaces it when the answer arrives.
const DECISIONS_RESERVE_USD_PER_CHARACTER = 0.10 / 1_000_000;
const DECISIONS_RESERVE_MIN_CHARACTERS = 1_000;

async function handleDecisions(request, env, ctx) {
	const startedAt = Date.now();
	const day = new Date(startedAt).toISOString().slice(0, 10);
	const telemetryIds = requestTelemetryIds(request);
	const fields = (extra) => ({ ...telemetryIds, durationMs: Date.now() - startedAt, model: "gpt-6-luna", provider: "openai", ...extra });
	const refuse = (status, errorCode, message, extra = {}) => {
		writeAnalytics(ctx, env, "decisions_denied", fields({ result: "denied", status, errorCode, ...extra }), request);
		return json(status, { error: { message, code: errorCode } });
	};
	const auth = request.headers.get("Authorization") || "";
	const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
	if (!token || !token.startsWith("oft_")) return refuse(401, "missing_token", "Missing free-tier token.");
	const deviceHash = await hashIdentifier(token);
	const known = await env.FREE_TIER_KV.get(`token:${token}`);
	if (!known) return refuse(401, "unknown_token", "Unknown free-tier token.", { deviceHash });
	const raw = await readBodyText(request, MAX_DECISIONS_BODY_BYTES);
	if (raw === null) return refuse(415, "body_encoding", UNREADABLE_BODY_MESSAGE, { deviceHash });
	if (raw.length > MAX_DECISIONS_BODY_BYTES) return refuse(413, "body_too_large", "Request too large for the free tier.", { deviceHash, bodyBytes: raw.length });
	let body;
	try { body = JSON.parse(raw); } catch { return refuse(400, "invalid_json", "Request body must be JSON.", { deviceHash }); }
	const upstreamBody = prepareDecisionsRequestBody(body);
	if (!upstreamBody) return refuse(400, "invalid_decisions_request", "The free tier answers text Decisions requests for gpt-6-luna only.", { deviceHash });
	// Decisions is OpenAI-only. Refusing at once lets the extension fall back
	// to classifying with its chat model, which takes the region route.
	if (regionFallbackModel(env, request)) return refuse(403, "region_fallback", "Decisions isn't available in this region; Onhand classifies requests with its chat model instead.", { deviceHash });
	if (regionUnavailable(env, request)) return refuse(403, "region_unavailable", REGION_UNAVAILABLE_MESSAGE, { deviceHash });
	if (!env.OPENAI_API_KEY) return json(503, { error: { message: "Onhand Free is temporarily unavailable: the OpenAI funding key is not configured." } });
	const quotaBypassed = quotaBypassAuthorized(request, env, deviceHash);
	const source = quotaBypassed ? QUOTA_BYPASS_SOURCE : "free-tier";
	// A new device's classifier calls are held to the new devices' part of the
	// day's budget, as its chat calls are (deviceIsNew). Up to 0.5.4 the
	// extension sends no account header with this call, so a new device counts
	// as new here even when its browser is signed in.
	const newDevice = !quotaBypassed && deviceIsNew(env, known) && !(await signedInAccount(request, env));
	// Marks a new device's classifier events as its chat events are marked.
	const kind = newDevice ? { authMode: "new" } : {};
	const chargeId = `decisions:${crypto.randomUUID()}`;
	const reserve = Math.max(raw.length, DECISIONS_RESERVE_MIN_CHARACTERS) * DECISIONS_RESERVE_USD_PER_CHARACTER;
	if (!quotaBypassed) {
		const cap = envNumber(env, "DAILY_DECISIONS_CAP", DEFAULT_DAILY_DECISIONS_CAP);
		const counted = await bumpDailyCounter(env, `decisions:${token}:${day}`, cap);
		if (counted.unavailable) return refuse(503, "ledger_unavailable", "Onhand Free usage accounting is temporarily unavailable.", { deviceHash });
		if (!counted.allowed) return refuse(429, "decisions_daily_cap", "Today's Onhand Free classification limit is reached.", { deviceHash, current: counted.current, cap });
		// The call's cost is set aside before it is sent, in one transaction
		// with both budget checks (hold), so calls arriving together cannot all
		// pass on the same reading of the day.
		let held;
		try {
			held = await ledgerOperation(env, day, "hold", {
				day, id: chargeId, reserve, newDevice,
				costCap: envNumber(env, "DAILY_COST_CAP_USD", DEFAULT_DAILY_COST_CAP_USD), newDeviceCostCap: newDeviceCostCap(env),
			});
		} catch { return refuse(503, "ledger_unavailable", "Onhand Free usage accounting is temporarily unavailable.", { deviceHash }); }
		if (held.reason === "daily_cost_cap") return refuse(429, "daily_cost_cap", "Onhand Free has reached today's shared compute allowance.", { deviceHash, current: held.current, cap: held.cap, ...kind });
		if (held.reason === "new_device_cost_cap") return refuse(429, "new_device_cost_cap", "Onhand Free has reached today's allowance for new installs.", { deviceHash, current: held.current, cap: held.cap, ...kind });
		if (!held.allowed) return refuse(503, "ledger_unavailable", "Onhand Free usage accounting is temporarily unavailable.", { deviceHash });
	}
	// The hold becomes the charge. A call whose cost is not known (no answer,
	// or an answer without its usage) may have been billed, so it is charged
	// what was set aside: giving up on a call does not make it free.
	const charge = (cost) => {
		if (quotaBypassed) {
			if (cost) ctx.waitUntil(ledgerOperation(env, day, "record", { day, id: chargeId, cost }).catch(() => {}));
		} else ctx.waitUntil(ledgerOperation(env, day, "settle", { day, id: chargeId, cost: cost ?? reserve, resolved: true }).catch(() => {}));
	};
	let upstream;
	try {
		upstream = await fetch(OPENAI_DECISIONS_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OPENAI_API_KEY}` },
			body: JSON.stringify(upstreamBody),
			signal: AbortSignal.any([AbortSignal.timeout(DECISIONS_TIMEOUT_MS), request.signal]),
		});
	} catch {
		charge(undefined);
		writeAnalytics(ctx, env, "decisions_error", fields({ source, deviceHash, result: "error", status: 502, errorCode: "upstream_fetch_error", ...kind }), request);
		return json(502, { error: { message: "The Decisions connection failed." } });
	}
	const text = await upstream.text().catch(() => "");
	let usage;
	try { usage = JSON.parse(text)?.usage; } catch {}
	const cost = decisionsUsageCost(usage);
	// An error answer with no usage was not billed.
	charge(cost === undefined && !upstream.ok ? 0 : cost);
	writeAnalytics(ctx, env, "decisions_response", fields({
		source, deviceHash, status: upstream.status, result: upstream.ok ? "ok" : "error", cost: cost || 0, ...kind,
		promptTokens: Number(usage?.input_tokens) || 0, providerRequestId: upstream.headers.get("x-request-id") || "",
		errorCode: upstream.ok ? "" : `upstream_${upstream.status}`,
	}), request);
	return new Response(text, { status: upstream.status, headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...fixedTextsOffer(request) } });
}

function telemetryData(payload) {
	const data = payload?.data && typeof payload.data === "object" ? payload.data : {};
	return {
		source: telemetrySource(data),
		extensionVersion: compactString(payload.extension_version || data.extension_version, 40),
		runtimeRevision: compactString(payload.runtime_revision || data.runtime_revision, 80),
		authMode: compactString(data.auth_mode, 40),
		aiProvider: compactString(data.ai_provider, 80),
		aiModel: compactString(data.ai_model, 120),
		result: compactString(data.result, 48),
		errorCode: compactString(data.error_kind || data.error_code, 80),
		turnId: compactIdentifier(data.turn_id || data.turnId, 80),
		sessionId: compactIdentifier(data.session_id || data.sessionId, 80),
		durationMs: finiteNumber(data.duration_ms),
		actionCount: finiteNumber(data.action_count),
		artifactCount: finiteNumber(data.artifact_count),
		toolStepCount: telemetryToolStepCount(data),
		toolFailureCount: finiteNumber(data.tool_failure_count ?? data.toolFailureCount),
		recoveredToolFailureCount: finiteNumber(data.recovered_tool_failure_count ?? data.recoveredToolFailureCount),
		finalToolFailureCount: finiteNumber(data.final_tool_failure_count ?? data.finalToolFailureCount),
		toolFailureReasons: compactToolFailureReasons(data.tool_failure_reasons),
		toolDurationMs: finiteNumber(data.tool_duration_ms),
		failedToolDurationMs: finiteNumber(data.failed_tool_duration_ms),
		modelCallCount: countNumber(data.model_call_count),
		modelDurationMs: countNumber(data.model_duration_ms),
		modelRetryWaitMs: countNumber(data.model_retry_wait_ms),
		modelRetryReasons: compactModelRetryReasons(data.model_retry_reasons),
		devBuild: payload.dev_build === true ? 1 : 0,
		deliveryAttempt: Math.min(9, Math.max(0, Math.floor(finiteNumber(payload.attempt)))),
	};
}

// A body that states a small length is read before the request is counted,
// because the id that marks a repeated event is inside it. Anything else is
// read after the count, as it always was.
async function readSmallBody(request, maxBytes) {
	const declared = Number(request.headers.get("Content-Length"));
	return Number.isInteger(declared) && declared > 0 && declared <= maxBytes ? await request.text() : null;
}

function parseJson(text) {
	try { return JSON.parse(text); } catch { return undefined; }
}

function telemetryEventId(payload) {
	const id = typeof payload?.event_id === "string" ? payload.event_id.toLowerCase() : "";
	return TELEMETRY_EVENT_ID_PATTERN.test(id) ? id : "";
}

// Only "tool:reason*count" entries pass, so free text sent in this field
// (page content, error messages) never reaches Analytics Engine.
function compactToolFailureReasons(value) {
	return compactString(value, 160)
		.split(",")
		.filter((entry) => /^[a-z0-9_]{1,48}:[a-z_]{1,16}\*\d{1,3}$/.test(entry))
		.join(",");
}

// Why model calls were asked again: only "kind*count" entries of lower-case
// words pass, as with tool-failure reasons.
function compactModelRetryReasons(value) {
	return compactString(value, 80)
		.split(",")
		.filter((entry) => /^[a-z_]{1,16}\*\d{1,3}$/.test(entry))
		.join(",");
}

// A count or a duration: never negative, never a fraction.
function countNumber(value) {
	return Math.max(0, Math.round(finiteNumber(value)));
}

function telemetrySource(data) {
	const source = compactString(data?.source, 48);
	return /^extension(?:-[A-Za-z0-9_.:-]+)?$/.test(source) ? source : "extension";
}

function safeActivitySummary(value) {
	const items = Array.isArray(value) ? value : [];
	return items
		.slice(0, 16)
		.map((activity) => ({
			kind: compactString(activity?.kind, 32),
			tool_name: compactString(activity?.tool_name || activity?.toolName, 80),
			state: compactString(activity?.state, 32),
		}))
		.filter((activity) => activity.kind || activity.tool_name || activity.state);
}

function errorReportData(payload) {
	const report = payload?.report && typeof payload.report === "object" ? payload.report : payload && typeof payload === "object" ? payload : {};
	const type = compactString(report.type || "prompt_error", 48);
	return {
		schema_version: 1,
		type: ERROR_REPORT_TYPES.has(type) ? type : "runtime_error",
		created_at: compactString(report.created_at, 48),
		extension_version: compactString(report.extension_version, 40),
		runtime_revision: compactString(report.runtime_revision, 80),
		auth_mode: compactString(report.auth_mode, 40),
		ai_provider: compactString(report.ai_provider, 80),
		ai_model: compactString(report.ai_model, 120),
		realtime_voice_enabled: finiteBoolean(report.realtime_voice_enabled),
		learning_mode: finiteBoolean(report.learning_mode),
		error_kind: compactString(report.error_kind, 80),
		error_message: compactStructuredString(report.error_message, 700),
		error_stack: compactStructuredString(report.error_stack, 2400),
		duration_ms: finiteNumber(report.duration_ms),
		action_count: finiteNumber(report.action_count),
		artifact_count: finiteNumber(report.artifact_count),
		activity_summary: safeActivitySummary(report.activity_summary),
	};
}

async function handleTelemetry(request, env, ctx) {
	const cap = envNumber(env, "TELEMETRY_EVENTS_PER_IP_PER_DAY", 1000);
	const ipKey = `telemetry:${clientIp(request)}:${todayKey()}`;
	const early = await readSmallBody(request, MAX_TELEMETRY_BODY_BYTES);
	const earlyPayload = early === null ? undefined : parseJson(early);
	const quota = await bumpDailyCounter(env, ipKey, cap, telemetryEventId(earlyPayload));
	if (quota.unavailable) return json(202, { ok: true, accepted: false, reason: "temporarily_unavailable" });
	// The first copy of this event was counted and written; only its reply was lost.
	if (quota.duplicate) return json(202, { ok: true, accepted: true, duplicate: true });
	if (!quota.allowed) {
		writeAnalytics(ctx, env, "telemetry_rate_limited", {
			source: "extension",
			result: "denied",
			status: 429,
			current: quota.current,
			cap,
		}, request);
		return json(202, { ok: true, accepted: false });
	}

	const raw = early ?? await request.text();
	if (raw.length > MAX_TELEMETRY_BODY_BYTES) {
		writeAnalytics(ctx, env, "telemetry_rejected", {
			source: "extension",
			result: "denied",
			status: 413,
			bodyBytes: raw.length,
			errorCode: "body_too_large",
			current: quota.current,
			cap,
		}, request);
		return json(202, { ok: true, accepted: false });
	}

	const payload = early === null ? parseJson(raw) : earlyPayload;
	if (payload === undefined) return json(202, { ok: true, accepted: false });
	const eventName = compactString(payload?.event_name, 80);
	if (!TELEMETRY_EVENT_NAMES.has(eventName)) return json(202, { ok: true, accepted: false });
	const data = telemetryData(payload);
	if (eventName === "feature_used" && !TELEMETRY_FEATURE_NAME_PATTERN.test(data.result)) return json(202, { ok: true, accepted: false });
	if (eventName === "extension_active" && !TELEMETRY_ACTIVE_RESULTS.has(data.result)) return json(202, { ok: true, accepted: false });
	const deviceHash = await hashIdentifier(payload?.client_id);
	writeAnalytics(ctx, env, eventName, {
		...data,
		deviceHash,
		current: quota.current,
		cap,
	}, request);
	return json(202, { ok: true, accepted: true });
}

async function handleErrorReport(request, env, ctx) {
	const startedAt = Date.now();
	const cap = envNumber(env, "ERROR_REPORTS_PER_IP_PER_DAY", 50);
	const ipKey = `error-report:${clientIp(request)}:${todayKey()}`;
	const quota = await bumpDailyCounter(env, ipKey, cap);
	if (quota.unavailable) return json(202, { ok: true, accepted: false, reason: "temporarily_unavailable" });
	if (!quota.allowed) {
		writeAnalytics(ctx, env, "error_report_rate_limited", {
			source: "extension",
			result: "denied",
			status: 429,
			current: quota.current,
			cap,
		}, request);
		return json(202, { ok: true, accepted: false, reason: "rate_limited" });
	}

	const raw = await request.text();
	if (raw.length > MAX_ERROR_REPORT_BODY_BYTES) {
		writeAnalytics(ctx, env, "error_report_rejected", {
			source: "extension",
			result: "denied",
			status: 413,
			bodyBytes: raw.length,
			errorCode: "body_too_large",
			current: quota.current,
			cap,
		}, request);
		return json(202, { ok: true, accepted: false, reason: "body_too_large" });
	}

	let payload;
	try {
		payload = JSON.parse(raw);
	} catch {
		writeAnalytics(ctx, env, "error_report_rejected", {
			source: "extension",
			result: "denied",
			status: 400,
			bodyBytes: raw.length,
			errorCode: "invalid_json",
			current: quota.current,
			cap,
		}, request);
		return json(202, { ok: true, accepted: false, reason: "invalid_json" });
	}

	const report = errorReportData(payload);
	if (!report.error_kind && !report.error_message && !report.error_stack) {
		writeAnalytics(ctx, env, "error_report_rejected", {
			source: "extension",
			result: "denied",
			status: 400,
			bodyBytes: raw.length,
			errorCode: "empty_report",
			current: quota.current,
			cap,
		}, request);
		return json(202, { ok: true, accepted: false, reason: "empty_report" });
	}

	const reportId = `err_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
	const context = analyticsContext(request);
	const storedReport = {
		report_id: reportId,
		received_at: new Date().toISOString(),
		source: "extension",
		context,
		report,
	};
	await env.FREE_TIER_KV.put(`error-report:${reportId}`, JSON.stringify(storedReport), {
		expirationTtl: ERROR_REPORT_TTL_SECONDS,
		metadata: {
			type: report.type,
			error_kind: report.error_kind,
			extension_version: report.extension_version,
			runtime_revision: report.runtime_revision,
			received_at: storedReport.received_at,
		},
	});

	writeAnalytics(ctx, env, "error_report_submitted", {
		source: "extension",
		result: "ok",
		status: 202,
		durationMs: Date.now() - startedAt,
		bodyBytes: raw.length,
		current: quota.current,
		cap,
		extensionVersion: report.extension_version,
		runtimeRevision: report.runtime_revision,
		authMode: report.auth_mode,
		aiProvider: report.ai_provider,
		aiModel: report.ai_model,
		errorCode: report.error_kind,
		actionCount: report.action_count,
		artifactCount: report.artifact_count,
	}, request);
	return json(202, { ok: true, accepted: true, report_id: reportId });
}

function oneOf(values, value) {
	const text = compactString(value, 40);
	return values.has(text) ? text : "";
}

// An address someone typed so we can write back. Anything that does not look
// like one address is dropped, and the rest of their answer is still kept.
function contactEmail(value) {
	const text = String(value || "").trim();
	if (!text || text.length > MAX_UNINSTALL_FEEDBACK_EMAIL_CHARS) return "";
	return /^[^\s@<>"',;:()]+@[^\s@<>"',;:()]+\.[^\s@<>"',;:().]{2,}$/.test(text) ? text : "";
}

// The comment is free text a person chose to send, and so is the email address
// they may leave to be written back to; both are kept for a year and read in
// the weekly digest and on the usage page. Everything else is a fixed choice.
// The address goes nowhere else: not into the analytics event, not into a log.
async function handleUninstallFeedback(request, env, ctx) {
	const cap = envNumber(env, "UNINSTALL_FEEDBACK_PER_IP_PER_DAY", 10);
	const quota = await bumpDailyCounter(env, `uninstall-feedback:${clientIp(request)}:${todayKey()}`, cap);
	if (quota.unavailable) return json(202, { ok: true, accepted: false, reason: "temporarily_unavailable" });
	if (!quota.allowed) return json(202, { ok: true, accepted: false, reason: "rate_limited" });

	const raw = await request.text();
	let payload = null;
	if (raw.length <= MAX_UNINSTALL_FEEDBACK_BODY_BYTES) {
		try { payload = JSON.parse(raw); } catch {}
	}
	const reason = oneOf(UNINSTALL_REASONS, payload?.reason);
	if (!reason) return json(202, { ok: true, accepted: false, reason: "invalid_feedback" });

	const receivedAt = new Date().toISOString();
	const email = contactEmail(payload?.email);
	const feedback = {
		received_at: receivedAt,
		reason,
		comment: compactString(payload?.comment, MAX_UNINSTALL_FEEDBACK_COMMENT_CHARS),
		extension_version: compactString(payload?.extension_version, 40).replace(/[^0-9.]/g, ""),
		browser: oneOf(UNINSTALL_BROWSERS, payload?.browser),
		setup: oneOf(UNINSTALL_SETUPS, payload?.setup),
		questions: oneOf(UNINSTALL_QUESTION_BUCKETS, payload?.questions),
		country: analyticsContext(request).country,
		...(email ? { email } : {}),
	};
	// Keys sort by time, so the digest lists a week with one prefix scan.
	const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	await env.FREE_TIER_KV.put(`uninstall-feedback:${receivedAt}:${id}`, JSON.stringify(feedback), { expirationTtl: UNINSTALL_FEEDBACK_TTL_SECONDS });
	writeAnalytics(ctx, env, "uninstall_feedback", {
		source: "website",
		result: reason,
		extensionVersion: feedback.extension_version,
		authMode: feedback.setup,
		aiProvider: feedback.browser,
		errorCode: feedback.questions,
		bodyBytes: feedback.comment.length,
	}, request);
	return json(202, { ok: true, accepted: true });
}

// A reader pressed "this answer missed", picked what went wrong and pressed
// Send. The comment is text they chose to write. The rest describes the turn
// without its words: which tools ran and whether they worked, how long the
// question and the answer were, the model. Nothing names the install, so a
// report cannot be joined to diagnostics events.
async function handleAnswerFeedback(request, env, ctx) {
	const cap = envNumber(env, "ANSWER_FEEDBACK_PER_IP_PER_DAY", 30);
	const quota = await bumpDailyCounter(env, `answer-feedback:${clientIp(request)}:${todayKey()}`, cap);
	if (quota.unavailable) return json(202, { ok: true, accepted: false, reason: "temporarily_unavailable" });
	if (!quota.allowed) return json(202, { ok: true, accepted: false, reason: "rate_limited" });

	const raw = await request.text();
	const payload = raw.length <= MAX_ANSWER_FEEDBACK_BODY_BYTES ? parseJson(raw) : undefined;
	const reason = oneOf(ANSWER_FEEDBACK_REASONS, payload?.reason);
	if (!reason) return json(202, { ok: true, accepted: false, reason: "invalid_feedback" });

	const receivedAt = new Date().toISOString();
	const feedback = {
		received_at: receivedAt,
		reason,
		comment: compactStructuredString(payload.comment, MAX_ANSWER_FEEDBACK_COMMENT_CHARS),
		extension_version: compactString(payload.extension_version, 40).replace(/[^0-9.]/g, ""),
		runtime_revision: compactIdentifier(payload.runtime_revision, 80),
		auth_mode: compactIdentifier(payload.auth_mode, 40),
		ai_provider: compactIdentifier(payload.ai_provider, 80),
		ai_model: compactString(payload.ai_model, 120).replace(/[^A-Za-z0-9_.:\/-]/g, "_"),
		learning_mode: payload.learning_mode === true,
		page_kind: oneOf(ANSWER_FEEDBACK_PAGE_KINDS, payload.page_kind),
		duration_ms: wholeNumber(payload.duration_ms),
		question_chars: wholeNumber(payload.question_chars),
		answer_chars: wholeNumber(payload.answer_chars),
		action_count: wholeNumber(payload.action_count),
		tool_failure_reasons: compactToolFailureReasons(payload.tool_failure_reasons),
		activity_summary: safeActivitySummary(payload.activity_summary).map(identifierActivity),
		dev_build: payload.dev_build === true,
		country: analyticsContext(request).country,
	};
	// Keys sort by time, so the digest lists a week with one prefix scan.
	const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	await env.FREE_TIER_KV.put(`answer-feedback:${receivedAt}:${id}`, JSON.stringify(feedback), { expirationTtl: ANSWER_FEEDBACK_TTL_SECONDS });
	writeAnalytics(ctx, env, "answer_feedback", {
		source: "extension",
		result: reason,
		extensionVersion: feedback.extension_version,
		runtimeRevision: feedback.runtime_revision,
		authMode: feedback.auth_mode,
		aiProvider: feedback.ai_provider,
		aiModel: feedback.ai_model,
		errorCode: feedback.page_kind,
		durationMs: feedback.duration_ms,
		bodyBytes: feedback.comment.length,
		actionCount: feedback.action_count,
		toolFailureReasons: feedback.tool_failure_reasons,
		devBuild: feedback.dev_build ? 1 : 0,
	}, request);
	return json(202, { ok: true, accepted: true });
}

function wholeNumber(value) {
	return Math.min(1e9, Math.max(0, Math.round(finiteNumber(value))));
}

// Tool names and states are identifiers. Anything else sent in their place
// (a sentence, a page title) is cut down to one.
function identifierActivity(activity) {
	return {
		kind: compactIdentifier(activity.kind, 32),
		tool_name: compactIdentifier(activity.tool_name, 80),
		state: compactIdentifier(activity.state, 32),
	};
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (request.method === "OPTIONS") {
			// The list is for packaging, which asks whether this Worker is ready for a release.
			return new Response(null, { status: 204, headers: { ...CORS_HEADERS, ...FIXED_TEXTS_LIST } });
		}
		if (request.method === "POST" && url.pathname === "/v1/register") {
			return await handleRegister(request, env, ctx);
		}
		if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
			return await handleChatCompletions(request, env, ctx);
		}
		if (request.method === "POST" && url.pathname === "/v1/usage") {
			return await handleUsage(request, env);
		}
		if (request.method === "POST" && url.pathname === "/v1/usage/more") {
			return await handleUsageMore(request, env, ctx);
		}
		if (request.method === "POST" && url.pathname === "/v1/decisions") {
			return await handleDecisions(request, env, ctx);
		}
		if (request.method === "POST" && url.pathname === "/v1/telemetry") {
			return await handleTelemetry(request, env, ctx);
		}
		if (request.method === "POST" && url.pathname === "/v1/error-reports") {
			return await handleErrorReport(request, env, ctx);
		}
		if (request.method === "POST" && url.pathname === "/v1/answer-feedback") {
			return await handleAnswerFeedback(request, env, ctx);
		}
		if (request.method === "POST" && url.pathname === "/v1/uninstall-feedback") {
			return await handleUninstallFeedback(request, env, ctx);
		}
		return json(404, { error: { message: "Not found." } });
	},
};

export const __freeTierTest = {
	ACCOUNT_HEADER,
	clientNetwork,
	// What was learned about signed-in browsers is kept for the isolate's life.
	forgetAccountChecks: () => accountChecks.clear(),
	MAX_BODY_BYTES,
	QUOTA_BYPASS_HEADER,
	quotaBypassAuthorized,
	timingSafeEqualText,
};
