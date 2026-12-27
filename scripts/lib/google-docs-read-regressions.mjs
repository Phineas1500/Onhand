import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// A long Google Doc could be read only to about its third page: Onhand reads a
// document from its text export, and that read ignored the block it was asked
// to go on from. Runs the read command itself against a made-up export and
// reads each document as the model does, by the startBlock it is told.
export async function runGoogleDocsReadRegressions({ installChromeStorageStub }) {
	installChromeStorageStub();
	const { __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const source = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	// Every Google Docs function of the background with what they keep, so that a new helper needs no list.
	const functions = [
		...(source.match(/^(?:const|let) googleDocs\w+ = .*;$/gm) || []),
		...[...source.matchAll(/^(?:async )?function (?:\w*GoogleDocs\w*|googleDocs\w*)\(/gm)].map(({ index }) => source.slice(index, source.indexOf("\n}", index) + 2)),
	].join("\n");
	const command = source.slice(source.indexOf('case "extract_content": {'), source.indexOf('case "textbook_search": {'));
	const tab = { id: 4, title: "Field notes - Google Docs", url: "https://docs.google.com/document/d/made-up/edit?tab=t.0" };

	// frameText: what a search of the tab's frames would find in place of a thin read.
	function open(text, { status = 200, type = "text/plain; charset=utf-8", dropped = false, frameText = "" } = {}) {
		const h = { exports: 0, frameSearches: 0 };
		const dependencies = {
			fetch: async (url) => {
				assert.equal(url, "https://docs.google.com/document/d/made-up/export?format=txt");
				h.exports += 1;
				if (dropped) throw new TypeError("Failed to fetch");
				return { ok: status === 200, status, headers: { get: () => type }, text: async () => text };
			},
			resolveReadTargetTab: async () => tab,
			withTabCommand: async (_id, run) => await run(),
			// A document's export is whole at once: it is read one time.
			readWhilePageGrows: async (_id, _enoughChars, read) => await read(),
			PAGE_READ_MODEL_CHARS: 8000,
			extractReadableContentInPage: () => {},
			pageFunctionCall: () => ({ expression: "", options: {} }),
			evaluateInTab: async () => assert.fail("the editor page is not read"),
			maybeGetDebuggerFrameReadableContent: async (_tab, content) => {
				h.frameSearches += 1;
				return frameText && content.text.length < 600 ? { markdown: frameText, text: frameText } : content;
			},
			isUnreadableTabError: () => false,
			searchResultLinksForTab: async () => null,
			collapsedSectionLinksForTab: async () => null,
			leftOutNote: () => ({}),
			simplifyTab: (value) => ({ ...value }),
		};
		[h.run, h.holds] = new Function(...Object.keys(dependencies), `${functions}\nreturn [async (args) => { switch ("extract_content") { ${command} } }, googleDocsExportTextContainsSelection];`)(...Object.values(dependencies));
		h.read = async (args = {}) => {
			const result = await h.run(args);
			return { ...result, model: test.formatToolResultForModel("browser_extract_content", result) };
		};
		return h;
	}
	// Reads on by the startBlock each part gives, until none does.
	async function readToEnd(h, args = {}) {
		const parts = [];
		for (let startBlock = 0; parts.length < 400; ) {
			const { model } = await h.read({ ...args, ...(startBlock ? { startBlock } : {}) });
			parts.push(model);
			const next = Number(/again with startBlock (\d+)\.\)/.exec(model)?.[1] || 0);
			if (!next) return parts;
			assert.ok(next > startBlock, "each part moves on");
			startBlock = next;
		}
		assert.fail("the document never ends");
	}
	const numbers = (parts) => parts.flatMap((part) => [...part.matchAll(/Entry (\d+) ends\./g)].map((match) => Number(match[1])));
	const entry = (index) => `Entry ${index} begins. ${"The pool was warm at noon and the snails had closed their shells. ".repeat(1 + ((index * 7) % 6))}Entry ${index} ends.`;
	const entries = (count) => Array.from({ length: count }, (_, index) => entry(index));
	const upTo = (count) => Array.from({ length: count }, (_, index) => index);

	// A long document, to the end and in order, whatever size the model asks for.
	for (const args of [{}, { maxChars: 2000 }, { maxChars: 5200 }, { maxChars: 50000 }, { query: "snails" }]) {
		const h = open(`\uFEFF${entries(600).join("\r\n\r\n")}\r\n`);
		const parts = await readToEnd(h, args);
		assert.deepEqual([...new Set(numbers(parts))], upTo(600), `every paragraph is read with ${JSON.stringify(args)}`);
		assert.match(parts[0], /\(Showing blocks 0-\d+ of 600; the page continues\. To read on, call browser_extract_content again with startBlock \d+\.\)/);
		assert.match(parts.at(-1), /\(Showing blocks \d+-599 of 600: this is the end of the page\.\)/);
		assert.equal(h.exports, parts.length, "one export for each part");
	}

	// Many short lines: a part ends at 120 of them, which used to pass for the whole document.
	const list = open(Array.from({ length: 300 }, (_, index) => `Entry ${index} ends.`).join("\n"));
	const listParts = await readToEnd(list);
	assert.match(listParts[0], /Showing blocks 0-119 of 300; the page continues/);
	assert.deepEqual(numbers(listParts), upTo(300));

	// Text pasted without a break is one paragraph, longer than a part.
	const words = Array.from({ length: 9000 }, (_, index) => `word${index}`).join(" ");
	const pasted = await readToEnd(open(`Before it.\n${words}\nAfter it.`));
	assert.deepEqual([...new Set(pasted.join("\n").match(/word\d+\b/g))].length, 9000, "no word of it is lost");
	assert.match(pasted.at(-1), /After it\./);

	// A paragraph longer than the part asked for is not left half read, and
	// text without spaces (Chinese, Japanese) is split too.
	const longer = `Entry 0 begins. ${"The tide turned and the crabs came out again. ".repeat(66)}Entry 0 ends.`;
	for (const maxChars of [1000, 2000, 2500]) {
		assert.deepEqual([...new Set(numbers(await readToEnd(open([longer, entry(1), longer.replaceAll("Entry 0", "Entry 2"), entry(3)].join("\n")), { maxChars })))], upTo(4), `maxChars ${maxChars}`);
	}
	const sentences = Array.from({ length: 700 }, (_, index) => `第${index}天，潮水退去以后，螃蟹又出来了。`);
	const chinese = await readToEnd(open(sentences.join("")));
	assert.ok(chinese.length > 1);
	for (const sentence of sentences) assert.ok(chinese.some((part) => part.includes(sentence)), "no sentence is lost or cut in two");
	// Text the reader selected is checked against this read. A selection across
	// the split is still the document's, and other words are still not.
	const { content: chineseContent } = await open(sentences.join("")).read({ maxChars: 50000 });
	assert.ok(chineseContent.blocks.length > 1);
	const first = sentences.findIndex((sentence) => chineseContent.blocks[1].text.startsWith(sentence));
	const { holds } = open("");
	assert.equal(holds(chineseContent, sentences.slice(first - 2, first + 2).join("")), true);
	assert.equal(holds(chineseContent, `${sentences[first - 1]}${sentences[first + 1]}`), false);
	const { content: prose } = await open("The pool was warm.\r\n\r\nThe snails hid.").read();
	for (const selection of ["pool was\u00a0warm.\nThe snails", "the POOL"]) assert.equal(holds(prose, selection), true);
	for (const selection of ["The pool was cold.", "The snails hid. The pool", " ", ""]) assert.equal(holds(prose, selection), false);
	assert.equal(holds({ text: "" }, "The pool"), false);

	const unbroken = (await readToEnd(open(`x${"\u{1F980}".repeat(9001)}`))).join("");
	assert.equal(unbroken.match(/\u{1F980}/gu).length, 9001, "text with nowhere to split is cut between characters");

	// A document that fits in one part, up to the last character of it, reads as it always did.
	const short = open("My name is made up.\n\nI count snails.");
	assert.match((await short.read()).model, /Readable body excerpt:\nMy name is made up\.\n\nI count snails\.$/);
	assert.equal(short.frameSearches, 1, "a first read this short may still be replaced by what a frame holds");
	const page = open("x".repeat(1998));
	assert.equal((await page.read({ maxChars: 2000 })).content.truncated, false);
	const full = open("x".repeat(2000));
	const { content: fullContent, model: fullModel } = await full.read({ maxChars: 2000 });
	assert.equal(fullContent.truncated, false, "a part that is exactly full and holds everything is not cut");
	assert.doesNotMatch(fullModel, /continues|truncated/);
	const over = open(`${"x".repeat(1000)}\n${"y".repeat(999)}`);
	assert.equal((await over.read({ maxChars: 2000 })).content.truncated, true, "one character over is cut, in its last paragraph");

	// The last part asked for twice is the same both times; past it there is nothing.
	// Neither is replaced by what the tab's frames hold, which is the first part again.
	const long = open(entries(100).join("\n\n"), { frameText: entries(100).join("\n\n") });
	const last = await long.read({ startBlock: 99 });
	assert.match(last.model, /\(continuing from block 99\):\nEntry 99 begins\./);
	assert.equal((await long.read({ startBlock: 99 })).model, last.model);
	assert.match(last.model, /\(Showing blocks 99-99 of 100: this is the end of the page\.\)/);
	for (const startBlock of [100, 5000, 1e9]) {
		const past = await long.read({ startBlock });
		assert.match(past.model, /\(No readable content after block \d+: this is the end of the page\.\)/);
		assert.doesNotMatch(past.model, /Entry|no document body text/);
	}
	assert.equal(long.frameSearches, 0);
	for (const startBlock of [-3, Number.NaN, "x", null]) assert.match((await long.read({ startBlock })).model, /Entry 0 begins\./, "a start that is no position is the beginning");

	// Nothing to read: an empty document, and an export that does not come.
	assert.match((await open("\uFEFF\r\n").read()).model, /Google Docs export returned no document body text\./);
	for (const startBlock of [0, 40]) {
		for (const [options, reason] of [
			[{ status: 403 }, /Could not export this Google Doc as text \(403\)/],
			[{ status: 404 }, /\(404\)/],
			[{ type: "text/html; charset=utf-8" }, /returned an HTML page instead of document text/],
			[{ dropped: true }, /Failed to fetch/],
		]) {
			const { model, content } = await open("<!doctype html><title>Sign in</title>", options).read({ startBlock });
			assert.match(model, reason);
			assert.match(model, /^Page text unavailable/, "a failed export is not taken for the end of the document");
			assert.equal(content.unsupported, true);
		}
	}
}
