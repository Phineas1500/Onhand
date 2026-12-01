// The usage dashboard: a private page that shows who used Onhand, what they
// asked for and how it went (see docs/FREE_TIER_OPS.md). It is served only on
// DASHBOARD_HOST and only after signing in with DASHBOARD_PASSWORD; every
// other request falls through to the digest's own handler. Kept free of the
// Workers email module so Node can run it (scripts/run-usage-dashboard.mjs
// and the regressions).
import { buildDashboardModel, dashboardEventsSql, dashboardHistorySql, dashboardRange, DEFAULT_TIME_ZONE, nameEventRows } from "../../../scripts/lib/usage-dashboard.mjs";
import { compareVersions, renderDashboardPage, renderErrorPage, renderLoginPage } from "./dashboard-page.mjs";
import { listFeedback } from "./feedback.mjs";

// "__Host-" makes browsers refuse the cookie unless it is Secure, host-only and for the whole site.
const SESSION_COOKIE = "__Host-onhand_usage";
const SESSION_DAYS = 30;
// A short password could be guessed by trying; the dashboard stays off without a long one.
export const MIN_PASSWORD_LENGTH = 16;
const STORE_TIMEOUT_MS = 4000;
const STORE_CACHE_SECONDS = 3600;

const STORES = {
	chrome: { name: "Chrome Web Store", id: "ogjmncmkpgdkkcibdiacmagaehjohljb" },
	edge: { name: "Edge Add-ons", id: "icbhigkjjhkcheejmdfkfhiljnkommoj" },
	firefox: { name: "Firefox Add-ons", id: "onhand-ai" },
};
const RELEASES_URL = "https://api.github.com/repos/Phineas1500/Onhand/releases/latest";

// ---------------------------------------------------------------------------
// Signing in

const encoder = new TextEncoder();

async function hmacHex(key, message) {
	const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
	return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Compares in the same time whatever the strings hold.
function sameText(a, b) {
	if (a.length !== b.length) return false;
	let difference = 0;
	for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
	return difference === 0;
}

// Both sides are hashed first, so the comparison leaks neither the length nor a prefix.
async function passwordMatches(env, attempt) {
	const key = crypto.randomUUID();
	const [expected, given] = await Promise.all([hmacHex(key, String(env.DASHBOARD_PASSWORD)), hmacHex(key, String(attempt || ""))]);
	return sameText(expected, given);
}

// The session is the time it ends, signed with the password: changing the
// password signs everyone out.
async function sessionValue(env, expiresMs) {
	return `${expiresMs}.${await hmacHex(String(env.DASHBOARD_PASSWORD), `onhand-usage-session:${expiresMs}`)}`;
}

async function signedIn(request, env, nowMs) {
	const cookies = String(request.headers.get("Cookie") || "").split(";").map((part) => part.trim());
	const value = cookies.find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1) || "";
	const expiresMs = Number(value.split(".")[0]);
	if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return false;
	return sameText(value, await sessionValue(env, expiresMs));
}

export function dashboardEnabled(env) {
	return Boolean(env?.DASHBOARD_HOST) && String(env?.DASHBOARD_PASSWORD || "").length >= MIN_PASSWORD_LENGTH;
}

// ---------------------------------------------------------------------------
// Data

async function queryAnalytics(env, sql, fetchImpl) {
	const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/analytics_engine/sql`, {
		method: "POST",
		headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
		body: `${sql} FORMAT JSON`,
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`Analytics Engine SQL failed (${response.status}): ${text.replace(/\s+/g, " ").slice(0, 300)}`);
	const parsed = JSON.parse(text);
	return Array.isArray(parsed.data) ? parsed.data : [];
}

async function fetchStore(fetchImpl, url, read, { text = false } = {}) {
	try {
		// Workers keep the response for an hour; elsewhere the option is ignored.
		const response = await fetchImpl(url, { headers: { "User-Agent": "onhand-usage-dashboard", Accept: text ? "text/html,application/xml" : "application/json" }, signal: AbortSignal.timeout(STORE_TIMEOUT_MS), cf: { cacheTtl: STORE_CACHE_SECONDS, cacheEverything: true } });
		if (!response.ok) return null;
		return read(text ? await response.text() : await response.json());
	} catch {
		return null;
	}
}

// What each store serves now, from its public listing. Any of them may fail; the card shows what came back.
export async function loadStores(fetchImpl = fetch) {
	const [latest, chromeVersion, chromeUsers, edge, firefox] = await Promise.all([
		fetchStore(fetchImpl, RELEASES_URL, (release) => String(release?.tag_name || "").replace(/^v/, "") || null),
		fetchStore(fetchImpl, `https://clients2.google.com/service/update2/crx?response=updatecheck&acceptformat=crx3&prodversion=140.0&x=id%3D${STORES.chrome.id}%26uc`, (xml) => /<updatecheck[^>]*\bversion="([0-9.]+)"/.exec(xml)?.[1] || null, { text: true }),
		fetchStore(fetchImpl, `https://chromewebstore.google.com/detail/${STORES.chrome.id}`, (html) => {
			const match = /([0-9][0-9,]*) users/.exec(html);
			return match ? Number(match[1].replaceAll(",", "")) : null;
		}, { text: true }),
		fetchStore(fetchImpl, `https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/${STORES.edge.id}`, (details) => ({ version: details?.version || null, users: Number.isFinite(details?.activeInstallCount) ? details.activeInstallCount : null })),
		fetchStore(fetchImpl, `https://addons.mozilla.org/api/v5/addons/addon/${STORES.firefox.id}/`, (addon) => ({ version: addon?.current_version?.version || null, users: Number.isFinite(addon?.average_daily_users) ? addon.average_daily_users : null })),
	]);
	const listed = [chromeVersion, edge?.version, firefox?.version].filter(Boolean).sort(compareVersions);
	return {
		// GitHub may refuse a shared address; the newest store version stands in.
		latest: latest || listed.at(-1) || null,
		listings: [
			{ name: STORES.chrome.name, url: `https://chromewebstore.google.com/detail/${STORES.chrome.id}`, version: chromeVersion, users: chromeUsers },
			{ name: STORES.edge.name, url: `https://microsoftedge.microsoft.com/addons/detail/${STORES.edge.id}`, version: edge?.version || null, users: edge?.users ?? null },
			{ name: STORES.firefox.name, url: `https://addons.mozilla.org/firefox/addon/${STORES.firefox.id}/`, version: firefox?.version || null, users: firefox?.users ?? null },
		],
	};
}

export async function loadDashboardModel(env, { days, now = new Date(), fetchImpl = fetch } = {}) {
	const dataset = env.ANALYTICS_DATASET || "onhand_events";
	const range = dashboardRange({ now, days, timeZone: env.DASHBOARD_TIME_ZONE || DEFAULT_TIME_ZONE });
	const since = new Date(range.startMs);
	const [eventRows, historyRows, uninstallFeedback, answerFeedback, stores] = await Promise.all([
		queryAnalytics(env, dashboardEventsSql({ dataset, range }), fetchImpl).then(nameEventRows),
		queryAnalytics(env, dashboardHistorySql({ dataset }), fetchImpl),
		// The page still loads if the feedback store or a store listing cannot be read.
		listFeedback(env.FREE_TIER_KV, "uninstall-feedback", since).catch(() => []),
		listFeedback(env.FREE_TIER_KV, "answer-feedback", since).catch(() => []),
		loadStores(fetchImpl).catch(() => null),
	]);
	const testDeviceHashes = String(env.TEST_DEVICE_HASHES || "").split(",").map((hash) => hash.trim()).filter(Boolean);
	return buildDashboardModel({ eventRows, historyRows, uninstallFeedback, answerFeedback, stores, range, testDeviceHashes, now });
}

// ---------------------------------------------------------------------------
// Requests

function pageResponse(html, nonce, { status = 200, headers = {} } = {}) {
	return new Response(html, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
			// Nothing about this page goes to the sites it links to. Not "no-referrer":
			// that makes browsers send "Origin: null" with the sign-in form itself.
			"Referrer-Policy": "same-origin",
			// After one visit the browser uses https for this address without asking. Browsers ignore this on the local http run.
			"Strict-Transport-Security": "max-age=31536000",
			"X-Content-Type-Options": "nosniff",
			"X-Frame-Options": "DENY",
			"X-Robots-Tag": "noindex, nofollow",
			...headers,
		},
	});
}

function redirect(location, headers = {}) {
	return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}

function newNonce() {
	return crypto.randomUUID().replaceAll("-", "");
}

// The dashboard page itself, for a request already allowed to see it.
export async function dashboardPageResponse(env, url, { now = new Date(), fetchImpl = fetch, signOut = true } = {}) {
	const nonce = newNonce();
	try {
		const model = await loadDashboardModel(env, { days: Number(url.searchParams.get("days")) || undefined, now, fetchImpl });
		return pageResponse(renderDashboardPage(model, { nonce, signOut }), nonce);
	} catch (error) {
		return pageResponse(renderErrorPage({ nonce, message: String(error?.message || error).slice(0, 400) }), nonce, { status: 502 });
	}
}

// Whether a form was posted by this site's own page. Browsers say so in
// Sec-Fetch-Site; older ones only send Origin, which reads "null" when a page
// hides its referrer, so it is not trusted when it is the only word.
function fromThisSite(request, url) {
	const site = request.headers.get("Sec-Fetch-Site");
	if (site) return site === "same-origin";
	const origin = request.headers.get("Origin");
	return !origin || origin === url.origin;
}

// Answers a request for the dashboard, or returns null when the request is not
// for it (another host, or the dashboard is not set up).
export async function handleDashboardRequest(request, env, { now = new Date(), fetchImpl = fetch } = {}) {
	const url = new URL(request.url);
	if (!dashboardEnabled(env) || url.hostname !== String(env.DASHBOARD_HOST).toLowerCase()) return null;
	// Never over plain http: a password typed there would travel unencrypted. A
	// page request is sent to https; a sign-in posted over http is not accepted.
	if (url.protocol !== "https:") {
		if (request.method !== "GET" && request.method !== "HEAD") return redirect(`https://${url.host}/`);
		return new Response(null, { status: 308, headers: { Location: `https://${url.host}${url.pathname}${url.search}`, "Cache-Control": "no-store" } });
	}
	if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });

	if (request.method === "POST") {
		// A form on another site cannot sign anyone in or out: it lands on the sign-in page with nothing changed.
		if (!fromThisSite(request, url)) return redirect("/");
		if (url.pathname === "/logout") return redirect("/", { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
		if (url.pathname === "/login") {
			const form = await request.formData().catch(() => null);
			if (!(await passwordMatches(env, form?.get("password")))) {
				const nonce = newNonce();
				return pageResponse(renderLoginPage({ nonce, wrong: true }), nonce, { status: 401 });
			}
			const expiresMs = now.getTime() + SESSION_DAYS * 86_400_000;
			return redirect("/", { "Set-Cookie": `${SESSION_COOKIE}=${await sessionValue(env, expiresMs)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}` });
		}
		return new Response("Not found", { status: 404 });
	}

	if (request.method !== "GET" && request.method !== "HEAD") return new Response("Not found", { status: 404 });
	if (url.pathname !== "/") return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
	if (!(await signedIn(request, env, now.getTime()))) {
		const nonce = newNonce();
		return pageResponse(renderLoginPage({ nonce }), nonce);
	}
	return dashboardPageResponse(env, url, { now, fetchImpl });
}
