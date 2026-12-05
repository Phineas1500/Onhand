// Onhand accounts, kept in the relay's D1 database (migrations/0001_accounts.sql).
//
// An account is a verified email address. It exists so that a chat app can be
// connected by signing in instead of by pasting a link: the app holds an OAuth
// token for the account (src/oauth.mjs), and each browser the person signed in
// from is listed here, so a call made with that token reaches their browser.
// A signed-in browser also gets a higher daily limit on Onhand Free
// (src/usage.mjs).
//
// What is kept: the email address, when the account was made and last used,
// and for each connected browser a name ("Chrome on macOS") and the hash of
// its key. Session cookies, sign-in codes, browser keys and one-time grants
// are kept only as hashes. No page text, title or address is ever written
// here.

const DAY_MS = 86_400_000;
export const SESSION_COOKIE = "__Host-onhand-session";
export const SESSION_TTL_MS = 30 * DAY_MS;
export const CODE_TTL_MS = 10 * 60_000;
export const CODE_MAX_ATTEMPTS = 5;
// Codes one address can be sent in an hour, however many callers ask.
export const CODE_SENDS_PER_HOUR = 5;
export const LINK_GRANT_TTL_MS = 5 * 60_000;
export const MAX_BROWSERS_PER_ACCOUNT = 10;

const encoder = new TextEncoder();

export function randomToken(bytes = 32) {
	const raw = crypto.getRandomValues(new Uint8Array(bytes));
	return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomHex(bytes = 16) {
	return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(text)));
	return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

// The PKCE transform (RFC 7636): base64url of the SHA-256 of the verifier.
export async function s256(verifier) {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(String(verifier))));
	return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function sameText(left, right) {
	const a = String(left ?? "");
	const b = String(right ?? "");
	let difference = a.length ^ b.length;
	for (let index = 0; index < Math.max(a.length, b.length); index += 1) difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
	return difference === 0;
}

// An address as it is stored and compared: trimmed and lower-cased. Returns ""
// for anything that is not plainly an email address.
export function normalizeEmail(value) {
	const email = String(value ?? "").trim().toLowerCase();
	if (email.length < 6 || email.length > 254) return "";
	if (!/^[^\s@<>"',;:\\()[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email)) return "";
	if (email.split("@")[0].length > 64) return "";
	return email;
}

// --- Sign-in codes -------------------------------------------------------------

const codeHash = (email, code) => sha256Hex(`onhand-code:${email}:${code}`);

function sixDigits() {
	// Rejection sampling, so every code is equally likely.
	const limit = 4_294_000_000;
	for (;;) {
		const [value] = crypto.getRandomValues(new Uint32Array(1));
		if (value < limit) return String(value % 1_000_000).padStart(6, "0");
	}
}

// Makes a code for an address and returns it for sending. One address holds
// one code at a time; a new one replaces the old. `{ ok: false }` when the
// address has been sent its share for the hour.
export async function issueEmailCode(db, email, now = Date.now()) {
	// An address someone typed and never signed in with is not kept: a day
	// after its last code, its row goes.
	await db.prepare("DELETE FROM email_codes WHERE window_start < ?").bind(now - DAY_MS).run();
	const row = await db.prepare("SELECT window_start, sent_count FROM email_codes WHERE email = ?").bind(email).first();
	const sameWindow = row && now - Number(row.window_start) < 3_600_000;
	if (sameWindow && Number(row.sent_count) >= CODE_SENDS_PER_HOUR) return { ok: false, reason: "too_many" };
	const code = sixDigits();
	await db
		.prepare(
			`INSERT INTO email_codes (email, code_hash, expires_at, attempts, window_start, sent_count) VALUES (?1, ?2, ?3, 0, ?4, ?5)
			 ON CONFLICT(email) DO UPDATE SET code_hash = ?2, expires_at = ?3, attempts = 0, window_start = ?4, sent_count = ?5`,
		)
		.bind(email, await codeHash(email, code), now + CODE_TTL_MS, sameWindow ? Number(row.window_start) : now, sameWindow ? Number(row.sent_count) + 1 : 1)
		.run();
	return { ok: true, code };
}

// True once, for the right code, within its ten minutes and its five tries.
export async function verifyEmailCode(db, email, code, now = Date.now()) {
	const entered = String(code ?? "").replace(/\D/g, "");
	if (entered.length !== 6) return false;
	// The try is counted before the code is looked at, so tries made side by
	// side cannot each be the fifth.
	const row = await db
		.prepare("UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND expires_at > ? AND code_hash != '' RETURNING code_hash, attempts")
		.bind(email, now)
		.first();
	if (!row) return false;
	if (Number(row.attempts) > CODE_MAX_ATTEMPTS) return false;
	if (!sameText(row.code_hash, await codeHash(email, entered))) return false;
	// Used: the code is gone, the count of sends stays for the hour's limit.
	const used = await db.prepare("UPDATE email_codes SET code_hash = '', expires_at = 0 WHERE email = ? AND code_hash = ?").bind(email, row.code_hash).run();
	return Number(used?.meta?.changes) === 1;
}

// Counts one more of something for today and says whether the day is still
// within its ceiling. The count goes up either way, so a ceiling that is
// reached stays reached.
export async function withinDailyCeiling(db, name, ceiling, now = Date.now()) {
	const day = new Date(now).toISOString().slice(0, 10);
	const row = await db.prepare("INSERT INTO daily_counts (day, name, n) VALUES (?, ?, 1) ON CONFLICT(day, name) DO UPDATE SET n = n + 1 RETURNING n").bind(day, name).first();
	await db.prepare("DELETE FROM daily_counts WHERE day < ?").bind(new Date(now - 7 * DAY_MS).toISOString().slice(0, 10)).run();
	return Number(row?.n) <= Number(ceiling);
}

// --- Users and sessions --------------------------------------------------------

// The account for a verified email address, made on first sign-in.
//
// `googleSub` is Google's own id for the person, given when they signed in
// with Google. Google says to know a person by that id and not by their
// address, which can change: so an account that has one is found by it first,
// and an account made by email code takes the id the first time its address
// signs in with Google. Returns null when the address belongs to an account
// that is tied to a different Google account.
export async function findOrCreateUser(db, { email, googleSub = null }, now = Date.now()) {
	if (googleSub) {
		const known = await db.prepare("SELECT id, email, demo FROM users WHERE google_sub = ?").bind(googleSub).first();
		if (known) {
			await db.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").bind(now, known.id).run();
			return { id: known.id, email: known.email, demo: Boolean(known.demo), created: false };
		}
	}
	const existing = await db.prepare("SELECT id, email, demo, google_sub FROM users WHERE email = ?").bind(email).first();
	if (existing) {
		if (googleSub && existing.google_sub && existing.google_sub !== googleSub) return null;
		await db.prepare("UPDATE users SET last_seen_at = ?, google_sub = COALESCE(google_sub, ?) WHERE id = ?").bind(now, googleSub, existing.id).run();
		return { id: existing.id, email: existing.email, demo: Boolean(existing.demo), created: false };
	}
	const id = randomToken(16);
	// Two sign-ins for a new address at the same moment: the second insert is
	// ignored, and both read the one row.
	await db.prepare("INSERT INTO users (id, email, created_at, last_seen_at, google_sub, demo) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(email) DO NOTHING").bind(id, email, now, now, googleSub).run();
	const row = await db.prepare("SELECT id, email, demo FROM users WHERE email = ?").bind(email).first();
	return { id: row.id, email: row.email, demo: Boolean(row.demo), created: row.id === id };
}

// Marks the review account (src/review-account.mjs), once.
export async function markReviewAccount(db, userId) {
	await db.prepare("UPDATE users SET demo = 1 WHERE id = ?").bind(String(userId || "")).run();
}

export async function userById(db, id) {
	const row = await db.prepare("SELECT id, email, demo, created_at FROM users WHERE id = ?").bind(String(id || "")).first();
	return row ? { id: row.id, email: row.email, demo: Boolean(row.demo), createdAt: Number(row.created_at) } : null;
}

export function readCookie(request, name) {
	for (const part of String(request.headers.get("cookie") || "").split(";")) {
		const index = part.indexOf("=");
		if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
	}
	return "";
}

export const sessionCookie = (value, maxAgeSeconds = SESSION_TTL_MS / 1000) => `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
export const clearedSessionCookie = () => sessionCookie("", 0);

// Returns the cookie's value. Only its hash is stored.
export async function createSession(db, userId, now = Date.now()) {
	const value = randomToken(32);
	await db.prepare("INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(value), userId, now, now + SESSION_TTL_MS).run();
	// Old rows go when a new one is made; nothing else sweeps them.
	await db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now).run();
	return value;
}

// The signed-in user for a request, with the form token for that session, or null.
export async function sessionFor(db, request, now = Date.now()) {
	const value = readCookie(request, SESSION_COOKIE);
	if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
	const row = await db
		.prepare("SELECT u.id, u.email, u.demo FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ?")
		.bind(await sha256Hex(value), now)
		.first();
	if (!row) return null;
	return { user: { id: row.id, email: row.email, demo: Boolean(row.demo) }, formToken: await sha256Hex(`onhand-form:${value}`) };
}

export async function endSession(db, request) {
	const value = readCookie(request, SESSION_COOKIE);
	if (value) await db.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(await sha256Hex(value)).run();
}

// --- Browsers -----------------------------------------------------------------
//
// Connecting a browser works like an OAuth code exchange with PKCE. The
// extension opens the connect page with a challenge it made; the signed-in
// person confirms; the page they land on carries a one-time grant in its
// address, which only that browser sees; and the extension trades the grant
// plus the challenge's secret for the browser's key. A grant that leaks is no
// use without the secret, and a connect page someone else started ends in a
// grant their own extension never sees.

export const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export async function createLinkGrant(db, userId, challenge, now = Date.now()) {
	const grant = randomToken(32);
	await db.prepare("DELETE FROM link_grants WHERE expires_at < ?").bind(now).run();
	await db.prepare("INSERT INTO link_grants (grant_hash, user_id, challenge, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(grant), userId, challenge, now + LINK_GRANT_TTL_MS).run();
	return grant;
}

// The user a grant was made for, once, when the verifier matches its challenge.
export async function redeemLinkGrant(db, grant, verifier, now = Date.now()) {
	if (!CHALLENGE_PATTERN.test(String(grant || "")) || !CHALLENGE_PATTERN.test(String(verifier || ""))) return null;
	// Deleting is the redeeming: of two requests with one grant, one gets the row.
	const row = await db.prepare("DELETE FROM link_grants WHERE grant_hash = ? RETURNING user_id, challenge, expires_at").bind(await sha256Hex(grant)).first();
	if (!row || Number(row.expires_at) <= now) return null;
	if (!sameText(row.challenge, await s256(verifier))) return null;
	return String(row.user_id);
}

export function browserLabel(value) {
	const label = String(value ?? "")
		.replace(/[^\p{L}\p{N} ._()-]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 60);
	return label || "Browser";
}

// Returns the new browser's id and key. The key is shown to the extension
// once; only its hash is stored. The account's oldest browser makes room when
// it is at the limit.
export async function createBrowser(db, userId, label, now = Date.now()) {
	const id = randomHex(16);
	const key = randomToken(32);
	await db.prepare("INSERT INTO browsers (id, user_id, key_hash, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, userId, await sha256Hex(key), browserLabel(label), now, now).run();
	const extra = await db.prepare("SELECT id FROM browsers WHERE user_id = ? ORDER BY last_seen_at DESC, created_at DESC LIMIT -1 OFFSET ?").bind(userId, MAX_BROWSERS_PER_ACCOUNT).all();
	const removed = (extra?.results || []).map((row) => String(row.id));
	for (const old of removed) await db.prepare("DELETE FROM browsers WHERE id = ? AND user_id = ?").bind(old, userId).run();
	return { id, key, removed };
}

export const BROWSER_ID_PATTERN = /^[a-f0-9]{32}$/;

export async function browserById(db, id) {
	if (!BROWSER_ID_PATTERN.test(String(id || ""))) return null;
	const row = await db.prepare("SELECT id, user_id, key_hash, label, last_seen_at FROM browsers WHERE id = ?").bind(id).first();
	return row ? { id: row.id, userId: row.user_id, keyHash: row.key_hash, label: row.label, lastSeenAt: Number(row.last_seen_at) } : null;
}

// The browser a key belongs to, or null. For calls the extension makes itself.
export async function browserByKey(db, id, key) {
	const browser = await browserById(db, id);
	if (!browser || !CHALLENGE_PATTERN.test(String(key || ""))) return null;
	return sameText(browser.keyHash, await sha256Hex(key)) ? browser : null;
}

export async function listBrowsers(db, userId) {
	const { results } = await db.prepare("SELECT id, label, created_at, last_seen_at FROM browsers WHERE user_id = ? ORDER BY last_seen_at DESC").bind(userId).all();
	return (results || []).map((row) => ({ id: row.id, label: row.label, createdAt: Number(row.created_at), lastSeenAt: Number(row.last_seen_at) }));
}

// At most one write an hour for each browser, however often it reconnects.
export async function touchBrowser(db, id, now = Date.now()) {
	await db.prepare("UPDATE browsers SET last_seen_at = ? WHERE id = ? AND last_seen_at < ?").bind(now, id, now - 3_600_000).run();
}

export async function deleteBrowser(db, userId, id) {
	const done = await db.prepare("DELETE FROM browsers WHERE id = ? AND user_id = ?").bind(String(id || ""), userId).run();
	return Number(done?.meta?.changes) === 1;
}

// Everything the database holds for a person. Their OAuth grants are in the
// OAuth store and are revoked by the caller.
// --- What an app may do ---------------------------------------------------------
//
// Reading is what allowing an app means. Whether it may also highlight and
// add notes is the person's choice: made when they allow the app, and theirs
// to change on the account page. The latest choice is kept here by app
// (migrations/0002_app_permissions.sql) and comes before the scope of the
// app's tokens, which records only the first one.

// true or false as the person last chose, or null when nothing is recorded.
export async function appHighlightChoice(db, userId, clientId) {
	if (!userId || !clientId) return null;
	const row = await db.prepare("SELECT highlight FROM app_permissions WHERE user_id = ? AND client_id = ?").bind(userId, clientId).first();
	return row ? Number(row.highlight) === 1 : null;
}

// Every recorded choice of one person: Map of client id to true or false.
export async function appHighlightChoices(db, userId) {
	const { results } = await db.prepare("SELECT client_id, highlight FROM app_permissions WHERE user_id = ?").bind(userId).all();
	return new Map((results || []).map((row) => [String(row.client_id), Number(row.highlight) === 1]));
}

export async function setAppHighlightChoice(db, userId, clientId, allowed, now = Date.now()) {
	if (!userId || !clientId) return;
	await db
		.prepare("INSERT INTO app_permissions (user_id, client_id, highlight, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, client_id) DO UPDATE SET highlight = excluded.highlight, updated_at = excluded.updated_at")
		.bind(userId, clientId, allowed ? 1 : 0, now)
		.run();
}

export async function clearAppHighlightChoice(db, userId, clientId) {
	if (!userId || !clientId) return;
	await db.prepare("DELETE FROM app_permissions WHERE user_id = ? AND client_id = ?").bind(userId, clientId).run();
}

export async function deleteUser(db, userId) {
	const user = await userById(db, userId);
	if (!user) return false;
	await db.batch([
		db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
		db.prepare("DELETE FROM browsers WHERE user_id = ?").bind(userId),
		db.prepare("DELETE FROM link_grants WHERE user_id = ?").bind(userId),
		db.prepare("DELETE FROM app_permissions WHERE user_id = ?").bind(userId),
		db.prepare("DELETE FROM email_codes WHERE email = ?").bind(user.email),
		db.prepare("DELETE FROM users WHERE id = ?").bind(userId),
	]);
	return true;
}
