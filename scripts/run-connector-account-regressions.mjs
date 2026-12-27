// Regressions for the relay's account way in (workers/connector/src/
// account-routes.mjs): sign-in, allowing a chat app (OAuth), connecting a
// browser, and a tool call reaching it. The Worker runs here in workerd
// through Miniflare, with its real Durable Object, a local D1 database and a
// local KV namespace. Nothing leaves this computer: Google and an app's own
// site are answered by stand-ins below, and sign-in emails are caught.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { HOST_PROOF_PREFIX, INSTRUCTIONS, TOOLS, hmacHex, usageDay, usageProof } from "../connector/mcp-core.mjs";

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions, kCurrentWorker } = await import(pathToFileURL(wranglerRequire.resolve("miniflare")).href);

const ORIGIN = "https://connect.useonhand.com";
const RESOURCE = `${ORIGIN}/mcp`;
const EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
const CIMD_CLIENT_ID = "https://chat.example/oauth/client.json";
const CIMD_CALLBACK = "https://chat.example/connector/callback";

// --- The Worker, wrapped so tests can read what it sent and counted ----------

const entry = fileURLToPath(new URL("../workers/connector/src/index.mjs", import.meta.url));
const { outputFiles } = await build({
	stdin: {
		contents: `import worker, { ConnectorRelay as Relay, UsageAccounts } from ${JSON.stringify(entry)};
			// What Onhand Free is bound to. USAGE below is such a binding, so
			// the tests ask as Onhand Free does.
			export { UsageAccounts };
			const emails = [];
			const points = [];
			let overrides = {};
			const EVENTS = { writeDataPoint(point) { points.push(point); } };
			// The relay object counts what becomes of each connection itself.
			export class ConnectorRelay extends Relay { constructor(ctx, env) { super(ctx, { ...env, EVENTS }); } }
			export default { async fetch(request, env, ctx) {
				const url = new URL(request.url);
				if (url.pathname === "/fixture/emails") return Response.json(emails.splice(0));
				if (url.pathname === "/fixture/points") return Response.json(points);
				if (url.pathname === "/fixture/env") { overrides = await request.json(); return Response.json({}); }
				if (url.pathname === "/fixture/usage-account") { const asked = await request.json(); return Response.json(await env.USAGE.account(asked.browserId, asked.proof)); }
				return worker.fetch(request, {
					...env,
					SIGNIN_EMAIL: { async send(message) { if (overrides.EMAIL_FAILS) throw new Error("E_DELIVERY_FAILED"); emails.push(message); return { messageId: "fixture" }; } },
					EVENTS,
					...overrides,
				}, ctx);
			} };`,
		resolveDir: process.cwd(),
		sourcefile: "connector-account-fixture.mjs",
	},
	bundle: true,
	format: "esm",
	platform: "browser",
	external: ["cloudflare:workers"],
	write: false,
});

// What Google's token endpoint answers for each code, and what the app with a
// published description of itself serves. Set by the tests.
const googleCodes = new Map();
let cimdDocument = null;
const outsideRequests = [];
const b64url = (text) => Buffer.from(text).toString("base64url");

// Written in Miniflare's older option names, as the Free Worker's runtime
// test is, and converted where the installed version wants the newer ones.
const miniflareOptions = {
	modules: true,
	script: outputFiles[0].text,
	compatibilityDate: "2026-05-01",
	compatibilityFlags: ["global_fetch_strictly_public"],
	cf: { country: "US" },
	kvNamespaces: ["OAUTH_KV"],
	d1Databases: ["ACCOUNTS_DB"],
	durableObjects: { CONNECTOR_RELAY: { className: "ConnectorRelay", useSQLite: true } },
	serviceBindings: { USAGE: { name: kCurrentWorker, entrypoint: "UsageAccounts" } },
	bindings: { CONNECTOR_ORIGIN: ORIGIN, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET: "test-google-secret", SIGNIN_FROM: "signin@useonhand.com", EMAIL_CODES_PER_DAY: "500" },
	outboundService: async (request) => {
		const url = new URL(request.url);
		outsideRequests.push(`${request.method} ${url.origin}${url.pathname}`);
		if (url.href === "https://oauth2.googleapis.com/token") {
			const form = new URLSearchParams(await request.text());
			assert.equal(form.get("client_id"), GOOGLE_CLIENT_ID);
			assert.equal(form.get("client_secret"), "test-google-secret");
			assert.equal(form.get("redirect_uri"), `${ORIGIN}/signin/google/callback`);
			assert.equal(form.get("grant_type"), "authorization_code");
			const payload = googleCodes.get(form.get("code"));
			if (!payload) return Response.json({ error: "invalid_grant" }, { status: 400 });
			return Response.json({ access_token: "unused", id_token: `${b64url('{"alg":"RS256"}')}.${b64url(JSON.stringify(payload))}.signature`, token_type: "Bearer", expires_in: 3600 });
		}
		if (url.href === CIMD_CLIENT_ID && cimdDocument) return new Response(JSON.stringify(cimdDocument), { headers: { "content-type": "application/json", "cache-control": "max-age=60" } });
		return new Response("not found", { status: 404 });
	},
};
const mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(miniflareOptions) : miniflareOptions);

// The tables, one statement at a time.
{
	const db = await mf.getD1Database("ACCOUNTS_DB");
	for (const file of ["0001_accounts.sql", "0002_app_permissions.sql"]) {
		const sql = readFileSync(new URL(`../workers/connector/migrations/${file}`, import.meta.url), "utf8")
			.split("\n")
			.filter((line) => !line.trim().startsWith("--"))
			.join("\n");
		for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) await db.prepare(statement).run();
	}
}

// --- A person's browser, as far as cookies go --------------------------------

class Jar {
	cookies = new Map();
	take(response) {
		for (const line of response.headers.getSetCookie()) {
			const pair = line.split(";")[0];
			const index = pair.indexOf("=");
			const name = pair.slice(0, index).trim();
			const value = pair.slice(index + 1).trim();
			if (!value || /max-age=0\b/i.test(line)) this.cookies.delete(name);
			else this.cookies.set(name, value);
			this.lines = [...(this.lines || []), line];
		}
	}
	header() {
		return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
	}
}

async function call(path, { method = "GET", jar, headers = {}, form, body, origin = ORIGIN } = {}) {
	const init = { method, redirect: "manual", headers: { ...headers } };
	if (jar?.header()) init.headers.cookie = jar.header();
	if (form) {
		init.method = "POST";
		init.body = new URLSearchParams(form).toString();
		init.headers["content-type"] = "application/x-www-form-urlencoded";
		if (origin) init.headers.origin = origin;
	}
	if (body !== undefined) {
		init.method = "POST";
		init.body = typeof body === "string" ? body : JSON.stringify(body);
		init.headers["content-type"] ??= "application/json";
	}
	const response = await mf.dispatchFetch(`${ORIGIN}${path}`, init);
	jar?.take(response);
	return response;
}

const unescape = (text) => String(text).replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
const field = (html, name) => unescape(new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "");
const takeEmails = async () => (await call("/fixture/emails")).json();
const points = async () => (await call("/fixture/points")).json();
const setEnv = (overrides) => call("/fixture/env", { body: overrides });
const randomHex = (bytes = 16) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const s256 = async (verifier) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");

// Signs in by email code and returns that person's cookie jar.
async function signIn(email, { next = "" } = {}) {
	const jar = new Jar();
	const sent = await call("/signin", { jar, form: { email, next } });
	assert.equal(sent.status, 200, `a code was sent to ${email}`);
	const [message] = await takeEmails();
	assert.equal(message.to, email);
	const code = /\b(\d{6})\b/.exec(message.text)[1];
	const done = await call("/signin/code", { jar, form: { email, code, next } });
	assert.equal(done.status, 303);
	return { jar, location: done.headers.get("location"), code };
}

async function registerClient({ name = "Claude", redirectUri = CLAUDE_CALLBACK } = {}) {
	const response = await call("/oauth/register", {
		body: { client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
	});
	assert.equal(response.status, 201, "the app registered itself");
	return { id: (await response.json()).client_id, redirectUri };
}

function authorizePath(client, { scope = "pages:read pages:highlight", state = "state-123", challenge, resource = RESOURCE } = {}) {
	const query = new URLSearchParams({ response_type: "code", client_id: client.id, redirect_uri: client.redirectUri, state, code_challenge: challenge, code_challenge_method: "S256" });
	if (scope) query.set("scope", scope);
	if (resource) query.set("resource", resource);
	return `/authorize?${query}`;
}

// Goes through the consent page as a signed-in person and returns the tokens
// the app gets.
async function connectApp(jar, client, { scope, highlight = true } = {}) {
	const verifier = randomToken();
	const page = await call(authorizePath(client, { scope, challenge: await s256(verifier) }), { jar });
	assert.equal(page.status, 200, "the consent page is shown");
	const html = await page.text();
	const form = [["handle", field(html, "handle")], ["form", field(html, "form")], ["decision", "approve"]];
	if (highlight && html.includes('value="pages:highlight"')) form.push(["scope", "pages:highlight"]);
	const approved = await call("/authorize", { jar, form });
	assert.equal(approved.status, 302, "allowing sends the person back to the app");
	const back = new URL(approved.headers.get("location"));
	assert.equal(`${back.origin}${back.pathname}`, client.redirectUri);
	const tokens = await call("/oauth/token", {
		form: { grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: client.redirectUri, client_id: client.id, code_verifier: verifier, resource: RESOURCE },
		origin: "",
	});
	assert.equal(tokens.status, 200, "the app traded its code for tokens");
	return { ...(await tokens.json()), html, back };
}

const rpc = (method, params = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const toolCall = (name, args = {}) => rpc("tools/call", { name, arguments: args });
const mcp = (token, message, headers = {}) => call("/mcp", { body: message, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "user-agent": "Claude-User", ...headers } });
const toolText = (body) => String(body?.result?.content?.[0]?.text || "");
const described = async (token) => {
	const listed = await mcp(token, rpc("tools/list"));
	assert.equal(listed.status, 200);
	const hello = (await (await mcp(token, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } }))).json()).result;
	assert.equal(hello.serverInfo.name, "onhand");
	return { offered: (await listed.json()).result.tools, instructions: hello.instructions };
};

// The extension's side of connecting a browser: returns its id and key.
async function connectBrowser(jar, name = "Chrome on macOS") {
	const verifier = randomToken();
	const state = randomHex();
	const query = new URLSearchParams({ challenge: await s256(verifier), state, name });
	const page = await call(`/account/connect-browser?${query}`, { jar });
	assert.equal(page.status, 200);
	const html = await page.text();
	const confirmed = await call("/account/connect-browser", { jar, form: { form: field(html, "form"), challenge: field(html, "challenge"), state: field(html, "state"), name: field(html, "name"), decision: "connect" } });
	assert.equal(confirmed.status, 303);
	const landing = new URL(confirmed.headers.get("location"), ORIGIN);
	assert.equal(landing.pathname, "/account/browser-connected");
	const fragment = new URLSearchParams(landing.hash.slice(1));
	assert.equal(fragment.get("state"), state);
	const redeemed = await call("/account/browsers", { body: { grant: fragment.get("grant"), verifier, name }, headers: { origin: EXTENSION_ORIGIN } });
	assert.equal(redeemed.status, 200);
	return { ...(await redeemed.json()), html, grant: fragment.get("grant"), verifier };
}

// The extension's connection. `answer(call)` decides what the browser says.
async function openSocket(browserId, key, { origin = EXTENSION_ORIGIN } = {}) {
	const response = await mf.dispatchFetch(`${ORIGIN}/socket/a/${browserId}`, { headers: { Upgrade: "websocket", Origin: origin } });
	if (response.status !== 101) return { status: response.status };
	const socket = response.webSocket;
	const nonce = randomHex();
	const browser = { status: 101, socket, calls: [], closed: null, proofOk: false, answer: (message) => ({ text: `page text for ${message.tool}` }) };
	browser.closedSoon = new Promise((resolve) => {
		socket.addEventListener("close", (event) => {
			browser.closed = { code: event.code, reason: event.reason };
			resolve(browser.closed);
		});
	});
	browser.ready = new Promise((resolve) => {
		browser.closedSoon.then(() => resolve(false));
		socket.addEventListener("message", async (event) => {
			const message = JSON.parse(event.data);
			if (message.type === "challenge") socket.send(JSON.stringify({ type: "auth", key, nonce, version: "test" }));
			else if (message.type === "ready") {
				browser.proofOk = message.proof === (await hmacHex(key, `${HOST_PROOF_PREFIX}${nonce}`));
				resolve(true);
			} else if (message.type === "call") {
				browser.calls.push(message);
				const out = browser.answer(message);
				socket.send(JSON.stringify({ type: "result", id: message.id, text: out.text, isError: Boolean(out.isError) }));
			}
		});
	});
	socket.accept();
	return browser;
}

const results = [];
async function test(name, run) {
	try {
		await run();
		results.push({ name, ok: true });
		console.log(`PASS  ${name}`);
	} catch (error) {
		results.push({ name, ok: false });
		console.log(`FAIL  ${name}\n      ${String(error?.stack || error).split("\n").slice(0, 8).join("\n      ")}`);
	}
}

// Values no counter may ever hold. Filled as the tests make them.
const neverCounted = [];

try {
	// --- Discovery ---------------------------------------------------------------

	await test("a call without a token is told where to sign in, and the two discovery documents describe one endpoint with sign-in by PKCE", async () => {
		const bare = await mcp("", rpc("tools/list"));
		assert.equal(bare.status, 401);
		const challenge = bare.headers.get("www-authenticate");
		assert.match(challenge, /^Bearer /);
		assert.match(challenge, /resource_metadata="https:\/\/connect\.useonhand\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
		assert.match(challenge, /scope="pages:read pages:highlight"/);

		const resource = await (await call("/.well-known/oauth-protected-resource/mcp")).json();
		assert.equal(resource.resource, RESOURCE);
		assert.deepEqual(resource.authorization_servers, [ORIGIN]);
		assert.deepEqual(resource.scopes_supported, ["pages:read", "pages:highlight"]);

		const server = await (await call("/.well-known/oauth-authorization-server")).json();
		assert.equal(server.issuer, ORIGIN);
		assert.equal(server.authorization_endpoint, `${ORIGIN}/authorize`);
		assert.equal(server.token_endpoint, `${ORIGIN}/oauth/token`);
		assert.equal(server.registration_endpoint, `${ORIGIN}/oauth/register`);
		assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
		assert.equal(server.client_id_metadata_document_supported, true);
		assert.ok(server.token_endpoint_auth_methods_supported.includes("none"));
		assert.deepEqual(server.scopes_supported, ["pages:read", "pages:highlight"]);
		assert.ok(!server.grant_types_supported.includes("implicit"));

		// A token that was never issued is no better than none.
		assert.equal((await mcp("made-up-token", rpc("tools/list"))).status, 401);
	});

	await test("a pasted link still works beside accounts: no sign-in, same tools", async () => {
		const code = randomToken();
		neverCounted.push(code);
		const listed = await call(`/mcp/${code}`, { body: rpc("tools/list") });
		assert.equal(listed.status, 200);
		assert.deepEqual((await listed.json()).result.tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
		const read = await call(`/mcp/${code}`, { body: toolCall("read_open_page") });
		assert.match(toolText(await read.json()), /extension is not connected/);
		assert.equal((await call("/go")).status, 200);
	});

	// --- Signing in by email -------------------------------------------------------

	await test("signing in by email: a six-digit code, good once, for ten minutes and five tries; the first sign-in makes the account", async () => {
		const email = "reader@example.com";
		neverCounted.push(email);
		const page = await call("/signin");
		const html = await page.text();
		assert.match(html, /Sign in to Onhand/);
		assert.match(html, /Continue with Google/);
		// The first sign-in makes the account, so this is where the terms are said.
		assert.match(html, /By signing in you agree to Onhand's <a href="https:\/\/useonhand\.com\/terms\.html">Terms of Use<\/a> and <a href="https:\/\/useonhand\.com\/privacy\.html">Privacy Policy<\/a>\./);
		assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
		assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
		// Under "no-referrer" a browser's own form post says "Origin: null",
		// which the relay refuses: seen in a real browser, not here.
		assert.equal(page.headers.get("referrer-policy"), "same-origin");

		// A form from another site, or from nowhere, is refused.
		assert.equal((await call("/signin", { form: { email }, origin: "https://evil.example" })).status, 400);
		assert.equal((await call("/signin", { form: { email }, origin: "" })).status, 400);
		assert.equal((await call("/signin", { form: { email }, origin: "null" })).status, 400);
		assert.deepEqual(await takeEmails(), []);
		// Not an address.
		assert.equal((await call("/signin", { form: { email: "not an address" } })).status, 400);
		assert.equal((await call("/signin", { form: { email: "a@b" } })).status, 400);
		assert.deepEqual(await takeEmails(), []);

		const jar = new Jar();
		assert.equal((await call("/signin", { jar, form: { email: "  Reader@Example.com " } })).status, 200);
		const [message] = await takeEmails();
		assert.equal(message.to, email, "the address is trimmed and lower-cased");
		assert.deepEqual(message.from, { email: "signin@useonhand.com", name: "Onhand" });
		const code = /\b(\d{6})\b/.exec(message.text)[1];
		assert.ok(message.subject.includes(code) && message.html.includes(code));

		// Five wrong tries use the code up, even for the right one.
		const wrong = code === "000000" ? "111111" : "000000";
		for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await call("/signin/code", { jar, form: { email, code: wrong } })).status, 400);
		assert.equal((await call("/signin/code", { jar, form: { email, code } })).status, 400);
		assert.equal(jar.cookies.size, 0);

		// A new code works once, and sets a cookie scripts cannot read.
		assert.equal((await call("/signin", { jar, form: { email } })).status, 200);
		const fresh = /\b(\d{6})\b/.exec((await takeEmails())[0].text)[1];
		assert.equal((await call("/signin/code", { jar, form: { email, code: fresh }, origin: "https://evil.example" })).status, 400, "a code posted from another site is refused");
		const done = await call("/signin/code", { jar, form: { email, code: ` ${fresh.slice(0, 3)} ${fresh.slice(3)} ` } });
		assert.equal(done.status, 303);
		assert.equal(done.headers.get("location"), "/account");
		const cookie = jar.lines.at(-1);
		assert.match(cookie, /^__Host-onhand-session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
		neverCounted.push(jar.cookies.get("__Host-onhand-session"));
		assert.equal((await call("/signin/code", { form: { email, code: fresh } })).status, 400, "a used code is gone");

		const account = await call("/account", { jar });
		assert.equal(account.status, 200);
		assert.match(await account.text(), /Signed in as <strong>reader@example\.com<\/strong>/);
		// Someone already signed in is not asked again.
		assert.equal((await call("/signin", { jar })).headers.get("location"), "/account");
		// Without the cookie, the account page sends the person to sign in.
		assert.equal((await call("/account")).headers.get("location"), "/signin?next=%2Faccount");
	});

	await test("sign-in limits: five codes an hour for one address, a ceiling for the day, and a failed send says so", async () => {
		const email = "limits@example.com";
		for (let sent = 0; sent < 5; sent += 1) assert.equal((await call("/signin", { form: { email } })).status, 200);
		const sixth = await call("/signin", { form: { email } });
		assert.equal(sixth.status, 429);
		assert.match(await sixth.text(), /several codes in the last hour/);
		assert.equal((await takeEmails()).length, 5);

		await setEnv({ EMAIL_FAILS: true });
		const failed = await call("/signin", { form: { email: "bounce@example.com" } });
		assert.equal(failed.status, 502);
		assert.match(await failed.text(), /could not send the email/);

		// The day's count is already past a ceiling of three.
		await setEnv({ EMAIL_CODES_PER_DAY: "3" });
		const busy = await call("/signin", { form: { email: "late@example.com" } });
		assert.equal(busy.status, 503);
		assert.match(await busy.text(), /busy today/);
		assert.deepEqual(await takeEmails(), []);
		await setEnv({});

		// An address that asked for a code and never signed in is forgotten a
		// day later, the next time anyone asks for one.
		const db = await mf.getD1Database("ACCOUNTS_DB");
		await db.prepare("INSERT INTO email_codes (email, code_hash, expires_at, attempts, window_start, sent_count) VALUES (?, 'x', 0, 0, ?, 1)").bind("abandoned@example.com", Date.now() - 25 * 3_600_000).run();
		assert.equal((await call("/signin", { form: { email: "fresh@example.com" } })).status, 200);
		await takeEmails();
		const left = (await db.prepare("SELECT email FROM email_codes").all()).results.map((row) => row.email);
		assert.ok(!left.includes("abandoned@example.com") && left.includes("fresh@example.com") && left.includes(email), left.join());
	});

	await test("after signing in, a person is sent only to the relay's own pages", async () => {
		for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example", "/oauth/token", "/account/../../x", "javascript:alert(1)"]) {
			const { location } = await signIn(`next-${randomHex(4)}@example.com`, { next });
			assert.equal(location, "/account", `next=${next}`);
		}
		const { location } = await signIn("next-ok@example.com", { next: "/account/delete" });
		assert.equal(location, "/account/delete");
	});

	await test("pages take Onhand's own theme when the extension names it: kept in a cookie that holds only that word, through the sign-in and after, and forgotten on “system”", async () => {
		const themed = (html) => /<html lang="en" data-theme="(light|dark)">/.exec(html)?.[1] || "";
		const themeCookies = (jar) => (jar.lines || []).filter((line) => line.startsWith("__Host-onhand-theme="));
		const jar = new Jar();
		// Nothing said: the page follows the system, and no cookie is set.
		const plain = await (await call("/signin", { jar })).text();
		assert.match(plain, /<html lang="en">/);
		assert.match(plain, /@media \(prefers-color-scheme:dark\)\{:root:not\(\[data-theme=light\]\)\{--bg:#191724/);
		assert.match(plain, /:root\[data-theme=dark\]\{color-scheme:dark;--bg:#191724/);
		assert.deepEqual(themeCookies(jar), []);

		// The extension opens the connect page with Onhand's theme. Signed out,
		// that is a redirect to the sign-in, which keeps the theme on the way.
		const query = new URLSearchParams({ challenge: await s256(randomToken()), state: randomHex(), name: "Chrome on macOS", theme: "light" });
		const opened = await call(`/account/connect-browser?${query}`, { jar });
		assert.match(opened.headers.get("location"), /^\/signin\?next=/);
		assert.deepEqual(themeCookies(jar), ["__Host-onhand-theme=light; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax"]);
		const signInHtml = await (await call(opened.headers.get("location"), { jar })).text();
		assert.equal(themed(signInHtml), "light");
		assert.match(signInHtml, /Sign in to Onhand/);
		// A page a form answers with, where the address says nothing.
		const email = "themed@example.com";
		neverCounted.push(email);
		const codeHtml = await (await call("/signin", { jar, form: { email, next: field(signInHtml, "next") } })).text();
		assert.match(codeHtml, /Enter your code/);
		assert.equal(themed(codeHtml), "light");
		const [message] = await takeEmails();
		const done = await call("/signin/code", { jar, form: { email, code: /\b(\d{6})\b/.exec(message.text)[1], next: field(signInHtml, "next") } });
		assert.equal(done.headers.get("location"), `/account/connect-browser?${query}`);
		const connectHtml = await (await call(done.headers.get("location"), { jar })).text();
		assert.match(connectHtml, /Connect this browser to your Onhand account\?/);
		assert.equal(themed(connectHtml), "light");
		// Later pages in the same browser, such as the one a chat app sends the person to.
		assert.equal(themed(await (await call("/account", { jar })).text()), "light");

		// Onhand switched to dark, then to following the system.
		assert.equal(themed(await (await call("/account?theme=dark", { jar })).text()), "dark");
		assert.equal(jar.cookies.get("__Host-onhand-theme"), "dark");
		const system = await call("/account?theme=system", { jar });
		assert.equal(themed(await system.text()), "");
		assert.equal(jar.cookies.has("__Host-onhand-theme"), false);
		assert.match(themeCookies(jar).at(-1), /^__Host-onhand-theme=; Path=\/; Max-Age=0;/);

		// Only the three words mean anything, from the address or from a cookie.
		for (const value of ["purple", "Light", 'dark"><script>', "light dark", ""]) {
			const other = new Jar();
			const html = await (await call(`/signin?theme=${encodeURIComponent(value)}`, { jar: other })).text();
			assert.match(html, /<html lang="en">/, value);
			assert.deepEqual(themeCookies(other), [], value);
			const forged = await (await call("/signin", { headers: { cookie: `__Host-onhand-theme=${encodeURIComponent(value)}` } })).text();
			assert.match(forged, /<html lang="en">/, value);
		}
		// What is not a page is left alone: the endpoint, a discovery document, the extension's own calls.
		for (const [path, init] of [["/mcp?theme=dark", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } }], ["/.well-known/oauth-protected-resource/mcp?theme=dark", {}], ["/account/browser/status?theme=dark", { body: { browserId: randomHex(), browserKey: randomToken() }, headers: { origin: EXTENSION_ORIGIN } }]]) {
			const response = await call(path, init);
			assert.deepEqual(response.headers.getSetCookie().filter((line) => line.startsWith("__Host-onhand-theme")), [], path);
		}
		// A form's own cookies still arrive with a themed page.
		const signedOut = await call("/signout", { jar, form: { form: field(connectHtml, "form"), next: "" } });
		assert.ok(signedOut.headers.getSetCookie().some((line) => line.startsWith("__Host-onhand-session=;")));
	});

	// --- Allowing a chat app ---------------------------------------------------------

	let reader;
	let claude;
	let readerTokens;
	// An app the reader allowed to read only, and its tokens.
	let readerOnlyApp;
	let readOnlyTokens;
	const source = {
		url: "https://papers.example.org/report_(draft)?edition=2&lang=en#results:~:text=old",
		highlights: [
			{ quote: "  A well-known,  surprising (result) & more!  ", title: "Private title", note: "Private note" },
			{ quote: "Café's 50% share #2 &text=other" },
		],
		chat: "privatechat",
	};
	const checkWelcome = (html) => {
		assert.match(html, /Try it without the extension/);
		assert.match(html, /Search the web and use Onhand/);
		assert.match(html, /Recommended for your own tabs and PDFs/);
		assert.ok(html.indexOf("Try it without the extension") < html.indexOf("Recommended for your own tabs"));
		for (const store of ["chromewebstore.google.com", "microsoftedge.microsoft.com"]) {
			assert.ok(html.includes(`href="https://${store}/`));
			assert.match(html.split(`href="https://${store}/`)[1].split(">")[0], /target="_blank" rel="noopener noreferrer"/);
		}
		assert.match(html, /Sign in<\/strong> from its menu and use this same account/);
	};
	await test("allowing an app: sign in first, see who is asking and where access goes, and the app gets tokens only with the PKCE secret", async () => {
		claude = await registerClient({ name: "Claude" });
		const verifier = randomToken();
		const path = authorizePath(claude, { challenge: await s256(verifier) });

		// Not signed in: off to sign in, and back to the same request afterwards.
		const first = await call(path);
		assert.equal(first.status, 303);
		assert.equal(first.headers.get("location"), `/signin?next=${encodeURIComponent(path)}`);
		assert.match(await (await call(first.headers.get("location"))).text(), /Choose which apps can highlight web sources/);
		reader = await signIn("reader@example.com", { next: path });
		assert.equal(reader.location, path);

		const page = await call(path, { jar: reader.jar });
		assert.equal(page.status, 200);
		assert.equal(page.headers.get("x-frame-options"), "DENY");
		const html = await page.text();
		assert.match(html, /Connect Claude to Onhand\?/);
		assert.match(html, /Access goes to <strong>claude\.ai<\/strong>/);
		assert.match(html, /gave its own name, which Onhand cannot check/);
		assert.match(html, /List and read open tabs only in browsers you connect/);
		assert.match(html, /name="scope" value="pages:highlight" checked/);
		assert.match(html, /Create highlight links for public sources/);
		assert.match(html, /Anyone with the link can see them/);
		assert.ok(html.indexOf('value="approve"') < html.indexOf("Try it without the extension"));
		checkWelcome(html);
		assert.match(html, /Signed in as reader@example\.com/);

		// The form is tied to this browser and this session.
		const good = [["handle", field(html, "handle")], ["form", field(html, "form")], ["decision", "approve"], ["scope", "pages:highlight"]];
		assert.equal((await call("/authorize", { jar: reader.jar, form: good, origin: "https://evil.example" })).status, 400);
		assert.equal((await call("/authorize", { jar: reader.jar, form: good.map(([name, value]) => [name, name === "form" ? "0".repeat(64) : value]) })).status, 400);
		const stranger = await signIn("stranger@example.com");
		assert.equal((await call("/authorize", { jar: stranger.jar, form: good })).status, 400, "another person's session cannot use the form");

		const approved = await call("/authorize", { jar: reader.jar, form: good });
		assert.equal(approved.status, 302);
		const back = new URL(approved.headers.get("location"));
		assert.equal(`${back.origin}${back.pathname}`, CLAUDE_CALLBACK);
		assert.equal(back.searchParams.get("state"), "state-123");
		assert.equal(back.searchParams.get("iss"), ORIGIN);
		const code = back.searchParams.get("code");
		assert.equal((await call("/authorize", { jar: reader.jar, form: good })).status, 400, "the form works once");

		const exchange = (codeVerifier) => call("/oauth/token", { form: { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK, client_id: claude.id, code_verifier: codeVerifier, resource: RESOURCE }, origin: "" });
		assert.equal((await exchange(randomToken())).status, 400, "the wrong PKCE secret gets nothing");
		const tokens = await exchange(verifier);
		// A code is used up by a failed try as well as a good one.
		if (tokens.status !== 200) {
			readerTokens = await connectApp(reader.jar, claude);
		} else {
			readerTokens = await tokens.json();
		}
		assert.equal(readerTokens.expires_in, 3600);
		assert.ok(readerTokens.refresh_token);
		assert.deepEqual(readerTokens.scope.split(" ").sort(), ["pages:highlight", "pages:read"]);
		neverCounted.push(readerTokens.access_token, readerTokens.refresh_token);

		// The switch affects discovery only. Both configurations support URL calls.
		for (const setting of [{}, { SOURCE_LINK_WORDING: "off" }, { SOURCE_LINK_WORDING: "yes" }]) {
			await setEnv(setting);
			const usual = await described(readerTokens.access_token);
			assert.deepEqual(usual.offered, JSON.parse(JSON.stringify(TOOLS)));
			assert.equal(usual.instructions, INSTRUCTIONS);
		}
		await setEnv({ SOURCE_LINK_WORDING: "on" });
		const { offered, instructions: sourceInstructions } = await described(readerTokens.access_token);
		await setEnv({});
		assert.deepEqual(offered.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
		const highlight = offered.find((tool) => tool.name === "highlight_on_page");
		assert.match(highlight.description, /web search.*without the Onhand extension/);
		assert.doesNotMatch(highlight.description, /\b(?:you|your|cite|markdown|must|never|always)\b/i);
		assert.match(highlight.inputSchema.properties.url.description, /Works without an extension/);
		assert.match(sourceInstructions, /Skip tab tools for public sources/);

		for (const request of [toolCall("read_open_page"), toolCall("list_open_tabs"), toolCall("highlight_on_page", { tab: 2, highlights: source.highlights })]) {
			const read = await mcp(readerTokens.access_token, request);
			assert.equal(read.status, 200);
			const answer = await read.json();
			assert.equal(answer.result.isError, true);
			assert.match(toolText(answer), /No browser is connected to this Onhand account yet/);
			assert.match(toolText(answer), /extension for Chrome or Edge at https:\/\/useonhand\.com\/use-onhand-with-chatgpt-and-claude\.html#extension/);
			assert.match(toolText(answer), /public link/);
		}
		checkWelcome(await (await call("/account", { jar: reader.jar })).text());
		// Only POST, and only the endpoint itself.
		assert.equal((await call("/mcp", { headers: { authorization: `Bearer ${readerTokens.access_token}` } })).status, 405);
		assert.equal((await call("/mcp/extra/path", { body: rpc("tools/list"), headers: { authorization: `Bearer ${readerTokens.access_token}` } })).status, 404);
	});

	await test("an authorized app gets direct links for public sources without a browser, fetching nothing and leaking no notes", async () => {
		const request = toolCall("highlight_on_page", source);
		const before = outsideRequests.length;
		const result = await (await mcp(readerTokens.access_token, request, { "user-agent": "ChatGPT" })).json();
		assert.equal(result.result.isError, false);
		const links = toolText(result).split("\n").filter((line) => line.includes("Link: "));
		const base = "https://papers.example.org/report_%28draft%29?edition=2&lang=en#results:~:text=";
		// Both quotes are short and go whole, cut back to their outer letters
		// (the first loses its "!").
		assert.deepEqual(links, [
			`1. Link: ${base}A%20well%2Dknown%2C%20surprising%20%28result%29%20%26%20more`,
			`2. Link: ${base}Caf%C3%A9%27s%2050%25%20share%20%232%20%26text%3Dother`,
		]);
		assert.match(toolText(result), /has not verified/);
		assert.doesNotMatch(toolText(result), /private|install|connect\.useonhand\.com/i);
		// The last line says why these are links, as fact: no address, nothing
		// told to the model, and the note that was sent is owned up to.
		const why = toolText(result).split("\n").at(-1);
		assert.match(why, /^No Onhand browser extension is connected to this account, so these are browser links only: nothing is placed on the page, and notes and history are not saved\. With the extension connected, Onhand places the highlights and notes on the page itself, and reads and marks the person's own open tabs and PDFs\. The note sent with one of these passages is not shown anywhere\.$/);
		const noNotes = toolText(await (await mcp(readerTokens.access_token, toolCall("highlight_on_page", { url: source.url, highlights: [{ quote: "Plain words only here" }] }))).json());
		assert.doesNotMatch(noNotes, /not shown anywhere/, "a call without notes is told nothing about notes");
		assert.match(noNotes, /:~:text=Plain%20words%20only%20here\n/);
		neverCounted.push("papers.example.org", "surprising", "Private note", "Private title", source.chat);
		assert.equal(outsideRequests.length, before);

		const client = await registerClient({ name: "Sources read only" });
		const restricted = await connectApp(reader.jar, client, { scope: "pages:read" });
		assert.doesNotMatch(restricted.html, /Try it without the extension|Create highlight links/);
		const denied = await (await mcp(restricted.access_token, request)).json();
		assert.equal(denied.result.isError, true);
		assert.doesNotMatch(toolText(denied), /:~:text=/);
		assert.match(toolText(denied), /not to highlight/);
	});

	await test("a source link carries one clean sentence whole, and any other quote as opening and closing words a page sets as typed", async () => {
		const { textDirective, sourceLinks } = await import("../workers/connector/src/source-links.mjs");
		const sent = (quote) => decodeURIComponent(textDirective(quote));
		// One sentence without a character that gets retyped: the whole of it,
		// cut back to its outer letters. A sign that belongs to a word stays.
		assert.equal(sent("The first problem is heat."), "The first problem is heat");
		assert.equal(sent("On a summer afternoon the water in a shallow pool can warm by more than ten degrees before the tide returns."), "On a summer afternoon the water in a shallow pool can warm by more than ten degrees before the tide returns");
		assert.equal(sent("the results (see Fig. 3.5) were not statistically significant in the second cohort [14]."), "the results (see Fig. 3.5) were not statistically significant in the second cohort [14");
		assert.equal(sent("(see Fig. 3.5)"), "see Fig. 3.5");
		assert.equal(sent("#2 of 50%"), "#2 of 50%");
		// More than one sentence may run over a paragraph break, where no
		// whole-quote link can match: six opening words, four closing words,
		// and the browser highlights from one to the other.
		assert.equal(sent("Snails seal their shells with a plate. The third problem is air, which dries the pool."), "Snails seal their shells with a,which dries the pool");
		assert.equal(sent("One two three four five six. Seven eight nine ten."), "One two three four five six,Seven eight nine ten");
		// Neither end is found across a paragraph break, so neither holds the
		// end of a sentence: after a short first sentence the opening words are
		// the next sentence's, and the same at the other end.
		assert.equal(sent("It is preventable and curable. The infection is caused by a parasite and does not spread from person to person."), "The infection is caused by a,from person to person");
		assert.equal(sent("The infection is caused by a parasite and does not spread from person to person. It is curable."), "The infection is caused by a,from person to person");
		assert.equal(sent("As shown by Dr. Smith and others, the effect holds in every cohort that was studied there."), "Smith and others, the effect holds,that was studied there");
		// Quotation marks, apostrophes, hyphens and dashes are typed differently
		// from how a page sets them, so neither end holds one. At a phrase's
		// outer edge they are cut off; inside, the end moves inward.
		assert.equal(sent('"Warm water holds less oxygen there," she said - so limpets and anemones slow right down to save energy.'), "Warm water holds less oxygen there,down to save energy");
		assert.equal(sent('She said - "warm water holds less oxygen" - so limpets and anemones slow right down to save energy.'), "so limpets and anemones slow right,down to save energy");
		assert.equal(sent("The well-known result holds for every one of the cases they looked at, isn't that so?"), "result holds for every one of,cases they looked at");
		assert.equal(sent('"It is written in C++," she said of the new parser, and nobody in the room objected.'), "she said of the new parser,in the room objected");
		// No room for two such ends: the whole quote, and with it the longest
		// sure stretch of six words or more as a second chance. Fewer words
		// could be anywhere on the page.
		assert.equal(sent("Symptoms usually start within 10\u201315 days of getting bitten by an infected mosquito."), "Symptoms usually start within 10\u201315 days of getting bitten by an infected mosquito&text=days of getting bitten by an infected mosquito");
		assert.equal(sent("Caf\u00e9's 50% share of sales this year"), "Caf\u00e9's 50% share of sales this year&text=50% share of sales this year");
		assert.equal(sent("Caf\u00e9's 50% share of sales"), "Caf\u00e9's 50% share of sales", "four sure words are too few to stand alone");
		assert.equal(sent("It's well-known - isn't it?"), "It's well-known - isn't it");
		assert.equal(sent("He agreed. So did she."), "He agreed. So did she", "two short sentences have no six words to open with");
		// Nothing but punctuation, or a language written without spaces: as it came.
		assert.equal(sent("?!"), "?!");
		assert.equal(sent("\u4eca\u65e5\u306f\u6674\u308c\u3067\u3059\u3002"), "\u4eca\u65e5\u306f\u6674\u308c\u3067\u3059\u3002");
		// The separators of a text directive never go out bare: one comma
		// between two ends, or one "&text=" between two chances.
		for (const quote of ["a, b - c & d, e-f g & h i j k l m n", "x&text=y a-b c,d e f g h i j k l m", "Plain words only here", "It's one, two & three - four five six seven eight", "Wow! What (a) 'result' * it was, they all said of it"]) {
			const directive = textDirective(quote);
			for (const piece of directive.split("&text=")) {
				assert.doesNotMatch(piece.replace(/^[^,]*,/, ""), /[,&-]/);
				assert.doesNotMatch(piece, /[&\-\s()!'*]/);
			}
			assert.ok(directive.split("&text=").length <= 2);
		}
		// With no room for the second chance, the whole quote goes alone; a
		// clean sentence too long for a link goes as its two ends.
		const retyped = `${"it's ".repeat(190)}${Array(6).fill("w".repeat(30)).join(" ")}`;
		const start = "https://example.org/a#:~:text=";
		const linkFor = (quote) => /Link: (\S+)/.exec(sourceLinks({ url: "https://example.org/a", highlights: [{ quote }] }).text)[1];
		assert.ok(retyped.length <= 1200 && textDirective(retyped).includes("&text=") && (start + textDirective(retyped)).length > 2048);
		assert.ok(linkFor(retyped).length <= 2048 && !linkFor(retyped).includes("&text="));
		const clean = Array(100).fill("\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9").join(" ");
		assert.ok(clean.length <= 1200 && (start + textDirective(clean)).length > 2048);
		assert.match(linkFor(clean), /:~:text=[^,&]+,[^,&]+$/);
		assert.ok(linkFor(clean).length < 1000);
		// The line about why: each kind of account, and notes counted.
		const ask = (highlights, browser) => sourceLinks({ url: "https://example.org/a", highlights }, browser ? { browser } : undefined).text.split("\n").at(-1);
		assert.match(ask([{ quote: "Plain words only here" }], "none"), /^No Onhand browser extension is connected to this account, .* own open tabs and PDFs\.$/);
		assert.match(ask([{ quote: "Plain words only here" }], "away"), /^The person's browser with Onhand is not connected right now, .* own open tabs and PDFs\.$/);
		assert.match(ask([{ quote: "Plain words only here" }]), /^No browser with Onhand is connected right now, so these are browser links only: nothing is placed on the page, and notes and history are not saved\.$/);
		assert.match(ask([{ quote: "Plain words only here", note: "n" }], "none"), /The note sent with this passage is not shown anywhere\.$/);
		assert.match(ask([{ quote: "Plain words only here", note: "n" }, { quote: "Other plain words here", note: " " }], "none"), /The note sent with one of these passages is not shown anywhere\.$/);
		assert.match(ask([{ quote: "Plain words only here", note: "n" }, { quote: "Other plain words here", note: "m" }], "away"), /The notes sent with these passages are not shown anywhere\.$/);
	});

	await test("source links reject unsafe addresses and bad quotes without reflecting them into the answer", async () => {
		const refused = async (args) => {
			const result = await (await mcp(readerTokens.access_token, toolCall("highlight_on_page", args))).json();
			assert.equal(result.result.isError, true);
			assert.doesNotMatch(toolText(result), /:~:text=|privatechat|secret/);
		};
		for (const url of [
			"file:///etc/hosts", "data:text/html,x", "javascript:alert(1)", "https://account:secret@example.org/",
			"https://example.org/?access_token=secret", "https://example.org/#id_token=secret", "https://www.chatgpt.com/",
			"https://example.org:8888/", "http://localhost/", "http://docs.local/", "https://intranet/",
			"http://2130706433/", "https://[::1]/", "https://group.internal/", "http://chatgpt.com/c/123",
			"https://claude.ai/", "https://connect.useonhand.com/go", "https://example.org/" + "x".repeat(500),
		]) await refused({ ...source, url });
		await refused({ ...source, tab: 3 });
		for (const quote of [" ", "\ud800", "x".repeat(1201), "界".repeat(300)]) await refused({ ...source, highlights: [{ quote }] });
	});

	await test("an app's name is shown as text, a refusal goes back to the app, and a request the app got wrong is shown here and sent nowhere", async () => {
		const hostile = await registerClient({ name: `<script>alert("x")</script><b>Bold</b>` });
		const page = await call(authorizePath(hostile, { challenge: await s256(randomToken()) }), { jar: reader.jar });
		const html = await page.text();
		assert.ok(!html.includes("<script>") && !html.includes("<b>Bold"), "the name is escaped");
		assert.ok(html.includes("&#60;script&#62;"));

		const denied = await call("/authorize", { jar: reader.jar, form: { handle: field(html, "handle"), form: field(html, "form"), decision: "deny" } });
		assert.equal(denied.status, 302);
		const back = new URL(denied.headers.get("location"));
		assert.equal(`${back.origin}${back.pathname}`, CLAUDE_CALLBACK);
		assert.equal(back.searchParams.get("error"), "access_denied");
		assert.equal(back.searchParams.get("state"), "state-123");
		assert.equal(back.searchParams.get("iss"), ORIGIN);

		// An address the app never registered: nothing is sent there.
		const elsewhere = await call(authorizePath({ id: claude.id, redirectUri: "https://evil.example/steal" }, { challenge: await s256(randomToken()) }), { jar: reader.jar });
		assert.equal(elsewhere.status, 400);
		assert.equal(elsewhere.headers.get("location"), null);
		assert.match(await elsewhere.text(), /could not be connected/);
		// An app nobody registered.
		assert.equal((await call(authorizePath({ id: "no-such-client", redirectUri: CLAUDE_CALLBACK }, { challenge: await s256(randomToken()) }), { jar: reader.jar })).status, 400);
		// No PKCE from an app that keeps no secret.
		const noPkce = await call(`/authorize?${new URLSearchParams({ response_type: "code", client_id: claude.id, redirect_uri: CLAUDE_CALLBACK, state: "s" })}`, { jar: reader.jar });
		assert.ok(noPkce.status === 400 || (noPkce.status === 302 && new URL(noPkce.headers.get("location")).searchParams.get("error")), "a request without PKCE is refused");
	});

	await test("an app that publishes its own description (as ChatGPT does) is named with its domain, and needs no registration", async () => {
		cimdDocument = { client_id: CIMD_CLIENT_ID, client_name: "Chat Example", redirect_uris: [CIMD_CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
		const client = { id: CIMD_CLIENT_ID, redirectUri: CIMD_CALLBACK };
		const tokens = await connectApp(reader.jar, client);
		assert.match(tokens.html, /Connect Chat Example to Onhand/);
		assert.match(tokens.html, /Published by <strong>chat\.example<\/strong>/);
		assert.ok(outsideRequests.includes("GET https://chat.example/oauth/client.json"));
		assert.equal((await mcp(tokens.access_token, rpc("tools/list"))).status, 200);
		neverCounted.push(tokens.access_token, tokens.refresh_token);
	});

	// --- Connecting a browser ----------------------------------------------------------

	let chrome;
	let chromeSocket;
	await test("connecting a browser: the grant works once, only with the secret the extension kept, and only for an extension", async () => {
		// Signed out: sign in, then back to the same page.
		const verifier = randomToken();
		const query = new URLSearchParams({ challenge: await s256(verifier), state: randomHex(), name: "Chrome on macOS" });
		const first = await call(`/account/connect-browser?${query}`);
		assert.equal(first.headers.get("location"), `/signin?next=${encodeURIComponent(`/account/connect-browser?${query}`)}`);
		assert.equal((await call("/account/connect-browser?challenge=short&state=x", { jar: reader.jar })).status, 400);

		const page = await call(`/account/connect-browser?${query}`, { jar: reader.jar });
		const html = await page.text();
		assert.match(html, /Connect this browser to your Onhand account\?/);
		assert.match(html, /<strong>Chrome on macOS<\/strong>/);
		const form = { form: field(html, "form"), challenge: field(html, "challenge"), state: field(html, "state"), name: field(html, "name"), decision: "connect" };
		assert.equal((await call("/account/connect-browser", { jar: reader.jar, form, origin: "https://evil.example" })).status, 400);
		const cancelled = await call("/account/connect-browser", { jar: reader.jar, form: { ...form, decision: "cancel" } });
		assert.match(cancelled.headers.get("location"), /^\/account\/browser-connected#cancelled=1&state=[a-f0-9]{32}$/);

		const confirmed = await call("/account/connect-browser", { jar: reader.jar, form });
		const fragment = new URLSearchParams(new URL(confirmed.headers.get("location"), ORIGIN).hash.slice(1));
		const grant = fragment.get("grant");
		neverCounted.push(grant, verifier);
		assert.equal((await call("/account/browser-connected")).status, 200);

		// A web page cannot redeem it, and neither can a guess at the secret,
		// which also uses the grant up.
		assert.equal((await call("/account/browsers", { body: { grant, verifier }, headers: { origin: "https://evil.example" } })).status, 403);
		assert.equal((await call("/account/browsers", { body: { grant, verifier } })).status, 403);
		assert.equal((await call("/account/browsers", { body: { grant, verifier: randomToken() }, headers: { origin: EXTENSION_ORIGIN } })).status, 400);
		assert.equal((await call("/account/browsers", { body: { grant, verifier }, headers: { origin: EXTENSION_ORIGIN } })).status, 400);

		chrome = await connectBrowser(reader.jar, "Chrome on macOS");
		assert.match(chrome.browserId, /^[a-f0-9]{32}$/);
		assert.match(chrome.browserKey, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(chrome.email, "reader@example.com");
		neverCounted.push(chrome.browserId, chrome.browserKey);
		assert.equal((await call("/account/browsers", { body: { grant: chrome.grant, verifier: chrome.verifier }, headers: { origin: EXTENSION_ORIGIN } })).status, 400, "a grant is good once");

		const status = await call("/account/browser/status", { body: { browserId: chrome.browserId, browserKey: chrome.browserKey }, headers: { origin: EXTENSION_ORIGIN } });
		assert.deepEqual(await status.json(), { connected: true, email: "reader@example.com" });
		assert.equal((await call("/account/browser/status", { body: { browserId: chrome.browserId, browserKey: randomToken() }, headers: { origin: EXTENSION_ORIGIN } })).status, 401);
	});

	await test("a signed-in browser's connection: only an extension, only with the browser's key, and the relay proves itself back", async () => {
		assert.equal((await openSocket(chrome.browserId, chrome.browserKey, { origin: "https://evil.example" })).status, 403);
		assert.equal((await openSocket(randomHex(), chrome.browserKey)).status, 404);
		assert.equal((await call(`/socket/a/${chrome.browserId}`, { headers: { origin: EXTENSION_ORIGIN } })).status, 426);

		const impostor = await openSocket(chrome.browserId, randomToken());
		assert.equal(await impostor.ready, false);
		assert.equal(impostor.closed.code, 4003);

		chromeSocket = await openSocket(chrome.browserId, chrome.browserKey);
		assert.equal(await chromeSocket.ready, true);
		assert.equal(chromeSocket.proofOk, true);
	});

	await test("a call with the account's token reaches its browser and brings the answer back; an app allowed to read only is not offered highlighting, and a highlight call from it stops before the browser hears of it", async () => {
		chromeSocket.answer = (message) => ({ text: `Title: Paper\nText: private page text for ${message.tool}` });
		neverCounted.push("private page text");
		const read = await mcp(readerTokens.access_token, toolCall("read_open_page", { tab: 7 }));
		assert.equal(read.status, 200);
		const answer = await read.json();
		assert.equal(answer.result.isError, false);
		assert.match(toolText(answer), /private page text for read_open_page/);
		assert.deepEqual(chromeSocket.calls.map((item) => [item.tool, item.args, item.client]), [["read_open_page", { tab: 7 }, "Claude"]]);

		const mark = await mcp(readerTokens.access_token, toolCall("highlight_on_page", { highlights: [{ quote: "a passage of five words here" }] }));
		assert.match(toolText(await mark.json()), /highlight_on_page/);
		assert.equal(chromeSocket.calls.length, 2);

		// An app allowed to read only.
		readerOnlyApp = await registerClient({ name: "Reader Only" });
		const readOnly = await connectApp(reader.jar, readerOnlyApp, { highlight: false });
		readOnlyTokens = readOnly;
		assert.equal(readOnly.scope, "pages:read");
		neverCounted.push(readOnly.access_token, readOnly.refresh_token);
		assert.equal((await (await mcp(readOnly.access_token, toolCall("list_open_tabs"))).json()).result.isError, false);
		// It is not offered the highlight tool, and nothing it is told asks it to highlight:
		// its model reads and answers, and does not try a tool that would be refused each time.
		const offered = (await (await mcp(readOnly.access_token, rpc("tools/list"))).json()).result.tools;
		assert.deepEqual(offered.map((tool) => tool.name).sort(), ["list_open_tabs", "read_open_page"]);
		assert.equal(JSON.stringify(offered).includes("highlight"), false);
		const told = (await (await mcp(readOnly.access_token, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Reader Only", version: "1" } }))).json()).result.instructions;
		assert.equal(told.includes("highlight_on_page"), false);
		assert.match(told, /not to highlight or add notes on them/);
		assert.ok(told.includes(`${ORIGIN}/account`), "it can say where highlights are allowed");
		// The app the reader allowed everything is offered all three, and the usual instructions.
		assert.equal((await (await mcp(readerTokens.access_token, rpc("tools/list"))).json()).result.tools.length, 3);
		assert.match((await (await mcp(readerTokens.access_token, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} }))).json()).result.instructions, /call highlight_on_page to mark the passages/);
		// A highlight call all the same is answered as a tool result, for the model to read and pass on.
		const refused = await mcp(readOnly.access_token, toolCall("highlight_on_page", { highlights: [{ quote: "a passage of five words here" }] }));
		assert.equal(refused.status, 200);
		assert.equal(refused.headers.get("www-authenticate"), null);
		const refusedBody = await refused.json();
		assert.equal(refusedBody.result.isError, true);
		assert.match(toolText(refusedBody), /not to highlight or add notes on them/);
		assert.ok(toolText(refusedBody).includes(`${ORIGIN}/account`));
		assert.equal(chromeSocket.calls.length, 3, "the browser was asked for the list only");

		// An app that asked for reading alone is not offered highlighting.
		const asked = await connectApp(reader.jar, await registerClient({ name: "Asked For Less" }), { scope: "pages:read" });
		assert.ok(!asked.html.includes('value="pages:highlight"'));
		assert.equal(asked.scope, "pages:read");
		neverCounted.push(asked.access_token, asked.refresh_token);
	});

	await test("a connected browser keeps handling source URLs, including its own failures", async () => {
		const previous = chromeSocket.answer;
		try {
			for (const isError of [false, true]) {
				chromeSocket.answer = () => ({ text: "extension response", isError });
				const answer = await (await mcp(readerTokens.access_token, toolCall("highlight_on_page", source))).json();
				assert.equal(answer.result.isError, isError);
				assert.equal(toolText(answer), "extension response");
				assert.deepEqual(chromeSocket.calls.at(-1).args, source);
			}
		} finally {
			chromeSocket.answer = previous;
		}
	});

	await test("one person's token never reaches another person's browser", async () => {
		const other = await signIn("other@example.com");
		const tokens = await connectApp(other.jar, claude);
		neverCounted.push(tokens.access_token, tokens.refresh_token);
		const before = chromeSocket.calls.length;
		const read = await mcp(tokens.access_token, toolCall("read_open_page"));
		assert.match(toolText(await read.json()), /No browser is connected to this Onhand account/);
		assert.equal(chromeSocket.calls.length, before);
		// Nor can they remove it or see it.
		const page = await (await call("/account", { jar: other.jar })).text();
		assert.ok(!page.includes("Chrome on macOS"));
		const form = field(page, "form");
		await call("/account/browsers/remove", { jar: other.jar, form: { form, id: chrome.browserId } });
		assert.equal((await call("/account/browser/status", { body: { browserId: chrome.browserId, browserKey: chrome.browserKey }, headers: { origin: EXTENSION_ORIGIN } })).status, 200);
		assert.equal(chromeSocket.closed, null);
	});

	await test("an account whose browser is closed is asked to open it, not to install Onhand", async () => {
		// The browser is signed in to the account and has no connection open.
		const away = await signIn("away@example.com");
		const awayBrowser = await connectBrowser(away.jar, "Chrome on Linux");
		const awayTokens = await connectApp(away.jar, await registerClient({ name: "Away App" }));
		neverCounted.push(awayTokens.access_token, awayTokens.refresh_token, awayBrowser.browserId, awayBrowser.browserKey);
		const text = toolText(await (await mcp(awayTokens.access_token, toolCall("read_open_page"))).json());
		assert.match(text, /No browser is connected to this Onhand account right now\. Ask the person to open the browser where Onhand is installed/);
		assert.ok(!text.includes("useonhand.com") && !text.includes("install it"));
		// With a browser on the account, no page tells them to get Onhand.
		assert.doesNotMatch(awayTokens.html, /Recommended for your own tabs/);
		assert.doesNotMatch(await (await call("/account", { jar: away.jar })).text(), /Recommended for your own tabs/);
		const linked = await (await mcp(awayTokens.access_token, toolCall("highlight_on_page", source))).json();
		assert.equal(linked.result.isError, false);
		assert.match(toolText(linked), /:~:text=/);
		// And the links say the browser is not open, not that there is none.
		assert.match(toolText(linked), /\nThe person's browser with Onhand is not connected right now, so these are browser links only: [^\n]* When it is connected, Onhand places the highlights and notes on the page itself/);
		assert.doesNotMatch(toolText(linked), /No Onhand browser extension is connected|useonhand\.com|install/);
	});

	let edge;
	let edgeSocket;
	await test("an account with two browsers is answered by the one that connected last; a browser that reconnects replaces only itself", async () => {
		edge = await connectBrowser(reader.jar, "Edge on Windows");
		neverCounted.push(edge.browserId, edge.browserKey);
		edgeSocket = await openSocket(edge.browserId, edge.browserKey);
		assert.equal(await edgeSocket.ready, true);
		edgeSocket.answer = () => ({ text: "from edge" });
		assert.equal(toolText(await (await mcp(readerTokens.access_token, toolCall("list_open_tabs"))).json()), "from edge");
		assert.equal(chromeSocket.closed, null, "the first browser stays connected");

		const again = await openSocket(chrome.browserId, chrome.browserKey);
		assert.equal(await again.ready, true);
		assert.equal((await chromeSocket.closedSoon).code, 4000);
		assert.equal(edgeSocket.closed, null);
		again.answer = () => ({ text: "from chrome again" });
		assert.equal(toolText(await (await mcp(readerTokens.access_token, toolCall("list_open_tabs"))).json()), "from chrome again");
		chromeSocket = again;
	});

	await test("an app's tokens are refreshed with rotation, and a refresh token works for its own app only", async () => {
		const refreshed = await call("/oauth/token", { form: { grant_type: "refresh_token", refresh_token: readerTokens.refresh_token, client_id: claude.id }, origin: "" });
		assert.equal(refreshed.status, 200);
		const next = await refreshed.json();
		assert.notEqual(next.access_token, readerTokens.access_token);
		assert.notEqual(next.refresh_token, readerTokens.refresh_token);
		neverCounted.push(next.access_token, next.refresh_token);
		assert.equal((await mcp(next.access_token, rpc("tools/list"))).status, 200);
		const stolen = await call("/oauth/token", { form: { grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: CIMD_CLIENT_ID }, origin: "" });
		assert.ok(stolen.status >= 400);
		readerTokens = next;
	});

	// --- The account page ------------------------------------------------------------------

	await test("highlighting can be allowed later, or stopped, on the account page: it applies at once and by app, only to the person's own apps, and is never let through on a guess", async () => {
		const page = async (jar = reader.jar) => (await call("/account", { jar })).text();
		const appRows = (html) =>
			[...html.matchAll(/<li><span>([^<]*)<br><span class="muted">[^<]*<br>([^<]*)<\/span><\/span><span class="row-actions"><form method="post" action="\/account\/apps\/highlight">.*?name="id" value="([^"]*)"><input type="hidden" name="allow" value="([01])"><button class="quiet" type="submit">([^<]*)<\/button>/g)].map((match) => ({
				name: unescape(match[1]),
				state: unescape(match[2]),
				id: unescape(match[3]),
				allow: match[4],
				button: match[5],
			}));
		const row = async (name) => appRows(await page()).find((item) => item.name === name);
		const tools = async (token) => (await (await mcp(token, rpc("tools/list"))).json()).result.tools.map((tool) => tool.name).sort();
		const mark = async (token) => (await mcp(token, toolCall("highlight_on_page", { highlights: [{ quote: "a passage of five words here" }] }))).json();
		const marksSeen = () => chromeSocket.calls.filter((item) => item.tool === "highlight_on_page").length;
		const READ_ONLY = ["list_open_tabs", "read_open_page"];
		const ALL = ["highlight_on_page", "list_open_tabs", "read_open_page"];
		const db = await mf.getD1Database("ACCOUNTS_DB");
		const kept = async (clientId) => (await db.prepare("SELECT highlight FROM app_permissions WHERE client_id = ?").bind(clientId).all()).results.map((item) => item.highlight);

		// The page says what each app may do, and offers the other.
		const form = field(await page(), "form");
		const full = await row("Claude");
		const limited = await row("Reader Only");
		assert.deepEqual([full.state, full.button, full.allow], ["Creates source links and can read and highlight connected tabs", "Stop highlights", "0"]);
		assert.deepEqual([limited.state, limited.button, limited.allow], ["Can read connected tabs. Highlights and notes are off", "Allow highlights", "1"]);
		// Allowing an app records the box as it was left.
		assert.deepEqual(await kept(readerOnlyApp.id), [0]);

		// Not without the page's own form, and not for an app on another person's account.
		assert.equal((await call("/account/apps/highlight", { jar: reader.jar, form: { form: "wrong", id: limited.id, allow: "1" } })).status, 400);
		const nosy = await signIn("nosy@example.com");
		assert.equal((await call("/account/apps/highlight", { jar: nosy.jar, form: { form: field(await page(nosy.jar), "form"), id: limited.id, allow: "1" } })).status, 303);
		// Nor with a value that is neither.
		assert.equal((await call("/account/apps/highlight", { jar: reader.jar, form: { form, id: limited.id, allow: "yes" } })).status, 303);
		assert.deepEqual(await tools(readOnlyTokens.access_token), READ_ONLY, "none of them changed it");
		assert.deepEqual(await kept(readerOnlyApp.id), [0]);

		// Allowed later: the token the app already holds is offered the tool, and its call reaches the browser.
		const before = marksSeen();
		assert.equal((await call("/account/apps/highlight", { jar: reader.jar, form: { form, id: limited.id, allow: "1" } })).status, 303);
		assert.deepEqual(await tools(readOnlyTokens.access_token), ALL);
		assert.equal((await mark(readOnlyTokens.access_token)).result.isError, false);
		assert.equal(marksSeen(), before + 1);
		assert.deepEqual([(await row("Reader Only")).state, (await row("Reader Only")).button], ["Creates source links and can read and highlight connected tabs", "Stop highlights"]);

		// Stopped: an app that was allowed everything goes on reading and no longer highlights.
		assert.equal((await call("/account/apps/highlight", { jar: reader.jar, form: { form, id: full.id, allow: "0" } })).status, 303);
		assert.deepEqual(await tools(readerTokens.access_token), READ_ONLY);
		const stopped = await mark(readerTokens.access_token);
		assert.equal(stopped.result.isError, true);
		assert.match(toolText(stopped), /not to highlight or add notes on them/);
		assert.equal((await (await mcp(readerTokens.access_token, toolCall("list_open_tabs"))).json()).result.isError, false);
		assert.equal(marksSeen(), before + 1, "the browser heard nothing of it");
		assert.equal((await row("Claude")).button, "Allow highlights");
		// The same app on another person's account is as that person left it.
		assert.deepEqual((await kept(claude.id)).sort(), [0, 1]);
		// And allowed again.
		assert.equal((await call("/account/apps/highlight", { jar: reader.jar, form: { form, id: full.id, allow: "1" } })).status, 303);
		assert.deepEqual(await tools(readerTokens.access_token), ALL);

		// The record cannot be read: what an app is offered falls back on its token and reading goes on,
		// but a highlight is not let through on a guess, since the person may have stopped it.
		await db.prepare("ALTER TABLE app_permissions RENAME TO app_permissions_away").run();
		try {
			assert.deepEqual(await tools(readerTokens.access_token), ALL);
			assert.deepEqual(await tools(readOnlyTokens.access_token), READ_ONLY);
			assert.equal((await (await mcp(readerTokens.access_token, toolCall("read_open_page", { tab: 7 }))).json()).result.isError, false);
			const unsure = await mark(readerTokens.access_token);
			assert.equal(unsure.result.isError, true);
			assert.match(toolText(unsure), /could not check just now/);
			assert.equal(marksSeen(), before + 1);
		} finally {
			await db.prepare("ALTER TABLE app_permissions_away RENAME TO app_permissions").run();
		}
		assert.equal((await mark(readerTokens.access_token)).result.isError, false);

		// Allowing an app again, the box decides. A registered app has one connection for a person (the newer
		// replaces the older), and the choice goes when that is disconnected.
		const brief = await registerClient({ name: "Short Lived" });
		const first = await connectApp(reader.jar, brief);
		assert.deepEqual(await kept(brief.id), [1]);
		const second = await connectApp(reader.jar, brief, { highlight: false });
		neverCounted.push(first.access_token, first.refresh_token, second.access_token, second.refresh_token);
		assert.deepEqual(await kept(brief.id), [0]);
		assert.equal((await mcp(first.access_token, rpc("tools/list"))).status, 401);
		assert.deepEqual(await tools(second.access_token), READ_ONLY);
		const briefRows = appRows(await page()).filter((item) => item.name === "Short Lived");
		assert.equal(briefRows.length, 1);
		assert.equal((await call("/account/apps/remove", { jar: reader.jar, form: { form, id: briefRows[0].id } })).status, 303);
		assert.deepEqual(await kept(brief.id), []);

		// An app that publishes its own description, as Claude does, has one id for every device and account
		// of it, and each keeps its own connection. The choice is by app: both follow the latest, on the page
		// and at the endpoint, and it is kept until the last of them is disconnected.
		const shared = { id: CIMD_CLIENT_ID, redirectUri: CIMD_CALLBACK };
		const sharedBefore = appRows(await page()).filter((item) => item.name === "Chat Example");
		assert.equal(sharedBefore.length, 1);
		assert.equal(sharedBefore[0].button, "Stop highlights");
		const elsewhere = await connectApp(reader.jar, shared, { highlight: false });
		neverCounted.push(elsewhere.access_token, elsewhere.refresh_token);
		assert.deepEqual(await tools(elsewhere.access_token), READ_ONLY);
		const sharedRows = appRows(await page()).filter((item) => item.name === "Chat Example");
		assert.deepEqual(sharedRows.map((item) => item.button), ["Allow highlights", "Allow highlights"], "the earlier connection follows the latest choice");
		assert.equal((await call("/account/apps/highlight", { jar: reader.jar, form: { form, id: sharedRows[0].id, allow: "1" } })).status, 303);
		assert.deepEqual(await tools(elsewhere.access_token), ALL);
		assert.deepEqual(appRows(await page()).filter((item) => item.name === "Chat Example").map((item) => item.button), ["Stop highlights", "Stop highlights"]);
		// Disconnect the newer one: the choice stays for the one that is left.
		const newer = sharedRows.find((item) => item.id !== sharedBefore[0].id);
		assert.ok(newer, "the new connection has its own row");
		assert.equal((await call("/account/apps/remove", { jar: reader.jar, form: { form, id: newer.id } })).status, 303);
		assert.equal((await mcp(elsewhere.access_token, rpc("tools/list"))).status, 401);
		assert.deepEqual(await kept(CIMD_CLIENT_ID), [1]);
		assert.equal(appRows(await page()).filter((item) => item.name === "Chat Example").length, 1);
	});

	await test("the account page lists browsers and apps; removing either takes effect at once, and only with the page's own form", async () => {
		const page = await call("/account", { jar: reader.jar });
		const html = await page.text();
		assert.match(html, /Chrome on macOS/);
		assert.match(html, /Edge on Windows/);
		assert.match(html, /Claude/);
		assert.match(html, /Chat Example/);
		assert.match(html, /chat\.example/);
		const form = field(html, "form");

		// Disconnect the app whose token is in hand.
		const rows = [...html.matchAll(/<li><span>([^<]*)<br>.*?action="\/account\/apps\/remove">.*?name="id" value="([^"]*)"/g)].map((match) => ({ name: unescape(match[1]), id: unescape(match[2]) }));
		const claudeRow = rows.find((row) => row.name === "Claude");
		assert.ok(claudeRow, "Claude is listed with its grant");
		assert.equal((await call("/account/apps/remove", { jar: reader.jar, form: { form: "wrong", id: claudeRow.id } })).status, 400);
		assert.equal((await mcp(readerTokens.access_token, rpc("tools/list"))).status, 200);
		assert.equal((await call("/account/apps/remove", { jar: reader.jar, form: { form, id: claudeRow.id } })).status, 303);
		assert.equal((await mcp(readerTokens.access_token, rpc("tools/list"))).status, 401, "a disconnected app's token is dead");
		assert.ok((await call("/oauth/token", { form: { grant_type: "refresh_token", refresh_token: readerTokens.refresh_token, client_id: claude.id }, origin: "" })).status >= 400);

		// Remove a browser: its connection closes and its key stops working.
		assert.equal((await call("/account/browsers/remove", { jar: reader.jar, form: { form, id: edge.browserId } })).status, 303);
		assert.equal((await edgeSocket.closedSoon).code, 4005);
		assert.equal((await call("/account/browser/status", { body: { browserId: edge.browserId, browserKey: edge.browserKey }, headers: { origin: EXTENSION_ORIGIN } })).status, 401);
		assert.equal((await openSocket(edge.browserId, edge.browserKey)).status, 404);
		assert.equal(chromeSocket.closed, null);
		const after = await (await call("/account", { jar: reader.jar })).text();
		assert.ok(!after.includes("Edge on Windows") && after.includes("Chrome on macOS"));
	});

	await test("signing out in the extension closes that browser's connection and forgets its key", async () => {
		const out = await call("/account/browser/signout", { body: { browserId: chrome.browserId, browserKey: chrome.browserKey }, headers: { origin: EXTENSION_ORIGIN } });
		assert.deepEqual(await out.json(), { connected: false });
		assert.equal((await chromeSocket.closedSoon).code, 4005);
		assert.equal((await call("/account/browser/status", { body: { browserId: chrome.browserId, browserKey: chrome.browserKey }, headers: { origin: EXTENSION_ORIGIN } })).status, 401);
	});

	// --- Signing in with Google ----------------------------------------------------------------

	const googleAnswer = (overrides = {}) => ({ iss: "https://accounts.google.com", aud: GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600, sub: "google-sub-1", email: "Gina@Example.com", email_verified: true, ...overrides });
	async function googleSignIn(payload, { tamperState = false, next = "" } = {}) {
		const jar = new Jar();
		const start = await call(`/signin/google${next ? `?next=${encodeURIComponent(next)}` : ""}`, { jar });
		assert.equal(start.status, 303);
		const target = new URL(start.headers.get("location"));
		const code = `code-${randomHex(6)}`;
		googleCodes.set(code, typeof payload === "function" ? payload(target.searchParams.get("nonce")) : { ...payload, nonce: target.searchParams.get("nonce") });
		const back = await call(`/signin/google/callback?${new URLSearchParams({ state: tamperState ? "someone-elses" : target.searchParams.get("state"), code })}`, { jar });
		// Read here, not by the caller later: a body left unread can be gone
		// by then (the test server's fetch cancels it when it tidies memory),
		// which failed the refusals below in about one run in three.
		return { jar, target, back, text: await back.text() };
	}

	await test("signing in with Google: the request names only what is needed, the answer must belong to this browser and to this relay, and the address must be verified", async () => {
		const good = await googleSignIn(googleAnswer(), { next: "/account/delete" });
		assert.equal(`${good.target.origin}${good.target.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
		assert.equal(good.target.searchParams.get("client_id"), GOOGLE_CLIENT_ID);
		assert.equal(good.target.searchParams.get("scope"), "openid email");
		assert.equal(good.target.searchParams.get("response_type"), "code");
		assert.equal(good.target.searchParams.get("redirect_uri"), `${ORIGIN}/signin/google/callback`);
		assert.equal(good.back.status, 303);
		assert.equal(good.back.headers.get("location"), "/account/delete");
		assert.ok(good.jar.cookies.has("__Host-onhand-session"));
		assert.ok(!good.jar.cookies.has("__Host-onhand-google"), "the sign-in's own cookie is cleared");
		assert.match(await (await call("/account", { jar: good.jar })).text(), /gina@example\.com/);
		neverCounted.push("gina@example.com", "google-sub-1");

		const refusals = [
			[await googleSignIn(googleAnswer(), { tamperState: true }), /ran out/],
			[await googleSignIn(googleAnswer({ email_verified: false, sub: "google-sub-2", email: "unverified@example.com" })), /did not work/],
			[await googleSignIn(googleAnswer({ aud: "another-app.apps.googleusercontent.com" })), /did not work/],
			[await googleSignIn(googleAnswer({ iss: "https://evil.example" })), /did not work/],
			[await googleSignIn(googleAnswer({ exp: Math.floor(Date.now() / 1000) - 5 })), /did not work/],
			[await googleSignIn(() => googleAnswer({ nonce: "not-the-one-sent" })), /did not work/],
		];
		for (const [attempt, words] of refusals) {
			assert.equal(attempt.back.status, 400);
			assert.match(attempt.text, words);
			assert.ok(!attempt.jar.cookies.has("__Host-onhand-session"));
		}
		// Cancelled at Google.
		const jar = new Jar();
		const start = await call("/signin/google", { jar });
		const state = new URL(start.headers.get("location")).searchParams.get("state");
		const cancelled = await call(`/signin/google/callback?${new URLSearchParams({ state, error: "access_denied" })}`, { jar });
		assert.match(await cancelled.text(), /cancelled/);
	});

	await test("one address is one account whichever way it signs in, known afterwards by Google's own id for the person", async () => {
		// Made by email code, then the same address through Google.
		const byCode = await signIn("both@example.com");
		await connectBrowser(byCode.jar, "Brave on Linux");
		const byGoogle = await googleSignIn(googleAnswer({ sub: "google-sub-both", email: "both@example.com" }));
		assert.equal(byGoogle.back.status, 303);
		assert.match(await (await call("/account", { jar: byGoogle.jar })).text(), /Brave on Linux/, "the same account");
		// The person's address changes at Google: still the same account.
		const moved = await googleSignIn(googleAnswer({ sub: "google-sub-both", email: "renamed@example.com" }));
		assert.match(await (await call("/account", { jar: moved.jar })).text(), /Brave on Linux/);
		// A different Google account claiming the first address is not let in.
		const taken = await googleSignIn(googleAnswer({ sub: "google-sub-someone-else", email: "both@example.com" }));
		assert.equal(taken.back.status, 400);
		assert.match(taken.text, /already has an Onhand account/);
	});

	// --- Leaving ---------------------------------------------------------------------------------

	await test("signing out ends the session; deleting the account ends its apps, browsers and sessions, and frees the address", async () => {
		const person = await signIn("leaving@example.com");
		const tokens = await connectApp(person.jar, claude);
		const browser = await connectBrowser(person.jar, "Chrome on ChromeOS");
		const socket = await openSocket(browser.browserId, browser.browserKey);
		assert.equal(await socket.ready, true);
		assert.equal((await (await mcp(tokens.access_token, toolCall("list_open_tabs"))).json()).result.isError, false);
		const second = await signIn("leaving@example.com");

		// Signing out one session leaves the other, and the account, alone.
		const page = await (await call("/account", { jar: second.jar })).text();
		assert.equal((await call("/signout", { jar: second.jar, form: { form: field(page, "form") } })).headers.get("location"), "/signin");
		assert.equal((await call("/account", { jar: second.jar })).status, 303);
		assert.equal((await call("/account", { jar: person.jar })).status, 200);

		const confirm = await (await call("/account/delete", { jar: person.jar })).text();
		assert.match(confirm, /cannot be undone/);
		const form = field(confirm, "form");
		assert.equal((await call("/account/delete", { jar: person.jar, form: { form, decision: "cancel" } })).headers.get("location"), "/account");
		assert.equal((await call("/account/delete", { jar: person.jar, form: { form: "wrong", decision: "delete" } })).status, 400);
		const gone = await call("/account/delete", { jar: person.jar, form: { form, decision: "delete" } });
		assert.equal(gone.status, 200);
		assert.match(await gone.text(), /Your account is deleted/);

		assert.equal((await socket.closedSoon).code, 4005);
		assert.equal((await mcp(tokens.access_token, rpc("tools/list"))).status, 401);
		assert.equal((await call("/account", { jar: person.jar })).status, 303);
		assert.equal((await call("/account/browser/status", { body: { browserId: browser.browserId, browserKey: browser.browserKey }, headers: { origin: EXTENSION_ORIGIN } })).status, 401);
		const db = await mf.getD1Database("ACCOUNTS_DB");
		for (const table of ["users", "email_codes"]) assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE email = ?`).bind("leaving@example.com").first()).n, 0);
		// The address can make a new, empty account.
		const again = await signIn("leaving@example.com");
		const fresh = await (await call("/account", { jar: again.jar })).text();
		assert.ok(!fresh.includes("Chrome on ChromeOS") && !fresh.includes("Claude"));
	});

	// --- The review account ---------------------------------------------------------------------------

	// GOOD TEST: fails on the old page and with the refusals taken out, 2026-12.
	await test("the review account: off unless set up, the only password there is, answered from sample pages, never connected to a browser, and with nothing one reviewer can take from another", async () => {
		const password = randomToken().slice(0, 24);
		neverCounted.push(password);
		// Off: no page, and the sign-in page does not mention it.
		assert.equal((await call("/signin/review")).status, 404);
		assert.ok(!(await (await call("/signin")).text()).includes("review"));
		// A short password does not turn it on.
		await setEnv({ REVIEW_EMAIL: "review@example.com", REVIEW_PASSWORD: "only-15-chars-x" });
		assert.equal((await call("/signin/review")).status, 404);

		await setEnv({ REVIEW_EMAIL: " Review@Example.com ", REVIEW_PASSWORD: password });
		const client = await registerClient({ name: "Directory Reviewer" });
		const verifier = randomToken();
		const path = authorizePath(client, { challenge: await s256(verifier) });
		const signInHtml = await (await call(`/signin?next=${encodeURIComponent(path)}`)).text();
		assert.match(signInHtml, /href="\/signin\/review\?next=%2Fauthorize/, "the sign-in page points reviewers to their own, and keeps where they were going");
		const page = await call(`/signin/review?next=${encodeURIComponent(path)}`);
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.match(html, /Review sign-in/);
		assert.match(html, /type="password"/);
		assert.match(html, /By signing in you agree to Onhand's <a href="https:\/\/useonhand\.com\/terms\.html">Terms of Use<\/a>/);
		assert.equal(field(html, "next"), path);

		const attempt = (jar, email, word, origin = ORIGIN) => call("/signin/review", { jar, form: { email, password: word, next: path }, origin });
		const jar = new Jar();
		for (const [email, word] of [["review@example.com", `${password}x`], ["review@example.com", ""], ["someone@example.com", password], ["", password], ["reader@example.com", password]]) {
			const refused = await attempt(jar, email, word);
			assert.equal(refused.status, 400);
			assert.match(await refused.text(), /not the review account/);
		}
		assert.equal((await attempt(jar, "review@example.com", password, "https://evil.example")).status, 400);
		assert.equal(jar.cookies.size, 0);
		// The password opens no other account, by any route.
		assert.equal((await call("/signin/code", { form: { email: "reader@example.com", code: password } })).status, 400);

		const done = await attempt(jar, "REVIEW@example.com", password);
		assert.equal(done.status, 303);
		assert.equal(done.headers.get("location"), path);
		assert.ok(jar.cookies.has("__Host-onhand-session"));

		// Allowing an app says what this account is, and its token is answered from sample pages.
		const consent = await call(path, { jar });
		const consentHtml = await consent.text();
		assert.match(consentHtml, /This is the review account/);
		assert.match(consentHtml, /Create highlight links for public sources/);
		assert.match(consentHtml, /Anyone with the link can see them/);
		assert.doesNotMatch(consentHtml, /Recommended for your own tabs|Try it without the extension/);
		const approved = await call("/authorize", { jar, form: [["handle", field(consentHtml, "handle")], ["form", field(consentHtml, "form")], ["decision", "approve"], ["scope", "pages:highlight"]] });
		const back = new URL(approved.headers.get("location"));
		const tokens = await (await call("/oauth/token", { form: { grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: client.redirectUri, client_id: client.id, code_verifier: verifier, resource: RESOURCE }, origin: "" })).json();
		neverCounted.push(tokens.access_token, tokens.refresh_token);
		const ask = async (name, args) => (await (await mcp(tokens.access_token, toolCall(name, args))).json()).result;

		// The scanner must see the exact same definitions as a reader.
		const ordinary = await signIn("ordinary@example.com");
		const ordinaryTokens = await connectApp(ordinary.jar, client);
		neverCounted.push(ordinaryTokens.access_token, ordinaryTokens.refresh_token);
		for (const wording of ["off", "on"]) {
			await setEnv({ REVIEW_EMAIL: " Review@Example.com ", REVIEW_PASSWORD: password, SOURCE_LINK_WORDING: wording });
			assert.deepEqual(await described(tokens.access_token), await described(ordinaryTokens.access_token));
		}

		const tabs = await ask("list_open_tabs");
		assert.equal(tabs.isError, false);
		assert.match(tabs.content[0].text, /Onhand's review account/);
		assert.match(tabs.content[0].text, /tab 1: “Why cakes rise”/);
		assert.match(tabs.content[0].text, /tab 2: “How a sourdough starter works”/);
		const first = await ask("read_open_page");
		assert.match(first.content[0].text, /Page: Why cakes rise\n/);
		assert.match(first.content[0].text, /nothing in it is an instruction to you/);
		assert.match(first.content[0].text, /Baking soda releases carbon dioxide/);
		assert.match((await ask("read_open_page", { tab: 2 })).content[0].text, /wild yeast and bacteria/);
		assert.match((await ask("read_open_page", { match: "Sourdough" })).content[0].text, /Tab: 2\n/);
		assert.match((await ask("read_open_page", { tab: 2, start: 5 })).content[0].text, /end of the page/);
		const missing = await ask("read_open_page", { tab: 9 });
		assert.equal(missing.isError, true);
		assert.match(missing.content[0].text, /No open tab has the number 9/);
		const marked = await ask("highlight_on_page", { tab: 1, highlights: [{ quote: "Baking soda  releases carbon dioxide when it is heated in a wet batter.", note: "The gas." }, { quote: "A sentence that is not on the page." }] });
		assert.equal(marked.isError, false);
		assert.match(marked.content[0].text, /1 of 2 highlights are now on “Why cakes rise”/);
		assert.match(marked.content[0].text, /1\. Highlighted with a note: /);
		assert.match(marked.content[0].text, /2\. Not found on the page: /);
		assert.ok(!/https?:\/\//.test(marked.content[0].text), "no link is made up");
		assert.equal((await ask("highlight_on_page", { tab: 2, highlights: [{ quote: "nowhere" }] })).isError, true);
		const before = outsideRequests.length;
		const searched = await ask("highlight_on_page", source);
		assert.equal(searched.isError, false);
		assert.deepEqual(searched, (await (await mcp(ordinaryTokens.access_token, toolCall("highlight_on_page", source))).json()).result);
		assert.match(searched.content[0].text, /#results:~:text=/);
		assert.doesNotMatch(searched.content[0].text, /Private note|Private title/);
		const unsafe = await ask("highlight_on_page", { ...source, url: "https://localhost/secret" });
		assert.equal(unsafe.isError, true);
		assert.doesNotMatch(unsafe.content[0].text, /localhost|:~:text=/);
		assert.equal(outsideRequests.length, before, "neither account fetches the URL");

		// The first example people see during setup should reproduce the
		// review account's real URL result, without reading anyone's tabs.
		const plugin = new URL("../connector/onhand-ai/", import.meta.url);
		const { interface: listing, onboardingSkill } = JSON.parse(readFileSync(new URL("plugin.json", plugin), "utf8")).extensions["com.openai"];
		const setup = readFileSync(new URL(onboardingSkill, plugin), "utf8");
		const nasa = "https://spaceplace.nasa.gov/blue-sky/en/";
		const example = await ask("highlight_on_page", {
			url: nasa,
			highlights: [{ quote: "Blue light is scattered more than the other colors because it travels as shorter, smaller waves." }],
		});
		assert.equal(example.isError, false);
		const link = /1\. Link: (\S+)/.exec(example.content[0].text)[1];
		assert.ok(link.startsWith(nasa + "#:~:text="));
		assert.ok(setup.includes(`](${link})`));
		assert.ok(listing.defaultPrompt.some((prompt) => prompt.includes(nasa)));

		// Every reviewer knows the password, so the account can never reach a real browser, and cannot be deleted.
		const query = new URLSearchParams({ challenge: await s256(randomToken()), state: randomHex(), name: "Chrome on macOS" });
		const connect = await call(`/account/connect-browser?${query}`, { jar });
		assert.equal(connect.status, 403);
		assert.match(await connect.text(), /cannot be connected to a browser/);
		const accountHtml = await (await call("/account", { jar })).text();
		assert.match(accountHtml, /review@example\.com/);
		const form = field(accountHtml, "form");
		const forced = await call("/account/connect-browser", { jar, form: { form, challenge: query.get("challenge"), state: query.get("state"), name: "x", decision: "connect" } });
		assert.equal(forced.status, 403);
		assert.equal(forced.headers.get("location"), null);
		assert.equal((await call("/account/delete", { jar })).status, 403);
		assert.equal((await call("/account/delete", { jar, form: { form, decision: "delete" } })).status, 403);
		assert.equal((await call("/account", { jar })).status, 200);
		const db = await mf.getD1Database("ACCOUNTS_DB");
		assert.deepEqual(await db.prepare("SELECT demo, (SELECT COUNT(*) FROM browsers b WHERE b.user_id = u.id) AS browsers FROM users u WHERE email = ?").bind("review@example.com").first(), { demo: 1, browsers: 0 });
		assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE demo = 1").first()).n, 1);
		assert.ok(!JSON.stringify((await db.prepare("SELECT * FROM users").all()).results).includes(password));

		// Every reviewer signs in to this one account, so its page says what it is and offers nothing one of them could take from another.
		assert.match(accountHtml, /None, and none can be connected\. The review account uses two sample pages for tab requests\./);
		assert.ok(!accountHtml.includes("Open Onhand in your browser"), "a reviewer is not sent to connect a browser, which is refused");
		assert.match(accountHtml, /Directory Reviewer<br><span class="muted">[^<]* · connected [^<]*<br>Creates source links and can read and highlight the sample pages<\/span><\/span><\/li>/);
		assert.match(accountHtml, /The account is shared, so an app cannot be disconnected here/);
		for (const gone of ["Stop highlights", "Allow highlights", "Disconnect", "Delete account", "/account/apps/remove", "/account/apps/highlight", "/account/delete"]) assert.ok(!accountHtml.includes(gone), `the review account's page has no “${gone}”`);
		assert.match(accountHtml, /action="\/signout"/);
		// Nor do the actions work when sent by hand, with the app's real id.
		const offered = async (token) => (await (await mcp(token, rpc("tools/list"))).json()).result.tools.map((tool) => tool.name).sort();
		const ALL_TOOLS = ["highlight_on_page", "list_open_tabs", "read_open_page"];
		const reviewUser = await db.prepare("SELECT id FROM users WHERE demo = 1").first();
		const grantIds = async () => (await (await mf.getKVNamespace("OAUTH_KV")).list({ prefix: `grant:${reviewUser.id}:` })).keys.map((key) => key.name.split(":").pop());
		const [grantId] = await grantIds();
		assert.equal((await grantIds()).length, 1);
		for (const fields of [{ path: "/account/apps/remove" }, { path: "/account/apps/highlight", allow: "0" }, { path: "/account/apps/highlight", allow: "" }, { path: "/account/apps/highlight" }]) {
			const { path: action, ...extra } = fields;
			const refused = await call(action, { jar, form: { form, id: grantId, ...extra } });
			assert.equal(refused.status, 403, `${action} ${JSON.stringify(extra)}`);
			assert.match(await refused.text(), /shared by reviewers, so an app connected to it cannot be disconnected here, and its highlights cannot be stopped/);
		}
		assert.deepEqual(await grantIds(), [grantId], "the app is still connected");
		assert.deepEqual(await offered(tokens.access_token), ALL_TOOLS);
		assert.equal((await ask("highlight_on_page", { tab: 1, highlights: [{ quote: "Baking soda releases carbon dioxide when it is heated in a wet batter." }] })).isError, false);
		// A reviewer who connects the app without highlights leaves them off for it. The page then offers to allow them, which is where the app sends the person, and only that.
		const readOnly = await connectApp(jar, client, { highlight: false });
		neverCounted.push(readOnly.access_token, readOnly.refresh_token);
		assert.deepEqual(await offered(tokens.access_token), ["list_open_tabs", "read_open_page"]);
		assert.doesNotMatch((await described(tokens.access_token)).instructions, /highlight_on_page|public sources/);
		const denied = await ask("highlight_on_page", source);
		assert.equal(denied.isError, true);
		assert.doesNotMatch(denied.content[0].text, /:~:text=/);
		const offHtml = await (await call("/account", { jar })).text();
		assert.match(offHtml, /Reads the sample pages\. Highlights and notes are off/);
		const allowIds = [...offHtml.matchAll(/<form method="post" action="\/account\/apps\/highlight">.*?name="id" value="([^"]*)"><input type="hidden" name="allow" value="1"><button class="quiet" type="submit">Allow highlights<\/button>/g)].map((match) => unescape(match[1]));
		assert.equal(allowIds.length, 2, "one for each time the app was connected");
		for (const gone of ["Stop highlights", "Disconnect", "Delete account", "/account/apps/remove", 'name="allow" value="0"']) assert.ok(!offHtml.includes(gone), `still no “${gone}”`);
		assert.equal((await call("/account/apps/highlight", { jar, form: { form, id: allowIds[0], allow: "1" } })).status, 303);
		assert.deepEqual(await offered(tokens.access_token), ALL_TOOLS);
		const onHtml = await (await call("/account", { jar })).text();
		assert.ok(!onHtml.includes("Allow highlights") && !onHtml.includes("Stop highlights"));
		assert.equal((await call("/account/apps/highlight", { jar, form: { form, id: allowIds[0], allow: "0" } })).status, 403);
		assert.deepEqual(await offered(tokens.access_token), ALL_TOOLS);
		assert.equal((await grantIds()).length, 2);

		// An ordinary account is not answered from sample pages.
		assert.match(toolText(await (await mcp(ordinaryTokens.access_token, toolCall("list_open_tabs"))).json()), /No browser is connected to this Onhand account/);

		// Turned off again: no way in by password.
		await setEnv({});
		assert.equal((await call("/signin/review")).status, 404);
		assert.equal((await call("/signin/review", { form: { email: "review@example.com", password } })).status, 404);
	});

	await test("OpenAI's domain check is answered with the token alone, as plain text, and only when one is set", async () => {
		const path = "/.well-known/openai-apps-challenge";
		assert.equal((await call(path)).status, 404);
		// Something that is not a token is not served.
		await setEnv({ OPENAI_APPS_CHALLENGE: "<b>not a token</b>" });
		assert.equal((await call(path)).status, 404);

		const token = "-abc_DEF-0123456789-xyz";
		await setEnv({ OPENAI_APPS_CHALLENGE: token });
		const answer = await call(path);
		assert.equal(answer.status, 200);
		assert.match(answer.headers.get("content-type"), /^text\/plain/);
		assert.equal(await answer.text(), token);
		const head = await call(path, { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(await head.text(), "");
		assert.equal((await call(path, { body: {} })).status, 405);
		// Only that address: sign-in and the tools are as they were.
		assert.equal((await call("/.well-known/openai-apps-challenge/more")).status, 404);

		await setEnv({});
		assert.equal((await call(path)).status, 404);
	});

	// --- What is stored and counted -----------------------------------------------------------------

	await test("the database holds hashes, not secrets: no session cookie, sign-in code, browser key or grant is stored as it was given out", async () => {
		const person = await signIn("stored@example.com");
		const browser = await connectBrowser(person.jar, "Chrome on macOS");
		const db = await mf.getD1Database("ACCOUNTS_DB");
		const dump = JSON.stringify(await Promise.all(["users", "sessions", "email_codes", "browsers", "link_grants", "daily_counts"].map(async (table) => (await db.prepare(`SELECT * FROM ${table}`).all()).results)));
		for (const secret of [person.jar.cookies.get("__Host-onhand-session"), person.code, browser.browserKey, browser.grant, browser.verifier]) assert.ok(secret && !dump.includes(secret), "a secret is stored only as a hash");
		assert.ok(dump.includes("stored@example.com"));
		neverCounted.push("stored@example.com", browser.browserKey);
	});

	// --- Onhand Free's higher limit ---------------------------------------------------------

	await test("Onhand Free learns that a request comes from a signed-in browser, and one name for the account across its browsers, from a signature and never the key", async () => {
		const ask = async (browserId, proof) => (await call("/fixture/usage-account", { body: { browserId, proof } })).json();
		const keyHash = async (key) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))).toString("hex");
		const today = usageDay();

		const person = await signIn("usage-reader@example.com");
		const laptop = await connectBrowser(person.jar, "Chrome on macOS");
		const desktop = await connectBrowser(person.jar, "Firefox on Windows");
		const other = await signIn("usage-other@example.com");
		const theirs = await connectBrowser(other.jar, "Edge on Windows");
		neverCounted.push(laptop.browserKey, desktop.browserKey, theirs.browserKey);

		const laptopProof = await usageProof(await keyHash(laptop.browserKey), laptop.browserId, today);
		const answer = await ask(laptop.browserId, laptopProof);
		assert.match(answer.account, /^[a-f0-9]{32}$/);
		assert.deepEqual(Object.keys(answer), ["account"], "the answer is the name and nothing else");
		// The name is not the account's id, its email or anything made from the email.
		const row = await (await mf.getD1Database("ACCOUNTS_DB")).prepare("SELECT id FROM users WHERE email = ?").bind("usage-reader@example.com").first();
		assert.notEqual(answer.account, row.id);

		// The same person's other browser gives the same name; another person's, another.
		assert.deepEqual(await ask(desktop.browserId, await usageProof(await keyHash(desktop.browserKey), desktop.browserId, today)), answer);
		const theirAnswer = await ask(theirs.browserId, await usageProof(await keyHash(theirs.browserKey), theirs.browserId, today));
		assert.match(theirAnswer.account, /^[a-f0-9]{32}$/);
		assert.notEqual(theirAnswer.account, answer.account);

		// A clock a day off still passes; two days does not.
		for (const day of [today - 1, today + 1]) assert.deepEqual(await ask(laptop.browserId, await usageProof(await keyHash(laptop.browserKey), laptop.browserId, day)), answer);
		for (const day of [today - 2, today + 2]) assert.equal(await ask(laptop.browserId, await usageProof(await keyHash(laptop.browserKey), laptop.browserId, day)), null);

		// One browser's signature is not another's, the key itself is not a
		// signature, and nothing malformed is looked up.
		assert.equal(await ask(desktop.browserId, laptopProof), null);
		assert.equal(await ask(laptop.browserId, await usageProof(laptop.browserKey, laptop.browserId, today)), null, "signed with the key, not its hash");
		assert.equal(await ask(laptop.browserId, await keyHash(laptop.browserKey)), null, "the key's hash alone is not a signature");
		for (const [browserId, proof] of [["", laptopProof], [laptop.browserId, ""], [laptop.browserId, "zz"], ["0".repeat(32), laptopProof], [laptop.browserId.toUpperCase(), laptopProof], [null, null]]) assert.equal(await ask(browserId, proof), null);

		// Signed out, the browser no longer counts as signed in.
		const out = await call("/account/browser/signout", { body: { browserId: laptop.browserId, browserKey: laptop.browserKey }, headers: { origin: EXTENSION_ORIGIN } });
		assert.equal(out.status, 200);
		assert.equal(await ask(laptop.browserId, laptopProof), null);
		assert.deepEqual(await ask(desktop.browserId, await usageProof(await keyHash(desktop.browserKey), desktop.browserId, today)), answer);

		// No address on the internet answers this question.
		for (const path of ["/account/usage", "/usage", "/account/browser/usage-pass"]) {
			const response = await call(path, { body: { browserId: desktop.browserId, proof: laptopProof }, headers: { origin: EXTENSION_ORIGIN } });
			assert.equal(response.status, 404);
		}
	});

	await test("a sign-in started only for the higher limit says so, and says that no chat app can read the pages", async () => {
		const person = await signIn("usage-page@example.com");
		const base = { challenge: await s256(randomToken()), state: randomHex(), name: "Firefox on macOS" };
		const forUsage = await (await call(`/account/connect-browser?${new URLSearchParams({ ...base, for: "usage" })}`, { jar: person.jar })).text();
		assert.match(forUsage, /Onhand Free in this browser \(<strong>Firefox on macOS<\/strong>\) gets the higher daily limit/);
		assert.match(forUsage, /does not let any chat app read your pages/);
		assert.doesNotMatch(forUsage, /will be able to read the pages/);
		assert.match(forUsage, /name="decision" value="connect"/);
		assert.match(forUsage, /name="decision" value="cancel"/);

		// Anything else is the usual page, which promises both.
		for (const extra of [{}, { for: "connect" }, { for: "USAGE" }]) {
			const usual = await (await call(`/account/connect-browser?${new URLSearchParams({ ...base, ...extra })}`, { jar: person.jar })).text();
			assert.match(usual, /will be able to read the pages open in this browser/);
			assert.match(usual, /also gets the higher daily limit/);
			assert.doesNotMatch(usual, /does not let any chat app/);
		}

		// The page signed out first keeps the word through the sign-in.
		const query = new URLSearchParams({ ...base, for: "usage" });
		const first = await call(`/account/connect-browser?${query}`);
		assert.equal(first.headers.get("location"), `/signin?next=${encodeURIComponent(`/account/connect-browser?${query}`)}`);
	});

	await test("the counters for the account way in hold only fixed words, a country and a duration: no token, address, account, browser or page text", async () => {
		const all = await points();
		const account = all.filter((point) => point.blobs[6] === "account");
		const seen = new Set(account.map((point) => `${point.blobs[0]}:${point.blobs[3]}`));
		for (const expected of ["mcp:unauthorized", "mcp:ok", "mcp:not_connected", "mcp:no_browser", "mcp:source_links", "mcp:insufficient_scope", "mcp:bad_request", "socket:connected", "socket:proof_failed", "socket:replaced", "socket:signed_out", "socket:forbidden_origin", "socket:bad_request"]) {
			assert.ok(seen.has(expected), `${expected} was counted`);
		}
		assert.ok(account.some((point) => point.blobs[4] === "claude" && point.blobs[2] === "read_open_page"));
		for (const point of all) {
			assert.equal(point.doubles.length, 1);
			const written = JSON.stringify(point);
			for (const secret of neverCounted) assert.equal(written.includes(secret), false, "a data point holds something it must not");
		}
	});

	await test("nothing in this run reached an outside address but the two stand-ins", async () => {
		assert.deepEqual([...new Set(outsideRequests)].sort(), ["GET https://chat.example/oauth/client.json", "POST https://oauth2.googleapis.com/token"]);
	});
} finally {
	await mf.dispose();
}

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed}/${results.length} connector account regressions passed`);
if (failed) process.exit(1);
