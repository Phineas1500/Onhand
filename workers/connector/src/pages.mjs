// The relay's own pages: signing in, allowing a chat app, connecting a
// browser, and the account page. Plain HTML with no script; every value that
// came from a person or an app is escaped.
import { readCookie } from "./accounts.mjs";

export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

// What each permission lets an app do, in the reader's terms.
export const SCOPE_TEXT = Object.freeze({
	"pages:read": "List and read open tabs only in browsers you connect",
	"pages:highlight": "Create highlight links for public sources and mark up connected tabs with notes",
});

// Light and dark follow the system unless the page was given Onhand's own
// theme (data-theme on <html>, see withTheme).
const DARK = "--bg:#191724;--elev:#1f1d2e;--fg:#e0def4;--muted:#908caa;--line:#44415a;--pine:#9ccfd8;--foam:#c4e3e8;--love:#eb6f92;--on-pine:#191724";
const STYLE = `
:root{color-scheme:light dark;--bg:#eee6dd;--elev:#e6dbd1;--fg:#575279;--muted:#797593;--line:#cac1b9;--pine:#286983;--foam:#56949f;--love:#b4637a;--on-pine:#eee6dd}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${DARK}}}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark;${DARK}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--fg);font:18px/1.55 'New York','Charter','Iowan Old Style',Georgia,serif;-webkit-font-smoothing:antialiased}
main{max-width:31rem;margin:0 auto;padding:clamp(2rem,9vh,5rem) 1.25rem 3rem}
.brand{font:700 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);margin:0 0 2rem}
@media(max-width:540px){main{padding-top:1.5rem}.brand{margin-bottom:1.25rem}}
h1{font-size:1.75rem;line-height:1.15;letter-spacing:-.01em;margin:0 0 .75rem;text-wrap:balance}
h2{font-size:1.05rem;margin:2rem 0 .5rem}
p{margin:0 0 1rem}
.muted{color:var(--muted);font-size:.9rem}
a{color:var(--pine)}
form{margin:0}
label{display:block;font-size:.9rem;color:var(--muted);margin:1.25rem 0 .35rem}
input[type=email],input[type=text],input[type=password]{width:100%;padding:.7rem .8rem;font:inherit;color:var(--fg);background:var(--elev);border:1px solid var(--line);border-radius:3px}
input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--pine);outline-offset:2px}
input.code{font:600 1.5rem/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.3em;text-align:center}
.actions{display:flex;flex-wrap:wrap;gap:.6rem;margin-top:1.5rem}
button{font:600 1rem/1 inherit;font-family:inherit;padding:.8rem 1.2rem;border-radius:3px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer}
button.primary{background:var(--pine);border-color:var(--pine);color:var(--on-pine)}
button.primary:hover{background:var(--foam);border-color:var(--foam)}
button.quiet{padding:.35rem .7rem;font-size:.85rem;font-weight:500}
button.link{border:0;padding:0;font:inherit;color:var(--pine);text-decoration:underline;background:none}
.notice{border-left:3px solid var(--love);padding:.1rem 0 .1rem .9rem;margin:0 0 1.25rem}
.card{border:1px solid var(--line);border-radius:4px;padding:1rem 1.1rem;margin:1.25rem 0;background:var(--elev)}
.card p:last-child{margin-bottom:0}
ul.plain{list-style:none;margin:0;padding:0}
ul.plain li{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.6rem 1rem;padding:.6rem 0;border-top:1px solid var(--line)}
ul.plain li>span:first-child{flex:1 1 16rem;min-width:0}
ul.plain li:first-child{border-top:0}
.row-actions{display:flex;flex:0 0 auto;gap:.5rem}
.check{display:flex;gap:.6rem;align-items:flex-start;margin:.6rem 0;font-size:1rem;color:var(--fg)}
.check input{margin-top:.4rem}
form:has(input[name=scope]:not(:checked)) + .example{display:none}
.or{display:flex;align-items:center;gap:.8rem;color:var(--muted);font-size:.85rem;margin:1.5rem 0 0}
.or::before,.or::after{content:"";flex:1;border-top:1px solid var(--line)}
footer{margin-top:3rem;font-size:.8rem;color:var(--muted)}
`;

const PAGE_HEADERS = {
	"content-type": "text/html; charset=utf-8",
	"cache-control": "no-store",
	// No script runs on these pages, and nothing may frame them. Forms are not
	// limited to this site: allowing an app ends in a redirect to that app.
	"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
	// These addresses go to no other site. Not "no-referrer": under it a
	// browser sends "Origin: null" with a form, and every form here is
	// accepted only when it names this site as where it came from.
	"referrer-policy": "same-origin",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"x-robots-tag": "noindex",
};

// `headers` may bring cookies (and the consent helper's own headers) to send
// with the page.
export function htmlPage({ title, body, status = 200, headers }) {
	const out = new Headers(headers || {});
	for (const [name, value] of Object.entries(PAGE_HEADERS)) out.set(name, value);
	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="brand">Onhand</p>
${body}
<footer><a href="https://useonhand.com/terms.html">Terms</a> · <a href="https://useonhand.com/privacy.html#connector">Privacy</a> · <a href="https://useonhand.com/use-onhand-with-chatgpt-and-claude.html">How this works</a></footer>
</main>
</body>
</html>
`;
	return new Response(html, { status, headers: out });
}

// --- Theme -------------------------------------------------------------------
//
// These pages follow the system's light or dark setting unless Onhand's own
// theme is known. The extension names it when it opens a page here
// (?theme=light, dark or system). A cookie that holds only that word keeps it
// for the pages that follow, including the ones a chat app sends the person
// to in the same browser. "system" forgets it.
export const THEME_COOKIE = "__Host-onhand-theme";
const THEME_COOKIE_SECONDS = 365 * 24 * 60 * 60;
const fixedTheme = (value) => (value === "light" || value === "dark" ? value : "");

// Gives a page the theme, and keeps or forgets it when the request named one.
// Anything that is not one of this file's pages or a redirect to one is
// returned as it came.
export async function withTheme(request, response) {
	if (response.status === 101 || response.webSocket) return response;
	const html = /^text\/html\b/i.test(response.headers.get("content-type") || "");
	const redirect = response.status >= 300 && response.status < 400;
	if (!html && !redirect) return response;
	const named = request.method === "GET" ? String(new URL(request.url).searchParams.get("theme") || "") : "";
	const asked = named === "system" || fixedTheme(named) ? named : "";
	const theme = asked ? fixedTheme(asked) : fixedTheme(readCookie(request, THEME_COOKIE));
	if (!asked && !(html && theme)) return response;
	const headers = new Headers(response.headers);
	if (asked) headers.append("set-cookie", `${THEME_COOKIE}=${theme}; Path=/; Max-Age=${theme ? THEME_COOKIE_SECONDS : 0}; HttpOnly; Secure; SameSite=Lax`);
	const body = html && theme ? (await response.text()).replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`) : response.body;
	return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

const hidden = (name, value) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
const notice = (text) => (text ? `<p class="notice" role="alert">${escapeHtml(text)}</p>` : "");
// Open the store separately so the reader can still finish consent.
const EXTENSION_TIP = `<p><strong>Recommended for your own tabs and PDFs</strong><br>Install the free Onhand extension for <a href="https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb" target="_blank" rel="noopener noreferrer">Chrome</a> or <a href="https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj" target="_blank" rel="noopener noreferrer">Edge</a>. Choose <strong>Sign in</strong> from its menu and use this same account.</p>`;
const FIRST_QUESTION = `<p><strong>Try it without the extension</strong><br>“Why does bread rise? Search the web and use Onhand to highlight the evidence in your sources.”</p>`;

// Said wherever someone signs in, since the first sign-in makes the account.
const AGREEMENT = `<p class="muted" style="margin-top:1.5rem">By signing in you agree to Onhand's <a href="https://useonhand.com/terms.html">Terms of Use</a> and <a href="https://useonhand.com/privacy.html">Privacy Policy</a>.</p>`;

export function messagePage({ title, text, status = 200, link }) {
	return htmlPage({
		title,
		status,
		body: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${link ? `<p><a href="${escapeHtml(link.href)}">${escapeHtml(link.text)}</a></p>` : ""}`,
	});
}

// Step one of signing in. `next` is where to go afterwards. Either way of
// signing in may be off: `googleUrl` is empty without Google, `emailOn` false
// without email.
// `reviewOn`: the review account's own sign-in is offered in small print.
export function signInPage({ next = "", email = "", error = "", googleUrl = "", emailOn = true, reviewOn = false, status = 200 }) {
	const google = googleUrl
		? `<form method="get" action="${escapeHtml(googleUrl)}">${hidden("next", next)}<div class="actions"><button class="${emailOn ? "" : "primary"}" type="submit">Continue with Google</button></div></form>`
		: "";
	const emailForm = emailOn
		? `<form method="post" action="/signin">
${hidden("next", next)}
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" inputmode="email" required autofocus value="${escapeHtml(email)}">
<div class="actions"><button class="primary" type="submit">Send code</button></div>
</form>`
		: "";
	const fromApp = next.split("?")[0] === "/authorize";
	const lede = emailOn
		? "Enter your email and we will send you a six-digit code. There is no password, and the first sign-in makes your account."
		: "There is no password, and the first sign-in makes your account.";
	return htmlPage({
		title: "Sign in to Onhand",
		status,
		body: `<h1>Sign in to Onhand</h1>
${fromApp ? `<p>Choose which apps can highlight web sources. Add the Onhand extension to use your own tabs and PDFs too.</p>` : ""}
<p${fromApp ? ' class="muted"' : ""}>${lede}</p>
${notice(error)}
${google}
${google && emailForm ? `<p class="or">or</p>` : ""}
${emailForm}
${AGREEMENT}
${reviewOn ? `<p class="muted">Reviewing Onhand for a store or directory? <a href="/signin/review${next ? `?next=${encodeURIComponent(next)}` : ""}">Use the review sign-in</a>.</p>` : ""}`,
	});
}

// The review account's sign-in: the one place a password is asked for.
export function reviewSignInPage({ next = "", error = "", status = 200 }) {
	return htmlPage({
		title: "Review sign-in",
		status,
		body: `<h1>Review sign-in</h1>
<p>For the people who review Onhand for a store or an app directory, with the email and password from the review notes. This account has no browser: it answers from two sample pages.</p>
${notice(error)}
<form method="post" action="/signin/review">
${hidden("next", next)}
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" required autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="actions"><button class="primary" type="submit">Sign in</button></div>
</form>
${AGREEMENT}
<p class="muted">Not a reviewer? <a href="/signin${next ? `?next=${encodeURIComponent(next)}` : ""}">Sign in with your own email</a>.</p>`,
	});
}

// Step two: the code.
export function codePage({ next = "", email, error = "", status = 200 }) {
	return htmlPage({
		title: "Enter your code",
		status,
		body: `<h1>Enter your code</h1>
<p>We sent a six-digit code to <strong>${escapeHtml(email)}</strong>. It works for ten minutes.</p>
${notice(error)}
<form method="post" action="/signin/code">
${hidden("next", next)}${hidden("email", email)}
<label for="code">Code</label>
<input class="code" id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7" required autofocus>
<div class="actions"><button class="primary" type="submit">Sign in</button></div>
</form>
<form method="post" action="/signin" style="margin-top:1.5rem">
${hidden("next", next)}${hidden("email", email)}
<p class="muted">Nothing arrived? Check your spam folder, or <button class="link" type="submit">send a new code</button>. <a href="/signin?next=${encodeURIComponent(next)}">Use another email</a>.</p>
</form>`,
	});
}

// A chat app asking to be connected. `details` is the OAuth library's
// description of the request; every string in it may come from the app.
export function consentPage({ details, scopes, handle, user, formToken, hasBrowser, headers }) {
	const name = escapeHtml(details.clientName);
	const showSetup = !user.demo && !hasBrowser;
	const canHighlight = scopes.includes("pages:highlight");
	const scopeText = user.demo ? { "pages:read": "Read the two sample pages", "pages:highlight": "Highlight passages and add notes on the sample pages" } : SCOPE_TEXT;
	const origin = details.clientDomain ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.` : "This app gave its own name, which Onhand cannot check.";
	// Reading is what connecting means, so it is stated; highlighting is a
	// choice, and is left out when the app asked for reading alone.
	const permissions = scopes
		.filter((scope) => SCOPE_TEXT[scope])
		.map((scope) =>
			scope === "pages:read"
				? `<p class="check"><span aria-hidden="true">✓</span> <span>${escapeHtml(scopeText[scope])}</span></p>`
				: `<label class="check"><input type="checkbox" name="scope" value="${escapeHtml(scope)}" checked> <span>${escapeHtml(scopeText[scope])}</span></label>`,
		)
		.join("");
	return htmlPage({
		title: `Connect ${details.clientName} to Onhand`,
		headers,
		body: `<h1>Connect ${name} to Onhand?</h1>
<p class="muted">${origin} Access goes to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? `<p class="notice"><strong>This gives access to an app on this computer.</strong> Continue only if you have just started connecting Onhand from that app.</p>` : ""}
<form method="post" action="/authorize">
${hidden("handle", handle)}${hidden("form", formToken)}
<div class="card">
${permissions}
${!user.demo && canHighlight ? `<p class="muted">Without a connected browser, links include the quoted words. Anyone with the link can see them.</p>` : ""}
</div>
${user.demo ? `<p class="notice">This is the review account. It has no browser. The app will be answered from two sample pages.</p>` : ""}
${showSetup ? EXTENSION_TIP : ""}
<div class="actions">
<button class="primary" name="decision" value="approve" type="submit">Allow</button>
<button name="decision" value="deny" type="submit">Cancel</button>
</div>
</form>
${showSetup && canHighlight ? `<div class="card example">${FIRST_QUESTION}</div>` : ""}
<p class="muted" style="margin-top:1.5rem">Signed in as ${escapeHtml(user.email)}. You can change this or disconnect ${name} at any time on your <a href="/account">account page</a>.</p>`,
	});
}

// Opened by the extension: connect the browser it runs in to this account.
// usageOnly: the sign-in was started for Onhand Free's higher daily limit, in
// a browser where chat apps are turned off (or, in Firefox, cannot be turned
// on). The extension leaves them off, so the page promises only the limit.
export function connectBrowserPage({ user, label, challenge, state, formToken, usageOnly = false, error = "" }) {
	const card = usageOnly
		? `<p>Onhand Free in this browser (<strong>${escapeHtml(label)}</strong>) gets the higher daily limit that comes with an account.</p>
<p class="muted">This does not let any chat app read your pages. You can sign this browser out in Onhand's menu.</p>`
		: `<p>Chat apps you connect to this account will be able to read the pages open in this browser (<strong>${escapeHtml(label)}</strong>) and highlight on them, through Onhand.</p>
<p>Onhand Free in this browser also gets the higher daily limit that comes with an account.</p>
<p class="muted">Each page an app reads is listed in Onhand's settings, and you can sign this browser out there.</p>`;
	return htmlPage({
		title: "Connect this browser",
		body: `<h1>Connect this browser to your Onhand account?</h1>
<p>Signed in as <strong>${escapeHtml(user.email)}</strong>.</p>
${notice(error)}
<div class="card">
${card}
</div>
<form method="post" action="/account/connect-browser">
${hidden("form", formToken)}${hidden("challenge", challenge)}${hidden("state", state)}${hidden("name", label)}
<div class="actions">
<button class="primary" name="decision" value="connect" type="submit">Connect this browser</button>
<button name="decision" value="cancel" type="submit">Cancel</button>
</div>
</form>
<form method="post" action="/signout" style="margin-top:1.5rem">
${hidden("form", formToken)}${hidden("next", "")}
<p class="muted">Not you? <button class="link" type="submit">Sign out</button>.</p>
</form>`,
	});
}

// Where the connect page ends. The extension reads the grant from this page's
// address and closes the tab; a person who sees it for long has no extension
// listening.
export function browserConnectedPage() {
	return htmlPage({
		title: "Browser connected",
		body: `<h1>This browser is connected</h1>
<p>Onhand is finishing up and will close this tab.</p>
<p class="muted">If the tab stays open, go back to Onhand and choose <strong>Sign in</strong> again.</p>`,
	});
}

const dateText = (ms) => new Date(Number(ms)).toISOString().slice(0, 10);

// The review account is one account that every reviewer signs in to. Its
// page says what it is and offers nothing one reviewer could take from
// another: no browser to connect, no app to disconnect, no highlights to
// stop, no account to delete. Highlights that are off can still be allowed,
// which is where a read-only app sends the person (connector/mcp-core.mjs).
export function accountPage({ user, browsers, apps, formToken, notice: note = "" }) {
	const review = Boolean(user.demo);
	const browserRows = review
		? `<p class="muted">None, and none can be connected. This is the review account: a chat app connected to it is answered from two sample pages. To use Onhand with your own pages, sign out and sign in with your own email.</p>`
		: browsers.length
			? `<ul class="plain">${browsers
					.map(
						(browser) =>
							`<li><span>${escapeHtml(browser.label)}<br><span class="muted">Connected ${dateText(browser.createdAt)} · last seen ${dateText(browser.lastSeenAt)}</span></span><form method="post" action="/account/browsers/remove">${hidden("form", formToken)}${hidden("id", browser.id)}<button class="quiet" type="submit">Remove</button></form></li>`,
					)
					.join("")}</ul>`
			: `<div class="card">${apps.some((app) => app.highlight) ? FIRST_QUESTION : ""}${EXTENSION_TIP}</div>`;
	const appState = (app) =>
		review
			? app.highlight
				? "Reads the sample pages, highlights and adds notes on them"
				: "Reads the sample pages. Highlights and notes are off"
			: app.highlight
				? "Creates source links and can read and highlight connected tabs"
				: "Can read connected tabs. Highlights and notes are off";
	const highlightForm = (app) =>
		`<form method="post" action="/account/apps/highlight">${hidden("form", formToken)}${hidden("id", app.id)}${hidden("allow", app.highlight ? "0" : "1")}<button class="quiet" type="submit">${app.highlight ? "Stop highlights" : "Allow highlights"}</button></form>`;
	const appActions = (app) => {
		if (review) return app.highlight ? "" : `<span class="row-actions">${highlightForm(app)}</span>`;
		return `<span class="row-actions">${highlightForm(app)}<form method="post" action="/account/apps/remove">${hidden("form", formToken)}${hidden("id", app.id)}<button class="quiet" type="submit">Disconnect</button></form></span>`;
	};
	const appRows = apps.length
		? `<ul class="plain">${apps
				.map(
					(app) =>
						`<li><span>${escapeHtml(app.name)}<br><span class="muted">${escapeHtml(app.host)} · connected ${dateText(app.createdAt)}<br>${appState(app)}</span></span>${appActions(app)}</li>`,
				)
				.join("")}</ul>`
		: `<p class="muted">None yet. Add Onhand in a chat app and sign in from there.</p>`;
	return htmlPage({
		title: "Your Onhand account",
		body: `<h1>Your Onhand account</h1>
<p>Signed in as <strong>${escapeHtml(user.email)}</strong>.</p>
${notice(note)}
<h2>Browsers</h2>
<p class="muted">${review || browsers.length ? "The browsers chat apps can reach through this account." : "No browser is connected yet. Your open tabs are private."}</p>
${browserRows}
<h2>Connected apps</h2>
<p class="muted">${review ? "The chat apps reviewers have connected to this account. The account is shared, so an app cannot be disconnected here, and its highlights can be allowed but not stopped." : "Stopping highlights also stops new source links. If an app does not notice a change, start a new chat in it."}</p>
${appRows}
<h2>Account</h2>
<div class="actions">
<form method="post" action="/signout">${hidden("form", formToken)}<button type="submit">Sign out</button></form>
${review ? "" : `<form method="get" action="/account/delete"><button type="submit">Delete account…</button></form>`}
</div>`,
	});
}

export function deleteAccountPage({ user, formToken }) {
	return htmlPage({
		title: "Delete your Onhand account",
		body: `<h1>Delete your Onhand account?</h1>
<p>This removes <strong>${escapeHtml(user.email)}</strong>, disconnects every chat app and signs out every browser. It cannot be undone. Onhand itself keeps working in your browser without an account.</p>
<form method="post" action="/account/delete">
${hidden("form", formToken)}
<div class="actions">
<button class="primary" name="decision" value="delete" type="submit">Delete account</button>
<button name="decision" value="cancel" type="submit">Cancel</button>
</div>
</form>`,
	});
}
