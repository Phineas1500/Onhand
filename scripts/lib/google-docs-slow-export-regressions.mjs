import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { createGoogleDocsBrowser } from "./google-docs-mark-regressions.mjs";

// GOOD TEST: fails on 0.5.7, 2026-12.
// Google takes seconds to export a large document as the PDF that Onhand marks,
// about 6 for one of 54 pages. A highlight was given up before the PDF was
// there, and every other one in the answer was refused because the page
// "appears to block or stall content scripts". So the reader was told that the
// document does not accept highlights, and then the first one landed. Whole
// answers here, with the background's own mark commands and what the model hears.
export async function runGoogleDocsSlowExportRegressions({ installChromeStorageStub, createReplayHost, replaySmokeTab, waitForRuntimeCompletion }) {
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js?slow-export");
	const browser = await createGoogleDocsBrowser();
	const doc = "https://docs.google.com/document/d/notes/edit";
	const passages = ["The pool was warm all morning.", "The snails hid under the ledge.", "Rain fell on the harbour at noon."];
	const originalFetch = globalThis.fetch;
	const later = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
	// Counted from when the background asks for it.
	const slow = (page, what, ms) => Object.defineProperty(page, what, { get: () => later(ms) });

	// The model sends its calls in one message, then answers.
	const answer = async (calls, setUp) => {
		installChromeStorageStub();
		const h = browser({ notes: passages.join("\n\n") });
		h.addTab(1, doc);
		h.front = 1;
		setUp(h);
		const host = createReplayHost({ tabs: [replaySmokeTab({ id: 1, windowId: 3, active: true, title: "Notes", url: doc })], visibleText: passages.join("\n") });
		const runCommand = host.runCommand.bind(host);
		host.runCommand = async (name, args) => (name === "highlight_text" || name === "show_note" ? await h.run(name, args) : await runCommand(name, args));
		const stream = (delta, finish) => new Response(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		const startedAt = Date.now();
		let results = null;
		let landed = [];
		let tookMs = 0;
		globalThis.fetch = async (url, init = {}) => {
			if (!String(url).endsWith("/chat/completions")) return new Response("", { status: 404 });
			const body = JSON.parse(new Headers(init.headers).get("content-encoding") ? gunzipSync(Buffer.from(init.body)).toString() : init.body);
			if (!body.tools?.length) return stream({ content: "Notes" }, "stop");
			const heard = body.messages.filter((message) => message.role === "tool").map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => part.text || "").join("\n")));
			if (!heard.length) return stream({ tool_calls: calls.map((args, index) => ({ index, id: `call_${index}`, type: "function", function: { name: "browser_highlight_text", arguments: JSON.stringify(args) } })) }, "tool_calls");
			if (!results) {
				results = heard;
				landed = h.marks.map((mark) => mark.text);
				tookMs = Date.now() - startedAt;
			}
			return stream({ content: "It was a warm and rainy day." }, "stop");
		};
		Object.assign(globalThis.chrome.storage.local.data, { onhandFreeTierBaseUrl: "https://free.test/v1", onhandFreeTierToken: "oft_fixture" });
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-free", aiModel: "gpt-6-luna", authMode: "api-key", diagnosticsEnabled: false });
		await runtime.startNewSession({});
		await runtime.submitPrompt({ prompt: "What was the day like?", displayPrompt: "What was the day like?", attachments: [], learningMode: false, targetWindowId: 3 });
		while (!results) await later(1000);
		await waitForRuntimeCompletion(runtime);
		// Whatever is still on its way when the answer is done.
		await later(120000);
		return { h, results, tookMs, landed, late: h.marks.length - landed.length };
	};
	// A call that names no tab goes to the one in front, which is the viewer by then.
	const quotes = passages.map((text) => ({ text }));
	const named = quotes.map((quote) => ({ ...quote, tabId: 1 }));

	try {
		for (const exportMs of [7000, 9000, 25000]) {
			const { h, results, landed, late } = await answer(exportMs === 9000 ? quotes : named, (page) => slow(page, "slowOpen", exportMs));
			assert.deepEqual(landed, passages, `every passage is marked when the export takes ${exportMs / 1000} s: ${results.join(" | ")}`);
			assert.equal(late, 0);
			assert.deepEqual(h.pdfExports, ["notes"], "on one export");
			assert.equal(h.openedWith[0].pdfWait?.signal?.aborted, false, "Stop ends the wait");
			for (const result of results) assert.doesNotMatch(result, /timed out|block or stall/i);
		}
		{
			// A first quote that is not word for word is still tried in other wordings.
			const wordy = `${passages[0].slice(0, -1)}, which the keeper wrote down at once in his own book of the harbour`;
			assert.ok(test.buildHighlightRetryCandidatesForTest(wordy).length > 0);
			const attempts = async (exportMs) => {
				const tried = [];
				await answer([{ text: wordy }], (page) => {
					slow(page, "slowOpen", exportMs);
					const { run } = page;
					page.run = async (name, args) => { if (name === "highlight_text") tried.push(args.text); return await run(name, args); };
				});
				return tried;
			};
			const quick = await attempts(0);
			assert.ok(quick.length > 1, "the quote is tried in several wordings");
			assert.deepEqual(await attempts(9000), quick, "as many of them after a slow export");
		}
		{
			// The reader goes back to the document. A later quote that is not word for
			// word there has the document's text read again first.
			const { results, landed } = await answer([quotes[0], { text: "near: the snails were hiding" }, quotes[2]], (page) => {
				slow(page, "slowText", 7000);
				const { run } = page;
				page.run = async (...call) => await run(...call).finally(() => { page.front = 1; });
			});
			assert.deepEqual(landed, [passages[0], "near: the snails were hiding", passages[2]], results.join(" | "));
			for (const result of results) assert.doesNotMatch(result, /timed out|smaller item/i);
		}
		{
			// The export has not come when the wait for it ends. That is said, no
			// more marks are tried, and none turns up later.
			const arriving = "The PDF has not finished downloading (nothing of it has arrived yet).";
			for (const calls of [named, quotes, [{ ...named[0], alsoHighlight: quotes.slice(1) }, named[1]]]) {
				const { h, results, landed, late, tookMs } = await answer(calls, (page) => {
					slow(page, "slowOpen", 15000);
					page.failOpen = arriving;
				});
				assert.equal(landed.length + late, 0);
				assert.deepEqual(h.pdfExports, ["notes"], "nothing opens the document again");
				assert.ok(tookMs < 20000, `it is waited for once: ${tookMs} ms`);
				assert.match(results[0], /Google to export this document[\s\S]*still loading/);
				for (const result of results.slice(1)) assert.match(result, calls === quotes ? /has not finished downloading/ : /Google had not finished exporting this document[\s\S]*still loading/);
				for (const result of results) assert.doesNotMatch(result, /block or stall|content scripts/, "the page is not blamed");
			}
		}
		{
			// An export that fails is not asked for again with every wording.
			const { h, results } = await answer([{ text: `${passages[0]} ${passages[1]}`, tabId: 1 }], (page) => { page.failOpen = "Onhand PDF viewer failed to load the PDF: Unexpected server response (403)."; });
			assert.deepEqual(h.pdfExports, ["notes"], results.join(" | "));
		}
	} finally {
		globalThis.fetch = originalFetch;
		installChromeStorageStub();
	}
	console.log("Highlights wait for Google's export of a large document passed");
}
