import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Learning mode asks a model which open tabs could help with a problem. With
// only the reader's page open and no collection of PDFs linked from it, that
// call had nothing to choose from and held the answer back about 3 s.
export async function runLearningPlanRegressions({ installChromeStorageStub, createReplayHost, replaySmokeTab, waitForRuntimeCompletion }) {
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const problem = { text: "Problem 2. Show that the sum of two even numbers is even." };
	const ask = async ({ tabs = [replaySmokeTab()], linkedPdfs = 0, selection = problem, learningMode = true } = {}) => {
		installChromeStorageStub();
		const host = createReplayHost({ tabs, selection });
		const runCommand = host.runCommand.bind(host);
		const linkReads = [];
		host.runCommand = async (name, args) => {
			if (name !== "search_linked_pdf_corpus") return await runCommand(name, args);
			linkReads.push(args);
			if (linkedPdfs instanceof Error) throw linkedPdfs;
			return { tab: tabs[0], linkedPdfCount: linkedPdfs };
		};
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-1", aiApiKey: "test", authMode: "api-key", diagnosticsEnabled: false });
		await runtime.submitPrompt({ prompt: "Could you help me solve this?", targetWindowId: 3, learningMode });
		const turn = (await waitForRuntimeCompletion(runtime)).turns.at(-1);
		const planned = turn.preparationTiming.learningPlanMs !== undefined;
		// The scripted model's replies are all for the answer, so a planner call uses one of them up.
		if (!planned) assert.equal(turn.reply, "Browser runtime smoke ok");
		return { planned, linkReads };
	};

	const alone = await ask();
	assert.equal(alone.planned, false, "one open page without linked PDFs is answered without the planner");
	assert.deepEqual(alone.linkReads, [{ tabId: 7, linksOnly: true }], "its links are counted, and no PDF is searched");
	assert.equal((await ask({ linkedPdfs: 1 })).planned, false, "one linked PDF is not a collection to search");
	assert.equal((await ask({ linkedPdfs: new Error("Cannot access contents of url") })).planned, false, "a page whose links cannot be read has none to search");
	assert.equal((await ask({ linkedPdfs: 2 })).planned, true, "a course page that links PDFs still gets its search planned");

	const notes = replaySmokeTab({ id: 8, active: false, title: "Lecture notes", url: "https://course.test/notes" });
	const withNotes = await ask({ tabs: [replaySmokeTab(), notes] });
	assert.equal(withNotes.planned, true, "another open tab is still considered");
	assert.deepEqual(withNotes.linkReads, [], "the links need no look when another tab is open");
	const otherWindow = await ask({ tabs: [replaySmokeTab(), { ...notes, windowId: 4 }] });
	assert.equal(otherWindow.planned, true, "a tab in another window counts");

	const answerMode = await ask({ learningMode: false });
	assert.deepEqual([answerMode.planned, answerMode.linkReads.length], [false, 0], "Answer mode does neither");

	// The command itself: a count reads the links and fetches nothing.
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const command = source.slice(source.indexOf('case "search_linked_pdf_corpus": {'), source.indexOf('case "activate_tab": {'));
	let searches = 0;
	const dependencies = {
		resolveReadTargetTab: async () => ({ id: 7 }),
		withTabCommand: async (_id, run) => await run(),
		pageFunctionCall: () => ({ expression: "", options: {} }),
		collectPdfLinksInPage: () => {},
		evaluateInTab: async () => [{ url: "https://course.test/1.pdf" }, { url: "https://course.test/2.pdf" }],
		withOperationTimeout: (work) => work,
		searchPdfCorpus: async () => { searches += 1; return { readableSourceCount: 2 }; },
		simplifyTab: (tab) => tab,
	};
	const run = new Function(...Object.keys(dependencies), `return async (args) => { switch ("search_linked_pdf_corpus") { ${command} } };`)(...Object.values(dependencies));
	assert.deepEqual(await run({ tabId: 7, linksOnly: true }), { tab: { id: 7 }, linkedPdfCount: 2 });
	assert.equal(searches, 0, "counting the links downloads no PDF");
	assert.equal((await run({ tabId: 7 })).corpus.readableSourceCount, 2);
	assert.equal(searches, 1, "a search still searches");
}
