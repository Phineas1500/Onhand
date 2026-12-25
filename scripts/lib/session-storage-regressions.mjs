import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMemoryIndexedDb } from "./memory-indexed-db.mjs";

// What the background reads from the database: when it only wakes up, the open
// conversation and the summaries, and when a session is deleted, that session.
// No other conversation, and no saved page. Counted in reads, because a slow
// way back in gives the same answers.

const SESSIONS = "runtimeSessions";
const PAGES = "browserArtifacts";
const at = (minute) => new Date(Date.parse("2026-12-20T12:00:00.000Z") + minute * 60_000).toISOString();
const sessionOf = (id, minute, more = {}) => ({ id, name: `Session ${id}`, createdAt: at(minute), updatedAt: at(minute), messages: [], turns: [], pageActions: [], artifactIds: [], learnerState: null, ...more });
const pageOf = (id, sessionId) => ({ id, ...(sessionId ? { sessionId } : {}), createdAt: at(0), outerHTML: "<p>page</p>" });
const saved = (artifactId) => ({ key: `artifact:${artifactId}`, type: "artifact", artifactId, label: "Saved page" });

export async function runSessionStorageRegressions({ installChromeStorageStub, createReplayHost }) {
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const before = { indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange, fetch: globalThis.fetch };
	const useDatabase = (memory) => { globalThis.indexedDB = memory?.indexedDB; globalThis.IDBKeyRange = memory?.IDBKeyRange; };
	const databaseWith = async (sessions, pages = []) => {
		const memory = createMemoryIndexedDb();
		useDatabase(memory);
		await test.withRuntimeStoreForTest([SESSIONS, PAGES], "readwrite", (store, transaction) => {
			for (const session of sessions) store.put(session);
			for (const page of pages) transaction.objectStore(PAGES).put(page);
		});
		memory.log.length = 0;
		return memory;
	};
	const pageKeys = (memory) => [...records(memory, PAGES).keys()].filter((key) => !key.startsWith("session-summary:"));
	const records = (memory, name) => memory.disk.get("onhandBrowserRuntime").stores.get(name).records;
	const wholeReads = (memory, name) => memory.log.filter((entry) => entry.values && entry.store === name).flatMap((entry) => entry.keys).sort();
	const start = (settings = {}) => {
		installChromeStorageStub();
		const { data } = globalThis.chrome.storage.local;
		data.onhandBrowserRuntime = { settings: { experimentalModelLaneClassifier: false, modelLaneClassifierDefaultMigrated: true, voiceDefaultsMigrated: true, ...settings }, currentSessionId: "s1" };
		return createOnhandBrowserRuntime(createReplayHost());
	};

	try {
		// The stand-in is as strict as a browser: no request after a wait for something else.
		{
			const memory = createMemoryIndexedDb();
			const opening = memory.indexedDB.open("strict", 1);
			opening.onupgradeneeded = () => opening.result.createObjectStore("rows", { keyPath: "id" });
			const answer = (request) => new Promise((resolve) => { request.onsuccess = () => resolve(request.result); });
			const rows = (await answer(opening)).transaction("rows", "readwrite").objectStore("rows");
			await answer(rows.put({ id: 1 }));
			const reading = answer(rows.get(1));
			assert.deepEqual(await reading, { id: 1 });
			rows.get(1);
			await new Promise((resolve) => setImmediate(resolve));
			assert.throws(() => rows.get(1), { name: "TransactionInactiveError" });
		}

		// The background starts, as any page load can make it, and Onhand is not
		// used: background.js's own start-up code, on the real runtime.
		{
			const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
			const cut = (from, to) => {
				const begin = source.indexOf(from);
				assert.ok(begin > 0, `background.js has ${from}`);
				return source.slice(begin, source.indexOf(to, begin));
			};
			const wake = new Function("chrome", "getOnhandBrowserRuntime", "settled", [
				'const ONHAND_ANSWERED_QUESTIONS_KEY = "onhandAnsweredQuestions";',
				"const log = (...args) => { throw new Error(args.join(' ')); };",
				"const restrictStorageToTrustedContexts = () => {}, configureSidePanelActionClick = () => {}, configureOperaSidebarAction = () => {}, ensureOffscreenDocument = async () => {};",
				cut('const ONHAND_ACTIVE_DAY_KEY = "onhandDiagnosticsActiveDay";', "// Removing a store install opens"),
				cut("function answeredQuestionsBucket(count) {", "function onhandSetupKind("),
				cut("function initializeExtensionSurface() {", "async function openOnhandOptionsPage("),
				"initializeExtensionSurface();",
			].join("\n"));
			const rest = async () => { for (let turn = 0; turn < 60; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
			const waiting = () => ({ events: ["e1", "e2"].map((id) => ({ payload: { event_name: "session_started", event_id: id }, queuedAt: Date.now(), tries: 1 })), failures: 1, retryAt: 0 });
			const today = new Date().toISOString().slice(0, 10);
			const sharing = { diagnosticsEnabled: true, diagnosticsClientId: "client" };
			for (const [label, settings, stored, sent] of [
				["usage data not shared", {}, {}, []],
				["not shared any more, with events waiting", {}, { onhandDiagnosticsQueue: waiting() }, []],
				["shared, first start of the day", sharing, {}, ["extension_active"]],
				["shared, later that day", sharing, { onhandDiagnosticsActiveDay: today }, []],
				["shared, with events waiting", sharing, { onhandDiagnosticsActiveDay: today, onhandDiagnosticsQueue: waiting() }, ["session_started", "session_started"]],
				["Onhand Free", { aiProvider: "onhand-free", authMode: "api-key", diagnosticsClientId: "client" }, {}, ["extension_active"]],
			]) {
				const memory = await databaseWith([sessionOf("s1", 1), sessionOf("s2", 2)], [pageOf("p1", "s1")]);
				await start(settings).listSessions();
				memory.log.length = 0;
				const runtime = start(settings);
				const { data } = globalThis.chrome.storage.local;
				Object.assign(data, stored, { onhandFreeTierBaseUrl: "https://free.test/v1" });
				const events = [];
				globalThis.fetch = async (_url, init) => { events.push(JSON.parse(init.body)); return Response.json({ ok: true, accepted: true }, { status: 202 }); };
				wake(globalThis.chrome, () => runtime);
				await rest();
				// What the browser's own start and the options page ask for.
				await runtime.getSettings();
				assert.deepEqual(wholeReads(memory, SESSIONS), ["s1"], `a wake reads the open conversation, once, and no other: ${label}`);
				assert.deepEqual(wholeReads(memory, PAGES).filter((key) => !key.startsWith("session-summary:")), [], `a wake reads no saved page: ${label}`);
				assert.deepEqual(events.map((event) => event.event_name), sent, label);
				if (sent.includes("extension_active")) {
					assert.equal(events[0].client_id, "client");
					assert.equal(events[0].data.session_id, "s1");
					assert.equal(data.onhandDiagnosticsActiveDay, today);
				}
				assert.equal(data.onhandDiagnosticsQueue, undefined, `the waiting events are sent, or dropped once sharing is off: ${label}`);
				memory.log.length = 0;
				assert.equal((await runtime.listSessions()).totalCount, 2);
				assert.deepEqual(memory.log, [], "the panel's first list is there before it is asked for");
			}

			// The first start after an update still brings old settings up to date.
			const memory = await databaseWith([sessionOf("s1", 1), sessionOf("s2", 2)]);
			const runtime = start({ modelLaneClassifierDefaultMigrated: undefined, voiceDefaultsMigrated: undefined });
			wake(globalThis.chrome, () => runtime);
			await rest();
			assert.deepEqual([...records(memory, PAGES).keys()].sort(), ["session-summary:s1", "session-summary:s2"], "the summaries are made before the panel is opened");
			const { settings } = globalThis.chrome.storage.local.data.onhandBrowserRuntime;
			assert.deepEqual([settings.modelLaneClassifierDefaultMigrated, settings.experimentalModelLaneClassifier, settings.voiceDefaultsMigrated], [true, true, true]);
		}

		// The settings read alone are the ones the loaded store has.
		for (const authMode of [undefined, "api-key", "oauth", "nonsense"]) {
			for (const aiProvider of [undefined, "onhand-free", " onhand-free ", "openai", "openai-codex", "anthropic", "nonsense"]) {
				for (const more of [{}, { diagnosticsEnabled: false, learningMode: 1 }, { diagnosticsEnabled: true, aiApiKey: "key", aiModel: "gpt-6-luna" }, { diagnosticsEnabled: "yes", aiApiKeys: { openai: "key" }, codexFastModeEnabled: true, voiceEngine: "old" }]) {
					const memory = await databaseWith([sessionOf("s1", 1)]);
					const settings = JSON.parse(JSON.stringify({ authMode, aiProvider, ...more }));
					const runtime = start(settings);
					const alone = structuredClone(await runtime.getSettings());
					const { enabled } = await runtime.startErrorReporting();
					assert.deepEqual(memory.log, []);
					await runtime.listSessions();
					assert.deepEqual(await runtime.getSettings(), alone, JSON.stringify(settings));
					assert.equal(alone.diagnosticsEnabled, enabled);
					if (authMode === "api-key" && aiProvider?.trim() === "onhand-free") assert.equal(enabled, true, "Onhand Free always shares them");
				}
			}
		}
		// A choice made since the start counts, stored already or not.
		{
			await databaseWith([sessionOf("s1", 1)]);
			const runtime = start({ diagnosticsEnabled: true });
			await runtime.updateSettings({ diagnosticsEnabled: false });
			const { data } = globalThis.chrome.storage.local;
			data.onhandBrowserRuntime = { ...data.onhandBrowserRuntime, settings: { ...data.onhandBrowserRuntime.settings, diagnosticsEnabled: true } };
			assert.equal((await runtime.startErrorReporting()).enabled, false);
		}

		// Deleting reads the session that goes, and nothing else.
		{
			const sessions = [
				sessionOf("s1", 1),
				sessionOf("s2", 2, { artifactIds: ["own", "shared"], turns: [{ id: "t", pageActions: [saved("in-turn"), saved("borrowed")] }] }),
				sessionOf("s3", 3, { pageActions: [saved("shared")] }),
				sessionOf("s4", 4),
				sessionOf("s5", 5),
			];
			const pages = [pageOf("own", "s2"), pageOf("in-turn", "s2"), pageOf("shared", "s2"), pageOf("unlisted", "s2"), pageOf("borrowed", "s4"), pageOf("other", "s3")];
			const memory = await databaseWith(sessions, pages);
			const runtime = start();
			await runtime.listSessions();
			memory.log.length = 0;
			await runtime.deleteSession("s2");
			assert.deepEqual(wholeReads(memory, SESSIONS), ["s2"], "deleting a session must not read the others");
			// Whose it is can only be told by reading it.
			assert.deepEqual(wholeReads(memory, PAGES), ["borrowed"], "nor the pages that go with it");
			assert.deepEqual(pageKeys(memory).sort(), ["borrowed", "other", "shared"]);
			assert.deepEqual([...records(memory, SESSIONS).keys()].sort(), ["s1", "s3", "s4", "s5"]);

			// One without saved pages: no need to look at the others at all.
			memory.log.length = 0;
			await runtime.deleteSession("s5");
			assert.deepEqual(memory.log.filter((entry) => entry.values).flatMap((entry) => entry.keys), ["s5"]);
			assert.equal(memory.log.some((entry) => entry.kind === "openKeyCursor"), false);

			// The page's last user goes, long after the session that made it.
			await runtime.deleteSession("s3");
			assert.deepEqual(pageKeys(memory), ["borrowed"]);
			await assert.rejects(runtime.deleteSession("s3"), /Session not found/);
		}

		// What is in memory counts only while it is what is stored. A session
		// changed or added behind this worker's back keeps the pages it uses.
		{
			const memory = await databaseWith([sessionOf("s1", 1), sessionOf("s2", 2), sessionOf("s3", 3)], [pageOf("a", "s2"), pageOf("b", "s2"), pageOf("c", "s2")]);
			const runtime = start();
			await runtime.listSessions();
			await test.withRuntimeStoreForTest(SESSIONS, "readwrite", (store) => {
				store.put(sessionOf("s3", 30, { artifactIds: ["a"] }));
				store.put(sessionOf("s9", 0, { artifactIds: ["b"] }));
				const undated = sessionOf("s8", 0);
				delete undated.updatedAt;
				store.put(undated);
			});
			memory.log.length = 0;
			await runtime.deleteSession("s2");
			assert.deepEqual(pageKeys(memory).sort(), ["a", "b"]);
			assert.deepEqual(wholeReads(memory, SESSIONS), ["s2", "s3", "s8", "s9"]);
		}

		// The same pages go and stay as by the plain rule, which is how a browser
		// without IndexedDB still works, over many mixes of shared pages.
		{
			let seed = 7;
			const random = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
			for (let round = 0; round < 300; round += 1) {
				const sessionIds = Array.from({ length: 1 + random(6) }, (_, index) => `s${index + 1}`);
				const pageIds = Array.from({ length: random(9) }, (_, index) => `p${index + 1}`);
				const some = () => pageIds.filter(() => random(4) === 0);
				const sessions = sessionIds.map((id, index) => sessionOf(id, index, { artifactIds: some(), pageActions: some().map(saved), turns: [{ id: "t", pageActions: some().map(saved) }, ...(random(5) ? [] : [null])] }));
				// Some pages name no session, or one that is gone.
				const pages = pageIds.map((id) => pageOf(id, [...sessionIds, "gone", ""][random(sessionIds.length + 2)]));
				const doomed = sessionIds.filter(() => random(3) === 0).concat(random(4) ? [] : ["gone"]);

				useDatabase(null);
				installChromeStorageStub();
				const { data } = globalThis.chrome.storage.local;
				data.onhandBrowserSessions = Object.fromEntries(sessions.map((session) => [session.id, session]));
				data.onhandBrowserArtifacts = Object.fromEntries(pages.map((page) => [page.id, page]));
				await test.deleteSessionRecordsForTest(doomed);
				const expected = [Object.keys(data.onhandBrowserSessions).sort(), Object.keys(data.onhandBrowserArtifacts).sort()];

				const inMemory = Object.fromEntries(sessions.filter(() => random(3)).map((session) => [session.id, structuredClone(session)]));
				const memory = await databaseWith(sessions, pages);
				await test.deleteSessionRecordsForTest(doomed, inMemory);
				assert.deepEqual([[...records(memory, SESSIONS).keys()].sort(), pageKeys(memory).sort()], expected, `round ${round}: ${JSON.stringify({ sessions, pages, doomed })}`);
			}
		}

		// Session and pages go together or not at all, also when the browser
		// closes half way, and the session can then be deleted after all.
		for (const cut of ["the disk fails", "the browser closes"]) {
			const memory = await databaseWith([sessionOf("s1", 1), sessionOf("s2", 2, { artifactIds: ["own"] })], [pageOf("own", "s2")]);
			let runtime = start();
			await runtime.listSessions();
			let deleting = false;
			memory.control.fail = ({ kind }) => { deleting ||= kind === "delete"; return cut === "the disk fails" && deleting && kind === "commit" ? new Error("The disk is full") : null; };
			memory.control.kill = ({ kind }) => cut === "the browser closes" && deleting && kind === "delete";
			const deletion = runtime.deleteSession("s2");
			if (cut === "the disk fails") await assert.rejects(deletion, /disk is full/);
			else for (let look = 0; look < 5000 && !memory.control.dead; look += 1) await new Promise((resolve) => setImmediate(resolve));
			assert.equal(deleting, true);
			assert.deepEqual([[...records(memory, SESSIONS).keys()], pageKeys(memory)], [["s1", "s2"], ["own"]]);
			const next = createMemoryIndexedDb(memory.disk);
			useDatabase(next);
			if (cut === "the browser closes") runtime = start();
			await runtime.deleteSession("s2");
			assert.deepEqual([[...records(next, SESSIONS).keys()], pageKeys(next)], [["s1"], []]);
		}
		console.log("Session storage: a wake reads the open conversation alone, and deleting one reads no other, keeps the pages others use and happens whole or not at all");
	} finally {
		for (const [name, value] of Object.entries(before)) if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
	}
}
