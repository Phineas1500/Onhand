// What the relay's two ways in share: answers, limits, counters, and the
// handling of one MCP request. src/index.mjs serves the pasted link
// (/mcp/<pairing code>); src/account-routes.mjs serves the signed-in endpoint
// (/mcp with an OAuth token).
import { TOOLS, clientLabel, handleRpcMessage, parseErrorResponse } from "../../../connector/mcp-core.mjs";

export const EXTENSION_ORIGIN_PATTERN = /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i;
export const MAX_BODY_BYTES = 256 * 1024;
export const LIMIT_PERIOD_SECONDS = 60;
export const CODE_LIMIT_TEXT = "Onhand received too many calls for this browser in a minute. Wait a minute, then try again.";

// How the Worker tells a relay object about a connection: which country it
// came from and, for a signed-in browser, which browser it is and the hash of
// its key. Whatever a caller put in these headers is replaced.
export const COUNTRY_HEADER = "x-onhand-country";
export const MODE_HEADER = "x-onhand-mode";
export const BROWSER_HEADER = "x-onhand-browser";
export const KEY_HASH_HEADER = "x-onhand-key-hash";

export const json = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export const tooManyRequests = () => json({ error: "Too many requests. Try again in a minute." }, 429, { "retry-after": String(LIMIT_PERIOD_SECONDS) });

// --- Counters ----------------------------------------------------------------
//
// Request logs stay off for this Worker (wrangler.toml): a pasted link's
// address contains the pairing code. What is counted instead is one data
// point per MCP request and per connection outcome, made only of the fixed
// words below, the caller's country and how long it took. Never a pairing
// code, an account, an email address or anything derived from them, the
// caller's address, a page's text, title or address, a tool's arguments, or a
// name an app gave for itself.
const COUNTED_METHODS = new Set(["initialize", "server/discover", "ping", "tools/list", "tools/call"]);
const COUNTED_TOOLS = new Set(TOOLS.map((tool) => tool.name));
export const COUNTED_OUTCOMES = new Set([
	// MCP requests
	"ok",
	"tool_error",
	"not_connected",
	// an account that has no browser at all: Onhand is not installed yet, or
	// was never signed in
	"no_browser",
	// Public source links returned without a connected browser.
	"source_links",
	"timeout",
	"disconnected",
	"rate_limited_code",
	"rpc_error",
	"bad_json",
	"too_large",
	// MCP requests to the signed-in endpoint
	"unauthorized",
	"insufficient_scope",
	// both
	"rate_limited_caller",
	"bad_request",
	// a pasted link after pasted links were switched off
	"retired",
	// connections
	"forbidden_origin",
	"too_many_sockets",
	"connected",
	"proof_failed",
	"unproven_closed",
	"replaced",
	"signed_out",
]);
// Which way in: a pasted link, or an account.
const COUNTED_WAYS = new Set(["link", "account"]);
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";

export const countedMethod = (message) => {
	const method = message && typeof message === "object" && typeof message.method === "string" ? message.method : "";
	if (!method) return "";
	if (COUNTED_METHODS.has(method)) return method;
	return method.startsWith("notifications/") ? "notification" : "other";
};

export const countedTool = (message) => {
	if (countedMethod(message) !== "tools/call") return "";
	const name = message.params && typeof message.params === "object" ? message.params.name : undefined;
	return COUNTED_TOOLS.has(name) ? name : "other";
};

// The app's family, from the name it gives for itself or its User-Agent.
// Only these four words are ever kept.
export function countedApp(message, userAgent) {
	const params = message && typeof message === "object" && message.params && typeof message.params === "object" ? message.params : {};
	const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
	const label = clientLabel({ clientInfo: meta[CLIENT_INFO_META_KEY] ?? params.clientInfo, userAgent });
	if (label === "Claude" || label === "Claude Code") return "claude";
	if (label === "ChatGPT") return "chatgpt";
	if (label === "Gemini") return "gemini";
	return "other";
}

export const countedCountry = (value) => (/^[A-Z0-9]{2}$/.test(String(value || "")) ? String(value) : "");

// A missing dataset is a no-op, and a failed write is never the request's.
export function count(env, { kind, method = "", tool = "", outcome, app = "", country = "", ms = 0, via = "link" }) {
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
				app === "claude" || app === "chatgpt" || app === "gemini" || app === "other" ? app : "",
				countedCountry(country),
				COUNTED_WAYS.has(via) ? via : "link",
			],
			doubles: [Math.max(0, Math.round(Number(ms) || 0))],
		});
	} catch {}
}

// True when the caller is within the limit. A limiter that is not bound (a
// local run) or that fails does not stop anything.
export async function withinLimit(limiter, key) {
	if (!limiter || typeof limiter.limit !== "function") return true;
	try {
		return (await limiter.limit({ key: String(key || "unknown") }))?.success !== false;
	} catch {
		return true;
	}
}

// The body is cut off at the limit instead of being read whole and measured.
export async function readLimitedText(request, maxBytes) {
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

export async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

// Answers one POST to an MCP endpoint whose tool calls go to the relay object
// named `objectName`.
// - `limitKey` names what the per-minute limit on tool calls is counted for.
// - `done(response, outcome, fields)` counts the request and returns the response.
// - `refuse(message)`, when given, may return a response that ends the request
//   before anything is called (a token without the permission a tool needs).
// - `answerCall(tool, args, client)`, when given, answers tool calls itself
//   instead of a browser (the reviewers' demo account).
// - `whenNotConnected(tool, args)` may answer a validated call when there
//   was no browser to send it to.
// - `account` says the calls are for an account's browsers, for the wording of
//   the answer when none is connected.
// - `highlighting(use)`, when given, says whether this app may highlight
//   (connector/mcp-core.mjs, handleRpcMessage). An app that may not is not
//   offered the tool, and a highlight call from it is answered here.
export async function answerMcp(request, env, { objectName, limitKey, done, refuse, answerCall, whenNotConnected, highlighting, account = false }) {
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
	const refused = typeof refuse === "function" ? refuse(message) : null;
	if (refused) return done(refused.response, refused.outcome, fields);
	// Set when the request reaches a tool call: what became of it.
	let callOutcome = "";
	const { response, status, refused: notAllowed } = await handleRpcMessage(message, {
		headers,
		highlighting,
		callExtension: async (tool, args, meta) => {
			if (!(await withinLimit(env.CODE_LIMIT, limitKey))) {
				callOutcome = "rate_limited_code";
				return { text: CODE_LIMIT_TEXT, isError: true };
			}
			const client = String(meta?.client || "");
			let answer = typeof answerCall === "function" ? await answerCall(tool, args, client) : await env.CONNECTOR_RELAY.get(env.CONNECTOR_RELAY.idFromName(objectName)).callExtension(tool, args, client, { account });
			// Only fall back if nothing was sent. A timeout or a disconnect
			// mid-call might have left marks in the extension already.
			if (answer?.outcome === "not_connected" && typeof whenNotConnected === "function") answer = (await whenNotConnected(tool, args)) || answer;
			callOutcome = COUNTED_OUTCOMES.has(answer?.outcome) ? answer.outcome : answer?.isError ? "tool_error" : "ok";
			return { text: answer?.text, isError: answer?.isError };
		},
	});
	// A tool call that never reached the browser (an unknown tool, bad
	// arguments) is answered as a tool error or a protocol error.
	const outcome = callOutcome || (notAllowed ? "insufficient_scope" : response?.error ? "rpc_error" : response?.result?.isError ? "tool_error" : "ok");
	return done(json(response, status), outcome, fields);
}
