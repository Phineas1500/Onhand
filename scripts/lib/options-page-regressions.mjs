import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

const source = (name) => readFile(new URL(`../../packages/browser-extension/${name}`, import.meta.url), "utf8");
const RUNTIME_KEY = "onhandBrowserRuntime";
const SAVED = {
	authMode: "api-key",
	aiProvider: "anthropic",
	aiModel: "claude-opus-5-5",
	aiApiKeys: { anthropic: "sk-ant-saved", openai: "sk-openai-saved" },
	realtimeVoiceEnabled: true,
	diagnosticsEnabled: true,
};

// The settings page over a saved profile. "readSettings" answers its read of
// that profile, and "status" its question to the background.
async function openOptions({ status, readSettings }) {
	const [html, connectorJs, optionsJs] = await Promise.all(["options.html", "connector.js", "options.js"].map(source));
	const dom = new JSDOM(html.replace(/<script[^>]*src=[^>]*><\/script>/g, ""), { url: "https://extension.test/options.html", runScripts: "outside-only", pretendToBeVisual: true });
	const { window } = dom;
	const messages = [];
	window.chrome = {
		runtime: {
			id: "test",
			getURL: (path) => `https://extension.test/${path}`,
			getManifest: () => ({ version: "0.0.0" }),
			onMessage: { addListener() {} },
			sendMessage: async (message) => {
				messages.push(message);
				if (message.type === "get-status") return await status();
				return { ok: true, settings: {} };
			},
		},
		storage: {
			local: {
				get: async (defaults) => (defaults && RUNTIME_KEY in defaults ? { [RUNTIME_KEY]: await readSettings() } : { ...defaults }),
				set: async () => {},
				remove: async () => {},
			},
			onChanged: { addListener() {} },
		},
		tabs: { create: async () => ({}) },
		permissions: { contains: async () => false },
	};
	window.eval(connectorJs);
	const started = window.eval(`(async () => {${optionsJs}\n})()`);
	return { dom, window, document: window.document, started, saves: () => messages.filter((message) => message.type === "browser-runtime:update-settings") };
}

const until = async (check, label) => {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Timed out waiting for ${label}`);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

// A save sends the whole form. The page used to take clicks before the saved
// settings were in it, while it waited for a sleeping background worker, and
// a click then stored blanks over the reader's API keys and model (ONH-118).
export async function runOptionsPageRegressions() {
	const change = (page, id) => {
		const input = page.document.getElementById(id);
		input.checked = !input.checked;
		input.dispatchEvent(new page.window.Event("change", { bubbles: true }));
	};

	const locked = (page) => page.document.querySelector(".page").hasAttribute("inert");

	let read;
	const slow = await openOptions({ status: () => new Promise(() => {}), readSettings: () => new Promise((resolve) => { read = resolve; }) });
	await settle();
	assert.equal(locked(slow), true, "the page takes no clicks before its settings are in");
	// A click that reaches the form anyway, and leaving the page, save nothing.
	change(slow, "followUpSuggestionsEnabled");
	slow.window.dispatchEvent(new slow.window.Event("pagehide"));
	await settle();
	assert.deepEqual(slow.saves(), [], "nothing is saved from a form that is not filled in yet");
	read({ settings: SAVED });
	await until(() => !locked(slow), "the page to open though the background has not answered");
	assert.equal(slow.document.getElementById("aiApiKey").value, "sk-ant-saved");
	change(slow, "followUpSuggestionsEnabled");
	await until(() => slow.saves().length, "a change to be saved");
	const saved = slow.saves()[0];
	assert.equal(saved.aiProvider, "anthropic");
	assert.equal(saved.aiModel, "claude-opus-5-5");
	assert.deepEqual({ ...saved.aiApiKeys }, { ...saved.aiApiKeys, ...SAVED.aiApiKeys }, "the saved keys go back as they were");
	slow.dom.window.close();

	// A profile from an older version, before the background has upgraded it: a
	// save must not turn the old default for the intent check into a choice.
	for (const [marker, expected] of [[{}, true], [{ modelLaneClassifierDefaultMigrated: true }, false]]) {
		const older = await openOptions({ status: () => new Promise(() => {}), readSettings: async () => ({ settings: { ...SAVED, experimentalModelLaneClassifier: false, ...marker } }) });
		await until(() => !locked(older), "the page to open");
		change(older, "followUpSuggestionsEnabled");
		await until(() => older.saves().length, "a change to be saved");
		assert.equal(older.saves()[0].experimentalModelLaneClassifier, expected, JSON.stringify(marker));
		older.dom.window.close();
	}

	// The background never answers for its status: the settings still open.
	const failing = await openOptions({ status: async () => { throw new Error("Could not establish connection."); }, readSettings: async () => ({ settings: SAVED }) });
	await failing.started;
	assert.equal(locked(failing), false, "a status that fails does not lock the page");
	failing.dom.window.close();

	// The settings could not be read: the page must not save over them.
	const unread = await openOptions({ status: async () => ({ ok: true }), readSettings: async () => { throw new Error("storage is unavailable"); } });
	await unread.started;
	assert.equal(locked(unread), true);
	assert.match(unread.document.getElementById("toast").textContent, /Couldn't load your settings: storage is unavailable\./);
	change(unread, "followUpSuggestionsEnabled");
	await settle();
	assert.deepEqual(unread.saves(), []);
	unread.dom.window.close();
	console.log("The settings page saves nothing before the saved settings are in it passed");
}
