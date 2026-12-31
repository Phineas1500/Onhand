import assert from "node:assert/strict";
import worker from "../../workers/free-tier/src/index.mjs";
import { DailyCostLedger } from "../../workers/free-tier/src/daily-cost-ledger.mjs";
import { OPENAI_CHAT_URL, SERVICE_UNAVAILABLE_MESSAGE } from "../../workers/free-tier/src/openai-upstream.mjs";

// When OpenAI refused Onhand's own account, a reader on Onhand Free was shown
// OpenAI's message about billing. This runs a whole turn through the extension
// and the real Free Worker, with only OpenAI and the bindings made up: the
// extension has to show the Worker's words, and to know from them that asking
// again at once is no use.
export async function runFreeRefusedAccountRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	const originalFetch = globalThis.fetch;
	const token = "oft_fixture";
	const stored = new Map();
	const storage = {
		async get(key) { return structuredClone(stored.get(key)); },
		async put(key, value) { for (const [name, one] of typeof key === "string" ? [[key, value]] : Object.entries(key)) stored.set(name, structuredClone(one)); },
		async delete(key) { return stored.delete(key); },
		async list({ prefix = "" } = {}) { return new Map([...stored].filter(([key]) => key.startsWith(prefix))); },
		async getAlarm() { return null; },
		async setAlarm() {},
		async transaction(work) { return await work(this); },
	};
	const env = { OPENAI_API_KEY: "mock-openai-key", FREE_TIER_KV: { get: async (key) => (key === `token:${token}` ? "{}" : null), put: async () => {} } };
	const ledger = new DailyCostLedger(storage, env);
	env.FREE_TIER_COST_LEDGER = { getByName: () => ledger };
	let asked = 0;
	try {
		installChromeStorageStub();
		Object.assign(globalThis.chrome.storage.local.data, { onhandFreeTierBaseUrl: "https://free.test/v1", onhandFreeTierToken: token });
		globalThis.fetch = async (url, init) => {
			if (String(url) === OPENAI_CHAT_URL) {
				// A turn's own calls carry the tools; the short ones around it do not.
				if (JSON.parse(init.body).tools?.length) asked += 1;
				return Response.json({ error: { message: "The account's own billing words.", type: "insufficient_quota", param: null, code: "credit_balance_exhausted" } }, { status: 429 });
			}
			if (new URL(String(url)).pathname === "/v1/chat/completions") return await worker.fetch(new Request(url, init), env, { waitUntil() {} });
			return new Response("{}", { status: 200 });
		};
		const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js?free-refused-account");
		const runtime = createOnhandBrowserRuntime(createReplayHost());
		await runtime.updateSettings({ aiProvider: "onhand-free", aiModel: "gpt-6-luna", authMode: "api-key", diagnosticsEnabled: false });
		await runtime.submitPrompt({ prompt: "What is this page about?", displayPrompt: "What is this page about?", attachments: [] });
		await waitForRuntimeCompletion(runtime);
		const turn = (await runtime.getState()).turns.at(-1);
		assert.equal(turn.error, true);
		assert.equal(turn.reply, `Error: ${SERVICE_UNAVAILABLE_MESSAGE}`, "the reader is told that Free is unavailable, and nothing of OpenAI's");
		assert.equal(asked, 1, "and does not wait for a second try");
	} finally {
		globalThis.fetch = originalFetch;
	}
	console.log("Onhand Free with a refused account: the reader's message and no second try passed");
}
