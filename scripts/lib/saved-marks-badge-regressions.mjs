import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMemoryIndexedDb } from "./memory-indexed-db.mjs";

// A page the reader has highlights from gets a mark on the toolbar icon when it
// is opened again. The production listener runs here with the real runtime, on
// stored sessions, in a browser that keeps what each tab's icon shows.
export async function runSavedMarksBadgeRegressions({ installChromeStorageStub, createReplayHost }) {
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const start = source.indexOf("const SAVED_MARKS_BADGE_COLOR =");
	const end = source.indexOf("// The welcome page on useonhand.com has an", start);
	assert.ok(start > 0 && end > start, "background.js defines the mark on the toolbar icon");
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");

	const at = "2026-12-20T12:00:00.000Z";
	const action = (type, url, more = {}) => ({ key: `${type}:${url}`, type, annotationId: url, label: "Highlighted text", detail: "The moon", citationText: "The moon", url, ...more });
	const session = (id, actions) => ({ id, name: id, createdAt: at, updatedAt: at, messages: [], turns: [{ id: `turn-${id}`, userPrompt: "Why?", reply: "Because.", createdAt: at, activities: [], toolTraces: [], pageActions: actions }], pageActions: [], artifactIds: [] });
	const stored = () => [
		session("old", [
			action("annotation", "https://example.test/tides#neap"),
			action("note", "chrome-extension://onhand-test/pdf-viewer.html?url=https%3A%2F%2Fexample.test%2Fpaper.pdf"),
			action("annotation", "https://mail.example.test/u/0/#inbox/FMfc1"),
			{ key: "artifact:read", type: "artifact", artifactId: "read", label: "Saved page", url: "https://example.test/only-read" },
		]),
		session("current", [action("annotation", "https://example.test/now")]),
	];

	const before = { indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange, chrome: globalThis.chrome };
	try {
		const memory = createMemoryIndexedDb();
		Object.assign(globalThis, { indexedDB: memory.indexedDB, IDBKeyRange: memory.IDBKeyRange });
		installChromeStorageStub();
		globalThis.chrome.storage.local.data.onhandBrowserRuntime.currentSessionId = "current";
		globalThis.chrome.storage.local.data.onhandBrowserRuntime.sessions = Object.fromEntries(stored().map((one) => [one.id, one]));
		await createOnhandBrowserRuntime(createReplayHost()).listSessions();
		// The next start of the background knows the old session by its summary.
		const runtime = createOnhandBrowserRuntime(createReplayHost());
		const keysBefore = Object.keys(globalThis.chrome.storage.local.data).sort();

		const tabs = new Map();
		const shown = new Map();
		const failures = [];
		function listen({ firefox = false, opera = false } = {}) {
			const listeners = [];
			const set = (name) => async ({ tabId, ...value }) => void shown.set(tabId, { ...shown.get(tabId), [name]: Object.values(value)[0] });
			new Function("chrome", "IS_FIREFOX", "getOperaSidebarAction", "getOnhandBrowserRuntime", "log", source.slice(start, end))(
				{
					runtime: { getManifest: () => ({ action: { default_title: "Onhand" } }) },
					action: { setBadgeText: set("text"), setBadgeBackgroundColor: set("color"), setTitle: set("title") },
					tabs: {
						get: async (id) => tabs.has(id) ? { ...tabs.get(id) } : Promise.reject(new Error(`No tab with id: ${id}.`)),
						onUpdated: { addListener: (...args) => { assert.equal(args.length, 1); listeners.push(args[0]); } },
					},
				},
				firefox, () => (opera ? {} : null), () => runtime, (...args) => failures.push(args),
			);
			return listeners;
		}
		assert.deepEqual([listen({ firefox: true }), listen({ opera: true })], [[], []], "no listener where the mark is not shown");
		const [updated, ...others] = listen();
		assert.equal(others.length, 0);
		// The browser clears what a tab's icon shows with each page it loads.
		const load = (url, id = 1) => { shown.delete(id); tabs.set(id, { id, url }); updated(id, { status: "loading", url }, tabs.get(id)); };
		const settle = async () => { for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
		const isMarked = async (id = 1) => {
			await settle();
			const { text = "", title } = shown.get(id) || {};
			assert.ok(text ? /saved from this page/.test(title) : title === "Onhand", `the tooltip goes with the mark: ${title}`);
			return Boolean(text);
		};

		for (const [url, expected, why] of [
			["https://example.test/tides", true, "a page highlighted in an earlier session"],
			["https://www.example.test/tides/?utm_source=mail#spring", true, "the same page by another link"],
			["https://example.test/paper.pdf", true, "a PDF that was marked in Onhand's viewer"],
			["https://example.test/now", true, "a page of the open session"],
			["https://example.test/", false, "another page of the site"],
			["https://example.test/only-read", false, "a page that was saved and has no marks"],
			["https://mail.example.test/u/0/#inbox/FMfc1", true, "the mail that was highlighted"],
			["https://mail.example.test/u/0/#inbox", false, "the mailbox it is in"],
			["https://mail.example.test/u/0/#inbox/FMfc2", false, "another mail"],
			["", false, "a tab whose address is not given"],
		]) {
			load(url);
			assert.equal(await isMarked(), expected, `${why}: ${url}`);
		}

		// A reload says only that the page is loading.
		load("https://example.test/tides");
		await settle();
		shown.delete(1);
		updated(1, { status: "loading" }, tabs.get(1));
		assert.equal(await isMarked(), true, "the mark is back after a reload");
		// A page that changes its own address clears nothing by itself.
		const moveWithin = (url) => { tabs.get(1).url = url; updated(1, { url }, tabs.get(1)); };
		moveWithin("https://example.test/elsewhere");
		assert.equal(await isMarked(), false, "the mark goes when the page becomes another one");
		// Looking a marked page up takes longer than finding that one has no marks.
		moveWithin("https://example.test/tides");
		moveWithin("https://example.test/elsewhere");
		assert.equal(await isMarked(), false, "a page left at once does not mark the next one");
		shown.clear();
		updated(1, { title: "(2) Tides" }, tabs.get(1));
		updated(1, { status: "complete" }, tabs.get(1));
		await settle();
		assert.equal(shown.size, 0, "nothing else a tab reports is looked at");

		await runtime.deleteSession("old");
		load("https://example.test/tides");
		assert.equal(await isMarked(), false, "a deleted session leaves no mark");
		assert.deepEqual(Object.keys(globalThis.chrome.storage.local.data).sort(), keysBefore, "nothing new is stored");
		assert.deepEqual(failures, []);
	} finally {
		for (const [name, value] of Object.entries(before)) if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
	}
	console.log("The toolbar icon is marked on pages with saved highlights: PASS");
}
