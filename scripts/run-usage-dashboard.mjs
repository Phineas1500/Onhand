#!/usr/bin/env node
// Runs the usage dashboard on this computer: npm run usage:dashboard
// It is the page the weekly-digest Worker serves (workers/weekly-digest/src/
// dashboard.mjs), read with your own Cloudflare credentials and reachable
// only from this computer, so it asks for no password.
//
// Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Account Analytics
// Read; Workers KV Storage Read adds the uninstall survey and "Not helpful"
// answers). TEST_DEVICE_HASHES or FREE_TIER_TEST_DEVICE_HASHES lists our own
// installs, comma-separated, whole or by their first 8 or more characters.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dashboardPageResponse } from "../workers/weekly-digest/src/dashboard.mjs";

const DEFAULT_PORT = 8791;

function parseArgs(argv) {
	const args = { port: DEFAULT_PORT };
	for (const value of argv) {
		if (value === "--help" || value === "-h") args.help = true;
		else if (/^--port=\d+$/.test(value)) args.port = Number(value.slice("--port=".length));
		else throw new Error(`Unknown option: ${value}`);
	}
	return args;
}

// The free-tier Worker's KV, read over Cloudflare's API in the shape of a
// Worker's KV binding (list and get are all the dashboard uses).
function kvOverApi({ accountId, token, namespaceId }) {
	const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}`;
	const headers = { Authorization: `Bearer ${token}` };
	return {
		async list({ prefix, cursor } = {}) {
			const query = new URLSearchParams({ prefix: prefix || "", limit: "1000" });
			if (cursor) query.set("cursor", cursor);
			const response = await fetch(`${base}/keys?${query}`, { headers });
			if (!response.ok) throw new Error(`KV list failed (${response.status})`);
			const page = await response.json();
			const next = page.result_info?.cursor || "";
			return { keys: page.result || [], list_complete: !next, cursor: next };
		},
		async get(name) {
			const response = await fetch(`${base}/values/${encodeURIComponent(name)}`, { headers });
			return response.ok ? response.json().catch(() => null) : null;
		},
	};
}

async function feedbackNamespaceId() {
	const config = await readFile(new URL("../workers/weekly-digest/wrangler.toml", import.meta.url), "utf8");
	return /binding = "FREE_TIER_KV"\s*\nid = "([0-9a-f]{32})"/.exec(config)?.[1] || "";
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	console.log("Usage: npm run usage:dashboard -- [--port=8791]\nNeeds CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment.");
	process.exit(0);
}

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "";
const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || "";
if (!accountId || !token) {
	console.error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Account Analytics Read) first.");
	process.exit(1);
}
const namespaceId = await feedbackNamespaceId();
const env = {
	CLOUDFLARE_ACCOUNT_ID: accountId,
	CLOUDFLARE_API_TOKEN: token,
	ANALYTICS_DATASET: process.env.ANALYTICS_DATASET || "onhand_events",
	DASHBOARD_TIME_ZONE: process.env.DASHBOARD_TIME_ZONE || "",
	TEST_DEVICE_HASHES: process.env.TEST_DEVICE_HASHES || process.env.FREE_TIER_TEST_DEVICE_HASHES || "",
	FREE_TIER_KV: namespaceId ? kvOverApi({ accountId, token, namespaceId }) : null,
};

const server = createServer(async (request, response) => {
	const url = new URL(request.url || "/", `http://127.0.0.1:${args.port}`);
	// A page elsewhere that points its own name at this computer must not get the dashboard.
	const local = [`127.0.0.1:${args.port}`, `localhost:${args.port}`].includes(String(request.headers.host || "").toLowerCase());
	if (!local || request.method !== "GET" || url.pathname !== "/") {
		response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
		return;
	}
	const page = await dashboardPageResponse(env, url, { signOut: false });
	response.writeHead(page.status, Object.fromEntries(page.headers));
	response.end(await page.text());
});
// This computer only: the page has no sign-in here.
server.listen(args.port, "127.0.0.1", () => console.log(`Usage dashboard: http://127.0.0.1:${args.port}/  (Ctrl+C to stop)`));
