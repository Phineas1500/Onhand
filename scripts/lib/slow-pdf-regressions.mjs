import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";

// A question about a PDF that is still arriving when the wait for it ends. The
// model used to hear that the PDF was open, searched it, and told the reader
// that it was a scan. One whole answer, with what the model and the reader get.
export async function runSlowPdfRegressions({ installChromeStorageStub, createReplayHost, replaySmokeTab, waitForRuntimeCompletion }) {
	const { createOnhandBrowserRuntime } = await import("../../packages/browser-extension/onhand-runtime.bundle.js?slow-pdf");
	const slow = "https://papers.example.test/slow.pdf", other = "https://papers.example.test/other.pdf";
	const ARRIVING = "The PDF has not finished downloading (8.1 of 25.0 MB so far).";
	const STALLED = "The PDF has not finished downloading (4.0 of 8.0 MB so far, and nothing more for 9 seconds).";
	const NOTHING = "The PDF has not finished downloading (nothing of it has arrived yet).";
	const originalFetch = globalThis.fetch;
	// The PDF tab is in front; the model opens a second PDF, then answers.
	const run = async ({ viewerReady, navigated = ARRIVING, questions = 1 }) => {
		installChromeStorageStub();
		const paper = replaySmokeTab({ id: 11, windowId: 3, active: true, title: "slow.pdf", url: slow });
		const host = createReplayHost({ tabs: [paper], visibleText: "", pdfViewerTabId: 11 });
		const runCommand = host.runCommand.bind(host);
		host.runCommand = async (name, args) => {
			const result = await runCommand(name, args);
			if (name === "open_pdf_in_onhand_viewer") return { ...result, viewerReady };
			if (name === "navigate") return { tab: replaySmokeTab({ id: 12, windowId: 3, active: false, title: "other.pdf", url: other }), navigation: { createdNewTab: true, reusedExistingTab: false, onhandPdfViewer: { opened: false, error: navigated } } };
			return result;
		};
		let bodies = [];
		const stream = (delta, finish) => new Response(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		globalThis.fetch = async (url, init = {}) => {
			if (!String(url).endsWith("/chat/completions")) return new Response("", { status: 404 });
			const body = JSON.parse(new Headers(init.headers).get("content-encoding") ? gunzipSync(Buffer.from(init.body)).toString() : init.body);
			if (!body.tools?.length) return stream({ content: "Slow PDF" }, "stop");
			bodies.push(body);
			return body.messages.at(-1).role === "tool"
				? stream({ content: "It is still arriving." }, "stop")
				: stream({ tool_calls: [{ index: 0, id: `call_${bodies.length}`, type: "function", function: { name: "browser_navigate", arguments: JSON.stringify({ url: other, newTab: true, active: false }) } }] }, "tool_calls");
		};
		Object.assign(globalThis.chrome.storage.local.data, { onhandFreeTierBaseUrl: "https://free.test/v1", onhandFreeTierToken: "oft_fixture" });
		const runtime = createOnhandBrowserRuntime(host);
		await runtime.updateSettings({ aiProvider: "onhand-free", aiModel: "gpt-6-luna", authMode: "api-key", diagnosticsEnabled: false });
		const answers = [];
		for (let time = 0; time < questions; time += 1) {
			bodies = [];
			host.calls.length = 0;
			await runtime.startNewSession({});
			await runtime.submitPrompt({ prompt: "What does this paper say about heat?", displayPrompt: "What does this paper say about heat?", attachments: [], learningMode: false, targetWindowId: 3 });
			const turn = (await waitForRuntimeCompletion(runtime)).turns.at(-1);
			const content = (message) => (typeof message.content === "string" ? message.content : message.content.map((part) => part.text || "").join("\n"));
			answers.push({
				told: content(bodies[0].messages.filter((message) => message.role === "user").at(-1)),
				navigated: content(bodies[1].messages.at(-1)),
				labels: (turn.pageActions || []).map((action) => action.label),
				waits: host.calls.filter((call) => call.args?.pdfWait).map((call) => [call.name, call.args.pdfWait]),
			});
		}
		return answers;
	};
	try {
		const [first, second] = await run({ viewerReady: { ok: false, error: ARRIVING }, questions: 2 });
		assert.match(first.told, /Onhand already tried to open the PDF the user is on, before this step\. The PDF has not finished downloading \(8\.1 of 25\.0 MB so far\)\. It goes on loading in tabId 11\./, "the model hears it before its first step");
		assert.match(first.told, /It has not failed, it has only not arrived yet\.[\s\S]*Tell the user that it is still downloading, and how much has arrived/);
		assert.doesNotMatch(first.told, /Onhand already opened this PDF/, "and is not told the opposite as well");
		assert.ok(first.labels.includes("PDF still downloading"), `the reader sees the step for what it is: ${first.labels}`);
		assert.ok(!first.labels.includes("PDF viewer failed"));
		assert.match(first.navigated, /It is a PDF, and Onhand is opening it in its viewer\. The PDF has not finished downloading \(8\.1 of 25\.0 MB so far\)\. It goes on loading in tabId 12\.[\s\S]*do not call PDF tools on it or open it again this turn/, "a PDF opened by its address too, so that it is not opened a second time");
		// background.js adds up here what the answer waits for such PDFs.
		assert.deepEqual(first.waits.map(([name]) => name), ["open_pdf_in_onhand_viewer", "navigate"]);
		assert.equal(first.waits[0][1], first.waits[1][1], "one count for the whole answer");
		assert.equal(first.waits[0][1].spentMs, 0);
		assert.equal(first.waits[0][1].signal.aborted, false, "Stop ends the wait");
		assert.notEqual(second.waits[0][1], first.waits[0][1], "and a new one for the next");

		for (const [error, words] of [[STALLED, "nothing more for 9 seconds"], [NOTHING, "nothing of it has arrived yet"]]) {
			const [answer] = await run({ viewerReady: { ok: false, error }, navigated: error });
			for (const text of [answer.told, answer.navigated]) {
				assert.ok(text.includes(words), text);
				assert.match(text, /It may still arrive, or the viewer may soon give up on it\.[\s\S]*Tell the user that it is not arriving/);
				assert.doesNotMatch(text, /It has not failed/, "nobody knows that of a download that has stopped");
			}
			assert.doesNotMatch(answer.told, /Onhand already opened this PDF/);
			assert.ok(answer.labels.includes("PDF not arriving"), String(answer.labels));
		}

		const [failed] = await run({ viewerReady: { ok: false, error: "Onhand PDF viewer failed to load the PDF: Timed out loading the PDF." } });
		assert.match(failed.told, /failed to load the PDF: Timed out loading the PDF\.[\s\S]*Do not claim the viewer opened successfully/);
		assert.doesNotMatch(failed.told, /Onhand already opened this PDF/);
		assert.ok(failed.labels.includes("PDF viewer failed"));
		const [open] = await run({ viewerReady: { ok: true, ready: true } });
		assert.match(open.told, /Onhand already opened this PDF in its viewer \(tabId 11\)/, "an open PDF is said to be open, as before");
		assert.doesNotMatch(open.told, /has not finished downloading/);
	} finally {
		globalThis.fetch = originalFetch;
		installChromeStorageStub();
	}
	console.log("A PDF that is still arriving is called that, to the model and to the reader passed");
}
