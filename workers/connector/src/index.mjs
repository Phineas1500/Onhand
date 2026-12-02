// Relay Worker for the Onhand connector. See wrangler.toml and
// connector/mcp-core.mjs. One Durable Object per pairing code holds that
// person's extension connection and forwards tool calls to it.
import { DurableObject } from "cloudflare:workers";
import {
	EXTENSION_PROOF_PREFIX,
	HOST_PROOF_PREFIX,
	PAIRING_CODE_PATTERN,
	TOOLS,
	clientLabel,
	handleRpcMessage,
	hmacHex,
	parseErrorResponse,
	randomHex,
	sameText,
} from "../../../connector/mcp-core.mjs";

const EXTENSION_ORIGIN_PATTERN = /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i;
const MAX_BODY_BYTES = 256 * 1024;
const CALL_TIMEOUT_MS = 45000;
const EXTENSION_WAIT_MS = 5000;
// A call waits for the extension only if one was connected this recently: a
// worker that is reconnecting is back within seconds. A pairing code no
// extension has used gets its answer at once, so a caller making codes up
// cannot keep objects running.
const EXTENSION_RECENT_MS = 60000;
const NOT_CONNECTED_TEXT =
	"Onhand's browser extension is not connected. Ask the person to open the browser where Onhand is installed and check that the connector is turned on in Onhand's settings, then try again.";

// Limits (the numbers themselves are in wrangler.toml, one binding each):
// - MCP_CALLER_LIMIT: requests to /mcp/<code> from one address. Generous,
//   because a chat app's servers share a few addresses among all its users.
// - SOCKET_CALLER_LIMIT: connections to /socket/<code> from one address. An
//   extension reconnects a few times a minute at most.
// - CODE_LIMIT: tool calls for one pairing code, whoever sends them. An
//   answer takes a handful; this stops an app stuck in a loop.
// The first two are checked before anything else is read or any object is
// reached, so made-up pairing codes cost one limiter lookup each.
const LIMIT_PERIOD_SECONDS = 60;
const CODE_LIMIT_TEXT = "Onhand received too many calls for this browser in a minute. Wait a minute, then try again.";
// A connection has this long to prove it holds the pairing code. One that
// has not is closed, so a caller that only opens connections cannot hold
// them, or the object behind them, open.
const UNPROVEN_SOCKET_MS = 10000;
// One browser holds one connection. A few more are allowed for the moments
// when a new one is replacing an old one.
const MAX_SOCKETS_PER_CODE = 4;

const json = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

// --- Counters ----------------------------------------------------------------
//
// Request logs stay off for this Worker (wrangler.toml): a request's address
// contains the pairing code. What is counted instead is one data point per
// /mcp request and per connection outcome, made only of the fixed words
// below, the caller's country and how long it took. Never the pairing code or
// anything derived from it, the caller's address, a page's text, title or
// address, a tool's arguments, or a name an app gave for itself.
const COUNTED_METHODS = new Set(["initialize", "server/discover", "ping", "tools/list", "tools/call"]);
const COUNTED_TOOLS = new Set(TOOLS.map((tool) => tool.name));
const COUNTED_OUTCOMES = new Set([
	// /mcp
	"ok",
	"tool_error",
	"not_connected",
	"timeout",
	"disconnected",
	"rate_limited_code",
	"rpc_error",
	"bad_json",
	"too_large",
	// both
	"rate_limited_caller",
	"bad_request",
	// /socket
	"forbidden_origin",
	"too_many_sockets",
	"connected",
	"proof_failed",
	"unproven_closed",
	"replaced",
]);
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
// How the Worker tells the object which country a connection came from.
const COUNTRY_HEADER = "x-onhand-country";

const countedMethod = (message) => {
	const method = message && typeof message === "object" && typeof message.method === "string" ? message.method : "";
	if (!method) return "";
	if (COUNTED_METHODS.has(method)) return method;
	return method.startsWith("notifications/") ? "notification" : "other";
};

const countedTool = (message) => {
	if (countedMethod(message) !== "tools/call") return "";
	const name = message.params && typeof message.params === "object" ? message.params.name : undefined;
	return COUNTED_TOOLS.has(name) ? name : "other";
};

// The app's family, from the name it gives for itself or its User-Agent.
// Only these three words are ever kept.
function countedApp(message, userAgent) {
	const params = message && typeof message === "object" && message.params && typeof message.params === "object" ? message.params : {};
	const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
	const label = clientLabel({ clientInfo: meta[CLIENT_INFO_META_KEY] ?? params.clientInfo, userAgent });
	if (label === "Claude" || label === "Claude Code") return "claude";
	if (label === "ChatGPT") return "chatgpt";
	return "other";
}

const countedCountry = (value) => (/^[A-Z0-9]{2}$/.test(String(value || "")) ? String(value) : "");

// A missing dataset is a no-op, and a failed write is never the request's.
function count(env, { kind, method = "", tool = "", outcome, app = "", country = "", ms = 0 }) {
	try {
		const dataset = env?.EVENTS;
		if (!dataset || typeof dataset.writeDataPoint !== "function") return;
		dataset.writeDataPoint({
			indexes: [kind === "socket" ? "socket" : "mcp"],
			blobs: [
				kind === "socket" ? "socket" : "mcp",
				COUNTED_METHODS.has(method) || method === "notification" || method === "other" ? method : "",
				COUNTED_TOOLS.has(tool) || tool === "other" ? tool : "",
				COUNTED_OUTCOMES.has(outcome) ? outcome : "other",
				app === "claude" || app === "chatgpt" || app === "other" ? app : "",
				countedCountry(country),
			],
			doubles: [Math.max(0, Math.round(Number(ms) || 0))],
		});
	} catch {}
}

// True when the caller is within the limit. A limiter that is not bound (a
// local run) or that fails does not stop anything.
async function withinLimit(limiter, key) {
	if (!limiter || typeof limiter.limit !== "function") return true;
	try {
		return (await limiter.limit({ key: String(key || "unknown") }))?.success !== false;
	} catch {
		return true;
	}
}

const tooManyRequests = () => json({ error: "Too many requests. Try again in a minute." }, 429, { "retry-after": String(LIMIT_PERIOD_SECONDS) });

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

// The body is cut off at the limit instead of being read whole and measured.
async function readLimitedText(request, maxBytes) {
	if (Number(request.headers.get("content-length")) > maxBytes) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

export default {
	async fetch(request, env) {
		const started = Date.now();
		const url = new URL(request.url);
		if (url.pathname === "/go") {
			if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405, { allow: "GET, HEAD" });
			return markLinkPage(request);
		}
		const route = /^\/(socket|mcp)\/([^/]*)$/.exec(url.pathname);
		if (!route) return json({ error: "Not found" }, 404);
		const [, kind, token] = route;
		const country = request.cf?.country;
		const caller = request.headers.get("cf-connecting-ip") || "unknown";
		// What this request came to, for the counters.
		const done = (response, outcome, fields = {}) => {
			count(env, { kind, outcome, country, ms: Date.now() - started, ...fields });
			return response;
		};
		if (!PAIRING_CODE_PATTERN.test(token)) return done(json({ error: "Not found" }, 404), "bad_request");

		if (kind === "socket") {
			if (!(await withinLimit(env.SOCKET_CALLER_LIMIT, caller))) return done(tooManyRequests(), "rate_limited_caller");
			if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return done(json({ error: "Expected a WebSocket" }, 426), "bad_request");
			if (!EXTENSION_ORIGIN_PATTERN.test(request.headers.get("origin") || "")) return done(json({ error: "Forbidden" }, 403), "forbidden_origin");
			// The object's name is a hash, so the pairing code is not an object id.
			// It counts what becomes of the connection itself, and is told the
			// caller's country for that (whatever the caller put in this header
			// is replaced).
			const forwarded = new Request(request, { headers: new Headers(request.headers) });
			forwarded.headers.set(COUNTRY_HEADER, countedCountry(country));
			return env.CONNECTOR_RELAY.get(env.CONNECTOR_RELAY.idFromName(await sha256Hex(token))).fetch(forwarded);
		}

		if (!(await withinLimit(env.MCP_CALLER_LIMIT, caller))) return done(tooManyRequests(), "rate_limited_caller");
		// The MCP endpoint takes POST only: no session, no stream to open.
		if (request.method !== "POST") return done(json({ error: "Method not allowed" }, 405, { allow: "POST" }), "bad_request");
		const text = await readLimitedText(request, MAX_BODY_BYTES);
		if (text === null) return done(json({ error: "Request too large" }, 413), "too_large");
		let message;
		try {
			message = JSON.parse(text);
		} catch {
			return done(json(parseErrorResponse(), 400), "bad_json");
		}
		const headers = Object.fromEntries([...request.headers].map(([name, value]) => [name.toLowerCase(), value]));
		const fields = { method: countedMethod(message), tool: countedTool(message), app: countedApp(message, headers["user-agent"]) };
		// Set when the request reaches a tool call: what became of it.
		let callOutcome = "";
		const { response, status } = await handleRpcMessage(message, {
			headers,
			callExtension: async (tool, args, meta) => {
				const name = await sha256Hex(token);
				if (!(await withinLimit(env.CODE_LIMIT, name))) {
					callOutcome = "rate_limited_code";
					return { text: CODE_LIMIT_TEXT, isError: true };
				}
				const answer = await env.CONNECTOR_RELAY.get(env.CONNECTOR_RELAY.idFromName(name)).callExtension(tool, args, String(meta?.client || ""));
				callOutcome = COUNTED_OUTCOMES.has(answer?.outcome) ? answer.outcome : answer?.isError ? "tool_error" : "ok";
				return { text: answer?.text, isError: answer?.isError };
			},
		});
		// A tool call that never reached the browser (an unknown tool, bad
		// arguments) is answered as a tool error or a protocol error.
		const outcome = callOutcome || (response?.error ? "rpc_error" : response?.result?.isError ? "tool_error" : "ok");
		return done(json(response, status), outcome, fields);
	},
};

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
		if (outcome) count(this.env, { kind: "socket", outcome, country: state.country, ms: Date.now() - (Number(state.openedAt) || Date.now()) });
		try {
			socket.close(code, reason);
		} catch {}
	}

	// The extension connecting. It proves it holds the pairing code the same
	// way it does to the local program, so the extension has one code path.
	async fetch(request) {
		const country = countedCountry(request.headers.get(COUNTRY_HEADER));
		if (this.openSockets().length >= MAX_SOCKETS_PER_CODE) {
			count(this.env, { kind: "socket", outcome: "too_many_sockets", country });
			return json({ error: "Too many connections for this pairing code. Try again in a moment." }, 429, { "retry-after": "10" });
		}
		const token = new URL(request.url).pathname.split("/").pop();
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		const nonce = randomHex();
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment({ token, nonce, ready: false, openedAt: Date.now(), country });
		// The alarm closes this connection if it has not proved the code by then.
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + UNPROVEN_SOCKET_MS);
		server.send(JSON.stringify({ type: "challenge", nonce }));
		return new Response(null, { status: 101, webSocket: client });
	}

	// Closes the connections that have had their time and not proved the
	// pairing code, and comes back for any that still have time left.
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
			if (!sameText(message.proof, await hmacHex(state.token, `${EXTENSION_PROOF_PREFIX}${state.nonce}`))) return this.closeSocket(socket, 4003, "Pairing code does not match", "proof_failed");
			socket.serializeAttachment({ ...state, ready: true });
			this.lastReadyAt = Date.now();
			count(this.env, { kind: "socket", outcome: "connected", country: state.country, ms: Date.now() - (Number(state.openedAt) || Date.now()) });
			socket.send(JSON.stringify({ type: "ready", proof: await hmacHex(state.token, `${HOST_PROOF_PREFIX}${message.nonce}`) }));
			for (const other of this.openSockets()) {
				if (other === socket) continue;
				this.closeSocket(other, 4000, "Replaced by a newer connection", other.deserializeAttachment()?.ready ? "replaced" : "unproven_closed");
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
		// The other side went away before proving the code. (One this object
		// closed was counted then.)
		else if (!state.closed) count(this.env, { kind: "socket", outcome: "unproven_closed", country: state.country, ms: Date.now() - (Number(state.openedAt) || Date.now()) });
		for (const [id, pending] of this.pending) {
			if (pending.socket !== socket) continue;
			this.pending.delete(id);
			pending.resolve({ text: "The browser disconnected before it answered. Try again.", isError: true, outcome: "disconnected" });
		}
	}

	readySocket() {
		return this.openSockets().find((socket) => socket.deserializeAttachment()?.ready) || null;
	}

	// Called by the Worker for each tools/call.
	// `client` is the name the calling app gave for itself, for display.
	// The answer's `outcome`, when set, says why there is no answer from the
	// browser; the Worker counts it and does not pass it on.
	async callExtension(tool, args, client = "") {
		let socket = this.readySocket();
		const waitMs = Date.now() - this.lastReadyAt < EXTENSION_RECENT_MS ? EXTENSION_WAIT_MS : 0;
		for (let waited = 0; !socket && waited < waitMs; waited += 250) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			socket = this.readySocket();
		}
		if (!socket) return { text: NOT_CONNECTED_TEXT, isError: true, outcome: "not_connected" };
		const id = crypto.randomUUID();
		return await new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				resolve({ text: "The browser took too long to answer. Try again.", isError: true, outcome: "timeout" });
			}, CALL_TIMEOUT_MS);
			this.pending.set(id, {
				socket,
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
			});
			socket.send(JSON.stringify({ type: "call", id, tool, args, client }));
		});
	}
}
