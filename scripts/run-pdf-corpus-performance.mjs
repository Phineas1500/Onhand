// Compare built rankers on the depth eval's paper. For a before/after run:
// git show HEAD:packages/browser-extension/pdf-corpus-search.bundle.js > /tmp/before.mjs
// node scripts/build-pdf-corpus-search.mjs
// node scripts/run-pdf-corpus-performance.mjs /tmp/before.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const data = await readFile(new URL("../evals/fixtures/long-paper.pdf", import.meta.url));
const pdf = await getDocument({ data: new Uint8Array(data) }).promise;
const pages = [];
for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
	const page = await pdf.getPage(pageNumber);
	const content = await page.getTextContent();
	const text = content.items.map((item) => item.str).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
	pages.push({ pageNumber, text });
}
await pdf.destroy();

const current = await import("../packages/browser-extension/pdf-corpus-search.bundle.js");
const baseline = process.argv[2] && await import(pathToFileURL(process.argv[2]).href);
const slots = [
	{ id: "model", description: "learned admission policy", queries: ["gradient-boosted trees", "decision trees", "admission model"] },
	{ id: "size", description: "small object limitations", queries: ["small objects", "200 bytes", "ghost entry"] },
	{ id: "shift", description: "workload shift recovery", queries: ["model retraining", "workload changes", "hit ratio"] },
];
// The most a Learning question sends: eight slots of eight queries each, and
// eight matches asked for per slot.
const largestRequest = [
	{ id: "model", description: "learned admission policy", queries: ["gradient-boosted trees", "decision trees", "admission model", "boosting rounds", "tree depth", "model inference cost", "classifier threshold", "learned policy"] },
	{ id: "size", description: "small object limitations", queries: ["small objects", "200 bytes", "ghost entry", "object size distribution", "metadata overhead per object", "tiny objects", "size-aware admission", "memory per entry"] },
	{ id: "shift", description: "workload shift recovery", queries: ["model retraining", "workload changes", "hit ratio", "sliding training window", "distribution drift", "retraining interval", "stale model", "adapting to new traffic"] },
	{ id: "eviction", description: "eviction policy comparison", queries: ["least recently used", "LRU queue", "eviction candidates", "Belady optimal", "recency and frequency", "segmented cache", "random sampling eviction", "evicting cold objects"] },
	{ id: "features", description: "features the model reads", queries: ["inter-arrival time", "request frequency", "feature importance", "exponentially decayed counters", "time since last access", "static features", "feature extraction overhead", "content type"] },
	{ id: "eval", description: "evaluation on production traces", queries: ["production traces", "CDN workload", "byte miss ratio", "wide-area network traffic", "simulator results", "prototype throughput", "peak CPU usage", "compared with the baseline"] },
	{ id: "flash", description: "flash cache write limits", queries: ["flash cache", "write rate", "device lifetime", "write amplification", "admission to flash", "DRAM cache tier", "kernel bypass", "solid state drive"] },
	{ id: "unrelated", description: "topics the paper may not cover", queries: ["randomly dropping units", "an L0 penalty", "transformer attention heads", "protein folding", "quarterly revenue", "photosynthesis", "medieval trade routes", "regularization strength"] },
];
const sources = Array.from({ length: 30 }, (_, i) => ({ url: `https://example.test/paper-${i}.pdf`, pages }));
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

// Text stays in memory between searches. "parse + rank" drops it before each
// run, outside the measured time; "second question" leaves it.
async function measure(documents, evidence, stage = "rank", maxMatchesPerSlot = undefined) {
	const includeParsing = stage !== "rank";
	const run = (version) => includeParsing
		? version.searchPdfCorpus({ sources: documents, evidenceSlots: evidence, maxMatchesPerSlot })
		: version.rankPdfCorpusTextPages(documents, evidence, maxMatchesPerSlot);
	const expected = await run(baseline || current);
	if (includeParsing) assert.equal(expected.readableSourceCount, documents.length);
	const ranked = includeParsing ? expected.retrievalCandidates : expected;
	assert.equal(ranked.length, evidence.length);
	assert.ok(ranked.every((slot) => slot.matches.length));
	const versions = baseline ? [baseline, current] : [current];
	const samples = new Map(versions.map((version) => [version, []]));
	for (let round = -2; round < 9; round++) {
		for (const version of versions.reverse()) {
			if (stage === "parse + rank") version.forgetLinkedPdfText?.();
			const start = performance.now();
			const actual = await run(version);
			const elapsed = performance.now() - start;
			assert.deepEqual(actual, expected);
			if (round >= 0) samples.get(version).push(elapsed);
		}
	}
	const ms = median(samples.get(current));
	const before = baseline && median(samples.get(baseline));
	console.log({
		stage,
		pages: documents.length * pages.length,
		queries: ranked.reduce((sum, slot) => sum + slot.queries.length, 0),
		medianMs: ms.toFixed(2),
		...(baseline && { baselineMs: before.toFixed(2), speedup: (before / ms).toFixed(1) }),
	});
}

// Rank from raw page text, including a 30-copy workload at the default source limit.
await measure(sources.slice(0, 1), [{ id: "size", queries: ["small objects"] }]);
await measure(sources.slice(0, 1), slots);
await measure(sources, slots);
await measure(sources, largestRequest, "rank", 8);

// Exercise the whole local search with PDF.js. Only the network is stubbed.
const originalFetch = globalThis.fetch;
try {
	// The comment makes each a file of its own: the same bytes are parsed once.
	globalThis.fetch = async (url) => new Response(new Blob([data, `% ${url}\n`]));
	await measure(sources, slots, "parse + rank");
	await measure(sources, slots, "second question");
} finally {
	for (const version of [baseline, current]) version?.forgetLinkedPdfText?.();
	globalThis.fetch = originalFetch;
}

// Text is forgotten above, but its ten-minute timers would keep Node waiting.
process.exit();
