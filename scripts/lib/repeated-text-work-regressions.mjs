import assert from "node:assert/strict";

// Text work that was done again and again: the search for email addresses in
// what a trace keeps, and the look through an answer's reads before each mark.
export async function runRepeatedTextWorkRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	installChromeStorageStub();
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");

	// ---- What a trace keeps of a text with addresses in it ----
	const E = "[redacted_email]";
	const REDACTED = [
		["ann@example.org", E],
		["Ann.B+c%d_e-9@Mail.Example-Site.CO.UK", E],
		["(ann@example.org), 'bob@example.org'; <cy@example.org>.", `(${E}), '${E}'; <${E}>.`],
		["..ann@example.org", `..${E}`],
		["%20ann@example.org", `%${E}`],
		["éann@example.org", `é${E}`],
		["潮ann@example.org潮", `潮${E}潮`],
		["https://a.example/?to=ann@example.org&x=1", `https://a.example/?to=${E}&x=1`],
		["mailto:ann@example.org?cc=bob@example.org", `mailto:${E}?cc=${E}`],
		// Nothing but a dot, a dash or a percent code between two addresses.
		["mailto:ann@example.org%2Cbob@example.org%2Ccy@example.org", `mailto:${E}${E}${E}`],
		["ann@example.org-bob@example.org", `${E}${E}`],
		["ann@example.org.b2@example.org", `${E}${E}`],
		["ann@example.org.bob@example.org", `${E}@example.org`],
		["ann@example.org...@example.org", `${E}${E}`],
		// Not addresses.
		["ann@example", "ann@example"],
		["ann@example.o", "ann@example.o"],
		["ann@@example.org", "ann@@example.org"],
		[".@example.org", ".@example.org"],
		["@example.org", "@example.org"],
	];
	const host = createReplayHost();
	const runCommand = host.runCommand.bind(host);
	host.runCommand = async (name, args) => {
		const result = await runCommand(name, args);
		return name === "highlight_text" ? { ...result, tab: { ...result.tab, title: REDACTED.map(([text]) => text).join(" | ") } } : result;
	};
	const runtime = createOnhandBrowserRuntime(host);
	await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-1", aiApiKey: "test", authMode: "api-key" });
	await runtime.submitPrompt({ prompt: "Highlight Alpha smoke content.", displayPrompt: "Highlight Alpha smoke content.", attachments: [], learningMode: false });
	const state = await waitForRuntimeCompletion(runtime);
	const trace = (state.turns.at(-1).toolTraces || []).find((entry) => entry.toolName === "browser_highlight_text");
	assert.deepEqual(trace?.resultDetails?.tab?.title.split(" | "), REDACTED.map(([, redacted]) => redacted), "a trace keeps no address, wherever it stands");

	// The pattern in use against the plain one, which tries every place.
	const redact = test.redactEmailAddressesForTest;
	const plain = (text) => text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, E);
	const around = ["", " ", ".", "..", "%", "%2C", "+", "-", "-.-", "_", "x", "7", "é", "潮", "\u017f", "\u212a", "\u0301", "\n", '"', "/", "=", "@", ".com", ".c", "_y.com"];
	for (const before of around) for (const between of around) for (const after of around) {
		const text = `${before}Ann.b@mail.example.org${between}c_9@d-e.fr${after}`;
		assert.equal(redact(text), plain(text), JSON.stringify(text));
	}
	// One unbroken run of text once took time that grew with its length squared:
	// several seconds here, against about a millisecond. The test clock does not
	// count the time code takes, so this asks the real one.
	for (const unit of ["%E6%BD%AE%E6%B1%90", "ab-cd.ef_gh-", "sk."]) {
		const run = unit.repeat(Math.ceil(100_000 / unit.length));
		const startedAt = process.hrtime.bigint();
		assert.equal(redact(`${run} ann@example.org`), `${run} ${E}`);
		const tookMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
		assert.ok(tookMs < 100, `100,000 characters of ${unit} took ${tookMs.toFixed(0)} ms`);
	}

	// ---- A block of a read is cut into sentences once per answer ----
	const ANIMALS = ["limpet", "mussel", "periwinkle", "barnacle", "anemone", "whelk"];
	const sentence = (block, row) => `At station ${block * 6 + row} the ${ANIMALS[row]} count by the sandy gully was ${(block * 37 + row * 11) % 97} at low water that morning.`;
	const blockText = (block) => ANIMALS.map((_, row) => sentence(block, row)).join(" ");
	const read = (...blocks) => ({ state: "complete", toolName: "browser_extract_content", resultDetails: { content: { blocks: blocks.map((block) => ({ text: blockText(block) })) } } });
	const quote = (block, row) => sentence(block, row).replace("that morning", "that same morning").replace(".", "");
	const rewrite = test.rewriteHighlightTextToRecentReadableExactPhraseForTest;
	const cuts = new Map();
	const split = String.prototype.split;
	String.prototype.split = function (separator, limit) {
		// The sentence splitter is the only one that looks for a capital.
		if (separator instanceof RegExp && separator.source.includes("\\p{Lu}")) cuts.set(String(this), (cuts.get(String(this)) || 0) + 1);
		return split.call(this, separator, limit);
	};
	try {
		const request = { toolTraces: [read(0, 1, 2), read(3, 4)] };
		for (let mark = 0; mark < 15; mark += 1) assert.equal(rewrite(quote(mark % 5, mark % 6), request), sentence(mark % 5, mark % 6));
		request.toolTraces.push(read(5, 6));
		for (let mark = 0; mark < 15; mark += 1) assert.equal(rewrite(quote(mark % 7, mark % 6), request), sentence(mark % 7, mark % 6));
		for (let block = 0; block < 7; block += 1) assert.equal(cuts.get(blockText(block)), 1, `block ${block} was cut more than once for 30 marks`);
		// What is kept follows the text, not the read, and ends with the answer.
		request.toolTraces[0].resultDetails.content.blocks[0].text = blockText(8);
		assert.equal(rewrite(quote(8, 2), request), sentence(8, 2), "a block whose text changed is read as it is now");
		assert.equal(rewrite(quote(0, 2), request), "", "and no longer as it was");
		rewrite(quote(1, 2), { toolTraces: [read(1)] });
		assert.equal(cuts.get(blockText(1)), 2, "another answer cuts the block for itself");
	} finally {
		String.prototype.split = split;
	}
	console.log("Repeated text work regressions passed");
}
