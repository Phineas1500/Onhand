import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const docUrl = (id) => `https://docs.google.com/document/d/${id}/edit`;
const viewerUrl = (id) => `chrome-extension://onhand-test/pdf-viewer.html?url=${encodeURIComponent(`https://docs.google.com/document/d/${id}/export?format=pdf`)}`;

// The background's own two mark commands for a Google Doc, with made-up tabs.
export async function createGoogleDocsBrowser(source = null) {
	source ||= await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	// Every Google Docs function of the background, and the four others they use.
	const names = new Set([...source.matchAll(/^(?:async )?function (\w*GoogleDocs\w*|googleDocs\w*)\(/gm)].map((match) => match[1]));
	const functions = [...names, "pageMoveForTab", "pdfTabMatchesSource", "stripUrlHash", "withOperationTimeout"].map((name) => {
		const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
		assert.ok(start >= 0, `Missing production function ${name}`);
		return source.slice(start, source.indexOf("\n}", start) + 2);
	}).join("\n");
	const state = [
		...source.match(/^(?:const|let) googleDocs\w+ = .*;$/gm),
		...source.match(/^const (?:TAB_COMMAND_TIMEOUT_MS|ONHAND_PDF_VIEWER_SLOW_SITE_READY_TIMEOUT_MS) = \d+;$/gm),
		...(source.match(/^const GOOGLE_DOC_\w+ =\s+".*";$/gm) || []),
	];
	const between = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
	const highlightCase = between('case "highlight_text": {', 'case "show_note": {');
	const noteCase = between('case "show_note": {', 'case "reopen_onhand_pdf_viewer": {');
	const tabClosed = `${between("tidyOnTabEvent(chrome.tabs.onRemoved, ", "\n});")}\n});`;

	return function browser(documents) {
		const h = { documents: { ...documents }, tabs: new Map(), front: 0, pdfExports: [], openedWith: [], textExports: 0, viewers: new Map(), marks: [], notes: [], moves: [], asleep: new Set(), failOpen: "", slowOpen: null, slowText: null, waits: 0 };
		let nextTab = 100;
		h.addTab = (id, url) => h.tabs.set(id, { id, windowId: 1, url, status: "complete" });
		h.closeTab = (id) => { h.tabs.delete(id); h.viewers.delete(id); h.tabClosed(id); };
		const dependencies = {
			chrome: { tabs: {
				get: async (id) => { if (!h.tabs.has(id)) throw new Error(`No tab with id: ${id}.`); return { ...h.tabs.get(id), active: h.front === id }; },
				onRemoved: { addListener: (run) => { h.tabClosed = run; } },
			} },
			tidyOnTabEvent: (event, listener) => event.addListener(listener),
			pruneNoteFrames: async () => {},
			fetch: async (url) => {
				h.textExports += 1;
				await h.slowText;
				const text = h.documents[/\/d\/([^/]+)/.exec(url)[1]];
				return { ok: text !== undefined, status: text === undefined ? 403 : 200, headers: { get: () => "text/plain" }, text: async () => text };
			},
			resolveTargetTab: async (args) => await dependencies.chrome.tabs.get(args.tabId ?? h.front),
			withTabCommand: async (id, run, timeoutMs = 15000) => {
				let limit;
				const tooLong = new Promise((_resolve, reject) => (limit = setTimeout(() => reject(new Error(`Timed out waiting for page command on tab ${id}`)), timeoutMs)));
				return await Promise.race([run(), tooLong]).finally(() => clearTimeout(limit));
			},
			wakeTabForPageCommand: async (tab) => { h.asleep.delete(tab.id); return tab; },
			simplifyTab: (tab) => ({ id: tab.id, url: tab.url }),
			isOnhandPdfViewerLikeUrl: (url) => String(url).startsWith("chrome-extension://onhand-test/pdf-viewer.html"),
			extractPdfSourceUrlFromViewerLikeUrl: (url) => new URL(url).searchParams.get("url"),
			normalizePdfUrlCandidate: () => "",
			openPdfInOnhandViewer: async (args) => {
				const id = /\/d\/([^/]+)/.exec(args.pdfUrl)[1];
				h.pdfExports.push(id);
				h.openedWith.push(args);
				const tabId = nextTab++;
				h.addTab(tabId, viewerUrl(id));
				if (args.active !== false) h.front = tabId;
				const text = h.documents[id];
				await h.slowOpen;
				const error = h.tabs.has(tabId) ? h.failOpen : `No tab with id: ${tabId}.`;
				h.viewers.set(tabId, { text, ok: !error, error });
				return { tab: { id: tabId }, viewerUrl: viewerUrl(id), opened: true, alreadyOpen: false, viewerReady: error ? { ok: false, error } : { ok: true } };
			},
			safeWaitForOnhandPdfViewerReady: async (tabId) => {
				h.waits += 1;
				return { ok: h.viewers.get(tabId)?.ok === true && !h.asleep.has(tabId) };
			},
			runPdfViewerToolkitMethod: async (tab, ...rest) => await dependencies.runPageToolkitMethod(tab.id, ...rest),
			waitForRestOfPage: async () => false,
			leftOutNote: () => ({}),
			runPageToolkitMethod: async (tabId, method, first, ...rest) => {
				const viewer = h.viewers.get(tabId);
				if (method === "showNote") {
					if (!h.marks.some((mark) => mark.tabId === tabId && mark.annotationId === first)) throw new Error(`No annotation found with id ${first}`);
					h.notes.push({ tabId, annotationId: first, note: rest[0] });
					return { annotationId: first, text: rest[0] };
				}
				const options = rest[0];
				if (options.clearExisting) h.marks = h.marks.filter((mark) => mark.tabId !== tabId);
				if (!viewer?.ok) throw new Error(`the viewer holds no PDF${viewer?.error ? `: ${viewer.error}` : ""}`);
				// "near:" stands for a quote the viewer matches to its closest words only.
				const near = first.startsWith("near:");
				if (near ? options.exactOnly === true || options.allowApproximate === false : !viewer.text.includes(first)) throw new Error(`No visible text matched: ${first}`);
				// Each viewer counts its own marks: two made in one moment can have one id.
				const annotationId = `mark-${h.marks.filter((mark) => !h.sameMoment || mark.tabId === tabId).length + 1}`;
				h.marks.push({ tabId, annotationId, text: first, ...(near ? { near } : {}) });
				h.moves.push(options.pageMove);
				return { annotationId, matchedText: first };
			},
		};
		h.page = new Function(...Object.keys(dependencies), `${state.join("\n")}\n${functions}\n${tabClosed}\nreturn { run: async (name, args) => { switch (name) { ${highlightCase} ${noteCase} } }, read: extractGoogleDocsTextExportForTab, kept: () => [googleDocsTextDigests.size, [...googleDocsAnswers.values()].reduce((sum, answer) => sum + answer.viewers.size, 0)] };`)(...Object.values(dependencies));
		h.run = h.page.run;
		h.mark = (args, turn = "answer-1") => h.run("highlight_text", { reuseExisting: true, scrollIntoView: true, ...(turn ? { pageMove: { turn, since: 5 } } : {}), ...args });
		h.note = (args, turn = "answer-1") => h.run("show_note", { note: "Why it matters.", ...(turn ? { pageMove: { turn, since: 5 } } : {}), ...args });
		return h;
	};
}

// A mark in a Google Doc is made in Onhand's PDF viewer, on an export of the
// document. Every mark used to export it again and open one more tab: an
// answer with five marks, five exports and five tabs. Runs the two commands
// themselves with made-up tabs, and counts exports and tabs.
export async function runGoogleDocsMarkRegressions(source = null) {
	const browser = await createGoogleDocsBrowser(source);
	const passages = ["The pool was warm.", "The snails hid.", "Rain fell at noon.", "The crab moved on.", "The tide came back."];
	const text = passages.join("\n\n");

	{
		// Five marks and a note each in one answer: one export, one tab, brought to the front once.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		h.front = 1;
		const results = [];
		for (const passage of passages) {
			results.push(await h.mark({ tabId: 1, text: passage }));
			await h.note({ tabId: 1, annotationId: results.at(-1).annotation.annotationId });
		}
		assert.deepEqual(h.pdfExports, ["notes"], "one export for the answer");
		assert.equal(h.tabs.size, 2, "one more tab");
		assert.equal(h.textExports, 0, "a mark that is found needs nothing else from the document");
		assert.equal(new Set(results.map((result) => result.tab.id)).size, 1);
		assert.equal(h.notes.length, 5, "a note goes to the viewer that holds its mark, also when the document's tab is named");
		assert.deepEqual(h.moves.map((move) => move?.turn), Array(5).fill("answer-1"), "the viewer is told which answer a mark is of, and moves once for it");

		// Asked to clear older highlights first, a mark leaves this answer's own:
		// they are cited, and each used to have a tab of its own.
		await h.mark({ tabId: 1, text: "crab", clearExisting: true });
		assert.equal(h.marks.length, 6);
		assert.equal(h.pdfExports.length, 1);

		// The next question exports again: the document may have been edited since.
		await h.mark({ tabId: 1, text: passages[0] }, "answer-2");
		await h.mark({ tabId: 1, text: passages[1] }, "answer-2");
		assert.equal(h.pdfExports.length, 2);
		// A mark that names no answer (a session being put back) leaves that alone.
		await h.mark({ tabId: 1, text: passages[2] }, "");
		await h.mark({ tabId: 1, text: passages[2] }, "");
		assert.equal(h.pdfExports.length, 4, "each on its own, as before");
		await h.mark({ tabId: 1, text: passages[3] }, "answer-2");
		assert.equal(h.pdfExports.length, 4);
	}
	{
		// A chat app's call names its marks' answer itself.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		for (const passage of passages) {
			const { annotation } = await h.mark({ tabId: 1, text: passage, answerId: "call-1" }, "");
			await h.note({ tabId: 1, annotationId: annotation.annotationId }, "");
		}
		assert.equal(h.pdfExports.length, 1);
		assert.equal(h.notes.length, 5);
	}
	{
		// The reader goes back to the document and writes on. Their tab stays in front.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		await h.run("highlight_text", { tabId: 1, text: passages[0], pageMove: { turn: "earlier" } }).then(() => { h.pdfExports.length = 0; });
		h.front = 1;
		await h.mark({ text: passages[0] });
		const first = h.front;
		assert.notEqual(first, 1);
		h.front = 1;
		const second = await h.mark({ text: passages[1] });
		assert.equal(second.tab.id, first, "the mark goes to the viewer behind");
		await h.note({ annotationId: second.annotation.annotationId });
		assert.equal(h.notes.at(-1).tabId, first, "and its note after it");
		assert.equal(h.front, 1);
		// Not in the document: its text is looked at, and there is no other export.
		const missed = h.pdfExports.length;
		await assert.rejects(h.mark({ text: "Nobody wrote this." }), /No visible text matched/);
		assert.deepEqual([h.pdfExports.length - missed, h.textExports], [1, 1], "with no earlier read to compare with, it is exported once more");
		for (const wording of ["Nor this.", "Nor that.", "Nor the other."]) await assert.rejects(h.mark({ text: wording }), /No visible text matched/);
		assert.deepEqual([h.pdfExports.length - missed, h.textExports], [1, 2], "the text has not changed: a miss is a miss, looked up once for all wordings");
		await h.mark({ text: "near: words close to it" });
		assert.equal(h.pdfExports.length - missed, 1);
		// Written after the export, and read by the model since: found in a new
		// one, which opens behind the document.
		h.documents.notes += "\n\nWritten just now.";
		await h.page.read(h.tabs.get(1));
		const fresh = await h.mark({ text: "Written just now." });
		assert.equal(h.pdfExports.length - missed, 2);
		assert.notEqual(fresh.tab.id, first);
		assert.equal(h.front, 1, "the reader is not taken from what they are writing");
		await h.note({ annotationId: second.annotation.annotationId });
		assert.equal(h.notes.at(-1).tabId, first, "a mark made before stays where it is");
		await h.mark({ text: passages[2] });
		assert.equal(h.marks.at(-1).tabId, fresh.tab.id);
		assert.equal(h.pdfExports.length - missed, 2);
		// Close words are not taken for a passage while the document has moved on.
		h.documents.notes += "\n\nnear";
		await h.page.read(h.tabs.get(1));
		await h.mark({ text: "near: something else" });
		assert.equal(h.pdfExports.length - missed, 3);
	}
	{
		// The viewer is closed between two marks, or shows something else by then.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		const { tab, annotation } = await h.mark({ tabId: 1, text: passages[0] });
		h.closeTab(tab.id);
		h.front = 1;
		await assert.rejects(h.note({ tabId: 1, annotationId: annotation.annotationId }), /No annotation found/, "its note is answered as one for a mark that is gone");
		const again = await h.mark({ tabId: 1, text: passages[1] });
		assert.equal(h.pdfExports.length, 2);
		assert.equal(h.front, 1, "a viewer the reader closed does not come back to the front");
		h.tabs.get(again.tab.id).url = "https://example.test/";
		assert.notEqual((await h.mark({ tabId: 1, text: passages[2] })).tab.id, again.tab.id);
		assert.equal(h.pdfExports.length, 3);
		// What is kept goes with the tabs.
		await assert.rejects(h.mark({ tabId: 1, text: "Nobody wrote this." }), /No visible text matched/);
		assert.deepEqual(h.page.kept(), [1, 1]);
		for (const id of [...h.tabs.keys()]) h.closeTab(id);
		await new Promise((resolve) => setTimeout(resolve, 1));
		assert.deepEqual(h.page.kept(), [0, 0]);
	}
	{
		// Two documents have a viewer each; two tabs of one document share it.
		const h = browser({ notes: text, essay: "An essay about tides." });
		h.addTab(1, docUrl("notes"));
		h.addTab(2, docUrl("essay"));
		h.addTab(3, `${docUrl("notes")}?tab=t.0`);
		await h.mark({ tabId: 1, text: passages[0] });
		const front = h.front;
		await h.mark({ tabId: 2, text: "An essay about tides." });
		await h.mark({ tabId: 3, text: passages[1] });
		await h.mark({ tabId: 2, text: "about tides" });
		assert.deepEqual(h.pdfExports, ["notes", "essay"]);
		assert.equal(h.front, front, "one answer brings one viewer to the front");
	}
	{
		// Answers side by side, as a chat app's calls are, or one of them beside
		// Onhand's own: each has its viewer, and every note finds its mark.
		for (const [ids, answers] of [
			[["notes", "essay"], [{ answerId: "call-1" }, { answerId: "call-2" }]],
			[["notes", "notes"], [{ answerId: "call-1" }, { pageMove: { turn: "answer-1", since: 5 } }]],
		]) {
			const h = browser({ notes: text, essay: text });
			h.sameMoment = true;
			ids.forEach((id, index) => h.addTab(index + 1, docUrl(id)));
			const tabs = await Promise.all(answers.map(async (answer, index) => {
				const used = new Set();
				for (const passage of passages) {
					const { tab, annotation } = await h.mark({ tabId: index + 1, text: passage, ...answer }, "");
					const note = `${index}: ${passage}`;
					await h.note({ tabId: index + 1, annotationId: annotation.annotationId, note, ...answer }, "");
					assert.equal(h.notes.find((shown) => shown.note === note).tabId, tab.id);
					used.add(tab.id);
				}
				return [...used];
			}));
			assert.deepEqual(h.pdfExports, ids);
			assert.equal(new Set(tabs.flat()).size, 2);
			assert.equal(h.notes.length, 10);
		}
	}
	{
		// Four answers are kept. The oldest of five exports again if it goes on.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		for (const turn of ["one", "two", "three", "four", "five"]) await h.mark({ tabId: 1, text: passages[0] }, turn);
		assert.deepEqual(h.page.kept(), [0, 4]);
		for (const turn of ["two", "three", "four", "five"]) await h.mark({ tabId: 1, text: passages[1] }, turn);
		assert.equal(h.pdfExports.length, 5);
		await h.mark({ tabId: 1, text: passages[1] }, "one");
		assert.equal(h.pdfExports.length, 6);
	}
	{
		// The browser has put the viewer to sleep: it is woken, not opened again.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		const { tab } = await h.mark({ tabId: 1, text: passages[0] });
		h.asleep.add(tab.id);
		assert.equal((await h.mark({ tabId: 1, text: passages[1] })).tab.id, tab.id);
		assert.equal(h.pdfExports.length, 1);
		// The text can't be had any more (signed out, or no access): a miss stays
		// a miss, and no viewer that could only show an error is opened for it.
		await h.page.read(h.tabs.get(1));
		await h.mark({ tabId: 1, text: passages[0] }, "answer-2");
		for (const answer of ["<!doctype html><title>Sign in</title>", undefined]) {
			h.documents.notes = answer;
			await assert.rejects(h.mark({ tabId: 1, text: "Nobody wrote this." }, "answer-2"), /No visible text matched/);
			await h.mark({ tabId: 1, text: passages[1] }, "answer-2");
		}
		assert.equal(h.pdfExports.length, 2);
		// A viewer that was reloaded and got no PDF is not used again.
		h.documents.notes = text;
		h.viewers.get(h.marks.at(-1).tabId).ok = false;
		await h.mark({ tabId: 1, text: passages[2] }, "answer-2");
		assert.equal(h.pdfExports.length, 3);
	}
	{
		// An export that fails is not kept, and the next one may come to the front.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		h.failOpen = "Onhand PDF viewer failed to load the PDF: network error";
		await assert.rejects(h.mark({ tabId: 1, text: passages[0] }), /holds no PDF/);
		h.failOpen = "";
		const { tab } = await h.mark({ tabId: 1, text: passages[0] });
		assert.equal(h.front, tab.id);
		assert.equal(h.waits, 0, "nobody waits for the viewer that failed");
		await h.mark({ tabId: 1, text: passages[1] });
		assert.equal(h.pdfExports.length, 2);
		// The reader closes one that is still loading: the next one opens behind.
		let arrive;
		h.slowOpen = new Promise((resolve) => { arrive = resolve; });
		const closing = h.mark({ tabId: 1, text: passages[0] }, "answer-2");
		await new Promise((resolve) => setTimeout(resolve, 1));
		h.closeTab(h.front);
		h.front = 1;
		arrive();
		await assert.rejects(closing);
		await h.mark({ tabId: 1, text: passages[0] }, "answer-2");
		assert.equal(h.front, 1);
	}
	{
		// Marks made at once, or while a slow export is on its way, wait for the one viewer.
		const h = browser({ notes: text });
		h.addTab(1, docUrl("notes"));
		let arrive;
		h.slowOpen = new Promise((resolve) => { arrive = resolve; });
		const first = h.mark({ tabId: 1, text: passages[0] });
		const second = h.mark({ tabId: 1, text: passages[1] });
		await new Promise((resolve) => setTimeout(resolve, 1));
		arrive();
		await Promise.all([first, second]);
		assert.equal(h.pdfExports.length, 1);
	}
}
