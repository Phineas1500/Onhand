import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// GOOD TEST: caught, 2026-11: a command queued behind a stuck tab ran instead of being refused.
// Page commands on a tab Memory Saver discarded timed out after 9 s, and on a
// tab still opening were refused as not a web page. The production helpers
// run here against a fake chrome.tabs; no real browser is controlled.
export async function runTabWakeRegressions() {
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const functions = ["tabNavigationIsPending", "pendingTabAddress", "tabIsStuckPending", "markTabStuckPending", "refuseStuckPendingTab", "wakeTabForPageCommand", "waitForTabComplete", "withOperationTimeout", "withTabCommand"].map((name) => {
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
			"stuckPendingTabs", "tabCommandTaskChains", "TAB_COMMAND_TIMEOUT_MS", "wakeFrozenTab",
			`${functions}\nreturn { wake: wakeTabForPageCommand, withTabCommand, stuckPendingTabs };`,
		)(chrome, () => {}, 2000, 20, 0, stillLoadingMessage, 60000, stuckMinWaitMs, new Map(), new Map(), 15000, async () => true);
		return { ...api, reloads, state };
	}

	const discarded = harness({ id: 7, status: "unloaded", discarded: true, active: false, url: "https://example.test/a" });
	const woken = await discarded.wake({ id: 7, status: "unloaded", discarded: true, active: false, url: "https://example.test/a" });
	assert.deepEqual(discarded.reloads, [7], "a discarded tab is reloaded in place");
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
