import assert from "node:assert/strict";
import { inRealTime } from "./skip-idle-time.mjs";
import { forgetLinkedPdfText, searchPdfCorpus } from "../../packages/browser-extension/pdf-corpus-search.bundle.js";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// The font reads "~" as 240 characters, which makes a long page quick to parse.
const LONG_WORDS = "abcdefghi ".repeat(24);

// Each page is one line of text. An empty string makes a page without any, as
// in a scan.
function pdfWith(...pages) {
	const stream = (content) => `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 4 0 R >>",
		stream(`1 beginbfchar <7E> <${Buffer.from(LONG_WORDS, "utf16le").swap16().toString("hex")}> endbfchar`),
	];
	const firstPage = objects.length + 1;
	pages.forEach((_, index) => objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${firstPage + pages.length + index} 0 R >>`));
	pages.forEach((text) => objects.push(stream(text ? `BT /F1 8 Tf 20 720 Td (${text}) Tj ET` : "")));
	objects[1] = `<< /Type /Pages /Kids [${pages.map((_, index) => `${firstPage + index} 0 R`).join(" ")}] /Count ${pages.length} >>`;
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((body, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
	return Buffer.from(`${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

// Another question about the page downloads its linked PDFs only when their
// text is not in memory any more. Requests are counted, not timed.
export async function runLinkedPdfRegressions() {
	const originalFetch = globalThis.fetch;
	const requests = [];
	const files = new Map();
	globalThis.fetch = async (url, { signal } = {}) => {
		const request = { url, signal };
		requests.push(request);
		return await files.get(url)(request);
	};
	const serve = (name, answer) => {
		const url = `https://course.test/${name}.pdf`;
		files.set(url, Buffer.isBuffer(answer) ? () => new Response(answer) : answer);
		return { title: name, url };
	};
	// A download that ends when the test says so, or when it is aborted.
	const held = (data) => {
		let release;
		const released = new Promise((done) => { release = done; });
		const answer = ({ signal }) => new Response(new ReadableStream({
			start(stream) {
				signal.addEventListener("abort", () => stream.error(signal.reason));
				released.then(() => { if (!signal.aborted) { stream.enqueue(new Uint8Array(data)); stream.close(); } });
			},
		}));
		return { answer, release };
	};
	const search = (sources, query, options = {}) => searchPdfCorpus({ sources, evidenceSlots: [{ id: "slot", queries: [query] }], ...options });
	const pagesFound = (result) => result.retrievalCandidates[0].matches.map((match) => `${match.title}#${match.pageNumber}`);
	const requestsDuring = async (run) => {
		const before = requests.length;
		const result = await run();
		return { result, count: requests.length - before };
	};
	try {
		forgetLinkedPdfText();
		const lectures = ["dropout", "pruning", "momentum", "attention", "tokens"].map((topic) => serve(topic, pdfWith(`Course overview of ${topic}`, `The ${topic} technique explained`)));
		const first = await requestsDuring(() => search(lectures, "pruning technique"));
		assert.equal(first.count, 5);
		assert.equal(pagesFound(first.result)[0], "pruning#2");
		const again = await requestsDuring(() => search(lectures, "pruning technique"));
		assert.equal(again.count, 0, "a second search of the same linked PDFs downloads none of them");
		assert.deepEqual(again.result, first.result, "and answers the same");
		const other = await requestsDuring(() => search([{ title: "Week 3", url: `${lectures[2].url}#page=2` }], "momentum technique"));
		assert.equal(other.count, 0, "another question, link text and place in the file still use the kept text");
		assert.equal(pagesFound(other.result)[0], "Week 3#2");

		// Letters of every kind come back as they were, page by page.
		const marks = serve("marks", pdfWith("Caf\\351 \\225 na\\357ve \\223quoted\\224 words", "", "Third page of caf\\351 words"));
		const read = await search([marks], "words");
		assert.match(read.retrievalCandidates[0].matches[0].excerpt, /[^\0-\xff]/);
		assert.deepEqual(await search([marks], "words"), read);

		// Old text goes ten minutes after the download, used in between or not.
		await wait(9 * 60 * 1000);
		serve("pruning", pdfWith("Rewritten lecture about quantization"));
		assert.equal((await requestsDuring(() => search([lectures[1]], "pruning technique"))).count, 0);
		// Timers stand still while the computer sleeps, but the clock moves on.
		const { now } = Date;
		Date.now = () => now() + 60 * 1000;
		assert.equal((await requestsDuring(() => search([lectures[2]], "momentum technique"))).count, 1);
		Date.now = now;
		await wait(60 * 1000);
		const replaced = await requestsDuring(() => search([lectures[1]], "quantization lecture"));
		assert.equal(replaced.count, 1, "a file replaced at its address is read again after ten minutes");
		assert.deepEqual(pagesFound(replaced.result), ["pruning#1"]);

		// A file that could not be read is asked for again, not remembered as empty.
		const good = pdfWith("Entropy measures surprise");
		const failures = {
			refused: () => new Response("Not now", { status: 503 }),
			offline: () => { throw new TypeError("Failed to fetch"); },
			stalled: held(good).answer,
			cutoff: () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new Uint8Array(good.subarray(0, 200))); stream.error(new TypeError("network error")); } })),
			"sign-in-page": () => new Response("<!doctype html><title>Sign in</title>"),
			empty: () => new Response(""),
		};
		for (const [name, failure] of Object.entries(failures)) {
			const source = serve(name, failure);
			const failed = await search([source], "entropy surprise", { fetchTimeoutMs: 1000 });
			assert.equal(failed.readableSourceCount, 0, name);
			serve(name, good);
			assert.deepEqual(pagesFound(await search([source], "entropy surprise")), [`${name}#1`], `${name}: the next search reads the file`);
		}
		// A connection closed early without an error can leave a file that opens
		// in part: one saved for the web has a trailer near its start as well.
		const whole = Buffer.from(pdfWith("Entropy measures surprise", "Closing words on perplexity").toString("latin1").replace("\n", "\ntrailer\n<< /Root 1 0 R >>\n"), "latin1");
		const partly = serve("partly", whole.subarray(0, whole.indexOf("8 0 obj")));
		const part = await search([partly], "closing perplexity");
		assert.deepEqual([part.readableSourceCount, pagesFound(part)], [1, []], "the cut file opens without its last page's text");
		serve("partly", whole);
		assert.deepEqual(pagesFound(await search([partly], "closing perplexity")), ["partly#2"], "half a file is not kept as the whole one");
		// A scan has no text however often it is read, so that is kept.
		const scan = serve("scan", pdfWith("", ""));
		assert.equal((await search([scan], "entropy")).readableSourceCount, 1);
		const scanAgain = await requestsDuring(() => search([scan], "entropy"));
		assert.equal(scanAgain.count, 0);
		assert.equal(scanAgain.result.readableSourceCount, 1);

		// Two searches at once share a download, and each keeps its own deadline.
		const shared = held(good);
		const sharedSource = serve("shared", shared.answer);
		const both = await requestsDuring(async () => {
			const short = search([sharedSource], "entropy surprise", { overallTimeoutMs: 1000 });
			const long = search([sharedSource], "entropy surprise", { overallTimeoutMs: 5000 });
			const stopped = await short;
			assert.equal(stopped.deadlineExceeded, true);
			assert.match(stopped.failures[0].error, /deadline exceeded/);
			assert.equal(requests.at(-1).signal.aborted, false, "a search that runs out of time leaves the other's download alone");
			shared.release();
			return await long;
		});
		assert.equal(both.count, 1);
		assert.deepEqual(pagesFound(both.result), ["shared#1"]);
		const abandoned = serve("abandoned", held(good).answer);
		await Promise.all([1000, 2000].map((overallTimeoutMs) => search([abandoned], "entropy", { overallTimeoutMs })));
		assert.equal(requests.at(-1).signal.aborted, true, "the download stops when nobody waits for it");
		// The one that joined does not lose its file to the other's failed download.
		const flaky = serve("flaky", held(good).answer);
		const starting = search([flaky], "entropy surprise", { fetchTimeoutMs: 1000 });
		await wait(500);
		const joining = search([flaky], "entropy surprise");
		await wait(100);
		serve("flaky", good);
		assert.equal((await starting).readableSourceCount, 0);
		assert.deepEqual(pagesFound(await joining), ["flaky#1"]);
		// Parsing leaves no room for timers, so a deadline is looked at between pages.
		// Every look at the clock takes 50 ms here: a fast parse would end in time.
		const long = serve("long", pdfWith(...Array.from({ length: 100 }, () => "")));
		await inRealTime(async () => {
			let looks = 0;
			Date.now = () => now() + 50 * looks++;
			try {
				const short = search([long], "entropy", { overallTimeoutMs: 5000 });
				const patient = search([long], "entropy", { overallTimeoutMs: 120000 });
				assert.equal((await short).deadlineExceeded, true);
				assert.equal((await patient).readableSourceCount, 1);
				assert.ok(looks > 200 && looks * 50 < 100000, `${looks} looks`);
			} finally {
				Date.now = now;
			}
		});

		// Nothing read in a private window stays, and deleting a session drops the rest.
		const secret = serve("secret", good);
		const inPrivate = await requestsDuring(async () => {
			await search([secret], "entropy", { privateWindow: true });
			await search([secret], "entropy", { privateWindow: true });
			await search([secret], "entropy");
			await search([secret], "entropy", { privateWindow: true });
		});
		assert.equal(inPrivate.count, 4, "a private window neither leaves text behind nor uses what is kept");
		const late = held(good);
		const lateSource = serve("late", late.answer);
		const reading = search([lateSource], "entropy");
		forgetLinkedPdfText();
		late.release();
		await reading;
		assert.equal((await requestsDuring(() => search([secret, lateSource], "entropy"))).count, 2, "forgetting drops what is kept and what was being read");

		// Five million bytes at most: four of these books, 1.2 million each.
		const books = Array.from({ length: 5 }, (_, book) => serve(`book${book}`, pdfWith(...Array.from({ length: 50 }, (_, page) => `Chapter${page} ${"~".repeat(99)}`))));
		for (const round of ["first", "after forgetting"]) {
			forgetLinkedPdfText();
			await search(books, "chapter7", { concurrency: 1 });
			const full = await requestsDuring(() => search(books, "chapter7", { concurrency: 1 }));
			assert.equal(full.count, 1, `${round}: the four books that fit stay, and only the fifth is read again`);
			assert.equal(full.result.readableSourceCount, 5);
		}
		// Old text makes room by itself, also when nobody asks for it again.
		await wait(10 * 60 * 1000);
		const others = books.map((book, index) => serve(`other${index}`, files.get(book.url)));
		await search(others, "chapter7", { concurrency: 1 });
		assert.equal((await requestsDuring(() => search(others, "chapter7", { concurrency: 1 }))).count, 1, "ten minutes later there is room for four other books");
	} finally {
		forgetLinkedPdfText();
		globalThis.fetch = originalFetch;
	}
}
