// Regressions for the connector's relay Worker (workers/connector): its
// limits, the closing of connections that never prove the pairing code, and
// its counters. The Worker's own code runs here against stand-ins for the
// Cloudflare runtime (objects, sockets, limiters, the counters' dataset); no
// network, no wrangler.
import "./lib/skip-idle-time.mjs"; // first, so everything after it uses the test clock
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { EXTENSION_PROOF_PREFIX, HOST_PROOF_PREFIX, TOOLS, hmacHex } from "../connector/mcp-core.mjs";

// --- Stand-ins for the runtime -----------------------------------------------

// The Worker imports its Durable Object base class from the runtime, and the
// OAuth library it loads for accounts imports the runtime's entrypoint class.
// (Accounts themselves are tested in the real runtime:
// scripts/run-connector-account-regressions.mjs.)
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "cloudflare:workers") {
			return {
				url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
				shortCircuit: true,
			};
		}
		return nextResolve(specifier, context);
	},
});

// One end of a WebSocket pair. What an end sends reaches the other end's
// `onmessage`, or waits in its `inbox`.
class FakeSocket {
	peer = null;
	inbox = [];
	onmessage = null;
	closed = null;
	#attachment = null;
	serializeAttachment(value) {
		this.#attachment = structuredClone(value);
	}
	deserializeAttachment() {
		return this.#attachment === null ? null : structuredClone(this.#attachment);
	}
	send(data) {
		if (this.closed) throw new Error("This socket is closed.");
		if (this.peer.onmessage) this.peer.onmessage(data);
		else this.peer.inbox.push(data);
	}
	close(code, reason) {
		if (!this.closed) this.closed = { code, reason };
	}
}
globalThis.WebSocketPair = class {
	constructor() {
		const client = new FakeSocket();
		const server = new FakeSocket();
		client.peer = server;
		server.peer = client;
		this[0] = client;
		this[1] = server;
	}
};
globalThis.WebSocketRequestResponsePair = class {
	constructor(request, response) {
		this.request = request;
		this.response = response;
	}
};
// The runtime answers a WebSocket upgrade with status 101 and the client's
// end of the pair; Node's Response refuses that status.
const NodeResponse = globalThis.Response;
globalThis.Response = class extends NodeResponse {
	constructor(body, init = {}) {
		if (init?.status !== 101) {
			super(body, init);
			return;
		}
		super(null, { ...init, status: 200, webSocket: undefined });
		Object.defineProperty(this, "status", { value: 101 });
		this.webSocket = init.webSocket;
	}
};

// Tests move the clock instead of waiting.
const realNow = Date.now.bind(Date);
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const { default: relay, ConnectorRelay } = await import("../workers/connector/src/index.mjs");

// A Durable Object's context: its sockets and its alarm. A socket the object
// has closed stays in the list, as it does in the runtime until the other
// side has answered the close.
function fakeObjectContext() {
	let alarmAt = null;
	const sockets = [];
	return {
		sockets,
		autoResponse: null,
		acceptWebSocket: (socket) => sockets.push(socket),
		getWebSockets: () => [...sockets],
		setWebSocketAutoResponse(pair) {
			this.autoResponse = pair;
		},
		getWebSocketAutoResponseTimestamp: (socket) => (socket.pingedAt ? new Date(socket.pingedAt) : null),
		storage: {
			getAlarm: async () => alarmAt,
			setAlarm: async (at) => {
				alarmAt = at;
			},
		},
		alarmAt: () => alarmAt,
		// The runtime clears an alarm as it fires it.
		takeAlarm() {
			const at = alarmAt;
			alarmAt = null;
			return at;
		},
	};
}

// Every data point written anywhere in this run, for the last test.
const everyPoint = [];
function fakeDataset() {
	return {
		points: [],
		writeDataPoint(point) {
			this.points.push(point);
			everyPoint.push(point);
		},
	};
}

// Like the binding: a call over the limit fails and is not counted.
function fakeLimiter(limit) {
	const counts = new Map();
	return {
		keys: [],
		async limit(options) {
			assert.deepEqual(Object.keys(options), ["key"], "the limiter is given a key and nothing else");
			this.keys.push(options.key);
			const used = counts.get(options.key) || 0;
			if (used >= limit) return { success: false };
			counts.set(options.key, used + 1);
			return { success: true };
		},
	};
}

// env: the Worker's bindings. `objects` holds each Durable Object made, by
// name, so a test can see that none was.
// `vars`: plain settings from wrangler.toml, such as PASTED_LINKS.
function fakeEnv({ limits = {}, dataset = fakeDataset(), bare = false, vars = {} } = {}) {
	const objects = new Map();
	const env = bare
		? {}
		: {
				...vars,
				EVENTS: dataset,
				MCP_CALLER_LIMIT: fakeLimiter(limits.mcp ?? 1000),
				SOCKET_CALLER_LIMIT: fakeLimiter(limits.socket ?? 1000),
				CODE_LIMIT: fakeLimiter(limits.code ?? 1000),
			};
	const object = (name) => {
		if (!objects.has(name)) {
			const ctx = fakeObjectContext();
			objects.set(name, { ctx, instance: new ConnectorRelay(ctx, env) });
		}
		return objects.get(name);
	};
	env.CONNECTOR_RELAY = {
		idFromName: (name) => name,
		get: (name) => ({
			fetch: (request) => object(name).instance.fetch(request),
			callExtension: (...args) => object(name).instance.callExtension(...args),
		}),
	};
	return { env, objects, dataset, points: dataset.points };
}

// --- Callers -------------------------------------------------------------------

const EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const CHAT_ADDRESS = "203.0.113.7";
const BROWSER_ADDRESS = "198.51.100.9";
// Things that must never reach a data point; the last test looks for them.
const neverCounted = [CHAT_ADDRESS, BROWSER_ADDRESS, EXTENSION_ORIGIN];

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function newPairingCode() {
	const code = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
	neverCounted.push(code, await sha256Hex(code));
	return code;
}

const withCountry = (request, country) => {
	Object.defineProperty(request, "cf", { value: { country } });
	return request;
};

// A chat app's server calling the relay.
function mcpRequest(code, message, { address = CHAT_ADDRESS, country = "US", method = "POST", headers = {}, body } = {}) {
	return withCountry(
		new Request(`https://relay.test/mcp/${code}`, {
			method,
			headers: { "content-type": "application/json", "cf-connecting-ip": address, ...headers },
			...(method === "POST" ? { body: body ?? JSON.stringify(message) } : {}),
		}),
		country,
	);
}

const legacyCall = (name, args = {}, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

// The newer protocol: no handshake, the app names itself in every request.
function modernCall(code, name, args, clientInfo, options = {}) {
	const message = {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: {
			name,
			arguments: args,
			_meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": clientInfo },
		},
	};
	return mcpRequest(code, message, { ...options, headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name, ...(options.headers || {}) } });
}

const toolText = (body) => String(body?.result?.content?.[0]?.text || "");

// An Onhand extension connecting. With prove: false it stops after the
// relay's challenge. Once proven, `answer(tool, args)` answers its calls.
async function connectBrowser(world, code, { prove = true, address = BROWSER_ADDRESS, country = "US", origin = EXTENSION_ORIGIN, upgrade = "websocket" } = {}) {
	const request = withCountry(new Request(`https://relay.test/socket/${code}`, { headers: { ...(upgrade ? { upgrade } : {}), origin, "cf-connecting-ip": address } }), country);
	const response = await relay.fetch(request, world.env);
	if (response.status !== 101) return { response };
	const client = response.webSocket;
	const server = client.peer;
	const object = [...world.objects.values()].find((entry) => entry.ctx.sockets.includes(server));
	const browser = Object.assign(browserEnd(object, client), { response });
	const challenge = JSON.parse(client.inbox.shift());
	assert.equal(challenge.type, "challenge");
	browser.challenge = challenge;
	if (!prove) return browser;
	const nonce = "0123456789abcdef0123456789abcdef";
	await browser.say({ type: "auth", proof: await hmacHex(code, `${EXTENSION_PROOF_PREFIX}${challenge.nonce}`), nonce });
	const ready = JSON.parse(client.inbox.shift());
	assert.equal(ready.type, "ready");
	assert.equal(ready.proof, await hmacHex(code, `${HOST_PROOF_PREFIX}${nonce}`), "the relay proves the code back");
	browser.takeCalls();
	return browser;
}

// The browser's side of a connection to one relay object.
function browserEnd(object, client) {
	const server = client.peer;
	const browser = {
		client,
		server,
		ctx: object.ctx,
		instance: object.instance,
		calls: [],
		answer: (tool) => ({ text: `${tool} done`, isError: false }),
		say: (message) => object.instance.webSocketMessage(server, JSON.stringify(message)),
		// The runtime answers a ping by itself and keeps the time.
		ping: () => {
			server.pingedAt = Date.now();
		},
		// The runtime telling the object that this connection has ended. It no
		// longer lists it then.
		gone: () => {
			object.ctx.sockets.splice(object.ctx.sockets.indexOf(server), 1);
			return object.instance.webSocketClose(server);
		},
		takeCalls: () => {
			client.onmessage = async (raw) => {
				const message = JSON.parse(raw);
				if (message.type !== "call") return;
				browser.calls.push(message);
				const answer = await browser.answer(message.tool, message.args);
				if (answer) void browser.say({ type: "result", id: message.id, ...answer });
			};
			// A call can be right behind the answer that it is ready.
			for (const raw of client.inbox.splice(0)) void client.onmessage(raw);
		},
	};
	return browser;
}

// A signed-in browser connecting to its account's object, as the Worker
// passes it on once it has looked the browser up.
async function connectAccountBrowser(world, account, id) {
	const key = await newPairingCode();
	const headers = { "x-onhand-mode": "account", "x-onhand-browser": id, "x-onhand-key-hash": await sha256Hex(key) };
	const { webSocket: client } = await world.env.CONNECTOR_RELAY.get(account).fetch(new Request(`https://relay.test/socket/a/${id}`, { headers }));
	const browser = browserEnd(world.objects.get(account), client);
	await browser.say({ type: "auth", key, nonce: "0123456789abcdef0123456789abcdef" });
	assert.deepEqual(client.inbox.splice(0).map((raw) => JSON.parse(raw).type), ["challenge", "ready"]);
	browser.takeCalls();
	return browser;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The alarm's time comes: the clock moves there and the runtime fires it.
async function fireAlarm(browser) {
	const at = browser.ctx.takeAlarm();
	assert.ok(at, "an alarm is set");
	clockOffset += Math.max(0, at - Date.now());
	await browser.instance.alarm();
}

const outcomes = (world, kind) => world.points.filter((point) => point.blobs[0] === kind).map((point) => point.blobs[3]);

const results = [];
async function test(name, run) {
	try {
		await run();
		results.push({ name, ok: true });
	} catch (error) {
		results.push({ name, ok: false, error });
	}
}

// --- Tool calls ------------------------------------------------------------------

await test("a call for a pairing code no browser has used is answered at once as not connected, and counted", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const started = realNow();
	const response = await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.result.isError, true);
	assert.match(toolText(body), /extension is not connected/);
	// An extension newer than 0.5.0 never connects for a link, so the model is told what replaced it.
	assert.match(toolText(body), /choose Sign in/);
	assert.match(toolText(body), /add Onhand again with the address https:\/\/connect\.useonhand\.com\/mcp/);
	// The relay cannot tell that from a 0.5.0 browser that is closed or switched off, which has
	// no Sign in: the message says how to tell, and does not guess that Onhand has updated.
	assert.match(toolText(body), /If that menu has an Account row/);
	assert.match(toolText(body), /If the menu has no Account row, ask them to check that the connector is turned on/);
	assert.doesNotMatch(toolText(body), /has updated|likely/);
	assert.equal(toolText(body).includes(code), false);
	assert.ok(realNow() - started < 1000, "no waiting for a browser that was never there");
	assert.equal("outcome" in body.result, false, "the relay's own word for what happened is not sent to the app");
	assert.deepEqual(world.points.map((point) => point.blobs), [["mcp", "tools/call", "read_open_page", "not_connected", "other", "US", "link"]]);
});

await test("a browser that has proved the pairing code answers calls, and each is counted by tool, outcome and app family", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const browser = await connectBrowser(world, code);
	assert.equal(browser.ctx.autoResponse.request, "ping", "the keepalive is still answered without waking the object");
	assert.equal(browser.ctx.autoResponse.response, "pong");

	const pageAddress = "https://private.example/inbox?session=topsecret";
	const quote = "a sentence only this page has";
	neverCounted.push(pageAddress, quote, "private.example", "topsecret", "Page text nobody may count");
	browser.answer = (tool) => {
		if (tool === "read_open_page") return { text: `Page: Inbox\nAddress: ${pageAddress}\n\nPage text nobody may count`, isError: false };
		return tool === "highlight_on_page" ? { text: "Not found on the page", isError: true } : { text: "One page is open", isError: false };
	};

	const read = await relay.fetch(modernCall(code, "read_open_page", { match: "inbox" }, { name: "claude-ai", version: "1" }), world.env);
	assert.equal(read.status, 200);
	assert.match(toolText(await read.json()), /Page text nobody may count/);
	const mark = await relay.fetch(mcpRequest(code, legacyCall("highlight_on_page", { url: pageAddress, highlights: [{ quote }] }), { headers: { "user-agent": "openai-mcp/1.0.0 (ChatGPT)" } }), world.env);
	assert.equal((await mark.json()).result.isError, true);
	// An app this relay does not know keeps its name out of the counters.
	neverCounted.push("Secret Lab Assistant");
	const other = await relay.fetch(modernCall(code, "list_open_tabs", {}, { name: "Secret Lab Assistant", version: "9" }), world.env);
	assert.equal(other.status, 200);

	assert.deepEqual(browser.calls.map((call) => [call.tool, call.client]), [["read_open_page", "Claude"], ["highlight_on_page", "ChatGPT"], ["list_open_tabs", "Secret Lab Assistant"]]);
	assert.deepEqual(
		world.points.map((point) => point.blobs),
		[
			["socket", "", "", "connected", "", "US", "link"],
			["mcp", "tools/call", "read_open_page", "ok", "claude", "US", "link"],
			["mcp", "tools/call", "highlight_on_page", "tool_error", "chatgpt", "US", "link"],
			["mcp", "tools/call", "list_open_tabs", "ok", "other", "US", "link"],
		],
	);
});

await test("a tool call the relay answers itself (an unknown tool, bad arguments) and requests that are not tool calls are counted without their contents", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	neverCounted.push("steal_cookies", "resources/secret-thing");
	const send = async (message, options) => {
		const response = await relay.fetch(mcpRequest(code, message, options), world.env);
		return [response.status, world.points.at(-1).blobs.slice(1, 4)];
	};
	assert.deepEqual(await send(legacyCall("steal_cookies")), [200, ["tools/call", "other", "rpc_error"]]);
	assert.deepEqual(await send(legacyCall("highlight_on_page", { highlights: [] })), [200, ["tools/call", "highlight_on_page", "tool_error"]]);
	assert.deepEqual(await send({ jsonrpc: "2.0", id: 1, method: "tools/list" }), [200, ["tools/list", "", "ok"]]);
	assert.deepEqual(await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Claude", version: "1" } } }), [200, ["initialize", "", "ok"]]);
	assert.equal(world.points.at(-1).blobs[4], "claude", "an older app is named by its handshake");
	assert.deepEqual(await send({ jsonrpc: "2.0", method: "notifications/initialized" }), [202, ["notification", "", "ok"]]);
	assert.deepEqual(await send({ jsonrpc: "2.0", id: 1, method: "resources/secret-thing" }), [200, ["other", "", "rpc_error"]]);
	assert.deepEqual(await send(null, { body: "{not json" }), [400, ["", "", "bad_json"]]);
	assert.deepEqual(await send(null, { body: JSON.stringify({ padding: "x".repeat(300 * 1024) }) }), [413, ["", "", "too_large"]]);
	assert.deepEqual(await send(null, { method: "GET" }), [405, ["", "", "bad_request"]]);
	const malformed = await relay.fetch(mcpRequest("not-a-pairing-code", legacyCall("read_open_page")), world.env);
	assert.equal(malformed.status, 404);
	assert.deepEqual(world.points.at(-1).blobs, ["mcp", "", "", "bad_request", "", "US", "link"]);
	assert.equal(world.objects.size, 0, "none of these reached an object");
	// A country that is not two capital letters or digits is left out.
	await relay.fetch(mcpRequest(code, { jsonrpc: "2.0", id: 1, method: "ping" }, { country: "<script>" }), world.env);
	assert.deepEqual(world.points.at(-1).blobs, ["mcp", "ping", "", "ok", "other", "", "link"]);
});

await test("a call the browser never answers times out, and one cut off by the browser leaving says so", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const browser = await connectBrowser(world, code);
	browser.answer = () => null;
	// The relay waits 45 seconds for an answer; here that wait is cut short.
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (run, ms, ...rest) => realSetTimeout(run, ms >= 45000 ? 5 : ms, ...rest);
	try {
		const slow = await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env);
		assert.match(toolText(await slow.json()), /took too long/);
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	const pending = relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env);
	while (browser.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
	await browser.gone();
	assert.match(toolText(await (await pending).json()), /disconnected before it answered/);
	assert.deepEqual(outcomes(world, "mcp"), ["timeout", "disconnected"]);
});

// --- Limits ----------------------------------------------------------------------

await test("too many requests to /mcp from one address get 429 with retry-after, before the body is read or any object is reached", async () => {
	const world = fakeEnv({ limits: { mcp: 3 } });
	const code = await newPairingCode();
	for (let index = 0; index < 3; index += 1) assert.equal((await relay.fetch(mcpRequest(code, { jsonrpc: "2.0", id: 1, method: "tools/list" }), world.env)).status, 200);
	const request = mcpRequest(code, legacyCall("read_open_page"));
	const refused = await relay.fetch(request, world.env);
	assert.equal(refused.status, 429);
	assert.equal(refused.headers.get("retry-after"), "60");
	assert.equal(request.bodyUsed, false, "the body was not read");
	assert.equal(world.objects.size, 0, "no object was reached");
	assert.deepEqual(world.points.at(-1).blobs, ["mcp", "", "", "rate_limited_caller", "", "US", "link"]);
	// Any method counts toward it, and the limit is one address's alone.
	assert.equal((await relay.fetch(mcpRequest(code, null, { method: "GET" }), world.env)).status, 429);
	assert.equal((await relay.fetch(mcpRequest(code, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { address: "203.0.113.99" }), world.env)).status, 200);
	neverCounted.push("203.0.113.99");
	assert.deepEqual([...new Set(world.env.MCP_CALLER_LIMIT.keys)], [CHAT_ADDRESS, "203.0.113.99"]);
	assert.deepEqual(world.env.SOCKET_CALLER_LIMIT.keys, [], "the connection limit is a separate count");
});

await test("too many connections to /socket from one address get 429 before any object is reached", async () => {
	const world = fakeEnv({ limits: { socket: 2 } });
	const code = await newPairingCode();
	const first = await connectBrowser(world, code, { prove: false });
	const second = await connectBrowser(world, code, { prove: false });
	assert.equal(first.response.status, 101);
	assert.equal(second.response.status, 101);
	const objectsBefore = world.objects.size;
	const refused = await connectBrowser(world, await newPairingCode(), { prove: false });
	assert.equal(refused.response.status, 429);
	assert.equal(refused.response.headers.get("retry-after"), "60");
	assert.equal(world.objects.size, objectsBefore, "no object was made for the refused connection");
	assert.deepEqual(world.points.at(-1).blobs, ["socket", "", "", "rate_limited_caller", "", "US", "link"]);
	// Requests that are not connections count toward it too, so they cannot be used to probe for free.
	assert.equal((await connectBrowser(world, code, { upgrade: "" })).response.status, 429);
	assert.equal((await connectBrowser(world, code, { prove: false, address: "198.51.100.77" })).response.status, 101);
	neverCounted.push("198.51.100.77");
});

await test("too many tool calls for one pairing code come back as a tool error the model can read; the browser is not asked, and other codes and other requests carry on", async () => {
	const world = fakeEnv({ limits: { code: 2 } });
	const code = await newPairingCode();
	const browser = await connectBrowser(world, code);
	for (let index = 0; index < 2; index += 1) assert.equal((await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env)).json()).result.isError, false);
	// From another address: the limit is the code's, whoever calls.
	const refused = await relay.fetch(mcpRequest(code, legacyCall("read_open_page"), { address: "203.0.113.50" }), world.env);
	neverCounted.push("203.0.113.50");
	assert.equal(refused.status, 200, "not an HTTP error");
	const body = await refused.json();
	assert.equal(body.result.isError, true);
	assert.match(toolText(body), /too many calls.*in a minute/i);
	assert.match(toolText(body), /try again/i);
	assert.equal(browser.calls.length, 2, "the browser was not asked a third time");
	assert.deepEqual(world.points.at(-1).blobs, ["mcp", "tools/call", "read_open_page", "rate_limited_code", "other", "US", "link"]);
	// The limiter is keyed by the name the object goes by, never the code.
	assert.deepEqual([...new Set(world.env.CODE_LIMIT.keys)], [await sha256Hex(code)]);
	// Only tool calls that would reach the browser count toward it.
	assert.equal((await relay.fetch(mcpRequest(code, { jsonrpc: "2.0", id: 1, method: "tools/list" }), world.env)).status, 200);
	assert.equal((await (await relay.fetch(mcpRequest(code, legacyCall("highlight_on_page", { highlights: [] })), world.env)).json()).result.isError, true);
	assert.equal(world.env.CODE_LIMIT.keys.length, 3);
	// A made-up code over its limit never reaches an object.
	const stranger = fakeEnv({ limits: { code: 0 } });
	assert.match(toolText(await (await relay.fetch(mcpRequest(await newPairingCode(), legacyCall("read_open_page")), stranger.env)).json()), /too many calls/i);
	assert.equal(stranger.objects.size, 0);
	// Another code is unaffected.
	const otherCode = await newPairingCode();
	await connectBrowser(world, otherCode);
	assert.equal((await (await relay.fetch(mcpRequest(otherCode, legacyCall("read_open_page")), world.env)).json()).result.isError, false);
});

await test("with no limiters and no dataset bound, or with ones that fail, every request is still served", async () => {
	for (const world of [fakeEnv({ bare: true }), fakeEnv()]) {
		if (world.env.EVENTS) {
			const failing = {
				limit: async () => {
					throw new Error("limiter unavailable");
				},
			};
			world.env.MCP_CALLER_LIMIT = failing;
			world.env.SOCKET_CALLER_LIMIT = failing;
			world.env.CODE_LIMIT = failing;
			world.env.EVENTS = {
				writeDataPoint() {
					throw new Error("dataset unavailable");
				},
			};
		}
		const code = await newPairingCode();
		assert.match(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env)).json()), /not connected/);
		const browser = await connectBrowser(world, code);
		assert.equal(browser.response.status, 101);
		assert.equal(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("list_open_tabs")), world.env)).json()), "list_open_tabs done");
		const idle = await connectBrowser(world, code, { prove: false });
		// (The first firing is for the proven connection's ten seconds; the
		// alarm comes back for this one, opened a moment later.)
		while (idle.ctx.alarmAt()) await fireAlarm(idle);
		assert.equal(idle.server.closed.code, 4004);
		assert.equal((await relay.fetch(mcpRequest("bad", null), world.env)).status, 404);
	}
});

// --- Connections that never prove the pairing code -------------------------------

await test("a connection that has not proved the pairing code after ten seconds is closed by the alarm, a proven one stays, and one with time left is looked at again", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const start = Date.now();
	const idle = await connectBrowser(world, code, { prove: false });
	assert.ok(Math.abs(idle.ctx.alarmAt() - (start + 10000)) < 500, "the alarm is set ten seconds after the first connection");
	clockOffset += 4000;
	const proven = await connectBrowser(world, code);
	// Proving closes whatever else was open; the first one is gone already.
	assert.equal(idle.server.closed.code, 4000);
	clockOffset += 5000;
	const late = await connectBrowser(world, code, { prove: false });
	const lateOpened = Date.now();
	assert.ok(Math.abs(idle.ctx.alarmAt() - (start + 10000)) < 500, "a later connection does not push the alarm back");

	await fireAlarm(late);
	assert.equal(proven.server.closed, null, "the proven connection stays");
	assert.equal(late.server.closed, null, "a connection with time left stays");
	assert.ok(Math.abs(late.ctx.alarmAt() - (lateOpened + 10000)) < 500, "the alarm is set again for the one still unproven");

	await fireAlarm(late);
	assert.deepEqual(late.server.closed, { code: 4004, reason: "Pairing proof not received in time" });
	assert.equal(proven.server.closed, null);
	assert.equal(late.ctx.alarmAt(), null, "nothing left to wait for");
	// The proven connection still answers.
	assert.equal(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env)).json()), "read_open_page done");
	// The runtime reporting the closed connections as ended adds nothing.
	await idle.gone();
	await late.gone();
	assert.deepEqual(outcomes(world, "socket"), ["connected", "unproven_closed", "unproven_closed"]);
	const closedLate = world.points.filter((point) => point.blobs[3] === "unproven_closed").at(-1);
	assert.ok(closedLate.doubles[0] >= 9500 && closedLate.doubles[0] <= 11000, "counted with how long it was open");
});

await test("a wrong proof, or anything but a proof, closes the connection and is counted once; a caller that leaves before proving is counted once too", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const wrong = await connectBrowser(world, code, { prove: false });
	await wrong.say({ type: "auth", proof: await hmacHex(await newPairingCode(), `${EXTENSION_PROOF_PREFIX}${wrong.challenge.nonce}`), nonce: "00".repeat(16) });
	assert.deepEqual(wrong.server.closed, { code: 4003, reason: "Pairing code does not match" });
	// Nothing it says afterwards is listened to, and the close being reported adds nothing.
	await wrong.say({ type: "auth", proof: await hmacHex(code, `${EXTENSION_PROOF_PREFIX}${wrong.challenge.nonce}`), nonce: "00".repeat(16) });
	await wrong.gone();
	assert.equal(wrong.client.inbox.length, 0, "it was never told it is ready");

	const chatty = await connectBrowser(world, code, { prove: false });
	await chatty.say({ type: "result", id: "x", text: "made-up answer" });
	assert.deepEqual(chatty.server.closed, { code: 4002, reason: "Expected pairing proof" });

	const leaver = await connectBrowser(world, code, { prove: false });
	await leaver.gone();
	assert.deepEqual(outcomes(world, "socket"), ["proof_failed", "proof_failed", "unproven_closed"]);
	assert.match(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env)).json()), /not connected/, "none of them can take calls");
});

await test("a fifth connection for one pairing code is refused until the others have been closed", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const held = [];
	for (let index = 0; index < 4; index += 1) held.push(await connectBrowser(world, code, { prove: false }));
	const refused = await connectBrowser(world, code, { prove: false });
	assert.equal(refused.response.status, 429);
	assert.equal(refused.response.headers.get("retry-after"), "10");
	assert.equal(held[0].ctx.sockets.length, 4, "the refused connection was not accepted");
	assert.deepEqual(world.points.at(-1).blobs, ["socket", "", "", "too_many_sockets", "", "US", "link"]);
	// The alarm closes the four (it comes back for any opened a moment after
	// the first). They are still in the runtime's list (the other side has
	// not answered the close), and no longer count.
	while (held[0].ctx.alarmAt()) await fireAlarm(held[0]);
	assert.deepEqual(held.map((browser) => browser.server.closed.code), [4004, 4004, 4004, 4004]);
	assert.equal(held[0].ctx.getWebSockets().length, 4);
	const next = await connectBrowser(world, code);
	assert.equal(next.response.status, 101);
	assert.equal(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env)).json()), "read_open_page done");
});

await test("a newer proven connection replaces the older one, which takes no more calls", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const older = await connectBrowser(world, code);
	older.answer = () => null;
	const pending = relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env);
	while (!older.calls.length) await new Promise((resolve) => setTimeout(resolve, 5));
	const newer = await connectBrowser(world, code);
	assert.deepEqual(older.server.closed, { code: 4000, reason: "Replaced by a newer connection" });
	assert.equal(newer.server.closed, null);
	// The call the older one was holding ends there and then. Its connection may
	// have gone without a word, and then it is not reported closed for minutes.
	const replacedAt = Date.now();
	assert.match(toolText(await (await pending).json()), /^The browser disconnected before it answered\. Try again\.$/);
	assert.ok(Date.now() - replacedAt < 1000, "the call did not wait for the connection that is gone");
	// What the older one still says, and its close when it is reported, change nothing.
	await older.say({ type: "result", id: older.calls[0].id, text: "too late", isError: false });
	await older.gone();
	assert.equal(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("list_open_tabs")), world.env)).json()), "list_open_tabs done");
	assert.equal(newer.calls.length, 1);
	assert.equal(older.calls.length, 1, "the replaced connection was not asked again");
	assert.deepEqual(outcomes(world, "socket"), ["connected", "connected", "replaced"]);
});

await test("a browser that reconnects several times in a row: each call its last connection was holding ends at once and is answered once, and the newest connection answers", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const started = Date.now();
	const held = [];
	let browser = await connectBrowser(world, code);
	for (let round = 0; round < 4; round += 1) {
		browser.answer = () => null;
		const { calls } = browser;
		held.push(relay.fetch(mcpRequest(code, legacyCall("read_open_page", {}, round)), world.env));
		while (!calls.length) await wait(5);
		browser = await connectBrowser(world, code);
	}
	for (const response of held) assert.match(toolText(await (await response).json()), /disconnected before it answered/);
	assert.ok(Date.now() - started < 1000);
	assert.equal(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env)).json()), "read_open_page done");
	assert.deepEqual(outcomes(world, "mcp"), ["disconnected", "disconnected", "disconnected", "disconnected", "ok"]);
});

await test("highlights that were sent and not answered: the app is told they may have been made, and that the same ones can be sent again", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const mark = () => relay.fetch(mcpRequest(code, legacyCall("highlight_on_page", { highlights: [{ quote: "a passage" }] })), world.env);
	const browser = await connectBrowser(world, code);
	browser.answer = () => null;
	const says = /may have been made already\. Sending exactly the same ones again right away gives their links and does not make them twice\.$/;
	const slow = toolText(await (await mark()).json());
	assert.match(slow, /^The browser took too long to answer, so/);
	assert.match(slow, says);
	const cutOff = mark();
	while (browser.calls.length < 2) await wait(5);
	await browser.gone();
	const cut = toolText(await (await cutOff).json());
	assert.match(cut, /^The browser disconnected before it answered, so/);
	assert.match(cut, says);
});

// --- Connections that went away without a word ------------------------------------
//
// The extension pings every 20 s and the runtime keeps the time of the last
// one. `calls` is everything the relay sent down a connection.

const callsOf = (browser) => browser.calls.map((call) => call.tool);
// One tool call: what came back, and how long it took on the test clock.
async function timedCall(world, code, tool = "read_open_page") {
	const started = Date.now();
	const text = toolText(await (await relay.fetch(mcpRequest(code, legacyCall(tool)), world.env)).json());
	return { text, ms: Date.now() - started };
}

await test("a connection nothing was heard from for a while is asked before it is given a call; with no answer the app is told within seconds that the browser is not answering, and the call is not sent", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const browser = await connectBrowser(world, code);
	browser.answer = () => null;
	clockOffset += 25000;
	browser.ping();
	clockOffset += 55000;
	const first = await timedCall(world, code);
	assert.match(first.text, /is not answering right now.*Try again in a few seconds/);
	assert.ok(first.ms >= 4900 && first.ms < 10500, `it had until a minute after its last ping (${first.ms} ms)`);
	clockOffset += 3600000;
	const later = await timedCall(world, code, "list_open_tabs");
	assert.match(later.text, /is not answering right now.*Try again in a few seconds\..*no longer through a private link/, "a link that is no longer used is not hidden");
	assert.ok(later.ms >= 4900 && later.ms < 5500, `${later.ms} ms`);
	assert.deepEqual(callsOf(browser), ["ping", "ping"], "neither call was sent, so neither can be carried out later");
	assert.equal(browser.server.closed, null, "the connection is left alone, in case the computer is only asleep");
	assert.deepEqual(outcomes(world, "mcp"), ["not_connected", "not_connected"]);
	// The computer wakes, and the connection turns out to have lasted.
	browser.answer = (tool) => ({ text: `${tool} done`, isError: false });
	assert.equal((await timedCall(world, code)).text, "read_open_page done");
});

await test("a connection that is quiet but there takes the call once and at once: a computer that just woke, and timers that run late", async () => {
	for (const quiet of [51000, 60000, 90000, 3600000]) {
		const world = fakeEnv();
		const code = await newPairingCode();
		const browser = await connectBrowser(world, code);
		clockOffset += quiet;
		const { text, ms } = await timedCall(world, code);
		assert.equal(text, "read_open_page done");
		assert.ok(ms < 100, `${ms} ms after ${quiet} ms of quiet`);
		assert.deepEqual(callsOf(browser), ["ping", "read_open_page"]);
	}
});

await test("a connection that pings is never asked: a call goes straight to it, up to two missed pings", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const browser = await connectBrowser(world, code);
	for (const quiet of [0, 20000, 40000, 49000]) {
		browser.ping();
		clockOffset += quiet;
		assert.equal((await timedCall(world, code)).text, "read_open_page done");
	}
	// A call may take its whole 45 seconds while no ping arrives.
	browser.answer = () => wait(44000).then(() => ({ text: "a long read", isError: false }));
	clockOffset += 49000;
	browser.ping();
	assert.equal((await timedCall(world, code)).text, "a long read");
	assert.deepEqual(callsOf(browser), Array(5).fill("read_open_page"));
});

await test("a slow line or a busy browser: a ping held up for 40 s, or an answer that takes seconds, still counts as being there", async () => {
	// Pings are sent 20 s apart, so one held up for 40 s arrives 60 s after the last.
	for (const calledAt of [50500, 55000, 59000]) {
		const world = fakeEnv();
		const code = await newPairingCode();
		const browser = await connectBrowser(world, code);
		browser.answer = (tool) => (tool === "ping" ? null : { text: `${tool} done`, isError: false });
		// Connected long ago, so the wait for a browser that is reconnecting plays no part.
		clockOffset += 600000;
		browser.ping();
		clockOffset += calledAt;
		setTimeout(browser.ping, 59900 - calledAt);
		const { text, ms } = await timedCall(world, code);
		assert.equal(text, "read_open_page done", `called after ${calledAt} ms`);
		assert.ok(ms < 10000);
		assert.deepEqual(callsOf(browser), ["ping", "read_open_page"]);
	}
	const world = fakeEnv();
	const code = await newPairingCode();
	const browser = await connectBrowser(world, code);
	browser.answer = (tool) => wait(4500).then(() => ({ text: `${tool} done`, isError: false }));
	clockOffset += 600000;
	assert.equal((await timedCall(world, code)).text, "read_open_page done");
	assert.deepEqual(callsOf(browser), ["ping", "read_open_page"]);
});

await test("a browser that comes back while its old connection is being asked gets the call on the new one", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const older = await connectBrowser(world, code);
	older.answer = () => null;
	clockOffset += 120000;
	const call = timedCall(world, code);
	await wait(1000);
	const newer = await connectBrowser(world, code);
	const { text, ms } = await call;
	assert.equal(text, "read_open_page done");
	assert.ok(ms < 2000, `${ms} ms`);
	assert.deepEqual([callsOf(older), callsOf(newer)], [["ping"], ["read_open_page"]]);
});

await test("several browsers on an account: one that connects while the newest one is being asked answers the call, being the newest now", async () => {
	const world = fakeEnv({ bare: true });
	const laptop = await connectAccountBrowser(world, "account:1", "laptop");
	laptop.answer = (tool) => wait(1000).then(() => ({ text: `laptop: ${tool}`, isError: false }));
	clockOffset += 600000;
	const call = world.env.CONNECTOR_RELAY.get("account:1").callExtension("read_open_page", {}, "Claude", { account: true });
	await wait(500);
	const desktop = await connectAccountBrowser(world, "account:1", "desktop");
	desktop.answer = (tool) => ({ text: `desktop: ${tool}`, isError: false });
	assert.equal((await call).text, "desktop: read_open_page");
	assert.deepEqual([callsOf(laptop), callsOf(desktop)], [["ping"], ["read_open_page"]]);
});

await test("one browser went away without a word and the other just closed: the wait for one that reconnects does not end with the dead connection", async () => {
	const world = fakeEnv({ bare: true });
	const call = async () => {
		const started = Date.now();
		return { ...(await world.env.CONNECTOR_RELAY.get("account:1").callExtension("read_open_page", {}, "Claude", { account: true })), ms: Date.now() - started };
	};
	const dead = await connectAccountBrowser(world, "account:1", "laptop");
	dead.answer = () => null;
	clockOffset += 600000;
	const desktop = await connectAccountBrowser(world, "account:1", "desktop");
	await desktop.gone();
	const unanswered = await call();
	assert.match(unanswered.text, /is not answering right now.*Try again in a few seconds\..*Account row in Onhand's menu shows them signed in/);
	assert.equal(unanswered.outcome, "not_connected");
	assert.ok(unanswered.ms < 10500, `${unanswered.ms} ms`);
	assert.deepEqual(callsOf(dead), ["ping"], "the call was not sent down the dead connection");
	// Closed as well, there is no connection left at all.
	await dead.gone();
	assert.match((await call()).text, /No browser is connected to this Onhand account right now/);
});

await test("several browsers on an account: the newest connection still answers when it is there, and one that went away without a word no longer keeps the others from answering", async () => {
	const world = fakeEnv({ bare: true });
	const call = async () => {
		const started = Date.now();
		const { text } = await world.env.CONNECTOR_RELAY.get("account:1").callExtension("list_open_tabs", {}, "Claude", { account: true });
		return { text, ms: Date.now() - started };
	};
	const named = (name) => (tool) => ({ text: `${name}: ${tool}`, isError: false });
	const desktop = await connectAccountBrowser(world, "account:1", "desktop");
	desktop.answer = named("desktop");
	clockOffset += 1000;
	const old = await connectAccountBrowser(world, "account:1", "old");
	clockOffset += 1000;
	const laptop = await connectAccountBrowser(world, "account:1", "laptop");
	laptop.answer = named("laptop");
	assert.equal(desktop.server.closed, null, "one browser does not replace another");
	assert.equal((await call()).text, "laptop: list_open_tabs");

	// The laptop has only just woken: its tabs are still the ones answered for.
	clockOffset += 300000;
	desktop.ping();
	const woken = await call();
	assert.equal(woken.text, "laptop: list_open_tabs");
	assert.ok(woken.ms < 100);

	// Two of the three are gone, and are asked together.
	laptop.answer = old.answer = () => null;
	const other = await call();
	assert.equal(other.text, "desktop: list_open_tabs");
	assert.ok(other.ms < 5500, `${other.ms} ms`);
	assert.deepEqual(callsOf(desktop), ["list_open_tabs"]);

	// The laptop reconnects: its tabs again, and only its own old connection is closed.
	const back = await connectAccountBrowser(world, "account:1", "laptop");
	back.answer = named("laptop again");
	assert.equal((await call()).text, "laptop again: list_open_tabs");
	assert.deepEqual([laptop.server.closed?.code, old.server.closed, desktop.server.closed], [4000, null, null]);
});

await test("an object the runtime put to sleep and made anew knows from its connections alone which can take a call", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	const browser = await connectBrowser(world, code);
	const object = [...world.objects.values()][0];
	const wakeObject = () => {
		object.instance = new ConnectorRelay(object.ctx, world.env);
	};
	clockOffset += 3600000;
	browser.ping();
	wakeObject();
	assert.equal((await timedCall(world, code)).text, "read_open_page done");
	clockOffset += 70000;
	wakeObject();
	assert.equal((await timedCall(world, code)).text, "read_open_page done");
	browser.answer = () => null;
	clockOffset += 70000;
	wakeObject();
	const gone = await timedCall(world, code);
	assert.match(gone.text, /is not answering right now.*Try again in a few seconds/);
	assert.ok(gone.ms < 5500);
	assert.deepEqual(callsOf(browser), ["read_open_page", "ping", "read_open_page", "ping"]);
});

await test("a request that is not a connection, or does not come from an extension, is turned away and counted", async () => {
	const world = fakeEnv();
	const code = await newPairingCode();
	assert.equal((await connectBrowser(world, code, { upgrade: "" })).response.status, 426);
	assert.equal(world.points.at(-1).blobs[3], "bad_request");
	neverCounted.push("https://evil.example");
	assert.equal((await connectBrowser(world, code, { origin: "https://evil.example" })).response.status, 403);
	assert.equal(world.points.at(-1).blobs[3], "forbidden_origin");
	assert.equal((await connectBrowser(world, "short", {})).response.status, 404);
	assert.deepEqual(world.points.at(-1).blobs, ["socket", "", "", "bad_request", "", "US", "link"]);
	assert.equal(world.objects.size, 0);
	// A caller cannot name its own country to the object.
	const spoofed = withCountry(new Request(`https://relay.test/socket/${code}`, { headers: { upgrade: "websocket", origin: EXTENSION_ORIGIN, "x-onhand-country": "ZZ" } }), "FR");
	const response = await relay.fetch(spoofed, world.env);
	const server = response.webSocket.peer;
	assert.equal(server.deserializeAttachment().country, "FR");
});

// --- Retiring pasted links -------------------------------------------------------

await test("retired links: a link still speaks the protocol and answers every tool call with how to sign in instead; no browser is asked and no object is reached", async () => {
	const world = fakeEnv({ vars: { PASTED_LINKS: "retired" } });
	const code = await newPairingCode();
	const first = await relay.fetch(mcpRequest(code, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } } }), world.env);
	assert.equal(first.status, 200);
	assert.equal((await first.json()).result.serverInfo.name, "onhand");
	const listed = await (await relay.fetch(mcpRequest(code, { jsonrpc: "2.0", id: 2, method: "tools/list" }), world.env)).json();
	assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), ["highlight_on_page", "list_open_tabs", "read_open_page"]);
	for (const [name, args] of [["read_open_page", {}], ["list_open_tabs", {}], ["highlight_on_page", { highlights: [{ quote: "a passage" }] }]]) {
		const body = await (await relay.fetch(mcpRequest(code, legacyCall(name, args)), world.env)).json();
		assert.equal(body.result.isError, true, name);
		assert.match(toolText(body), /private links no longer work/, name);
		assert.match(toolText(body), /update the Onhand extension/, name);
		assert.match(toolText(body), /choose Sign in/, name);
		assert.match(toolText(body), /https:\/\/connect\.useonhand\.com\/mcp,/, name);
		assert.equal(toolText(body).includes(code), false, "the answer does not repeat the code");
		assert.deepEqual(world.points.at(-1).blobs, ["mcp", "tools/call", name, "retired", "other", "US", "link"]);
	}
	assert.equal(world.objects.size, 0, "nothing is passed to any browser");
	// What is not a pairing code is still not found, and the limits still come first.
	assert.equal((await relay.fetch(mcpRequest("short", legacyCall("read_open_page")), world.env)).status, 404);
	const tight = fakeEnv({ vars: { PASTED_LINKS: "retired" }, limits: { mcp: 1 } });
	await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), tight.env);
	assert.equal((await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), tight.env)).status, 429);
});

await test("retired links: a browser's connection for one is refused before any object is reached, and counted; a browser that was connected is not asked again", async () => {
	const world = fakeEnv({ vars: { PASTED_LINKS: "retired" } });
	const code = await newPairingCode();
	const refused = await connectBrowser(world, code);
	assert.equal(refused.response.status, 410);
	assert.match((await refused.response.json()).error, /sign in/i);
	assert.deepEqual(world.points.at(-1).blobs, ["socket", "", "", "retired", "", "US", "link"]);
	assert.equal(world.objects.size, 0);

	// Switched off while a 0.5.0 browser is still connected: its calls stop at the Worker.
	const live = fakeEnv();
	const browser = await connectBrowser(live, code);
	assert.match(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), live.env)).json()), /read_open_page done/);
	live.env.PASTED_LINKS = "retired";
	assert.match(toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), live.env)).json()), /private links no longer work/);
	assert.equal(browser.calls.length, 1, "the browser saw only the call made while links were on");
});

await test("retired links: only the word “retired” switches them off", async () => {
	const code = await newPairingCode();
	for (const [value, retired] of [[undefined, false], ["", false], ["on", false], ["off", false], ["retired", true], ["Retired", true]]) {
		const world = fakeEnv({ vars: value === undefined ? {} : { PASTED_LINKS: value } });
		const text = toolText(await (await relay.fetch(mcpRequest(code, legacyCall("read_open_page")), world.env)).json());
		assert.equal(/private links no longer work/.test(text), retired, String(value));
		assert.equal(/extension is not connected/.test(text), !retired, String(value));
	}
});

await test("the highlight link page and unknown paths are served as before and not counted", async () => {
	const world = fakeEnv();
	const page = await relay.fetch(new Request("https://relay.test/go"), world.env);
	assert.equal(page.status, 200);
	assert.match(await page.text(), /opens a highlight made with Onhand/);
	assert.equal((await relay.fetch(new Request("https://relay.test/go", { method: "POST" }), world.env)).status, 405);
	assert.equal((await relay.fetch(new Request("https://relay.test/wp-login.php"), world.env)).status, 404);
	assert.equal((await relay.fetch(new Request("https://relay.test/mcp"), world.env)).status, 404);
	assert.equal(world.points.length, 0);
});

// --- What the counters hold ------------------------------------------------------

await test("no data point in this whole run holds a pairing code or its hash, a caller's address, page text, a page address, a tool argument or an app's own name: only the fixed words, a country and a duration", async () => {
	const kinds = new Set(["mcp", "socket"]);
	const methods = new Set(["", "initialize", "server/discover", "ping", "tools/list", "tools/call", "notification", "other"]);
	const tools = new Set(["", "other", ...TOOLS.map((tool) => tool.name)]);
	const known = new Set([
		"ok",
		"tool_error",
		"not_connected",
		"timeout",
		"disconnected",
		"rate_limited_code",
		"rpc_error",
		"bad_json",
		"too_large",
		"rate_limited_caller",
		"bad_request",
		"forbidden_origin",
		"too_many_sockets",
		"connected",
		"proof_failed",
		"unproven_closed",
		"replaced",
		"retired",
	]);
	const apps = new Set(["", "claude", "chatgpt", "other"]);
	assert.ok(everyPoint.length > 40, "the run wrote data points");
	const seen = new Set();
	for (const point of everyPoint) {
		assert.deepEqual(Object.keys(point).sort(), ["blobs", "doubles", "indexes"]);
		assert.equal(point.blobs.length, 7);
		const [kind, method, tool, outcome, app, country, via] = point.blobs;
		// Every request in this file comes in by a pasted link.
		assert.equal(via, "link");
		assert.ok(kinds.has(kind), `kind ${kind}`);
		assert.ok(methods.has(method), `method ${method}`);
		assert.ok(tools.has(tool), `tool ${tool}`);
		assert.ok(known.has(outcome), `outcome ${outcome}`);
		assert.ok(apps.has(app), `app ${app}`);
		assert.match(country, /^([A-Z0-9]{2})?$/);
		assert.deepEqual(point.indexes, [kind]);
		assert.equal(point.doubles.length, 1);
		assert.ok(Number.isInteger(point.doubles[0]) && point.doubles[0] >= 0);
		if (kind === "socket") assert.deepEqual([method, tool, app], ["", "", ""]);
		seen.add(outcome);
		const written = JSON.stringify(point);
		for (const secret of neverCounted) assert.equal(written.includes(secret), false, "a data point holds something it must not");
	}
});

for (const result of results) console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.ok ? "" : `\n      ${String(result.error?.stack || result.error).split("\n").slice(0, 6).join("\n      ")}`}`);
const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed}/${results.length} connector relay regressions passed`);
process.exit(failed ? 1 : 0);
