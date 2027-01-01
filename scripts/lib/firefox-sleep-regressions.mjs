import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Firefox starts a sleeping background for every event that a listener of its
// start-up takes. Three of background.js's took every page load in every tab
// and one every closed tab: each page the reader opened started Onhand, used
// or not. background.js runs here from its first line to its last in a browser
// that writes down its listeners.
export async function runFirefoxSleepRegressions() {
	const read = (name) => readFile(new URL(`../../packages/browser-extension/${name}`, import.meta.url), "utf8");
	const connectorSource = await read("connector.js");
	const source = (await read("background.js")).replace(/^import .*;$/gm, "");
	const chromeOnly = new Set(["debugger", "sidePanel", "offscreen", "alarms"]);

	function start({ firefox, relay = "", tabs = [] }) {
		const added = [];
		const area = () => {
			const data = {};
			const names = (keys) => (typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys));
			return {
				data,
				get: async (keys) => (keys == null ? { ...data } : Object.fromEntries(names(keys).filter((key) => key in data || typeof keys === "object").map((key) => [key, key in data ? data[key] : keys[key]]))),
				set: async (items) => void Object.assign(data, items),
				remove: async (keys) => names(keys).forEach((key) => delete data[key]),
			};
		};
		const tabListeners = () => added.filter(({ event }) => event.startsWith("tabs."));
		// How many of them there were each time windows were listed or a page was asked something.
		const listenersAtUse = [];
		const known = {
			"storage.local": area(), "storage.session": area(),
			"windows.getAll": async () => (listenersAtUse.push(tabListeners().length), []),
			// A page that has loaded says so by answering null.
			"scripting.executeScript": async () => (listenersAtUse.push(tabListeners().length), [{ result: null }]),
			"tabs.query": async () => tabs, "tabs.get": async (id) => tabs.find((tab) => tab.id === id),
			"runtime.getURL": (path) => `moz-extension://add-on/${path}`, "runtime.getManifest": () => ({ version: "1.0.0" }),
		};
		const api = (path) => new Proxy({}, { get(_, name) {
			const full = path ? `${path}.${String(name)}` : String(name);
			if (known[full]) return known[full];
			if (firefox && chromeOnly.has(full)) return undefined;
			if (/\.on[A-Z]\w*$/.test(full)) return { addListener: (...args) => added.push({ event: full, args }), removeListener() {} };
			return path ? async () => undefined : api(full);
		} });
		const chrome = api("");
		const scope = { ...(firefox ? { browser: { runtime: { getBrowserInfo: async () => ({}) } } } : {}) };
		new Function("globalThis", connectorSource)(scope);
		if (relay) known["storage.local"].data.onhandConnectorRelayUrl = relay;
		const asked = [];
		const fetch = async (url) => {
			asked.push(url);
			return Response.json({ browserId: "b".repeat(32), browserKey: scope.OnhandConnector.generatePairingCode(), email: "reader@example.com" });
		};
		let host = null;
		const runtime = new Proxy({}, { get: () => async () => undefined });
		// Node 20 has no navigator of its own.
		const navigator = { userAgent: firefox ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0" : "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" };
		const inside = new Function(
			"chrome", "globalThis", "navigator", "fetch", "console", "uploadLiveImage", "uploadLiveText", "createPanelPageCapture", "ONHAND_EXTENSION_RUNTIME_REVISION", "createOnhandBrowserRuntime", "searchPdfCorpus",
			`${source}\nreturn { arrivedTabs, createNoteFrame };`,
		)(chrome, scope, navigator, fetch, { log() {}, warn() {} }, null, null, () => ({}), "test", (given) => { host = given; return runtime; }, null);
		return {
			...inside, asked, tabListeners, listenersAtUse, connector: scope.OnhandConnector, local: known["storage.local"].data, session: known["storage.session"].data,
			command: () => host.runCommand("list_tabs"),
			settingChanged: (key, newValue) => added.filter(({ event }) => event === "storage.onChanged").forEach(({ args }) => args[0]({ [key]: { newValue } }, "local")),
			message: (message, sender) => new Promise((resolve) => added.filter(({ event }) => event === "runtime.onMessage").forEach(({ args }) => args[0](message, sender, resolve))),
			// What the browser tells the listeners of a tab's event, by their filters.
			tell: (event, tabId, change, url) => tabListeners().filter((entry) => entry.event === event && takes(entry.args[1], change, url)).map(({ args }) => args[0](tabId, change)).length,
		};
	}

	// Gecko's rules for the patterns in use: "*" stands for http and https, a
	// pattern has no port, and what follows "#" plays no part.
	const matches = (pattern, address) => {
		const [, path] = /^\*:\/\/\*(\/.*)$/.exec(pattern) || assert.fail(`${pattern} is not a pattern this test knows`);
		const url = new URL(address);
		return /^https?:$/.test(url.protocol) && new RegExp(`^${path.split("*").map((part) => part.replace(/[.?+^$()[\]{}|\\/]/g, "\\$&")).join(".*")}$`).test(`${url.pathname}${url.search}`);
	};
	const takes = (filter, change, address) => !filter || (Object.keys(change).some((name) => !filter.properties || filter.properties.includes(name)) && (!filter.urls || filter.urls.some((pattern) => matches(pattern, address))));

	// Chrome refuses a filter: it gets the same four listeners as they are, at
	// once, and the one for the mark on the toolbar icon, which Firefox goes without.
	const chromium = start({ firefox: false });
	const inChrome = chromium.tabListeners();
	assert.deepEqual(inChrome.map(({ event, args }) => [event, args.length]).sort(), [["tabs.onRemoved", 1], ["tabs.onUpdated", 1], ["tabs.onUpdated", 1], ["tabs.onUpdated", 1], ["tabs.onUpdated", 1]]);
	await chromium.command();
	assert.equal(chromium.tabListeners().length, 5, "a command adds none there");

	// Firefox: nothing that ordinary browsing does is asked for at the start.
	const firefox = start({ firefox: true, tabs: [{ id: 5, windowId: 1, url: "https://example.org/" }] });
	const atStart = firefox.tabListeners();
	assert.deepEqual(atStart.map(({ event }) => event), ["tabs.onUpdated", "tabs.onUpdated"]);
	for (const { args } of atStart) assert.deepEqual([args.length, args[1].properties, args[1].urls.length > 0], [2, ["url"], true], "every listener of the start-up has a filter");
	const browsing = ["https://example.org/", "https://example.org/go/on", "https://example.org/going?to=/go", "https://www.google.com/search?q=/go", "https://example.org/account/", "https://example.org/account/browser-connected/more", "https://example.org/a#/go#x", "http://localhost:3000/", "about:blank"];
	for (const url of browsing) {
		for (const change of [{ status: "loading", url }, { status: "complete" }, { title: "(2) inbox" }, { favIconUrl: "data:," }]) assert.equal(firefox.tell("tabs.onUpdated", 5, change, url), 0, `${url} ${Object.keys(change)}`);
	}
	assert.equal(firefox.tell("tabs.onRemoved", 5, {}, ""), 0);

	// The first command adds what tidies up after commands, once and before it runs.
	firefox.listenersAtUse.length = 0;
	await firefox.command();
	assert.equal(firefox.listenersAtUse[0], 4, "a command's own work comes after the listeners");
	await firefox.command();
	assert.deepEqual(firefox.tabListeners().slice(2).map(({ event, args }) => [event, args[1]]), [["tabs.onUpdated", { properties: ["status"] }], ["tabs.onRemoved", undefined]]);
	firefox.arrivedTabs.add(5).add(6);
	firefox.tell("tabs.onUpdated", 5, { title: "(3) inbox" }, "https://example.org/");
	firefox.tell("tabs.onUpdated", 5, { status: "complete" }, "https://example.org/");
	assert.deepEqual([...firefox.arrivedTabs], [5, 6]);
	firefox.tell("tabs.onUpdated", 5, { status: "loading" }, "https://example.org/next");
	assert.deepEqual([...firefox.arrivedTabs], [6], "the next page in a tab is asked again");

	// Two things ask pages without a command: a change of theme, and the PDF
	// viewer. What they remember of a page is forgotten with it as well.
	const settle = async () => { for (let turn = 0; turn < 30; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
	const pdf = "https://example.org/reading.pdf";
	const withoutCommand = {
		"a change of theme": (at) => at.settingChanged("onhandSidebarTheme", "dark"),
		"the PDF viewer": (at) => {
			at.session["onhand:pdf-viewer-credential-auth"] = { [`5:${pdf}`]: Date.now() };
			void at.message({ type: "pdf-viewer:load-authorized-source", url: pdf, savedCopyOnly: true }, { url: "moz-extension://add-on/pdf-viewer.html", tab: { id: 5 } });
		},
	};
	for (const [name, ask] of Object.entries(withoutCommand)) {
		const at = start({ firefox: true, tabs: [{ id: 5, windowId: 1, url: pdf }] });
		await settle();
		at.listenersAtUse.length = 0;
		ask(at);
		await settle();
		assert.deepEqual([[...at.arrivedTabs], at.listenersAtUse[0], at.tabListeners().length], [[5], 4, 4], `${name} asks the page, with the listeners there`);
		at.tell("tabs.onUpdated", 5, { status: "loading" }, "https://example.org/next");
		assert.deepEqual([...at.arrivedTabs], [], `${name}: the next page in the tab is asked again`);
	}

	// The two pages a sleeping background is needed for, on every relay there can be.
	for (const relay of ["", "ws://127.0.0.1:8898", "ws://localhost:8898", "wss://relay.example.test:8443"]) {
		const asleep = start({ firefox: true, relay });
		const { connector } = asleep;
		const relayUrl = connector.relayUrlInUse(relay);
		const link = connector.markLinkBase(relayUrl);
		const token = "0123456789abcdef".repeat(2);
		for (const address of [connector.markLink(link, token), connector.markLink(link, token, "en.wikipedia.org"), `${link}?utm_source=chatgpt.com#${token}`]) {
			assert.ok(connector.markLinkToken(address, [link]) === token && asleep.tell("tabs.onUpdated", 9, { url: address }, address) === 1, `a highlight's link is heard: ${address}`);
		}
		const state = "a".repeat(32);
		asleep.session[connector.ACCOUNT_PENDING_STORAGE_KEY] = { state, verifier: connector.generatePairingCode(), at: Date.now(), usageOnly: true };
		const landing = `${connector.relayWebBase(relayUrl)}/account/browser-connected#grant=${connector.generatePairingCode()}&state=${state}`;
		assert.equal(asleep.tell("tabs.onUpdated", 9, { status: "loading", url: landing }, landing), 1, `the end of a sign-in is heard: ${landing}`);
		await settle();
		assert.deepEqual([asleep.asked, asleep.local[connector.ACCOUNT_STORAGE_KEY]?.email], [[`${connector.relayWebBase(relayUrl)}/account/browsers`], "reader@example.com"], "and finishes it");
	}

	// A tab closed while the background is awake takes its framed notes along.
	const notes = start({ firefox: true });
	await notes.command();
	await notes.createNoteFrame(5, "One note", "");
	await notes.createNoteFrame(7, "Another", "");
	assert.equal(notes.tell("tabs.onRemoved", 5, {}, ""), 1);
	await settle();
	assert.deepEqual(Object.values(notes.session).map((note) => note.tabId), [7]);

	console.log("Firefox's sleeping background is started by its own two pages only: PASS");
}
