import assert from "node:assert/strict";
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

// Another question about the page downloads its linked PDFs as the first one
// did, but parses only those it has not parsed in the last ten minutes.
export async function runLinkedPdfRegressions() {
	const originalFetch = globalThis.fetch;
	const originalDigest = crypto.subtle.digest;
	const originalNow = Date.now;
	const { WorkerMessageHandler } = globalThis.pdfjsWorker;
	const originalSetup = WorkerMessageHandler.setup;
	let parsed = 0;
	WorkerMessageHandler.setup = function (...args) {
		parsed += 1;
		return originalSetup.apply(this, args);
	};
	const files = new Map();
	let requests = 0;
	globalThis.fetch = async (url, { signal }) => {
		requests += 1;
		const answer = files.get(url.replace(/#.*$/, ""));
		return typeof answer === "function" ? answer(signal) : new Response(answer);
	};
	const serve = (name, answer) => {
		const url = `https://course.test/${name}.pdf`;
		files.set(url, answer);
		return { title: name, url };
	};
	const search = (sources, query, options = {}) => searchPdfCorpus({ sources, evidenceSlots: [{ id: "slot", queries: [query] }], ...options });
	const pagesFound = (result) => result.retrievalCandidates[0].matches.map((match) => `${match.title}#${match.pageNumber}`);
	const parsedDuring = async (...args) => {
		const before = parsed;
		await search(...args);
		return parsed - before;
	};
	try {
		forgetLinkedPdfText();
		const lectures = ["dropout", "pruning", "momentum", "attention", "tokens"].map((topic) => serve(topic, pdfWith(`Course overview of ${topic}`, `The ${topic} technique explained`)));
		const first = await search(lectures, "pruning technique");
		assert.deepEqual([requests, parsed, pagesFound(first)[0]], [5, 5, "pruning#2"]);
		assert.deepEqual(await search(lectures, "pruning technique"), first);
		assert.deepEqual([requests, parsed], [10, 5], "a second search asks for the same linked PDFs and parses none of them");
		const other = await search([{ title: "Week 3", url: `${lectures[2].url}#page=2` }], "momentum technique");
		assert.deepEqual([parsed, pagesFound(other)[0]], [5, "Week 3#2"], "nor does another question");

		// Letters of every kind come back as they were, page by page, and a page
		// without text stays one.
		const marks = serve("marks", pdfWith("Caf\\351 \\225 na\\357ve \\223quoted\\224 words", "", "Third page of caf\\351 words"));
		const read = await search([marks], "words");
		assert.match(read.retrievalCandidates[0].matches[0].excerpt, /[^\0-\xff]/);
		assert.deepEqual(pagesFound(read), ["marks#1", "marks#3"]);
		assert.deepEqual(await search([marks], "words"), read);
		const scan = serve("scan", pdfWith("", ""));
		for (const count of [1, 0]) assert.equal(await parsedDuring([scan], "entropy"), count);
		assert.equal((await search([scan], "entropy")).readableSourceCount, 1);
		// One without pages does not become one with an empty page, which would
		// count when the pages of the others are scored.
		const besidePageless = [serve("pageless", pdfWith()), serve("beside", pdfWith("Entropy surprise one", "Entropy surprise two", "Entropy surprise three"))];
		const beside = await search(besidePageless, "surprise beta gamma delta epsilon zeta");
		assert.deepEqual([beside.readableSourceCount, pagesFound(beside).length], [2, 3]);
		assert.deepEqual(await search(besidePageless, "surprise beta gamma delta epsilon zeta"), beside);

		// A replaced file is read at once, whatever the site says about it: here
		// only one letter differs, deep inside a long file. A file cut short is not
		// taken for the whole one.
		const far = " ".repeat(100_000);
		for (const [word, count] of [["pruning", 1], ["priming", 1], ["priming", 0]]) {
			const replaced = serve("replaced", pdfWith(far, `The ${word} technique explained`, far));
			const before = parsed;
			assert.deepEqual(pagesFound(await search([replaced], word)), ["replaced#2"]);
			assert.equal(parsed - before, count);
		}
		const lateWords = pdfWith("Entropy measures surprise", "Closing words on perplexity", ...Array(20).fill("")).toString("latin1");
		const whole = Buffer.from(lateWords.replace("\n", "\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n"), "latin1");
		const partly = serve("partly", whole.subarray(0, whole.indexOf("28 0 obj")));
		const part = await search([partly], "closing perplexity");
		assert.deepEqual([part.readableSourceCount, pagesFound(part)], [1, []], "the cut file opens without its last page's text");
		serve("partly", whole);
		assert.deepEqual(pagesFound(await search([partly], "closing perplexity")), ["partly#2"]);
		// Nor are the pages parsed before a search ran out of time. Every look at
		// the clock takes 50 ms here: a real parse would end in time.
		const long = serve("long", pdfWith("Opening words", ...Array(60).fill(""), "Final words on entropy"));
		let looks = 0;
		Date.now = () => originalNow() + 50 * looks++;
		const stopped = await search([long], "final entropy", { overallTimeoutMs: 5000 });
		Date.now = originalNow;
		assert.deepEqual([stopped.readableSourceCount, stopped.deadlineExceeded, looks > 90], [0, true, true]);
		assert.deepEqual(pagesFound(await search([long], "final entropy")), ["long#62"]);

		// Text goes ten minutes after it was read, used in between or not.
		await wait(9 * 60 * 1000);
		assert.equal(await parsedDuring([lectures[2]], "momentum"), 0);
		await wait(60 * 1000);
		assert.equal(await parsedDuring([lectures[2]], "momentum"), 1);

		// Known text does not make a search ask a site for more files at a time:
		// some sites refuse those. The answer is there when the last file is.
		let going = 0;
		const site = Array.from({ length: 9 }, (_, index) => serve(`site-${index}`, async () => {
			if (going === 3) return new Response("", { status: 503 });
			going += 1;
			const data = new Uint8Array(pdfWith(`Entropy, part ${index}`));
			return new Response(new ReadableStream({
				async start(stream) {
					await wait(1000);
					going -= 1;
					stream.enqueue(data);
					stream.close();
				},
			}));
		}));
		for (const [question, count] of [["first", 9], ["second", 0], ["third", 0]]) {
			const [asked, before] = [parsed, requests];
			const answered = await search(site, "entropy", { concurrency: 3 });
			assert.deepEqual([answered.readableSourceCount, parsed - asked, requests - before, going], [9, count, 9, 0], `${question} question`);
		}

		// Nothing read in a private window stays, and deleting a session drops the
		// rest, also what is being read at that moment.
		const secret = serve("secret", pdfWith("Entropy measures surprise"));
		for (const [privateWindow, count] of [[true, 1], [true, 1], [false, 1], [true, 1], [false, 0]]) {
			assert.equal(await parsedDuring([secret], "entropy", { privateWindow }), count, "a private window neither leaves text behind nor uses what is kept");
		}
		const late = serve("late", async () => { await wait(1000); return new Response(pdfWith("Late lecture")); });
		const reading = search([late], "lecture");
		await wait(500);
		forgetLinkedPdfText();
		await reading;
		assert.equal(await parsedDuring([secret, late], "entropy"), 2, "forgetting drops what is kept and what was being read");

		// Five million bytes at most: four of these books, 1.2 million each.
		const books = Array.from({ length: 5 }, (_, book) => serve(`book${book}`, pdfWith(...Array.from({ length: 50 }, (_, page) => `Chapter${page} of ${book} ${"~".repeat(99)}`))));
		for (const round of ["first", "after forgetting"]) {
			forgetLinkedPdfText();
			// Two searches that parse one at the same moment keep it once.
			let hashed = 0;
			let release;
			const bothHashed = new Promise((done) => { release = done; });
			crypto.subtle.digest = async (...args) => {
				const hash = await originalDigest.apply(crypto.subtle, args);
				hashed += 1;
				if (hashed === 2) release();
				await bothHashed;
				return hash;
			};
			const before = parsed;
			await Promise.all([1, 2].map(() => search(books.slice(0, 1), "chapter7")));
			crypto.subtle.digest = originalDigest;
			assert.equal(parsed - before, 2);
			await search(books, "chapter7", { concurrency: 1 });
			assert.equal(await parsedDuring(books, "chapter7", { concurrency: 1 }), 1, `${round}: the four books that fit stay, and only the fifth is parsed again`);
		}
		// Old text makes room by itself, also when nobody asks for it again.
		await wait(10 * 60 * 1000);
		await search(books.slice().reverse(), "chapter7", { concurrency: 1 });
		assert.equal(await parsedDuring(books.slice(1), "chapter7"), 0, "ten minutes later there is room for four other books");
	} finally {
		forgetLinkedPdfText();
		crypto.subtle.digest = originalDigest;
		Date.now = originalNow;
		WorkerMessageHandler.setup = originalSetup;
		globalThis.fetch = originalFetch;
	}
}
