// The texts every Onhand Free model call repeats: the instructions and each
// tool. The Worker keeps those of released versions, so that the extension can
// send their ids instead (docs/FREE_TIER.md, "Fixed texts").
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

export const FIXED_TEXTS_FILE = new URL("../../workers/free-tier/src/fixed-texts.mjs", import.meta.url);
const BUNDLE = new URL("../../packages/browser-extension/onhand-runtime.bundle.js", import.meta.url);
// Readers of an older version than these still get their answers: it sends its texts whole.
const RELEASES_KEPT = 8;

export const fixedTextId = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

// This version's texts as they stand in a request, read off one made by the built runtime.
export async function currentFixedTexts() {
	const { __browserRuntimeTest: test } = await import(BUNDLE);
	const originalFetch = globalThis.fetch;
	let request = null;
	globalThis.fetch = async (_url, init) => { request = JSON.parse(gunzipSync(init.body).toString()); return Response.json({ error: { message: "Read." } }, { status: 400 }); };
	try {
		const model = { id: "gpt-6-luna", api: "openai-completions", provider: "onhand-free", baseUrl: "https://free.test/v1", reasoning: false, input: ["text"], contextWindow: 1_050_000, maxTokens: 32_768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
		const context = { systemPrompt: test.systemPromptForTest, tools: test.allToolsForTest(), messages: [{ role: "user", content: "Hello.", timestamp: 1 }] };
		for await (const _event of test.streamOnhandProviderForTest(model, context, { apiKey: "oft_fixture", maxRetries: 0 }));
	} finally { globalThis.fetch = originalFetch; }
	return [request.messages[0].content, ...request.tools].map((value) => [fixedTextId(value), value]);
}

export async function readFixedTexts() {
	const { FIXED_TEXTS, FIXED_TEXT_RELEASES } = await import(FIXED_TEXTS_FILE);
	return { texts: FIXED_TEXTS, releases: FIXED_TEXT_RELEASES };
}

export async function addFixedTexts(version) {
	const current = await currentFixedTexts();
	const { texts, releases } = await readFixedTexts().catch((error) => { if (error.code === "ERR_MODULE_NOT_FOUND") return { texts: {}, releases: {} }; throw error; });
	const all = { ...texts, ...Object.fromEntries(current) };
	const kept = Object.fromEntries(Object.entries({ ...releases, [version]: current.map(([id]) => id) }).sort(([a], [b]) => b.localeCompare(a, "en", { numeric: true })).slice(0, RELEASES_KEPT));
	const used = [...new Set(Object.values(kept).flat())];
	const lines = [
		"// Made by `npm run free-tier:fixed-texts`: do not edit.",
		"// The instructions and tools of released versions, by id, so that a request can",
		"// name them instead of carrying them (withFixedTexts in index.mjs).",
		"export const FIXED_TEXT_RELEASES = {",
		...Object.entries(kept).map(([release, ids]) => `\t${JSON.stringify(release)}: ${JSON.stringify(ids)},`),
		"};",
		"export const FIXED_TEXTS = {",
		...used.map((id) => `\t${JSON.stringify(id)}: ${JSON.stringify(all[id])},`),
		"};",
	];
	await writeFile(FIXED_TEXTS_FILE, `${lines.join("\n")}\n`);
	return { added: current.filter(([id]) => !texts[id]).length, texts: used.length, releases: Object.keys(kept) };
}

// How many of this version's texts the Worker at an address does not know yet,
// read off its reply to OPTIONS: that needs no token and changes nothing.
export async function fixedTextsNotDeployed(baseUrl) {
	const reply = await fetch(`${baseUrl}/chat/completions`, { method: "OPTIONS", signal: AbortSignal.timeout(10_000) });
	const known = new Set(String(reply.headers.get("X-Onhand-Fixed-Texts")).split(","));
	return (await currentFixedTexts()).filter(([id]) => !known.has(id)).length;
}

// What of this version the Worker's file does not have.
export async function missingFixedTexts(version) {
	const { texts, releases } = await readFixedTexts();
	return (await currentFixedTexts()).filter(([id]) => !Object.hasOwn(texts, id) || !releases[version]?.includes(id)).map(([, value]) => value?.function?.name || "the instructions");
}
