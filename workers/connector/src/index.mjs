// Relay Worker for the Onhand connector. See wrangler.toml and
// connector/mcp-core.mjs.
//
// The way in is an Onhand account: /mcp with an OAuth token
// (src/account-routes.mjs). One Durable Object per account holds the
// connections of the browsers signed in to it. It is served only when its
// storage is bound (wrangler.toml).
//
// Being phased out: a pasted link, /mcp/<pairing code>, which Onhand 0.5.0
// gave its readers before there were accounts. One Durable Object per
// pairing code holds that browser's connection and forwards tool calls to
// it. Later extensions neither make nor answer such a link. While
// PASTED_LINKS is "on" (wrangler.toml) the relay still serves the ones in
// use; once it is "retired" a link answers every tool call with what to do
// instead, and no browser can connect for one.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { EXTENSION_PROOF_PREFIX, HOST_PROOF_PREFIX, PAIRING_CODE_PATTERN, hmacHex, randomHex, sameText } from "../../../connector/mcp-core.mjs";
import { accountsFetch, accountsReady } from "./account-routes.mjs";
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
	sha256Hex,
	tooManyRequests,
	withinLimit,
} from "./common.mjs";
import { usageAccount } from "./usage.mjs";

const CALL_TIMEOUT_MS = 45000;
const EXTENSION_WAIT_MS = 5000;
// A call waits for the extension only if one was connected this recently: a
// worker that is reconnecting is back within seconds. A pairing code no
// extension has used gets its answer at once, so a caller making codes up
// cannot keep objects running.
const EXTENSION_RECENT_MS = 60000;
// A connection can go away without either end being told: a network change, a
// computer put to sleep. The extension pings every 20 s, so one that has been
// quiet this long has missed two. It may still be there (a computer that just
// woke, a busy browser, a slow line), so it is asked before it is given a
// call. It has until a minute after it was last heard to answer, and never
// less than a reconnecting browser gets.
const QUIET_SOCKET_MS = 50000;
const SILENT_SOCKET_MS = 60000;
// What takes a pasted link's place, for the model to pass on.
const ADD_AGAIN_STEPS =
	"remove this connector from this app and add Onhand again with the address https://connect.useonhand.com/mcp, signing in to the same Onhand account when asked. Steps: https://useonhand.com/use-onhand-with-chatgpt-and-claude.html";
const SIGN_IN_STEPS = `open Onhand's side panel, open its menu and choose Sign in; then ${ADD_AGAIN_STEPS}`;
// A link whose browser is not connected. It is either Onhand 0.5.0 with its
// browser closed or its switch off, or a newer Onhand, which never connects
// for a link. The relay cannot tell which, and guessing would send people on
// 0.5.0 looking for a Sign in they do not have, so what the person sees in
// Onhand's menu decides: only the newer one has an Account row. That keeps
// this true before the release that has Sign in as well as after it.
const NOT_CONNECTED_TEXT = `Onhand's browser extension is not connected through this connector's private link. Ask the person to open the browser where Onhand is installed and look at the menu at the top of Onhand's side panel. If that menu has an Account row, their Onhand connects chat apps through an Onhand account and no longer through a private link: ask them to choose Sign in there, then ${ADD_AGAIN_STEPS} If the menu has no Account row, ask them to check that the connector is turned on in Onhand's settings, under “Other AI apps”, then try again.`;
const LINK_RETIRED_TEXT = `This Onhand connector uses a private link, and private links no longer work: Onhand now connects chat apps through an Onhand account. Ask the person to update the Onhand extension, then ${SIGN_IN_STEPS}`;
// True once pasted links are switched off (PASTED_LINKS in wrangler.toml).
const pastedLinksRetired = (env) => String(env?.PASTED_LINKS || "on").toLowerCase() === "retired";
// A call that was sent and not answered may have been carried out. Reading
// again changes nothing. The same highlights sent again are the ones already
// made (reuseExisting and recordConnectorMarks in the extension), while
// reworded ones would be made beside them, so the app is told which to send.
const unansweredText = (what, tool) =>
	tool === "highlight_on_page"
		? `The browser ${what}, so these highlights may have been made already. Sending exactly the same ones again right away gives their links and does not make them twice.`
		: `The browser ${what}. Try again.`;
const ACCOUNT_NOT_CONNECTED_TEXT =
	"No browser is connected to this Onhand account right now. Ask the person to open the browser where Onhand is installed, open Onhand's menu and check that its Account row shows them signed in, then try again.";
// A connection is there and nothing is heard on it. The browser may also have
// left it behind before it was signed out or updated, so the texts end with what
// to check.
const SILENT = "The browser with Onhand is not answering right now. It may be asleep, or its network may have changed. Try again in a few seconds. If it still does not answer";
const SILENT_TEXT = `${SILENT}: ${NOT_CONNECTED_TEXT}`;
const ACCOUNT_SILENT_TEXT = `${SILENT}, ask the person to check that the browser is open and online, and that the Account row in Onhand's menu shows them signed in.`;

// Limits (the numbers themselves are in wrangler.toml, one binding each):
// - MCP_CALLER_LIMIT: requests to an MCP endpoint from one address. Generous,
//   because a chat app's servers share a few addresses among all its users.
// - SOCKET_CALLER_LIMIT: connections to /socket from one address. An
//   extension reconnects a few times a minute at most.
// - CODE_LIMIT: tool calls for one pairing code or one account, whoever sends
//   them. An answer takes a handful; this stops an app stuck in a loop.
// The first two are checked before anything else is read or any object is
// reached, so made-up pairing codes cost one limiter lookup each.
// A connection has this long to prove it holds the pairing code or the
// browser's key. One that has not is closed, so a caller that only opens
// connections cannot hold them, or the object behind them, open.
const UNPROVEN_SOCKET_MS = 10000;
// One browser holds one connection. A few more are allowed for the moments
// when a new one is replacing an old one. An account has several browsers.
const MAX_SOCKETS_PER_CODE = 4;
const MAX_SOCKETS_PER_ACCOUNT = 16;

// Each highlight Onhand makes for a chat app comes with a link to this page,
// with the highlight's name after the "#" (browsers never send that part to a
// server, so the relay does not learn which highlight). The extension in the
// person's browser sees the address open, shows the highlight in its own tab
// and closes this page. Anyone else sees the text below.
const MARK_LINK_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Onhand highlight</title>
<style>
	:root { color-scheme: light dark; }
	body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 16px/1.5 system-ui, sans-serif; background: Canvas; color: CanvasText; }
	main { max-width: 30rem; padding: 2rem; }
	h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
	p { margin: 0 0 0.75rem; }
</style>
</head>
<body>
<main>
	<h1>This link opens a highlight made with Onhand</h1>
	<p>It works in the browser where the highlight was made, with the Onhand extension turned on. There, Onhand switches to the page and shows the passage.</p>
	<p>If you are in that browser and still see this, the highlight is no longer saved. Ask for it again in your chat.</p>
</main>
</body>
</html>
`;

const markLinkPage = (request) =>
	new Response(request.method === "HEAD" ? null : MARK_LINK_PAGE, {
		status: 200,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "public, max-age=3600",
			"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
			"x-robots-tag": "noindex",
		},
	});

// OpenAI's check that this address is Onhand's, for ChatGPT's plugin
// directory: the token its portal gave for this address, alone, as plain
// text. Anyone can fetch it, so it is a plain setting and not a secret.
const OPENAI_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";
const OPENAI_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function openAiChallenge(request, env) {
	const token = String(env.OPENAI_APPS_CHALLENGE || "");
	if (!OPENAI_CHALLENGE_PATTERN.test(token)) return json({ error: "Not found" }, 404);
	if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405, { allow: "GET, HEAD" });
	return new Response(request.method === "HEAD" ? null : token, {
		status: 200,
		headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-robots-tag": "noindex" },
	});
}

export default {
	async fetch(request, env, ctx) {
		const started = Date.now();
		const url = new URL(request.url);
		if (url.pathname === OPENAI_CHALLENGE_PATH) return openAiChallenge(request, env);
		if (url.pathname === "/go") {
			if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405, { allow: "GET, HEAD" });
			return markLinkPage(request);
		}
		// A pasted link's two addresses. Everything else belongs to accounts.
		const route = /^\/(socket|mcp)\/([^/]*)$/.exec(url.pathname);
		if (!route) return accountsReady(env) ? accountsFetch(request, env, ctx) : json({ error: "Not found" }, 404);
		const [, kind, token] = route;
		const country = request.cf?.country;
		const caller = request.headers.get("cf-connecting-ip") || "unknown";
		// What this request came to, for the counters.
		const done = (response, outcome, fields = {}) => {
			count(env, { kind, outcome, country, ms: Date.now() - started, via: "link", ...fields });
			return response;
		};
		if (!PAIRING_CODE_PATTERN.test(token)) return done(json({ error: "Not found" }, 404), "bad_request");
		const retired = pastedLinksRetired(env);

		if (kind === "socket") {
			if (!(await withinLimit(env.SOCKET_CALLER_LIMIT, caller))) return done(tooManyRequests(), "rate_limited_caller");
			// Refused here, before any object is reached. An extension from
			// before accounts keeps asking, a few times a minute at most.
			if (retired) return done(json({ error: "Private connector links have been retired. Update Onhand and sign in under Other AI apps." }, 410), "retired");
			if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return done(json({ error: "Expected a WebSocket" }, 426), "bad_request");
			if (!EXTENSION_ORIGIN_PATTERN.test(request.headers.get("origin") || "")) return done(json({ error: "Forbidden" }, 403), "forbidden_origin");
			// The object's name is a hash, so the pairing code is not an object id.
			// It counts what becomes of the connection itself, and is told the
			// caller's country for that (whatever the caller put in these headers
			// is replaced).
			const forwarded = new Request(request, { headers: new Headers(request.headers) });
			forwarded.headers.set(COUNTRY_HEADER, countedCountry(country));
			forwarded.headers.set(MODE_HEADER, "link");
			forwarded.headers.delete(BROWSER_HEADER);
			forwarded.headers.delete(KEY_HASH_HEADER);
			return env.CONNECTOR_RELAY.get(env.CONNECTOR_RELAY.idFromName(await sha256Hex(token))).fetch(forwarded);
		}

		if (!(await withinLimit(env.MCP_CALLER_LIMIT, caller))) return done(tooManyRequests(), "rate_limited_caller");
		const name = await sha256Hex(token);
		// A retired link still speaks the protocol, so the app stays connected
		// and its model can read, on the first tool call, what to do instead.
		// Nothing is passed to any browser.
		if (retired) return answerMcp(request, env, { objectName: name, limitKey: name, done, answerCall: async () => ({ text: LINK_RETIRED_TEXT, isError: true, outcome: "retired" }) });
		return answerMcp(request, env, { objectName: name, limitKey: name, done });
	},
};

// What Onhand Free may ask this Worker, over a service binding and nowhere
// else: whether a request comes from a signed-in browser (src/usage.mjs).
export class UsageAccounts extends WorkerEntrypoint {
	async account(browserId, proof) {
		return accountsReady(this.env) ? await usageAccount(this.env.ACCOUNTS_DB, browserId, proof) : null;
	}
}

// One of these per pairing code (a pasted link) and one per account. It holds
// the connections of the browsers behind it and passes tool calls to them.
export class ConnectorRelay extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.pending = new Map();
		this.lastReadyAt = 0;
		// The extension's keepalive is answered without waking this object.
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	// Connections this object still counts: one it has closed stays in the
	// runtime's list until the other side has answered the close.
	openSockets() {
		return this.ctx.getWebSockets().filter((socket) => !socket.deserializeAttachment()?.closed);
	}

	// Closes a connection from this side and counts why, once.
	closeSocket(socket, code, reason, outcome) {
		const state = socket.deserializeAttachment() || {};
		if (state.closed) return;
		try {
			socket.serializeAttachment({ ...state, closed: true });
		} catch {}
		if (outcome) count(this.env, { kind: "socket", outcome, country: state.country, via: state.mode, ms: Date.now() - (Number(state.openedAt) || Date.now()) });
		try {
			socket.close(code, reason);
		} catch {}
		this.dropPending(socket);
	}

	// Ends the calls waiting on a connection that has ended or that this
	// object has closed: nothing it still says is listened to.
	dropPending(socket) {
		for (const [id, pending] of this.pending) {
			if (pending.socket !== socket) continue;
			this.pending.delete(id);
			pending.resolve({ text: unansweredText("disconnected before it answered", pending.tool), isError: true, outcome: "disconnected" });
		}
	}

	// The extension connecting. With a pasted link it proves it holds the
	// pairing code the same way it does to the local program, so the extension
	// has one code path. A signed-in browser sends its key, and this object is
	// told the key's hash by the Worker, which looked the browser up.
	async fetch(request) {
		const country = countedCountry(request.headers.get(COUNTRY_HEADER));
		const account = request.headers.get(MODE_HEADER) === "account";
		const mode = account ? "account" : "link";
		if (this.openSockets().length >= (account ? MAX_SOCKETS_PER_ACCOUNT : MAX_SOCKETS_PER_CODE)) {
			count(this.env, { kind: "socket", outcome: "too_many_sockets", country, via: mode });
			return json({ error: account ? "Too many connections for this account. Try again in a moment." : "Too many connections for this pairing code. Try again in a moment." }, 429, { "retry-after": "10" });
		}
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		const nonce = randomHex();
		this.ctx.acceptWebSocket(server);
		const who = account ? { browser: String(request.headers.get(BROWSER_HEADER) || ""), keyHash: String(request.headers.get(KEY_HASH_HEADER) || "") } : { token: new URL(request.url).pathname.split("/").pop() };
		server.serializeAttachment({ mode, ...who, nonce, ready: false, openedAt: Date.now(), country });
		// The alarm closes this connection if it has not proved itself by then.
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + UNPROVEN_SOCKET_MS);
		server.send(JSON.stringify({ type: "challenge", nonce }));
		return new Response(null, { status: 101, webSocket: client });
	}

	// Closes the connections that have had their time and not proved the
	// pairing code or key, and comes back for any that still have time left.
	async alarm() {
		const now = Date.now();
		let next = 0;
		for (const socket of this.openSockets()) {
			const state = socket.deserializeAttachment() || {};
			if (state.ready) continue;
			const due = (Number(state.openedAt) || 0) + UNPROVEN_SOCKET_MS;
			if (due <= now) this.closeSocket(socket, 4004, "Pairing proof not received in time", "unproven_closed");
			else next = next ? Math.min(next, due) : due;
		}
		if (next) await this.ctx.storage.setAlarm(next);
	}

	// What a connection must send before it is used, and the answer that
	// proves this end to it. Returns the proof for the answer, or null.
	async checkProof(state, message) {
		if (state.mode === "account") {
			// The key itself, over TLS: only its hash is kept on this side.
			if (typeof message.key !== "string" || !state.keyHash || !sameText(await sha256Hex(message.key), state.keyHash)) return null;
			return hmacHex(message.key, `${HOST_PROOF_PREFIX}${message.nonce}`);
		}
		if (!sameText(message.proof, await hmacHex(state.token, `${EXTENSION_PROOF_PREFIX}${state.nonce}`))) return null;
		return hmacHex(state.token, `${HOST_PROOF_PREFIX}${message.nonce}`);
	}

	async webSocketMessage(socket, raw) {
		if (typeof raw !== "string") return;
		let message;
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		const state = socket.deserializeAttachment() || {};
		if (state.closed) return;
		if (!state.ready) {
			if (message?.type !== "auth" || typeof message.nonce !== "string") return this.closeSocket(socket, 4002, "Expected pairing proof", "proof_failed");
			const proof = await this.checkProof(state, message);
			if (!proof) return this.closeSocket(socket, 4003, state.mode === "account" ? "Browser key does not match" : "Pairing code does not match", "proof_failed");
			socket.serializeAttachment({ ...state, ready: true, readyAt: Date.now() });
			this.lastReadyAt = Date.now();
			count(this.env, { kind: "socket", outcome: "connected", country: state.country, via: state.mode, ms: Date.now() - (Number(state.openedAt) || Date.now()) });
			socket.send(JSON.stringify({ type: "ready", proof }));
			for (const other of this.openSockets()) {
				if (other === socket) continue;
				const theirs = other.deserializeAttachment() || {};
				// An account keeps one connection for each of its browsers.
				if (state.mode === "account" && theirs.ready && theirs.browser !== state.browser) continue;
				if (state.mode === "account" && !theirs.ready) continue;
				this.closeSocket(other, 4000, "Replaced by a newer connection", theirs.ready ? "replaced" : "unproven_closed");
			}
			return;
		}
		if (message?.type !== "result") return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		pending.resolve({ text: String(message.text || ""), isError: Boolean(message.isError) });
	}

	async webSocketClose(socket) {
		const state = socket.deserializeAttachment() || {};
		if (state.ready) this.lastReadyAt = Date.now();
		// The other side went away before proving itself. (One this object
		// closed was counted then.)
		else if (!state.closed) count(this.env, { kind: "socket", outcome: "unproven_closed", country: state.country, via: state.mode, ms: Date.now() - (Number(state.openedAt) || Date.now()) });
		this.dropPending(socket);
	}

	// The connections that can take a call, the newest first.
	readySockets() {
		const readyAt = (socket) => Number(socket.deserializeAttachment()?.readyAt) || 0;
		return this.openSockets()
			.filter((socket) => socket.deserializeAttachment()?.ready)
			.sort((left, right) => readyAt(right) - readyAt(left));
	}

	// How long ago a connection was last heard: its latest ping (answered
	// without waking this object), or when it proved itself.
	quietMs(socket) {
		return Date.now() - Math.max(Number(this.ctx.getWebSocketAutoResponseTimestamp(socket)) || 0, Number(socket.deserializeAttachment()?.readyAt) || 0);
	}

	isQuiet(socket) {
		return this.quietMs(socket) > QUIET_SOCKET_MS;
	}

	// Asks a quiet connection for a sign of life. Every version of the
	// extension answers a tool it does not have by saying so, and does
	// nothing else.
	async isThere(socket) {
		try {
			const { outcome } = await this.sendCall(socket, "ping", {}, "", Math.max(SILENT_SOCKET_MS - this.quietMs(socket), EXTENSION_WAIT_MS));
			return !outcome || (outcome === "timeout" && !this.isQuiet(socket));
		} catch {
			return false;
		}
	}

	// The connection a call goes to, or null. An account with several browsers
	// open is answered by the one that connected most recently.
	async answeringSocket() {
		const answers = new Map();
		for (;;) {
			const sockets = this.readySockets().filter((socket) => answers.get(socket) !== false);
			const newest = sockets[0];
			if (!newest || !this.isQuiet(newest) || answers.get(newest) === true) return newest || null;
			// All the quiet ones at once, so that several take no longer than one.
			for (const socket of sockets) if (this.isQuiet(socket) && !answers.has(socket)) answers.set(socket, this.isThere(socket));
			// Then the list again: another browser may have connected meanwhile.
			answers.set(newest, await answers.get(newest));
		}
	}

	// Sends a call down a connection and waits for its answer.
	sendCall(socket, tool, args, client, waitMs) {
		const id = crypto.randomUUID();
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				resolve({ text: unansweredText("took too long to answer", tool), isError: true, outcome: "timeout" });
			}, waitMs);
			this.pending.set(id, {
				socket,
				tool,
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
			});
			socket.send(JSON.stringify({ type: "call", id, tool, args, client }));
		});
	}

	// Called by the Worker for each tools/call.
	// `client` is the name the calling app gave for itself, for display.
	// The answer's `outcome`, when set, says why there is no answer from the
	// browser; the Worker counts it and does not pass it on.
	async callExtension(tool, args, client = "", { account = false } = {}) {
		let socket = await this.answeringSocket();
		const waitMs = Date.now() - this.lastReadyAt < EXTENSION_RECENT_MS ? EXTENSION_WAIT_MS : 0;
		for (let waited = 0; !socket && waited < waitMs; waited += 250) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			socket = this.readySockets().find((candidate) => !this.isQuiet(candidate));
		}
		if (!socket) {
			const silent = this.readySockets().length > 0;
			const text = account ? (silent ? ACCOUNT_SILENT_TEXT : ACCOUNT_NOT_CONNECTED_TEXT) : silent ? SILENT_TEXT : NOT_CONNECTED_TEXT;
			return { text, isError: true, outcome: "not_connected" };
		}
		return await this.sendCall(socket, tool, args, client, CALL_TIMEOUT_MS);
	}

	// Called by the Worker when a browser is signed out or removed from its
	// account (`browser` is its id), or when the account is deleted (no id).
	async dropBrowsers(browser = "") {
		for (const socket of this.openSockets()) {
			const state = socket.deserializeAttachment() || {};
			if (state.mode !== "account") continue;
			if (browser && state.browser !== browser) continue;
			this.closeSocket(socket, 4005, "Signed out", "signed_out");
		}
	}
}
