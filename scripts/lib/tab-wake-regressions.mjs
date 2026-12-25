import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// GOOD TEST: caught, 2026-11: a command queued behind a stuck tab ran instead of being refused.
// Page commands on a tab Memory Saver discarded timed out after 9 s, and on a
// tab still opening were refused as not a web page. The production helpers
// run here against a fake chrome.tabs; no real browser is controlled.
export async function runTabWakeRegressions() {
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const functions = ["tabNavigationIsPending", "pendingTabAddress", "tabIsStuckPending", "markTabStuckPending", "refuseStuckPendingTab", "tabIsAsleep", "loadSleepingTab", "waitForOpenTab", "wakeTabForPageCommand", "waitForTabComplete", "withOperationTimeout", "withTabCommand"].map((name) => {
		const match = new RegExp(`^(?:async )?function ${name}\\(`, "m").exec(source);
		assert.ok(match, `Missing production function ${name}`);
		return source.slice(match.index, source.indexOf("\n}", match.index) + 2);
	}).join("\n");
	function harness(tab, { loadsAfterMs = 30, stuckMinWaitMs = 4000 } = {}) {
		const state = { ...tab };
		const reloads = [];
		const listeners = new Set();
		const finishLoading = () => setTimeout(() => {
			Object.assign(state, { status: "complete", discarded: false, pendingUrl: undefined, url: state.pendingUrl || state.url });
			for (const listener of listeners) listener(state.id, { status: "complete" }, { ...state });
		}, loadsAfterMs);
		const chrome = {
			tabs: {
				get: async () => ({ ...state }),
				reload: async (id) => { reloads.push(id); Object.assign(state, { status: "loading", discarded: false }); finishLoading(); },
				onUpdated: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
			},
		};
		if (state.status === "loading") finishLoading();
		const stillLoadingMessage = JSON.parse(/const TAB_STILL_LOADING_MESSAGE =\s*("(?:[^"\\]|\\.)*");/.exec(source)[1]);
		const api = new Function(
			"chrome", "log", "TAB_WAKE_TIMEOUT_MS", "TAB_COMPLETE_POLL_MS", "TAB_NAVIGATION_START_GRACE_MS", "TAB_STILL_LOADING_MESSAGE", "STUCK_PENDING_TAB_MEMORY_MS", "STUCK_PENDING_TAB_MIN_WAIT_MS",
			"stuckPendingTabs", "tabCommandTaskChains", "TAB_COMMAND_TIMEOUT_MS", "wakeFrozenTab", "IS_FIREFOX", "SLEEPING_TAB_DEBUGGER_TIMEOUT_MS", "withDebugger",
			`${functions}\nreturn { wake: wakeTabForPageCommand, withTabCommand, stuckPendingTabs };`,
		)(chrome, () => {}, 2000, 20, 0, stillLoadingMessage, 60000, stuckMinWaitMs, new Map(), new Map(), 15000, async () => true, false, 5000, async () => { throw new Error("Cannot attach to this target."); });
		return { ...api, reloads, state };
	}

	const discarded = harness({ id: 7, status: "unloaded", discarded: true, active: false, url: "https://example.test/a" });
	const woken = await discarded.wake({ id: 7, status: "unloaded", discarded: true, active: false, url: "https://example.test/a" });
	assert.deepEqual(discarded.reloads, [7], "where the debugger cannot be used, a discarded tab is reloaded in place");
	assert.equal(woken.status, "complete");
	assert.equal(woken.discarded, false);

	const opening = harness({ id: 8, status: "loading", active: false, url: "", pendingUrl: "https://example.test/b" });
	const opened = await opening.wake({ id: 8, status: "loading", active: false, url: "", pendingUrl: "https://example.test/b" });
	assert.deepEqual(opening.reloads, [], "a tab still opening is waited for, not reloaded");
	assert.equal(opened.url, "https://example.test/b");

	const loaded = harness({ id: 9, status: "complete", active: false, url: "https://example.test/c" });
	const same = { id: 9, status: "complete", active: false, url: "https://example.test/c" };
	assert.equal(await loaded.wake(same), same, "a loaded tab passes straight through");
	const slowPage = { id: 10, status: "loading", active: true, url: "https://example.test/d" };
	assert.equal(await harness(slowPage).wake(slowPage), slowPage, "a page that is loading at its own URL is left to the page tools");

	// A tab whose site has not answered: the first command waits out its
	// limit, and the ones after it (queued behind it, or sent later) are
	// refused at once until the site answers.
	const waiting = { id: 11, status: "loading", active: true, url: "https://example.test/paper.pdf", pendingUrl: "https://example.test/paper.pdf" };
	const stuck = harness(waiting, { loadsAfterMs: 60000, stuckMinWaitMs: 30 });
	let ran = 0;
	const hangs = () => { ran++; return new Promise(() => {}); };
	const first = stuck.withTabCommand(11, hangs, 60);
	const queued = stuck.withTabCommand(11, hangs, 5000);
	await assert.rejects(first, /Timed out waiting for page command on tab 11/);
	await assert.rejects(queued, /This tab is still loading: its site has not answered/, "a command queued behind it is refused, not run");
	const startedAt = Date.now();
	await assert.rejects(stuck.withTabCommand(11, hangs, 5000), /This tab is still loading/);
	assert.ok(Date.now() - startedAt < 500, "a later command is refused at once");
	assert.equal(ran, 1, "only the first command reached the tab");
	assert.equal(await stuck.wake({ ...waiting }).then((tab) => tab.status), "loading", "and the wake does not wait for it again");
	assert.equal(await stuck.withTabCommand(11, async () => "ran", 5000, { allowStuckPendingTab: true }), "ran", "a command that is not about the tab's own page still runs");
	// The site answers: commands run again.
	Object.assign(stuck.state, { status: "complete", pendingUrl: undefined });
	assert.equal(await stuck.withTabCommand(11, async () => "ran", 5000), "ran");
	assert.equal(stuck.stuckPendingTabs.size, 0);
	// A slow command on a tab that is not waiting on a site marks nothing.
	const fine = harness({ id: 12, status: "complete", active: true, url: "https://example.test/e" }, { stuckMinWaitMs: 30 });
	await assert.rejects(fine.withTabCommand(12, hangs, 60), /Timed out waiting for page command/);
	assert.equal(fine.stuckPendingTabs.size, 0);
	// Nor does a quick failure on a tab that is mid-navigation (a link just clicked).
	const clicked = harness({ id: 13, status: "loading", active: true, url: "https://example.test/f", pendingUrl: "https://example.test/g" }, { loadsAfterMs: 60000 });
	await assert.rejects(clicked.withTabCommand(13, async () => { throw new Error("Request timed out"); }, 5000), /Request timed out/);
	assert.equal(clicked.stuckPendingTabs.size, 0);
	// The state of the tabs says where one is going while that page has not answered.
	const cut = (name) => source.slice(source.indexOf(`function ${name}(`), source.indexOf("\n}", source.indexOf(`function ${name}(`)) + 2);
	const simplifyWindow = new Function(`${cut("simplifyTab")}\n${cut("simplifyWindow")}\nreturn simplifyWindow;`)();
	const [going, there] = simplifyWindow({ id: 1, tabs: [clicked.state, fine.state] }).tabs;
	assert.equal(going.url, "https://example.test/f");
	assert.equal(going.nextUrl, "https://example.test/g");
	assert.equal("nextUrl" in there, false);
	console.log("Discarded and still-opening tabs wake for page commands passed");
}

// An address already open in a tab the browser had put to sleep was waited for
// without anyone loading it: 15 s for nothing, and the tab came back still
// asleep. The production lookup, wait and navigation run here against a browser
// that loads a sleeping tab only when it is shown, reloaded, or sent somewhere.
export async function runSleepingTabReuseRegressions() {
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const functions = ["focusTab", "tabNavigationIsPending", "pendingTabAddress", "tabIsStuckPending", "markTabStuckPending", "tabIsAsleep", "loadSleepingTab", "waitForOpenTab", "wakeTabForPageCommand", "resolveTargetTab", "probeTabScriptable",
		"navigationUrlMatchKey", "findExistingNavigationTab", "stripUrlHash", "tabNavigationWait", "waitForTabComplete", "watchMainFrameCommits", "tabWasHandedAFile", "isMissingTabError", "navigateBrowser"].map((name) => {
		// One that is missing is reported by the case that calls it.
		const match = new RegExp(`^(?:async )?function ${name}\\(`, "m").exec(source);
		return match ? source.slice(match.index, source.indexOf("\n}", match.index) + 2) : "";
	}).join("\n");
	const address = "https://example.test/notes";
	const front = { id: 1, windowId: 1, active: true, status: "complete", url: "https://example.test/front", title: "Front" };
	const asleep = { id: 7, windowId: 1, active: false, status: "unloaded", discarded: true, url: address, title: "Notes", typed: "my answer" };
	// answers: the site sends the page. arrives: what the tab has become once it has.
	// hasDebugger: false where device policy forbids it, and in Firefox.
	function browser(openTabs, { answers = true, arrives = {}, isFirefox = false, hasDebugger = !isFirefox } = {}) {
		const tabs = new Map(openTabs.map((tab) => [tab.id, { ...tab }]));
		const calls = { reloaded: [], created: [], loads: 0 };
		const listeners = new Set();
		const stuckPendingTabs = new Map();
		const load = (tab) => {
			const turn = (tab.turn = (tab.turn || 0) + 1);
			Object.assign(tab, { status: "loading", discarded: false, pendingUrl: tab.url });
			calls.loads++;
			if (answers) setTimeout(() => {
				// A second load replaces the first.
				if (tab.turn !== turn) return;
				Object.assign(tab, { status: "complete", pendingUrl: undefined }, arrives);
				for (const listener of listeners) listener(tab.id, { status: "complete" }, { ...tab });
			}, 30);
		};
		// Firefox: asleep and "complete", then "complete" at its address while still blank, then its page.
		const wakeInFirefox = (tab) => {
			setTimeout(() => {
				Object.assign(tab, { discarded: false, blank: true });
				for (const listener of listeners) listener(tab.id, { status: "complete" }, { ...tab });
			}, 10);
			setTimeout(() => { tab.blank = false; load(tab); }, 60);
		};
		const get = async (id) => { if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`); return { ...tabs.get(id) }; };
		const chrome = {
			windows: { getLastFocused: async () => ({ id: 1 }), update: async () => {} },
			tabs: {
				get,
				query: async (query) => [...tabs.values()].filter((tab) => (query.windowId === undefined || tab.windowId === query.windowId) && (!query.active || tab.active) && (!query.lastFocusedWindow || tab.windowId === 1)).map((tab) => ({ ...tab })),
				reload: async (id) => { calls.reloaded.push(id); tabs.get(id).typed = ""; load(tabs.get(id)); },
				create: async (args) => { calls.created.push(args.url); const tab = { id: 100, windowId: 1, status: "loading", ...args }; tabs.set(tab.id, tab); load(tab); return { ...tab }; },
				update: async (id, { url, active }) => {
					const tab = tabs.get(id);
					if (active) tab.active = true;
					if (url) tab.url = url;
					if (url && isFirefox && tab.discarded) wakeInFirefox(tab);
					else if (url || (active && tab.status === "unloaded")) load(tab);
					return { ...tab };
				},
				onUpdated: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
			},
			webNavigation: { onCommitted: { addListener: () => {}, removeListener: () => {} } },
			scripting: { executeScript: async ({ target }) => {
				const tab = tabs.get(target.tabId);
				if (tab.discarded || tab.blank) throw new Error("Missing host permission for the tab");
				return [{ result: true }];
			} },
		};
		let debuggerTurn = Promise.resolve();
		const withDebugger = async (id, run) => {
			if (!hasDebugger) throw new Error("Cannot attach to this target.");
			return await (debuggerTurn = debuggerTurn.catch(() => {}).then(() => run({ send: async (method, params) => {
				if (method === "Page.getNavigationHistory") return { currentIndex: 1, entries: [{ id: 20 }, { id: 21 }, { id: 22 }] };
				assert.deepEqual([method, params], ["Page.navigateToHistoryEntry", { entryId: 21 }], "the entry the tab is on");
				load(tabs.get(id));
			} })));
		};
		const dependencies = {
			chrome, log: () => {}, delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), withDebugger, IS_FIREFOX: isFirefox, assertSafeBrowserNavigationUrl: () => {}, isHttpLikeUrl: (url) => /^https?:/i.test(String(url)),
			clampNumber: (value, fallback) => value ?? fallback, TAB_WAKE_TIMEOUT_MS: 400, SLEEPING_TAB_DEBUGGER_TIMEOUT_MS: 400, TAB_COMPLETE_POLL_MS: 20, TAB_NAVIGATION_START_GRACE_MS: 200,
			STUCK_PENDING_TAB_MEMORY_MS: 60000, stuckPendingTabs,
		};
		const api = new Function(...Object.keys(dependencies), `${functions}\nreturn { navigate: navigateBrowser, resolve: resolveTargetTab };`)(...Object.values(dependencies));
		return { ...api, calls, tabs, listeners, stuckPendingTabs };
	}
	const open = { url: address, newTab: true, active: false, windowId: 1, timeoutMs: 400 };

	{
		// Memory Saver marks the tab as discarded; a tab restored after a restart is only "unloaded".
		for (const tab of [asleep, { ...asleep, discarded: false }]) {
			const h = browser([front, tab]);
			const result = await h.navigate(open);
			assert.deepEqual([result.tab.id, result.tab.status, result.tab.discarded, result.tab.active], [7, "complete", false, false], "the sleeping tab comes back loaded, under the id it has now, still behind the reader's tab");
			assert.equal(h.calls.loads, 1);
			assert.equal(h.tabs.get(7).typed, "my answer", "with what the reader had typed: it is not reloaded");
			assert.deepEqual([result.createdNewTab, result.reusedExistingTab], [false, true]);
			assert.equal(h.calls.created.length, 0);
			assert.equal(h.listeners.size, 0);
		}
	}
	{
		// The other wakes keep it too.
		for (const selector of [{ tabId: 7 }, { titleContains: "notes", windowId: 1 }, { urlContains: "/notes", windowId: 1 }]) {
			const h = browser([front, asleep]);
			assert.equal((await h.resolve(selector)).status, "complete");
			assert.deepEqual([h.tabs.get(7).typed, h.calls.loads], ["my answer", 1]);
		}
	}
	{
		// Without the debugger the tab is reloaded.
		const h = browser([front, asleep], { hasDebugger: false });
		assert.equal((await h.navigate(open)).tab.status, "complete");
		assert.deepEqual([h.calls.reloaded, h.calls.loads], [[7], 1]);
	}
	{
		// Firefox: the tab is sent to its own address, as a reload can leave it
		// blank for good, and is not taken for loaded while it is asleep or blank.
		const h = browser([front, { ...asleep, status: "complete" }], { isFirefox: true });
		const tab = await h.resolve({ tabId: 7 });
		assert.deepEqual([tab.url, tab.status, tab.discarded], [address, "complete", false]);
		assert.deepEqual([h.calls.loads, h.calls.reloaded.length, h.listeners.size], [1, 0, 0]);
	}
	{
		// Awake, or on its way: nothing is loaded again.
		const awake = browser([front, { ...asleep, status: "complete", discarded: false }]);
		assert.equal((await awake.navigate(open)).tab.id, 7);
		const loading = browser([front, { ...asleep, status: "loading", discarded: false }]);
		setTimeout(() => { loading.tabs.get(7).status = "complete"; }, 40);
		assert.equal((await loading.navigate(open)).tab.status, "complete", "a tab that is loading is waited for");
		assert.deepEqual([awake.calls.loads, loading.calls.loads], [0, 0]);
	}
	{
		// The caller's own limit holds, for a site that does not answer any more.
		const h = browser([front, asleep], { answers: false });
		const startedAt = Date.now();
		const result = await h.navigate({ ...open, timeoutMs: 100 });
		assert.equal(result.tab.status, "loading");
		assert.ok(Date.now() - startedAt < 350, "not the wake's own, longer limit");
		assert.equal(h.calls.loads, 1);
	}
	{
		// A command that names such a tab by its title failed after 9 s. It is
		// refused after the one wait now, not waited for a second time.
		const h = browser([front, asleep], { answers: false });
		await h.resolve({ titleContains: "Notes", windowId: 1 });
		assert.deepEqual([...h.stuckPendingTabs.keys()], [7]);
	}
	{
		// The page may have moved since (signed out): the tab is reported as it is now.
		const h = browser([front, asleep], { arrives: { url: "https://example.test/login", title: "Sign in" } });
		assert.equal((await h.navigate(open)).tab.title, "Sign in");
	}
	{
		// Two calls at once load the tab once, and both get it loaded.
		const h = browser([front, asleep]);
		const results = await Promise.all([h.navigate(open), h.navigate(open), h.resolve({ tabId: 7 })]);
		assert.deepEqual(results.map((result) => (result.tab || result).status), ["complete", "complete", "complete"]);
		assert.equal(h.calls.loads, 1);
	}
	{
		// Showing a sleeping tab loads it, and a call that does not wait leaves it alone.
		const shown = browser([front, asleep]);
		assert.equal((await shown.navigate({ ...open, active: true })).tab.active, true);
		assert.equal(shown.calls.loads, 1);
		const unwaited = browser([front, asleep]);
		assert.equal((await unwaited.navigate({ ...open, waitForLoad: false })).tab.id, 7);
		assert.equal(unwaited.calls.loads, 0);
	}
	{
		// A sleeping tab in another window is not taken over.
		const h = browser([front, { ...asleep, windowId: 2 }]);
		assert.equal((await h.navigate(open)).tab.id, 100);
		assert.equal(h.tabs.get(7).status, "unloaded");
	}
	{
		// A command that shows the tab it names by title, or sends it elsewhere,
		// loads it anyway: it does not wait for the old page first.
		const sent = browser([front, asleep]);
		const result = await sent.navigate({ url: "https://example.test/next", titleContains: "Notes", windowId: 1, timeoutMs: 400 });
		assert.deepEqual([result.tab.id, result.tab.url, result.tab.status], [7, "https://example.test/next", "complete"]);
		assert.equal(sent.calls.loads, 1);
		assert.match(source, /case "activate_tab": \{\s*const tab = await resolveTargetTab\(args, \{ loadsTab: true \}\);\s*const focusedTab = await focusTab\(tab\.id\);/);
	}
	console.log("Sleeping tabs are woken when their address is opened again passed");
}
