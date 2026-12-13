// The signed-in way into the relay: an Onhand account, OAuth for the chat
// apps that connect to it, and the browsers signed in to it.
//
//   chat app ──(OAuth token)──▶ /mcp ──▶ the account's relay object ──▶ browser
//
// The OAuth protocol itself (discovery documents, client registration, the
// token endpoint, token storage) is @cloudflare/workers-oauth-provider. This
// file is what that library leaves to the application: who the person is
// (sign-in), whether they allow an app (the consent page), and what a token
// may reach (the browsers of the account it was issued for).
import { AuthorizationError, CimdFetchError, OAuthProvider, insufficientScope } from "@cloudflare/workers-oauth-provider";
import { HIGHLIGHT_TOOL } from "../../../connector/mcp-core.mjs";
import {
	BROWSER_ID_PATTERN,
	CHALLENGE_PATTERN,
	appHighlightChoice,
	appHighlightChoices,
	browserById,
	browserByKey,
	browserLabel,
	clearAppHighlightChoice,
	clearedSessionCookie,
	createBrowser,
	createLinkGrant,
	createSession,
	deleteBrowser,
	deleteUser,
	endSession,
	findOrCreateUser,
	issueEmailCode,
	listBrowsers,
	markReviewAccount,
	normalizeEmail,
	randomToken,
	readCookie,
	redeemLinkGrant,
	sameText,
	sessionCookie,
	sessionFor,
	setAppHighlightChoice,
	touchBrowser,
	verifyEmailCode,
	withinDailyCeiling,
} from "./accounts.mjs";
import {
	BROWSER_HEADER,
	COUNTRY_HEADER,
	EXTENSION_ORIGIN_PATTERN,
	KEY_HASH_HEADER,
	MODE_HEADER,
	answerMcp,
	count,
	countedCountry,
	json,
	readLimitedText,
	tooManyRequests,
	withinLimit,
} from "./common.mjs";
import { SCOPE_TEXT, accountPage, browserConnectedPage, codePage, connectBrowserPage, consentPage, deleteAccountPage, messagePage, reviewSignInPage, signInPage, withTheme } from "./pages.mjs";
import { answerReviewCall, reviewEmail, reviewSignInMatches, reviewSignInOn } from "./review-account.mjs";
import { sourceLinks } from "./source-links.mjs";

const DEFAULT_ORIGIN = "https://connect.useonhand.com";
const MCP_PATH = "/mcp";
const AUTHORIZE_PATH = "/authorize";
const TOKEN_PATH = "/oauth/token";
const REGISTER_PATH = "/oauth/register";

// What an app may be allowed to do. Reading is the base; an app is never
// given highlighting alone.
export const SCOPE_READ = "pages:read";
export const SCOPE_HIGHLIGHT = "pages:highlight";
export const SCOPES = Object.freeze([SCOPE_READ, SCOPE_HIGHLIGHT]);
// Said in place of a highlight when the record of the person's choice cannot
// be read just then.
const HIGHLIGHT_UNCHECKED_TEXT = "Onhand could not check just now whether the person allows this app to highlight their pages. Answer in the conversation without highlights for now; highlighting may work again in a moment.";

const DAY_SECONDS = 86_400;
const FORM_MAX_BYTES = 16 * 1024;
const DEFAULT_EMAIL_CODES_PER_DAY = 500;
const GOOGLE_COOKIE = "__Host-onhand-google";
const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

// Accounts are served only where their storage is bound.
export const accountsReady = (env) => Boolean(env?.OAUTH_KV && env?.ACCOUNTS_DB);

// The address this relay is known by: the OAuth issuer, and the base of the
// MCP endpoint apps are given. A local run sets its own.
export const connectorOrigin = (env) => String(env?.CONNECTOR_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, "");

// The relay object that holds an account's browsers. A pasted link's object
// is named by 64 hex characters, so the two cannot meet.
export const accountObjectName = (userId) => `account:${userId}`;
const accountObject = (env, userId) => env.CONNECTOR_RELAY.get(env.CONNECTOR_RELAY.idFromName(accountObjectName(userId)));

const emailSignInOn = (env) => Boolean(env?.SIGNIN_EMAIL && typeof env.SIGNIN_EMAIL.send === "function");
const googleSignInOn = (env) => Boolean(env?.GOOGLE_CLIENT_ID && env?.GOOGLE_CLIENT_SECRET);

// --- The endpoint chat apps call --------------------------------------------

// Only open-tab requests need the extension. A person who found Onhand in
// a directory can also get started by giving their chat a public link.
export const ACCOUNT_NO_BROWSER_TEXT =
	"No browser is connected to this Onhand account yet. To work with open tabs or PDFs, install the free Onhand extension for Chrome or Edge at https://useonhand.com/use-onhand-with-chatgpt-and-claude.html#extension and choose Sign in from Onhand’s menu with the same account. Without the extension, the person can share a public link or ask the chat to search the web. Do not guess which tab they meant.";

const mcpHandler = {
	async fetch(request, env, ctx) {
		const started = Date.now();
		const country = request.cf?.country;
		const done = (response, outcome, fields = {}) => {
			count(env, { kind: "mcp", outcome, country, ms: Date.now() - started, via: "account", ...fields });
			return response;
		};
		if (new URL(request.url).pathname !== MCP_PATH) return done(json({ error: "Not found" }, 404), "bad_request");
		// The library has checked the token; these are what it was issued with.
		const userId = String(ctx.props?.userId || "");
		if (!userId) return done(json({ error: "Unauthorized" }, 401), "unauthorized");
		const granted = new Set(ctx.auth?.scope || []);
		const clientId = String(ctx.auth?.clientId || "");
		const name = accountObjectName(userId);
		return answerMcp(request, env, {
			objectName: name,
			limitKey: name,
			done,
			account: true,
			// The review account has no browser: its calls are answered from
			// sample pages (src/review-account.mjs).
			...(ctx.props?.review === true ? { answerCall: (tool, args) => answerReviewCall(tool, args) } : {}),
			// Public sources work whether the extension is absent or asleep.
			// Only an open-tab request needs to distinguish the two.
			whenNotConnected: async (tool, args) => {
				const browsers = await listBrowsers(env.ACCOUNTS_DB, userId).catch(() => null);
				const none = Boolean(browsers) && browsers.length === 0;
				// The links say why they are links: no extension yet, or a
				// browser that is not open.
				if (tool === HIGHLIGHT_TOOL && args.url) return sourceLinks(args, { browser: !browsers ? "unknown" : none ? "none" : "away" });
				return none ? { text: ACCOUNT_NO_BROWSER_TEXT, isError: true, outcome: "no_browser" } : null;
			},
			// Reading is the base of every permission: a token without it
			// calls nothing.
			refuse: (message) => {
				if (message?.method !== "tools/call" || granted.has(SCOPE_READ)) return null;
				return { response: insufficientScope(ctx.auth, [SCOPE_READ], "The person has not allowed this app to do that with Onhand."), outcome: "insufficient_scope" };
			},
			// Whether this app may highlight: what the person last chose for
			// it, when they allowed it or since then on the account page. An
			// app allowed before choices were recorded has the scope of its
			// token. An app that may not is not offered the highlight tool.
			highlighting: async (use) => {
				let chosen = null;
				try {
					chosen = await appHighlightChoice(env.ACCOUNTS_DB, userId, clientId);
				} catch {
					// The record cannot be read. What the app is offered falls
					// back on its token. A call is not let through on a guess:
					// the person may have turned highlighting off since.
					if (use === "call") return { allowed: false, text: HIGHLIGHT_UNCHECKED_TEXT };
				}
				if (chosen === null ? granted.has(SCOPE_HIGHLIGHT) : chosen) return { allowed: true, sourceLinks: sourceLinkWording(env) && !ctx.props?.review };
				return { allowed: false, allowAt: `${connectorOrigin(env)}/account` };
			},
		});
	},
};

// --- Small helpers ------------------------------------------------------------

// Whether an account's apps are told about source links in the server's
// instructions and tool descriptions (SOURCE_LINK_WORDING in wrangler.toml).
// Off, every app is served the wording the chat apps' directories reviewed,
// and a deploy changes none of it. The links are made either way.
const sourceLinkWording = (env) => String(env?.SOURCE_LINK_WORDING || "off").toLowerCase() === "on";

const redirect = (location, headers) => {
	const out = new Headers(headers || {});
	out.set("location", location);
	out.set("cache-control", "no-store");
	return new Response(null, { status: 303, headers: out });
};

// Where to go after signing in: one of the relay's own pages, never an
// address someone else chose.
const NEXT_PATHS = new Set([AUTHORIZE_PATH, "/account", "/account/connect-browser", "/account/delete"]);
function safeNext(value) {
	const text = String(value ?? "");
	if (!text.startsWith("/") || text.startsWith("//") || text.includes("\\") || text.length > 4000) return "";
	let url;
	try {
		url = new URL(text, "https://relay.invalid");
	} catch {
		return "";
	}
	if (url.origin !== "https://relay.invalid" || !NEXT_PATHS.has(url.pathname)) return "";
	return `${url.pathname}${url.search}`;
}

const signInAddress = (next) => (next ? `/signin?next=${encodeURIComponent(next)}` : "/signin");

// A form posted from one of the relay's own pages. Browsers name the page a
// form was sent from, so another site cannot post one on a person's behalf.
const fromThisSite = (request) => request.headers.get("origin") === new URL(request.url).origin;

async function readForm(request) {
	const type = String(request.headers.get("content-type") || "").toLowerCase();
	if (!type.startsWith("application/x-www-form-urlencoded")) return null;
	const text = await readLimitedText(request, FORM_MAX_BYTES);
	return text === null ? null : new URLSearchParams(text);
}

async function readJsonBody(request) {
	const text = await readLimitedText(request, FORM_MAX_BYTES);
	if (text === null) return null;
	try {
		const value = JSON.parse(text);
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

const badForm = () => messagePage({ title: "That did not work", text: "This page was open too long, or was sent from somewhere else. Go back and try again.", status: 400 });
const methodNotAllowed = (allow) => json({ error: "Method not allowed" }, 405, { allow });
const caller = (request) => request.headers.get("cf-connecting-ip") || "unknown";

// A signed-in person's form, checked: null when the session or the form's
// token is missing or wrong.
async function signedInForm(request, env) {
	if (!fromThisSite(request)) return null;
	const session = await sessionFor(env.ACCOUNTS_DB, request);
	const form = await readForm(request);
	if (!session || !form || !sameText(form.get("form"), session.formToken)) return null;
	return { session, form };
}

// --- Signing in ---------------------------------------------------------------

function signInView(env, { next, email = "", error = "", status = 200 }) {
	const google = googleSignInOn(env) ? "/signin/google" : "";
	if (!google && !emailSignInOn(env)) {
		if (reviewSignInOn(env)) return reviewSignInPage({ next, error, status });
		return messagePage({ title: "Sign-in is not open yet", text: "Onhand accounts are not available yet. Onhand itself works without one.", status: 503 });
	}
	return signInPage({ next, email, error, googleUrl: google, emailOn: emailSignInOn(env), reviewOn: reviewSignInOn(env), status });
}

async function sendSignInCode(env, email, code) {
	const from = String(env.SIGNIN_FROM || "signin@useonhand.com");
	const text = [
		`Your Onhand sign-in code is ${code}.`,
		"",
		"It works for ten minutes. Enter it on the page where you asked for it.",
		"",
		"If you did not ask for this, ignore this email. Nobody can sign in without the code.",
		"",
		"Onhand · https://useonhand.com",
	].join("\n");
	const html = `<p>Your Onhand sign-in code is</p><p style="font:600 28px/1.2 ui-monospace,Menlo,monospace;letter-spacing:4px">${code}</p><p>It works for ten minutes. Enter it on the page where you asked for it.</p><p style="color:#666">If you did not ask for this, ignore this email. Nobody can sign in without the code.</p><p style="color:#666">Onhand · <a href="https://useonhand.com">useonhand.com</a></p>`;
	await env.SIGNIN_EMAIL.send({ to: email, from: { email: from, name: "Onhand" }, subject: `${code} is your Onhand sign-in code`, text, html });
}

async function signInRoutes(request, env, url) {
	const db = env.ACCOUNTS_DB;
	if (url.pathname === "/signin" && request.method === "GET") {
		const next = safeNext(url.searchParams.get("next"));
		if (await sessionFor(db, request)) return redirect(next || "/account");
		return signInView(env, { next });
	}

	if (url.pathname === "/signin" && request.method === "POST") {
		if (!fromThisSite(request)) return badForm();
		if (!(await withinLimit(env.SIGNIN_CALLER_LIMIT, caller(request)))) return tooManyRequests();
		const form = await readForm(request);
		if (!form) return badForm();
		const next = safeNext(form.get("next"));
		if (!emailSignInOn(env)) return signInView(env, { next, status: 400 });
		const email = normalizeEmail(form.get("email"));
		if (!email) return signInView(env, { next, email: String(form.get("email") || "").slice(0, 254), error: "That does not look like an email address.", status: 400 });
		const issued = await issueEmailCode(db, email);
		if (!issued.ok) return codePage({ next, email, error: "We have sent this address several codes in the last hour. Use the newest one, or try again later.", status: 429 });
		if (!(await withinDailyCeiling(db, "email_codes", Number(env.EMAIL_CODES_PER_DAY) || DEFAULT_EMAIL_CODES_PER_DAY))) {
			return signInView(env, { next, email, error: "Sign-in by email is busy today. Try again tomorrow.", status: 503 });
		}
		try {
			await sendSignInCode(env, email, issued.code);
		} catch {
			return signInView(env, { next, email, error: "We could not send the email. Check the address and try again.", status: 502 });
		}
		return codePage({ next, email });
	}

	if (url.pathname === "/signin/code" && request.method === "POST") {
		if (!fromThisSite(request)) return badForm();
		if (!(await withinLimit(env.SIGNIN_CALLER_LIMIT, caller(request)))) return tooManyRequests();
		const form = await readForm(request);
		if (!form) return badForm();
		const next = safeNext(form.get("next"));
		const email = normalizeEmail(form.get("email"));
		if (!email) return signInView(env, { next, status: 400 });
		if (!(await verifyEmailCode(db, email, form.get("code")))) return codePage({ next, email, error: "That code is not right, or it has run out. Check it, or send a new one.", status: 400 });
		const user = await findOrCreateUser(db, { email });
		return redirect(next || "/account", { "set-cookie": sessionCookie(await createSession(db, user.id)) });
	}

	// The review account's password sign-in. There is no other password, and
	// this one opens only that account.
	if (url.pathname === "/signin/review") {
		if (!reviewSignInOn(env)) return json({ error: "Not found" }, 404);
		if (request.method === "GET") {
			const next = safeNext(url.searchParams.get("next"));
			if (await sessionFor(db, request)) return redirect(next || "/account");
			return reviewSignInPage({ next });
		}
		if (request.method !== "POST") return methodNotAllowed("GET, POST");
		if (!fromThisSite(request)) return badForm();
		if (!(await withinLimit(env.SIGNIN_CALLER_LIMIT, caller(request)))) return tooManyRequests();
		const form = await readForm(request);
		if (!form) return badForm();
		const next = safeNext(form.get("next"));
		if (!(await reviewSignInMatches(env, form.get("email"), form.get("password")))) {
			return reviewSignInPage({ next, error: "That email and password are not the review account's.", status: 400 });
		}
		const user = await findOrCreateUser(db, { email: reviewEmail(env) });
		if (!user.demo) await markReviewAccount(db, user.id);
		return redirect(next || "/account", { "set-cookie": sessionCookie(await createSession(db, user.id)) });
	}

	if (url.pathname === "/signin/google" && request.method === "GET") {
		if (!googleSignInOn(env)) return json({ error: "Not found" }, 404);
		const next = safeNext(url.searchParams.get("next")).slice(0, 2000);
		const state = randomToken(24);
		const nonce = randomToken(24);
		const target = new URL(GOOGLE_AUTHORIZE_URL);
		target.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
		target.searchParams.set("response_type", "code");
		target.searchParams.set("scope", "openid email");
		target.searchParams.set("redirect_uri", `${connectorOrigin(env)}/signin/google/callback`);
		target.searchParams.set("state", state);
		target.searchParams.set("nonce", nonce);
		target.searchParams.set("prompt", "select_account");
		const kept = btoa(JSON.stringify({ state, nonce, next })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		return redirect(target.href, { "set-cookie": `${GOOGLE_COOKIE}=${kept}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax` });
	}

	if (url.pathname === "/signin/google/callback" && request.method === "GET") {
		if (!googleSignInOn(env)) return json({ error: "Not found" }, 404);
		const clear = { "set-cookie": `${GOOGLE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` };
		let kept = null;
		try {
			kept = JSON.parse(atob(readCookie(request, GOOGLE_COOKIE).replace(/-/g, "+").replace(/_/g, "/")));
		} catch {}
		const next = safeNext(kept?.next);
		const failed = (error) => {
			const page = signInView(env, { next, error, status: 400 });
			page.headers.append("set-cookie", clear["set-cookie"]);
			return page;
		};
		// The answer must belong to a sign-in this browser started.
		if (!kept?.state || !sameText(kept.state, url.searchParams.get("state"))) return failed("That sign-in ran out. Start again.");
		const code = url.searchParams.get("code");
		if (url.searchParams.get("error") || !code) return failed("Google sign-in was cancelled.");
		const person = await googlePerson(env, code, kept.nonce);
		if (!person) return failed("Google sign-in did not work. Try again.");
		const user = await findOrCreateUser(db, person);
		if (!user) return failed("That email address already has an Onhand account with another Google account. Sign in with that one.");
		const headers = new Headers(clear);
		headers.append("set-cookie", sessionCookie(await createSession(db, user.id)));
		return redirect(next || "/account", headers);
	}

	if (url.pathname === "/signout" && request.method === "POST") {
		const checked = await signedInForm(request, env);
		if (checked) await endSession(db, request);
		return redirect("/signin", { "set-cookie": clearedSessionCookie() });
	}
	return null;
}

// Trades Google's code for the person it stands for: their verified address
// and Google's id for them. The token comes straight from Google over TLS in
// answer to this relay's own secret, which is what vouches for it; its
// audience, issuer, expiry and nonce are still checked.
async function googlePerson(env, code, nonce) {
	let payload;
	try {
		const response = await fetch(GOOGLE_TOKEN_URL, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				code,
				client_id: env.GOOGLE_CLIENT_ID,
				client_secret: env.GOOGLE_CLIENT_SECRET,
				redirect_uri: `${connectorOrigin(env)}/signin/google/callback`,
				grant_type: "authorization_code",
			}),
		});
		if (!response.ok) return null;
		const part = String((await response.json())?.id_token || "").split(".")[1] || "";
		const bytes = Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (character) => character.charCodeAt(0));
		payload = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
	if (!payload || !GOOGLE_ISSUERS.has(payload.iss) || payload.aud !== env.GOOGLE_CLIENT_ID) return null;
	if (!(Number(payload.exp) * 1000 > Date.now()) || !sameText(payload.nonce, nonce)) return null;
	if (payload.email_verified !== true && payload.email_verified !== "true") return null;
	const email = normalizeEmail(payload.email);
	const googleSub = typeof payload.sub === "string" && /^[\x21-\x7e]{1,255}$/.test(payload.sub) ? payload.sub : "";
	return email && googleSub ? { email, googleSub } : null;
}

// --- Allowing a chat app ------------------------------------------------------

// What the page offers for a request: reading always, highlighting unless the
// app asked for reading alone.
function offeredScopes(requested) {
	const known = (requested || []).filter((scope) => SCOPE_TEXT[scope]);
	return known.length && !known.includes(SCOPE_HIGHLIGHT) ? [SCOPE_READ] : [...SCOPES];
}

// Errors the person can do nothing about on the app's side are shown here;
// only a request the library has fully checked is sent back to the app.
function authorizeFailure(error) {
	if (error instanceof AuthorizationError && error.redirectTo) return new Response(null, { status: 302, headers: { location: error.redirectTo, "cache-control": "no-store" } });
	if (error instanceof AuthorizationError) return messagePage({ title: "This app could not be connected", text: `${error.description || "The request was not valid."} Go back to the app and start connecting Onhand again.`, status: 400 });
	if (error instanceof CimdFetchError) return messagePage({ title: "This app could not be checked", text: "Onhand could not read the app's own description of itself. Go back to the app and try again in a moment.", status: 502 });
	throw error;
}

async function authorizeRoutes(request, env, url) {
	if (url.pathname !== AUTHORIZE_PATH) return null;
	const db = env.ACCOUNTS_DB;
	const oauth = env.OAUTH_PROVIDER;
	try {
		if (request.method === "GET") {
			// Checked before anyone is asked to sign in.
			const authRequest = await oauth.parseAuthRequest(request);
			const session = await sessionFor(db, request);
			if (!session) return redirect(signInAddress(`${url.pathname}${url.search}`));
			const details = await oauth.describeConsent(authRequest);
			const consent = await oauth.beginConsent(authRequest);
			const browsers = await listBrowsers(db, session.user.id);
			return consentPage({ details, scopes: offeredScopes(details.scope), handle: consent.handle, user: session.user, formToken: session.formToken, hasBrowser: browsers.length > 0, headers: consent.headers });
		}
		if (request.method !== "POST") return methodNotAllowed("GET, POST");
		const checked = await signedInForm(request, env);
		if (!checked) return badForm();
		const { session, form } = checked;
		const handle = String(form.get("handle") || "");
		if (form.get("decision") !== "approve") {
			const denied = await oauth.denyConsent(request, handle);
			return new Response(null, { status: 302, headers: denied.headers });
		}
		const scope = form.getAll("scope").includes(SCOPE_HIGHLIGHT) ? [...SCOPES] : [SCOPE_READ];
		const approved = await oauth.approveConsent(request, handle, { scope });
		// The request comes back from storage, not from the form.
		const details = await oauth.describeConsent(approved.request);
		const granted = offeredScopes(details.scope).filter((item) => scope.includes(item));
		// The person's latest choice for this app, which the account page can
		// change later. Written first: if it cannot be, nothing is allowed.
		await setAppHighlightChoice(db, session.user.id, String(approved.request.clientId || ""), granted.includes(SCOPE_HIGHLIGHT));
		const { redirectTo } = await oauth.completeAuthorization({
			request: approved.request,
			userId: session.user.id,
			// Shown on the account page. The app chose the name; it is escaped there.
			metadata: { name: String(details.clientName || "").slice(0, 80), host: String(details.clientDomain || details.redirectHost || "").slice(0, 120) },
			scope: granted,
			// What a token issued for this approval carries to the endpoint.
			props: { userId: session.user.id, ...(session.user.demo ? { review: true } : {}) },
			// When a person allows an app they had already allowed, the library
			// ends the earlier connection (unless the app has one id for all
			// its users, as Claude does). On the review account that "person"
			// is every reviewer: one of them connecting must not disconnect
			// another, so each connection is kept.
			...(session.user.demo ? { revokeExistingGrants: false } : {}),
		});
		approved.headers.set("location", redirectTo);
		approved.headers.set("cache-control", "no-store");
		return new Response(null, { status: 302, headers: approved.headers });
	} catch (error) {
		return authorizeFailure(error);
	}
}

// --- The account page ---------------------------------------------------------

async function grantsFor(oauth, userId) {
	const grants = [];
	let cursor;
	for (let page = 0; page < 10; page += 1) {
		const result = await oauth.listUserGrants(userId, { limit: 100, cursor });
		grants.push(...(result?.items || []));
		cursor = result?.cursor;
		if (!cursor) break;
	}
	return grants;
}

// The review account's password is known to every reviewer, so it must
// never lead to a real person's pages: no browser can be connected to it.
const REVIEW_NO_BROWSER_TEXT = "The review account answers from sample pages and cannot be connected to a browser. To use Onhand with your own pages, sign out and sign in with your own email.";
// Nor may one reviewer take away what another connected: an app stays
// connected, and its highlights stay on. Turning them on is still allowed.
const REVIEW_SHARED_APPS_TEXT = "The review account is shared by reviewers, so an app connected to it cannot be disconnected here, and its highlights cannot be stopped. To stop using it, remove Onhand in the chat app.";
const reviewAccountOnly = (text) => messagePage({ title: "Not with the review account", text, status: 403, link: { href: "/account", text: "Back to the account page" } });

async function accountRoutes(request, env, url) {
	if (url.pathname !== "/account" && !url.pathname.startsWith("/account/")) return null;
	const db = env.ACCOUNTS_DB;
	const oauth = env.OAUTH_PROVIDER;

	if (url.pathname === "/account" && request.method === "GET") {
		const session = await sessionFor(db, request);
		if (!session) return redirect(signInAddress("/account"));
		const [browsers, grants, choices] = await Promise.all([listBrowsers(db, session.user.id), grantsFor(oauth, session.user.id), appHighlightChoices(db, session.user.id)]);
		const apps = grants.map((grant) => ({
			id: grant.id,
			name: String(grant.metadata?.name || "An app"),
			host: String(grant.metadata?.host || ""),
			createdAt: Number(grant.createdAt) * 1000,
			// As the endpoint decides it: the latest choice, else the scope.
			highlight: choices.get(String(grant.clientId)) ?? (grant.scope || []).includes(SCOPE_HIGHLIGHT),
		}));
		return accountPage({ user: session.user, browsers, apps, formToken: session.formToken });
	}

	if (url.pathname === "/account/browsers/remove" && request.method === "POST") {
		const checked = await signedInForm(request, env);
		if (!checked) return badForm();
		const id = String(checked.form.get("id") || "");
		if (await deleteBrowser(db, checked.session.user.id, id)) await accountObject(env, checked.session.user.id).dropBrowsers(id);
		return redirect("/account");
	}

	if (url.pathname === "/account/apps/remove" && request.method === "POST") {
		const checked = await signedInForm(request, env);
		if (!checked) return badForm();
		if (checked.session.user.demo) return reviewAccountOnly(REVIEW_SHARED_APPS_TEXT);
		const userId = checked.session.user.id;
		const id = String(checked.form.get("id") || "");
		const grants = await grantsFor(oauth, userId);
		// The library takes the owner's id with the grant's, so one person
		// cannot end another's.
		await oauth.revokeGrant(id, userId);
		// The choice kept for the app goes with its last connection.
		const removed = grants.find((grant) => grant.id === id);
		if (removed && !grants.some((grant) => grant.id !== id && grant.clientId === removed.clientId)) await clearAppHighlightChoice(db, userId, String(removed.clientId));
		return redirect("/account");
	}

	// Allow an app to highlight and add notes, or stop it. The app is found
	// among this person's own, so the form cannot change anyone else's.
	if (url.pathname === "/account/apps/highlight" && request.method === "POST") {
		const checked = await signedInForm(request, env);
		if (!checked) return badForm();
		const userId = checked.session.user.id;
		const allow = String(checked.form.get("allow") || "");
		if (checked.session.user.demo && allow !== "1") return reviewAccountOnly(REVIEW_SHARED_APPS_TEXT);
		const grant = (await grantsFor(oauth, userId)).find((item) => item.id === String(checked.form.get("id") || ""));
		if (grant && (allow === "1" || allow === "0")) await setAppHighlightChoice(db, userId, String(grant.clientId), allow === "1");
		return redirect("/account");
	}

	if (url.pathname === "/account/delete") {
		if (request.method === "GET") {
			const session = await sessionFor(db, request);
			if (!session) return redirect(signInAddress("/account/delete"));
			if (session.user.demo) return reviewAccountOnly("The review account is shared by reviewers and cannot be deleted.");
			return deleteAccountPage({ user: session.user, formToken: session.formToken });
		}
		if (request.method !== "POST") return methodNotAllowed("GET, POST");
		const checked = await signedInForm(request, env);
		if (!checked) return badForm();
		if (checked.session.user.demo) return reviewAccountOnly("The review account is shared by reviewers and cannot be deleted.");
		if (checked.form.get("decision") !== "delete") return redirect("/account");
		const userId = checked.session.user.id;
		for (const grant of await grantsFor(oauth, userId)) await oauth.revokeGrant(grant.id, userId);
		await deleteUser(db, userId);
		await accountObject(env, userId).dropBrowsers();
		const page = messagePage({ title: "Your account is deleted", text: "Your Onhand account, its connected apps and its browsers are gone. Onhand keeps working in your browser without an account." });
		page.headers.append("set-cookie", clearedSessionCookie());
		return page;
	}

	// Connecting the browser the extension runs in (src/accounts.mjs says how
	// the grant keeps this to that browser).
	if (url.pathname === "/account/connect-browser") {
		if (request.method === "GET") {
			const challenge = String(url.searchParams.get("challenge") || "");
			const state = String(url.searchParams.get("state") || "");
			if (!CHALLENGE_PATTERN.test(challenge) || !BROWSER_ID_PATTERN.test(state)) return messagePage({ title: "That link is not complete", text: "Go back to Onhand and choose Sign in again.", status: 400 });
			const session = await sessionFor(db, request);
			if (!session) return redirect(signInAddress(`${url.pathname}${url.search}`));
			if (session.user.demo) return reviewAccountOnly(REVIEW_NO_BROWSER_TEXT);
			return connectBrowserPage({ user: session.user, label: browserLabel(url.searchParams.get("name")), challenge, state, formToken: session.formToken, usageOnly: url.searchParams.get("for") === "usage" });
		}
		if (request.method !== "POST") return methodNotAllowed("GET, POST");
		const checked = await signedInForm(request, env);
		if (!checked) return badForm();
		const challenge = String(checked.form.get("challenge") || "");
		const state = String(checked.form.get("state") || "");
		if (!CHALLENGE_PATTERN.test(challenge) || !BROWSER_ID_PATTERN.test(state)) return badForm();
		if (checked.session.user.demo) return reviewAccountOnly(REVIEW_NO_BROWSER_TEXT);
		if (checked.form.get("decision") !== "connect") return redirect(`/account/browser-connected#cancelled=1&state=${state}`);
		const grant = await createLinkGrant(db, checked.session.user.id, challenge);
		// The part after "#" stays in the browser: only the extension there reads it.
		return redirect(`/account/browser-connected#grant=${grant}&state=${state}`);
	}

	if (url.pathname === "/account/browser-connected" && request.method === "GET") return browserConnectedPage();

	// The three calls the extension makes itself. No cookie is involved: the
	// first is answered for a grant and its secret, the others for a browser's
	// own key.
	if (url.pathname === "/account/browsers" || url.pathname === "/account/browser/status" || url.pathname === "/account/browser/signout") {
		if (request.method !== "POST") return methodNotAllowed("POST");
		if (!EXTENSION_ORIGIN_PATTERN.test(request.headers.get("origin") || "")) return json({ error: "Forbidden" }, 403);
		if (!(await withinLimit(env.SIGNIN_CALLER_LIMIT, caller(request)))) return tooManyRequests();
		const body = await readJsonBody(request);
		if (!body) return json({ error: "Bad request" }, 400);

		if (url.pathname === "/account/browsers") {
			const userId = await redeemLinkGrant(db, body.grant, body.verifier);
			if (!userId) return json({ error: "That sign-in ran out. Start again from Onhand." }, 400);
			const browser = await createBrowser(db, userId, body.name);
			for (const old of browser.removed) await accountObject(env, userId).dropBrowsers(old);
			const user = await db.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first();
			return json({ browserId: browser.id, browserKey: browser.key, email: String(user?.email || "") });
		}

		const browser = await browserByKey(db, body.browserId, body.browserKey);
		if (!browser) return json({ connected: false }, 401);
		if (url.pathname === "/account/browser/status") {
			const user = await db.prepare("SELECT email FROM users WHERE id = ?").bind(browser.userId).first();
			return json({ connected: true, email: String(user?.email || "") });
		}
		await deleteBrowser(db, browser.userId, browser.id);
		await accountObject(env, browser.userId).dropBrowsers(browser.id);
		return json({ connected: false });
	}

	return json({ error: "Not found" }, 404);
}

// --- A signed-in browser's connection -----------------------------------------

async function accountSocket(request, env, browserId, started) {
	const country = request.cf?.country;
	const done = (response, outcome) => {
		count(env, { kind: "socket", outcome, country, ms: Date.now() - started, via: "account" });
		return response;
	};
	if (!(await withinLimit(env.SOCKET_CALLER_LIMIT, caller(request)))) return done(tooManyRequests(), "rate_limited_caller");
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return done(json({ error: "Expected a WebSocket" }, 426), "bad_request");
	if (!EXTENSION_ORIGIN_PATTERN.test(request.headers.get("origin") || "")) return done(json({ error: "Forbidden" }, 403), "forbidden_origin");
	const browser = await browserById(env.ACCOUNTS_DB, browserId);
	if (!browser) return done(json({ error: "Not found" }, 404), "bad_request");
	await touchBrowser(env.ACCOUNTS_DB, browser.id);
	// The object checks the key the browser sends against this hash.
	const forwarded = new Request(request, { headers: new Headers(request.headers) });
	forwarded.headers.set(COUNTRY_HEADER, countedCountry(country));
	forwarded.headers.set(MODE_HEADER, "account");
	forwarded.headers.set(BROWSER_HEADER, browser.id);
	forwarded.headers.set(KEY_HASH_HEADER, browser.keyHash);
	return accountObject(env, browser.userId).fetch(forwarded);
}

// --- Routing --------------------------------------------------------------------

const defaultHandler = {
	async fetch(request, env) {
		const url = new URL(request.url);
		const socket = /^\/socket\/a\/([a-f0-9]{32})$/.exec(url.pathname);
		if (socket) return accountSocket(request, env, socket[1], Date.now());
		if (url.pathname === "/") return redirect("/account");
		return (await signInRoutes(request, env, url)) || (await authorizeRoutes(request, env, url)) || (await accountRoutes(request, env, url)) || json({ error: "Not found" }, 404);
	},
};

// One provider for each address the relay is known by (one, outside tests).
const providers = new Map();
function providerFor(env) {
	const origin = connectorOrigin(env);
	let provider = providers.get(origin);
	if (!provider) {
		provider = new OAuthProvider({
			apiRoute: MCP_PATH,
			apiHandler: mcpHandler,
			defaultHandler,
			authorizeEndpoint: AUTHORIZE_PATH,
			tokenEndpoint: TOKEN_PATH,
			clientRegistrationEndpoint: REGISTER_PATH,
			scopesSupported: [...SCOPES],
			// Both are asked for at the start, so highlighting needs no second sign-in.
			requiredScopes: [...SCOPES],
			resourceMetadata: { resource: `${origin}${MCP_PATH}`, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: "Onhand" },
			// Apps that publish a description of themselves at their client id
			// (ChatGPT, Claude) need no registration. It is on only where the
			// runtime keeps those fetches to public addresses.
			clientIdMetadataDocumentEnabled: globalThis.Cloudflare?.compatibilityFlags?.global_fetch_strictly_public === true,
			accessTokenTTL: 3600,
			// An app stays connected while it is used, and for 90 days after.
			refreshTokenTTL: 90 * DAY_SECONDS,
			refreshTokenIdleTTL: 90 * DAY_SECONDS,
		});
		providers.set(origin, provider);
	}
	return provider;
}

// Everything that is not a pasted link's address or a highlight link.
export async function accountsFetch(request, env, ctx) {
	const started = Date.now();
	const url = new URL(request.url);
	const underMcp = url.pathname === MCP_PATH || url.pathname.startsWith(`${MCP_PATH}/`);
	const counted = (response, outcome) => {
		count(env, { kind: "mcp", outcome, country: request.cf?.country, ms: Date.now() - started, via: "account" });
		return response;
	};
	if (underMcp && !(await withinLimit(env.MCP_CALLER_LIMIT, caller(request)))) return counted(tooManyRequests(), "rate_limited_caller");
	if (url.pathname === REGISTER_PATH && !(await withinLimit(env.REGISTER_CALLER_LIMIT, caller(request)))) return tooManyRequests();
	if (url.pathname === TOKEN_PATH && !(await withinLimit(env.TOKEN_CALLER_LIMIT, caller(request)))) return tooManyRequests();
	const response = await providerFor(env).fetch(request, env, ctx);
	// A call without a token, or with one that is not good: answered by the
	// library, counted here.
	if (underMcp && response.status === 401) count(env, { kind: "mcp", outcome: "unauthorized", country: request.cf?.country, ms: Date.now() - started, via: "account" });
	// The relay's own pages take Onhand's light or dark theme when it is known.
	return underMcp ? response : withTheme(request, response);
}
