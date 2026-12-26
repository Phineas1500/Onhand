import assert from "node:assert/strict";
import { createMemoryIndexedDb } from "./memory-indexed-db.mjs";
import { passTime } from "./skip-idle-time.mjs";

// The worker keeps one whole session in memory and knows the others by their
// summaries. A reader must not be able to tell: every answer is the one that
// came from reading all sessions whole, no session is ever saved from its
// summary, and an update that is cut short, or undone, loses nothing.

const SESSIONS = "runtimeSessions";
const PAGES = "browserArtifacts";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const at = (daysAgo, seconds = 0) => new Date(NOW - daysAgo * DAY + seconds * 1000).toISOString();

const highlight = (id, text, page, more = {}) => ({ key: `highlight:${id}`, type: "annotation", annotationId: id, label: "Highlighted text", detail: text.slice(0, 72), citationText: text, tabId: 7, windowId: 3, ...page, ...more });
const note = (id, text, page, more = {}) => ({ key: `note:${id}`, type: "note", annotationId: id, label: "Added note", detail: text.slice(0, 72), citationText: text, tabId: 7, windowId: 3, ...page, ...more });
const pageAt = (path) => ({ title: `Page ${path}`, url: `https://example.test/${path}` });
const concept = (label, lastSeenAt, source = {}) => ({ conceptId: label.replace(/\s+/g, "-"), label, firstSeenAt: lastSeenAt, lastSeenAt, sources: [{ url: "https://example.test/tides", ...source }] });
const turnOf = (id, daysAgo, more = {}) => ({ id, userPrompt: `Question ${id}?`, reply: `Answer ${id}. `.repeat(20), createdAt: at(daysAgo), activities: [], pageActions: [], toolTraces: [{ toolName: "browser_extract_content", state: "complete", resultSummary: "Page text. ".repeat(200) }], pending: false, error: false, ...more });
const messagesOf = (turns) => turns.flatMap((turn) => [{ role: "user", content: [{ type: "text", text: turn.userPrompt }], timestamp: Date.parse(turn.createdAt) }, { role: "assistant", content: [{ type: "text", text: turn.reply }], timestamp: Date.parse(turn.createdAt) }]);
const sessionOf = (id, daysAgo, turns = [], more = {}) => ({ id, name: `Session ${id}`, createdAt: at(daysAgo), updatedAt: at(daysAgo, 60), messages: messagesOf(turns), turns, pageActions: turns.at(-1)?.pageActions || [], artifactIds: [], learnerState: { mode: "answer", conceptsIntroduced: [], openChecks: [], responses: [] }, ...more });

// Every kind of session a reader can have, in the order of their ids.
function variedSessions() {
	const tides = pageAt("tides");
	const paper = { title: "paper.pdf", url: "https://example.test/paper.pdf" };
	const sessions = [
		sessionOf("s01-plain", 9, [turnOf("p1", 9), turnOf("p2", 9)]),
		sessionOf("s02-unnamed", 8, [turnOf("u1", 8)], { name: null }),
		sessionOf("s03-empty", 7),
		sessionOf("s04-marks", 6, [
			turnOf("m1", 6, { pageActions: [highlight("ann-1", "The moon pulls the sea into two bulges.", tides), note("ann-1", "This is why there are two high tides.", tides)] }),
			turnOf("m2", 6, { pageActions: [highlight("ann-2", "Neap tides come at the quarter moons.", { ...tides, url: `${tides.url}#neap` })] }),
		]),
		// Put back on its page since: the id has changed, the key has not.
		sessionOf("s05-drifted", 5, [turnOf("d1", 5, { pageActions: [highlight("ann-old", "Spring tides follow the new moon.", tides, { annotationId: "ann-new" })] })]),
		sessionOf("s06-paper", 5, [turnOf("f1", 5, { pageActions: [highlight("pdf-1", "Attention weighs every position against the others.", paper, { pdfAnchor: { pageNumber: 4, occurrence: 1 } })] })]),
		sessionOf("s07-learning", 12, [turnOf("l1", 12)], { learnerState: { mode: "learning", conceptsIntroduced: [concept("neap tide", at(12), { annotationId: "ann-2" }), concept("tidal range", at(11))], openChecks: [], responses: [] } }),
		sessionOf("s08-learning-too", 4, [turnOf("l2", 4)], { learnerState: { mode: "learning", conceptsIntroduced: [concept("neap tide", at(4))], openChecks: [], responses: [{ checkId: "c1", conceptId: "neap-tide", promptText: "When is a neap tide?", assessment: "correct", resolvedAt: at(4), kind: "retrieval" }] } }),
		sessionOf("s09-chat-app", 3, [turnOf("connector:1", 3, { connectorOrigin: "Claude", userPrompt: "What moves the tides?", pageActions: [highlight("cn-1", "Gravity weakens with distance.", tides), note("cn-1", "The far bulge.", tides, { framed: true })] })], { name: "Claude: tides", connector: { client: "Claude", chat: "abcdefgh", titled: true } }),
		sessionOf("s10-chat-app-waiting", 2, [turnOf("connector:2", 2, { connectorOrigin: "Claude", userPrompt: "", pageActions: [highlight("saved-1", "A quote on a page not opened yet.", pageAt("later"), { annotationId: null, unopened: true })] })], { connector: { client: "Claude", chat: "hgfedcba" } }),
		sessionOf("s11-pages", 2, [turnOf("a1", 2, { pageActions: [{ key: "artifact:page-turn", type: "artifact", artifactId: "page-turn", label: "Saved page" }] })], { artifactIds: ["page-own", "page-shared"] }),
		sessionOf("s12-other-page-user", 1, [turnOf("a2", 1, { pageActions: [{ key: "artifact:page-shared", type: "artifact", artifactId: "page-shared", label: "Saved page" }] }), turnOf("a3", 1)]),
	];
	// As they were saved before some fields existed.
	const old = sessionOf("s13-old", 30, [turnOf("o1", 30)]);
	delete old.learnerState;
	delete old.artifactIds;
	delete old.pageActions;
	sessions.push(old, sessionOf("s14-current", 0, [turnOf("n1", 0)]));
	return sessions;
}

const savedPage = (id, sessionId, daysAgo) => ({ id, sessionId, createdAt: at(daysAgo), updatedAt: at(daysAgo), label: id, outerHTML: "<p>page</p>", screenshotDataUrl: "data:image/png;base64,Zml4dHVyZQ==", tab: null, page: { title: id, url: "https://example.test/tides", annotations: [] } });
const openTabs = () => [{ id: 7, windowId: 3, active: true, ...pageAt("tides") }, { id: 8, windowId: 3, active: false, title: "paper.pdf", url: "https://example.test/paper.pdf" }];
const variedPages = () => [savedPage("page-own", "s11-pages", 2), savedPage("page-turn", "s11-pages", 2), savedPage("page-shared", "s11-pages", 2), savedPage("page-unlisted", "s11-pages", 2), savedPage("page-elsewhere", "s01-plain", 9)];

// An Onhand from before the summaries (after a rollback, say) saves sessions
// without them. The next start sees by updatedAt alone that a summary is
// behind, so whatever changes what a summary says must change updatedAt too: a
// save that does not could cost a saved page another session still uses. This
// looks at every save the suite's runtimes make.
export function createSessionSaveCheck() {
	const wrong = [];
	let compared = 0;
	return {
		summarize: null,
		// One of these for every profile: ids repeat from test to test.
		watch() {
			const saved = new Map();
			return (sessions) => {
				// Who called storage.set: Onhand, or a test that writes a session itself.
				const byOnhand = new Error().stack.split("\n")[3]?.includes("onhand-runtime.bundle.js");
				for (const session of Object.values(sessions)) {
					if (!Array.isArray(session?.turns)) continue;
					const summary = JSON.parse(JSON.stringify(this.summarize(session)));
					// Not used from a summary: it follows the setting whenever a session is opened.
					delete summary.learnerState?.mode;
					const says = JSON.stringify(summary);
					const before = saved.get(session.id);
					if (byOnhand && before) compared += 1;
					if (byOnhand && before && before.says !== says && before.updatedAt === session.updatedAt) wrong.push(`${before.says}\nbecame\n${says}`);
					saved.set(session.id, { says, updatedAt: session.updatedAt });
				}
				// The next change gets a time of its own.
				passTime(1);
			};
		},
		finish() {
			assert.ok(compared, "none of Onhand's saves was looked at");
			assert.deepEqual(wrong, [], "a save changed what the session's summary says and left updatedAt as it was: set updatedAt = nowIso() before it");
		},
	};
}

export async function runSessionSummaryRegressions({ installChromeStorageStub, createReplayHost }) {
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const before = { indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange };
	const settings = { diagnosticsEnabled: false, experimentalModelLaneClassifier: false, modelLaneClassifierDefaultMigrated: true, voiceDefaultsMigrated: true, learningMode: false };
	const useDatabase = (memory) => { globalThis.indexedDB = memory?.indexedDB; globalThis.IDBKeyRange = memory?.IDBKeyRange; };

	// A database as an older Onhand left it: version 2, sessions and saved pages, no summaries.
	const oldDatabase = async (sessions, pages = []) => {
		const memory = createMemoryIndexedDb();
		useDatabase(memory);
		await test.withRuntimeStoreForTest([SESSIONS, PAGES], "readwrite", (store, transaction) => {
			for (const session of sessions) store.put(session);
			for (const page of pages) transaction.objectStore(PAGES).put(page);
		});
		memory.log.length = 0;
		return memory;
	};
	const start = (currentSessionId = "s14-current", host = createReplayHost(), more = {}) => {
		installChromeStorageStub();
		Object.assign(globalThis.chrome.storage.local.data, { onhandBrowserRuntime: { settings, currentSessionId, ...more } });
		return createOnhandBrowserRuntime(host);
	};
	// The browser starts again on the same profile.
	const restart = (memory) => {
		const next = createMemoryIndexedDb(memory.disk);
		useDatabase(next);
		return next;
	};
	const stored = (memory, name = SESSIONS) => memory.disk.get("onhandBrowserRuntime").stores.get(name).records;
	const summariesIn = (memory) => new Map([...stored(memory, PAGES)].filter(([key]) => key.startsWith("session-summary:")).map(([, record]) => [record.sessionId, record]));
	const wholeReads = (memory) => memory.log.filter((entry) => entry.values && entry.store === SESSIONS).flatMap((entry) => entry.keys);
	const pageReads = (memory) => memory.log.filter((entry) => entry.values && entry.store === PAGES).flatMap((entry) => entry.keys).filter((key) => !key.startsWith("session-summary:"));
	const allIds = variedSessions().map((session) => session.id);

	try {
		// An update from a version without summaries. Every session is read once,
		// to make its summary; after that, only the one that is open.
		{
			const memory = await oldDatabase(variedSessions(), variedPages());
			const first = await start().listSessions();
			assert.equal(first.totalCount, allIds.length);
			assert.deepEqual([...summariesIn(memory).keys()], allIds, "every session has its summary after the first start");
			assert.equal(memory.disk.get("onhandBrowserRuntime").version, 2, "an older Onhand must still be able to open the database");
			for (const session of variedSessions()) assert.deepEqual(stored(memory).get(session.id), session, "making a summary changes nothing in the session");

			const next = restart(memory);
			const runtime = start();
			const listed = await runtime.listSessions();
			await runtime.listDueReviews({ now: NOW });
			await runtime.getState();
			assert.deepEqual(listed.sessions, first.sessions);
			assert.deepEqual(wholeReads(next), ["s14-current"], "a start must read one conversation, not all of them");
			assert.equal(next.log.some((entry) => entry.store === SESSIONS && entry.kind === "getAll"), false);
			assert.deepEqual(pageReads(next), [], "nor any saved page");
			assert.equal(next.log.some((entry) => entry.kind === "put"), false, "summaries that are right are not written again");
		}

		// A summary made by another version of this code is made again.
		{
			const memory = await oldDatabase(variedSessions());
			const { sessions } = await start().listSessions();
			for (const record of summariesIn(memory).values()) if (record.sessionId < "s05") Object.assign(record, { version: 0, summary: { ...record.summary, listItem: { title: "From another version" } } });
			const next = restart(memory);
			assert.deepEqual((await start().listSessions()).sessions, sessions);
			assert.deepEqual(wholeReads(next).sort(), [...allIds.filter((id) => id < "s05"), "s14-current"]);
		}

		// The same answers as from whole sessions, which is still how a browser
		// without IndexedDB works.
		{
			const ask = async (host, runtime) => {
				const answers = {};
				answers.list = await runtime.listSessions();
				answers.few = await runtime.listSessions(3);
				for (const activeUrl of ["", "https://example.test/tides"]) answers[`due ${activeUrl}`] = await runtime.listDueReviews({ now: NOW, limit: 10, activeUrl });
				for (const id of allIds) {
					answers[`replay ${id}`] = await runtime.getSessionReplay(id);
					answers[`notes ${id}`] = await runtime.exportSessionNotes(id);
				}
				for (const jump of [
					{ annotationId: "ann-1" }, { annotationId: "ann-2", target: "note" }, { annotationId: "ann-old" }, { annotationId: "ann-new" }, { annotationId: "pdf-1" }, { annotationId: "saved-1" }, { annotationId: "gone" },
					{ annotationId: "gone", conceptLabel: "neap tides at quarter moons", url: "https://example.test/tides#x" }, { conceptLabel: "attention weighs position", url: "https://example.test/paper.pdf" }, { conceptLabel: "neap tides", url: "https://example.test/nowhere" },
				]) {
					host.calls.length = 0;
					answers[`jump ${JSON.stringify(jump)}`] = [await runtime.jumpToLearnerSource(jump).catch((error) => error.message), structuredClone(host.calls)];
				}
				for (const chat of [{ client: "Claude", chat: "abcdefgh" }, { client: "Claude", chat: "hgfedcba", question: "Another?" }, { client: "ChatGPT", chat: "zzzzzzzz" }]) answers[`chat ${chat.chat}`] = await runtime.beginConnectorMarks(chat);
				answers.missing = await runtime.getSessionReplay("no-such-session").catch((error) => error.message);
				return JSON.parse(JSON.stringify(answers));
			};
			// The marks are gone from the open pages, so a jump has to find them by what the sessions say.
			const hostOptions = { tabs: openTabs(), rejectScrollToAnnotation: () => true };
			useDatabase(null);
			const wholeHost = createReplayHost(hostOptions);
			const whole = start("s14-current", wholeHost);
			globalThis.chrome.storage.local.data.onhandBrowserSessions = Object.fromEntries(variedSessions().map((session) => [session.id, session]));
			globalThis.chrome.storage.local.data.onhandBrowserArtifacts = Object.fromEntries(variedPages().map((page) => [page.id, page]));
			const expected = await ask(wholeHost, whole);
			assert.ok(expected["due "].reviews.length >= 2, "the sessions must have reviews to compare");
			assert.equal(expected.list.sessions.filter((session) => session.connectorClient).length, 2);

			const memory = await oldDatabase(variedSessions(), variedPages());
			for (const label of ["first start after an update", "next start"]) {
				const host = createReplayHost(hostOptions);
				const actual = await ask(host, start("s14-current", host));
				for (const key of Object.keys(expected)) assert.deepEqual(actual[key], expected[key], `${key}, on the ${label}`);
				restart(memory);
			}
		}

		// Looking for a mark reads the sessions that can hold it, and does not keep them.
		{
			const memory = await oldDatabase(variedSessions());
			const host = createReplayHost({ tabs: openTabs() });
			const runtime = start("s14-current", host);
			await runtime.listSessions();
			for (let turn = 0; turn < 2; turn += 1) {
				memory.log.length = 0;
				await runtime.jumpToLearnerSource({ annotationId: "ann-1" });
				assert.deepEqual(wholeReads(memory), ["s04-marks"], "only the session with the mark is read, and it is not kept");
			}
			memory.log.length = 0;
			host.calls.length = 0;
			await runtime.jumpToLearnerSource({ conceptLabel: "neap tides at quarter moons", url: "https://example.test/tides" });
			assert.equal(host.calls.find((call) => call.name === "highlight_text").args.text, "Neap tides come at the quarter moons.");
			assert.deepEqual(wholeReads(memory), ["s04-marks", "s05-drifted", "s09-chat-app"], "only sessions with a mark on that page are read");
		}

		// The browser closes while the summaries are being made.
		{
			const many = Array.from({ length: 170 }, (_, index) => sessionOf(`m${String(index).padStart(3, "0")}`, index % 40, [turnOf(`t${index}`, index % 40)]));
			const memory = await oldDatabase(many);
			let puts = 0;
			memory.control.kill = ({ kind }) => kind === "put" && ++puts > 120;
			void start("m000").listSessions();
			for (let look = 0; look < 5000 && !memory.control.dead; look += 1) await new Promise((resolve) => setImmediate(resolve));
			assert.equal(memory.control.dead, true);
			const done = summariesIn(memory).size;
			assert.ok(done > 0 && done < many.length, `the first start must have been cut short, ${done} of ${many.length} were made`);

			const next = restart(memory);
			assert.equal((await start("m000").listSessions()).totalCount, many.length);
			assert.equal(new Set(wholeReads(next)).size, many.length - done + 1, "the next start goes on from there");
			assert.equal(summariesIn(next).size, many.length);
			for (const session of many) assert.deepEqual(stored(next).get(session.id), session);
		}

		// An older Onhand for a while (a rollback), and then this one again. The
		// older one saves, adds and deletes sessions and knows of no summary.
		{
			const memory = await oldDatabase(variedSessions(), variedPages());
			await start().listSessions();
			const changed = stored(memory).get("s01-plain");
			const turns = [...changed.turns, turnOf("p3", 0)];
			await test.withRuntimeStoreForTest([SESSIONS, PAGES], "readwrite", (store, transaction) => {
				// One of its answers uses a page that another session saved.
				transaction.objectStore(PAGES).put(savedPage("page-of-older-version", "s99-new", 0));
				turns.at(-1).pageActions.push({ key: "artifact:page-of-older-version", type: "artifact", artifactId: "page-of-older-version", label: "Saved page" });
				store.put({ ...changed, turns, messages: messagesOf(turns), name: "Renamed by the older version", updatedAt: at(0, 90) });
				store.put(sessionOf("s99-new", 0, [turnOf("z1", 0)]));
				store.delete("s02-unnamed");
			});
			const listedPages = await test.listBrowserArtifactsForTest({ limit: 100 });
			assert.deepEqual(listedPages.map((page) => page.id).sort(), [...variedPages().map((page) => page.id), "page-of-older-version"].sort(), "a summary is never listed as a saved page");
			assert.equal((await test.listBrowserArtifactsForTest({ query: "session" })).length, 0);

			const next = restart(memory);
			const runtime = start();
			const { sessions } = await runtime.listSessions();
			const plain = sessions.find((session) => session.id === "s01-plain");
			assert.equal(plain.name, "Renamed by the older version");
			assert.equal(plain.turnCount, 3);
			assert.ok(sessions.some((session) => session.id === "s99-new"));
			assert.equal(sessions.some((session) => session.id === "s02-unnamed"), false);
			assert.deepEqual(wholeReads(next).sort(), ["s01-plain", "s14-current", "s99-new"], "only what changed is read again");
			assert.equal(summariesIn(next).has("s02-unnamed"), false, "a summary without its session is dropped");
			await runtime.deleteSession("s99-new");
			assert.equal(stored(next, PAGES).has("page-of-older-version"), true, "the page is still in use");
			await runtime.deleteSession("s01-plain");
			assert.equal(stored(next, PAGES).has("page-of-older-version"), false);
		}

		// The list of pages an app read, which one day's development builds kept
		// as a session, is removed here too, though it is known by its summary.
		{
			const memory = await oldDatabase([...variedSessions(), { ...variedSessions()[0], id: "s98-reads", connector: { client: "ChatGPT", titled: true, reads: true } }]);
			assert.deepEqual((await start().listSessions()).sessions.map((session) => session.id).sort(), allIds);
			assert.equal(stored(memory).has("s98-reads"), false);
			assert.equal(summariesIn(memory).has("s98-reads"), false);
		}

		// Deleting reads no other conversation and no page of the one that goes.
		{
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start();
			await runtime.listSessions();
			memory.log.length = 0;
			await runtime.deleteSession("s11-pages");
			assert.deepEqual(wholeReads(memory), ["s11-pages"], "deleting must not read other conversations");
			assert.deepEqual(pageReads(memory), [], "nor the pages it deletes");
			assert.deepEqual([...stored(memory, PAGES).keys()].filter((key) => !key.startsWith("session-summary:")).sort(), ["page-elsewhere", "page-shared"], "a page another session refers to is kept");
			assert.equal(stored(memory).has("s11-pages"), false);
			assert.equal(summariesIn(memory).has("s11-pages"), false);
			assert.equal((await runtime.listSessions()).sessions.some((session) => session.id === "s11-pages"), false);
			// The last session that refers to it goes: its owner is gone, so the page is read to see whose it was.
			await runtime.deleteSession("s12-other-page-user");
			assert.equal(stored(memory, PAGES).has("page-shared"), false);
			assert.equal(stored(memory, PAGES).has("page-elsewhere"), true);

			// The open conversation goes: the latest other one is read and opened.
			memory.log.length = 0;
			const { currentSession } = await runtime.deleteSession("s14-current");
			assert.equal(currentSession.sessionId, "s10-chat-app-waiting");
			assert.deepEqual(wholeReads(memory).sort(), ["s10-chat-app-waiting", "s14-current"]);
			assert.equal(stored(memory).get("s10-chat-app-waiting").turns.length, 1);
			await assert.rejects(runtime.deleteSession("s14-current"), /Session not found/);
			const next = restart(memory);
			assert.deepEqual((await start("s10-chat-app-waiting").listSessions()).sessions.map((session) => session.id).sort(), allIds.filter((id) => !["s11-pages", "s12-other-page-user", "s14-current"].includes(id)));
			assert.deepEqual(wholeReads(next), ["s10-chat-app-waiting"]);
		}

		// A summary that is behind its session must not cost a page the session refers to by now.
		{
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start();
			await runtime.listSessions();
			const plain = stored(memory).get("s01-plain");
			await test.withRuntimeStoreForTest(SESSIONS, "readwrite", (store) => { store.put({ ...plain, artifactIds: ["page-own"], updatedAt: at(0, 30) }); });
			memory.log.length = 0;
			await runtime.deleteSession("s11-pages");
			assert.equal(stored(memory, PAGES).has("page-own"), true);
			assert.deepEqual(wholeReads(memory).sort(), ["s01-plain", "s11-pages"]);
		}

		// Nothing but a whole session is ever saved. First at the only place that
		// saves, then by doing everything a reader or a chat app can do.
		{
			const memory = await oldDatabase(variedSessions(), variedPages());
			await start().listSessions();
			const whole = stored(memory).get("s04-marks");
			const { messages: _messages, ...withoutMessages } = whole;
			for (const partial of [test.summarizeSessionForTest(whole), withoutMessages, { ...whole, turns: undefined }, { ...whole, pageActions: null }]) {
				await assert.rejects(test.putSessionRecordsForTest([partial]), /not saved/);
			}
			assert.deepEqual(stored(memory).get("s04-marks"), whole);
			useDatabase(null);
			await assert.rejects(test.putSessionRecordsForTest([test.summarizeSessionForTest(whole)]), /not saved/);

			restart(memory);
			const host = createReplayHost();
			const runtime = start("s14-current", host);
			const original = new Map(variedSessions().map((session) => [session.id, session]));
			const mark = (id, text, chat) => ({ client: "Claude", chat, question: "And neap tides?", marks: [{ highlight: { tab: { id: 7, windowId: 3, title: "Page tides", url: "https://example.test/tides" }, annotation: { annotationId: id, matchedText: text } } }] });
			await runtime.listDueReviews({ now: NOW });
			await runtime.recordConnectorMarks(mark("cn-2", "Neap tides are the smallest.", "abcdefgh"));
			// Without its code, a call is of the same answer when it has the same question.
			assert.equal((await runtime.recordConnectorMarks(mark("cn-3", "Spring tides are the largest.", ""))).sessionId, "s09-chat-app");
			const other = await runtime.recordConnectorMarks({ ...mark("cn-4", "The far bulge.", ""), question: "Why two?" });
			assert.equal(stored(memory).get(other.sessionId).turns.length, 1);
			await runtime.switchSession("s04-marks");
			await runtime.renameSession("Named again");
			await runtime.restoreSession("s06-paper");
			await runtime.activateAction("highlight:ann-old", { sessionId: "s05-drifted" });
			await runtime.jumpToLearnerSource({ annotationId: "pdf-1" });
			await runtime.recordLiveTranscriptTurns({ sessionId: "s13-old", callId: "call-1", revision: 1, turns: [{ id: "v1", userPrompt: "Hello", reply: "Hi.", createdAt: at(0) }] });
			await runtime.updateSettings({ learningMode: true, diagnosticsEnabled: false });
			await runtime.startNewSession();
			await runtime.deleteSession("s03-empty");
			for (const [id, session] of original) {
				if (id === "s03-empty") continue;
				const now = stored(memory).get(id);
				for (const turn of session.turns) assert.ok(now.turns.some((candidate) => candidate.id === turn.id && candidate.reply === turn.reply && candidate.toolTraces?.length === turn.toolTraces.length), `${id} keeps its answer ${turn.id}`);
				assert.ok(now.messages.length >= Math.min(session.messages.length, 1), `${id} keeps its messages`);
				assert.ok((now.artifactIds || []).length >= (session.artifactIds || []).length, `${id} keeps its saved pages`);
			}
			assert.equal(stored(memory).get("s09-chat-app").turns.length, 2, "a chat app goes on in the session it began");
			assert.equal(stored(memory).get("s13-old").turns.length, 2);
			assert.equal(stored(memory).get("s04-marks").name, "Named again");
			// And each summary is the one its session gives.
			for (const [id, record] of summariesIn(memory)) {
				const session = stored(memory).get(id);
				assert.deepEqual(record.summary, JSON.parse(JSON.stringify(test.summarizeSessionForTest({ pageActions: [], artifactIds: [], ...session }))), `the summary of ${id}`);
			}
		}

		// A chat app goes on with a stored session while the reader deletes
		// another: whichever is first, the deleted one does not come back.
		for (let head = 0; head < 40; head += 1) {
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start();
			await runtime.listSessions();
			const call = async () => {
				for (let turn = 0; turn < head; turn += 1) await new Promise((resolve) => setImmediate(resolve));
				return await runtime.recordConnectorMarks(marks);
			};
			const marks = { client: "Claude", chat: "abcdefgh", question: "And neap tides?", marks: [{ highlight: { tab: { id: 7, windowId: 3, title: "Page tides", url: "https://example.test/tides" }, annotation: { annotationId: "cn-9", matchedText: "Neap tides are the smallest." } } }] };
			await Promise.all([runtime.deleteSession("s14-current"), call()]);
			const { sessions } = await runtime.listSessions();
			assert.equal(sessions.some((session) => session.id === "s14-current"), false, `${head} steps after the deletion began`);
			assert.equal(stored(memory).has("s14-current"), false);
			assert.equal(stored(memory).get("s09-chat-app").turns.length, 2);
		}

		// Every action uses the same store, so a session is one object in memory.
		// If it were two, the older one, saved last, would undo the newer.
		const steps = async (count) => { for (let step = 0; step < count; step += 1) await new Promise((resolve) => setImmediate(resolve)); };
		const slowHost = (slow) => {
			const host = createReplayHost({ tabs: openTabs(), rejectScrollToAnnotation: () => true });
			const { runCommand } = host;
			host.runCommand = async (name, args) => { await steps(slow(name, args)); return await runCommand(name, args); };
			return host;
		};
		const quote = (id, chat = "abcdefgh") => ({ client: "Claude", chat, question: `About ${id}?`, marks: [{ highlight: { tab: { id: 7, windowId: 3, title: "Page tides", url: "https://example.test/tides" }, annotation: { annotationId: id, matchedText: `Text of ${id}.` } } }] });
		const has = (memory, id, mark) => JSON.stringify(stored(memory).get(id)).includes(`"highlight:${mark}"`);
		const listIsWhatIsStored = async (memory, runtime, label) => {
			const listed = (await runtime.listSessions()).sessions.map((session) => [session.id, session.turnCount, session.modifiedAt]);
			assert.deepEqual(listed.sort(), [...stored(memory).values()].map((session) => [session.id, session.turns.length, session.updatedAt]).sort(), label);
		};
		const panelShowsItsOwnAnswers = async (memory, runtime, label) => {
			const { currentSession, turns } = await runtime.getState();
			assert.deepEqual(turns.map((turn) => turn.id), stored(memory).get(currentSession.sessionId).turns.map((turn) => turn.id), `the panel shows the answers of the session it names, ${label}`);
		};
		// The reader follows a chat app's link on a slow page and deletes another
		// session; meanwhile the chat app marks more in the same conversation.
		for (let head = 0; head < 60; head += 1) {
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start("s14-current", slowHost((name) => (name === "highlight_text" ? 200 : 1)));
			await runtime.listSessions();
			const following = runtime.activateAction("highlight:cn-1", { sessionId: "s09-chat-app" });
			await steps(head);
			await runtime.deleteSession("s01-plain");
			await runtime.recordConnectorMarks(quote("cn-2"));
			assert.ok(has(memory, "s09-chat-app", "cn-2"));
			await following;
			assert.ok(has(memory, "s09-chat-app", "cn-2"), `the chat app's answer is kept, ${head} steps`);
			await listIsWhatIsStored(memory, runtime, `${head} steps`);
		}
		// An action that began before the deletion ends between two others.
		{
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start("s14-current", slowHost((name, args) => (name !== "highlight_text" ? 1 : args.text.includes("Spring tides") ? 300 : 500)));
			await runtime.listSessions();
			const first = runtime.activateAction("highlight:ann-old", { sessionId: "s05-drifted" });
			await steps(50);
			await runtime.deleteSession("s01-plain");
			const second = runtime.activateAction("highlight:cn-1", { sessionId: "s09-chat-app" });
			await first;
			await runtime.recordConnectorMarks(quote("cn-2"));
			await second;
			assert.ok(has(memory, "s09-chat-app", "cn-2"));
			await listIsWhatIsStored(memory, runtime, "after an action that spans the deletion");
		}
		// Several at once beside a deletion that is saved, or fails at one of its steps.
		for (const failing of ["", "deletion", "last step"]) for (let head = 0; head < 40; head += 1) {
			const label = `${head} steps${failing && `, the ${failing} fails`}`;
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start("s14-current", slowHost((name) => (name === "highlight_text" ? (head * 7) % 60 : (head * 3) % 5)));
			await runtime.listSessions();
			const spoken = (sessionId, callId) => runtime.recordLiveTranscriptTurns({ sessionId, callId, revision: 1, turns: [{ id: "v1", userPrompt: "Hello", reply: "Hi.", createdAt: at(0) }] });
			const deleting = async () => {
				await steps(head);
				if (failing === "deletion") memory.control.fail = ({ kind, name, key }) => (kind === "delete" && name === SESSIONS && key === "s14-current" ? new Error("The deletion failed") : null);
				const area = globalThis.chrome.storage.local;
				const { set } = area;
				if (failing === "last step") area.set = async () => { if (!stored(memory).has("s14-current")) { area.set = set; throw new Error("The last step failed"); } };
				const deleted = runtime.deleteSession("s14-current");
				await (failing ? assert.rejects(deleted, /failed/) : deleted);
				memory.control.fail = null;
			};
			await Promise.all([
				deleting(),
				runtime.activateAction("highlight:cn-1", { sessionId: "s09-chat-app" }),
				steps((head * 5) % 23).then(() => runtime.recordConnectorMarks(quote("cn-2"))),
				steps((head * 11) % 37).then(() => runtime.recordConnectorMarks(quote("cn-3"))),
				steps((head * 13) % 31).then(() => spoken("s05-drifted", "call-1")),
				runtime.activateAction("highlight:ann-old", { sessionId: "s05-drifted" }),
			]);
			for (const mark of ["cn-2", "cn-3"]) assert.ok(has(memory, "s09-chat-app", mark), `${mark}, ${label}`);
			assert.equal(stored(memory).get("s05-drifted").turns.length, 2, label);
			assert.equal(stored(memory).has("s14-current"), failing === "deletion", label);
			await listIsWhatIsStored(memory, runtime, label);
			if (failing === "deletion") {
				assert.equal((await runtime.getState()).currentSession.sessionId, "s14-current", label);
				await runtime.deleteSession("s14-current");
				assert.equal(stored(memory).has("s14-current"), false, label);
				await listIsWhatIsStored(memory, runtime, label);
			}
			await listIsWhatIsStored(restart(memory), start(), `${label}, after a restart`);
		}
		// An action still running on a session that is deleted ends without saving
		// it again. When the deletion fails, what the action did is kept.
		for (const failing of ["", "deletion"]) for (const [target, mark] of [["s09-chat-app", "highlight:cn-1"], ["s05-drifted", "highlight:ann-old"]]) for (let head = 0; head < 40; head += 1) {
			const label = `${target}, ${head} steps${failing && ", the deletion fails"}`;
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start(target, slowHost((name) => (name === "highlight_text" ? 12 : 1)));
			await runtime.listSessions();
			const marked = target === "s09-chat-app" ? steps((head * 7) % 23).then(() => runtime.recordConnectorMarks(quote("cn-2"))) : null;
			const clicked = runtime.activateAction(mark, { sessionId: target }).catch((error) => assert.match(error.message, /Session not found/, label));
			await steps(head);
			if (failing) memory.control.fail = ({ kind, name, key }) => (kind === "delete" && name === SESSIONS && key === target ? new Error("The deletion failed") : null);
			const deleted = runtime.deleteSession(target);
			await (failing ? assert.rejects(deleted, /failed/, label) : deleted);
			memory.control.fail = null;
			await Promise.all([marked, clicked]);
			assert.equal(stored(memory).has(target), Boolean(failing), label);
			if (failing && marked) assert.ok([...stored(memory).keys()].some((id) => has(memory, id, "cn-2")), `the chat app's mark is kept, ${label}`);
			await listIsWhatIsStored(memory, runtime, label);
			await panelShowsItsOwnAnswers(memory, runtime, label);
			assert.equal((await runtime.getState()).currentSession.sessionId === target, Boolean(failing), label);
		}
		// Nor does the panel show what it did once the reader has opened another session.
		for (let head = 0; head < 40; head += 1) {
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start("s05-drifted", slowHost((name) => (name === "highlight_text" ? 12 : 1)));
			await runtime.listSessions();
			const clicked = runtime.activateAction("highlight:ann-old", { sessionId: "s05-drifted" });
			await steps(head);
			await runtime.switchSession("s01-plain");
			await clicked;
			await panelShowsItsOwnAnswers(memory, runtime, `opened after ${head} steps`);
		}
		// Clicks on a deleted session, and new names for the open one, end at each
		// step of the code while the open one is deleted. The deletion does not wait
		// for itself, and what it opens is a session that is there.
		{
			const memory = await oldDatabase(variedSessions(), variedPages());
			const host = createReplayHost({ tabs: openTabs(), rejectScrollToAnnotation: () => true });
			const { runCommand } = host;
			const runtime = start("s14-current", host);
			// The next one to open is in memory: the deletion does not stop to read it.
			for (const id of ["s12-other-page-user", "s14-current"]) await runtime.switchSession(id);
			const clicks = [];
			let clear = null;
			host.runCommand = async (name, args) => {
				if (name === "highlight_text") await new Promise((resolve) => clicks.push(resolve));
				if (name === "clear_annotations") await new Promise((resolve) => { clear = resolve; });
				return await runCommand(name, args);
			};
			const actions = Array.from({ length: 60 }, () => runtime.activateAction("highlight:ann-old", { sessionId: "s05-drifted" }));
			while (clicks.length < actions.length) await steps(1);
			await runtime.deleteSession("s05-drifted");
			const deleting = runtime.deleteSession("s14-current").then(() => "ended");
			while (!clear) await steps(1);
			for (const [step, endClick] of clicks.entries()) {
				endClick();
				actions.push(runtime.renameSession("Named"));
				if (step === 20) clear();
				await null;
			}
			assert.equal(await Promise.race([deleting, steps(5000).then(() => "waits for itself")]), "ended");
			await Promise.all(actions);
			for (const id of ["s05-drifted", "s14-current"]) assert.equal(stored(memory).has(id), false, id);
			await listIsWhatIsStored(memory, runtime, "actions that end at each step");
			await panelShowsItsOwnAnswers(memory, runtime, "actions that end at each step");
		}
		// A session that is deleted while it is being read stays deleted.
		for (let head = 0; head < 12; head += 1) {
			const memory = await oldDatabase(variedSessions(), variedPages());
			const runtime = start();
			await runtime.listSessions();
			const deleting = steps(head).then(() => runtime.deleteSession("s09-chat-app"));
			const looking = steps(4).then(() => runtime.beginConnectorMarks({ client: "Claude", chat: "abcdefgh" }));
			await Promise.all([deleting, looking]);
			await listIsWhatIsStored(memory, runtime, `${head} steps`);
		}

		// A save that does not reach the disk leaves session and summary as they were.
		for (const cut of ["fail", "kill"]) {
			const memory = await oldDatabase(variedSessions());
			const runtime = start();
			await runtime.listSessions();
			const session = structuredClone(stored(memory).get("s14-current"));
			const summary = structuredClone(summariesIn(memory).get("s14-current"));
			if (cut === "fail") memory.control.fail = ({ kind }) => (kind === "commit" ? new Error("The disk is full") : null);
			else memory.control.kill = ({ kind, name }) => kind === "put" && name === PAGES;
			const saving = runtime.renameSession("Never saved");
			if (cut === "fail") await assert.rejects(saving, /disk is full/);
			else for (let look = 0; look < 5000 && !memory.control.dead; look += 1) await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(stored(memory).get("s14-current"), session);
			assert.deepEqual(summariesIn(memory).get("s14-current"), summary);
			restart(memory);
			assert.equal((await start().listSessions()).sessions.find((entry) => entry.id === "s14-current").name, "Session s14-current");
		}

		// Records in a bad state: they are listed, or at least left alone, and the others are fine.
		{
			const damaged = [
				{ ...sessionOf("x1-turn-gone", 3, [turnOf("k1", 3)]), turns: [null, turnOf("k2", 3)] },
				{ id: "x2-only-an-id" },
				{ ...sessionOf("x3-wrong-kinds", 3), messages: "none", turns: {}, pageActions: null, learnerState: "learning" },
			];
			const memory = await oldDatabase([...variedSessions(), ...damaged]);
			for (let turn = 0; turn < 2; turn += 1) {
				const { sessions } = await start().listSessions();
				assert.deepEqual(sessions.map((session) => session.id).sort(), [...allIds, ...damaged.map((session) => session.id)]);
				await start().listDueReviews({ now: NOW });
				restart(memory);
			}
			for (const session of damaged) assert.deepEqual(stored(memory).get(session.id), session);

			// One that the browser cannot read at all used to keep Onhand from starting.
			const unreadable = await oldDatabase(variedSessions());
			unreadable.control.fail = ({ kind, name, key }) => (kind === "get" && name === SESSIONS && key === "s06-paper" ? new Error("Failed to read large IndexedDB value") : null);
			const runtime = start("s14-current", createReplayHost(), { sessions: { "s06-paper": sessionOf("s06-paper", 40), "s98-legacy": sessionOf("s98-legacy", 40, [turnOf("g1", 40)]) } });
			assert.deepEqual((await runtime.listSessions()).sessions.map((session) => session.id).sort(), [...allIds.filter((id) => id !== "s06-paper"), "s98-legacy"].sort());
			assert.equal(stored(unreadable).get("s06-paper").turns.length, 1, "an older copy must not replace it");
		}

		// The disk is full: the list still comes, and the summaries when there is room.
		{
			const memory = await oldDatabase(variedSessions());
			memory.control.fail = ({ kind }) => (kind === "commit" ? new Error("The disk is full") : null);
			assert.equal((await start().listSessions()).totalCount, allIds.length);
			assert.equal(summariesIn(memory).size, 0);
			const next = restart(memory);
			assert.equal((await start().listSessions()).totalCount, allIds.length);
			assert.equal(summariesIn(next).size, allIds.length);
		}

		// A conversation that is listed but cannot be read now is not "not found",
		// and a chat app does not start a second one under the same code.
		{
			const memory = await oldDatabase(variedSessions());
			const runtime = start();
			await runtime.listSessions();
			memory.control.fail = ({ kind, name }) => (kind === "get" && name === SESSIONS ? new Error("The read failed") : null);
			await assert.rejects(runtime.switchSession("s04-marks"), /The read failed/);
			await assert.rejects(runtime.beginConnectorMarks({ client: "Claude", chat: "abcdefgh" }), /The read failed/);
			memory.control.fail = null;
			assert.equal((await runtime.switchSession("s04-marks")).currentSession.sessionId, "s04-marks");
			assert.equal((await runtime.getState()).currentSession.sessionId, "s04-marks");
		}

		// Stored summaries are read back by later versions. When this fails, the
		// summary has changed: raise SESSION_SUMMARY_VERSION, or old sessions keep
		// the old one, and then update the text below.
		assert.deepEqual(JSON.parse(JSON.stringify(test.summarizeSessionForTest(variedSessions()[3]))), {
			id: "s04-marks",
			updatedAt: "2026-12-14T12:01:00.000Z",
			listItem: {
				path: "s04-marks", id: "s04-marks", title: "Session s04-marks", name: "Session s04-marks", preview: "Question m2?",
				messageCount: 4, turnCount: 2, pageActionCount: 3, artifactCount: 0, highlightCount: 2, noteCount: 1, replayableCount: 2,
				canRestore: true, modifiedAt: "2026-12-14T12:01:00.000Z", createdAt: "2026-12-14T12:00:00.000Z", isCurrent: false,
			},
			artifactIds: [],
			markIds: ["ann-2", "ann-1"],
			markUrls: ["https://example.test/tides"],
		});
		console.log("Session summaries: one conversation read at a start, the same answers as from all of them, no session saved from its summary, and updates cut short or undone passed");
	} finally {
		for (const [name, value] of Object.entries(before)) if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
	}
}
