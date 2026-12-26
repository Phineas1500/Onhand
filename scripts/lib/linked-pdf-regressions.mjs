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

// Another question about the page reads its linked PDFs only when they changed
// or their text is not in memory any more. A file counts when its bytes are
// gathered to be read: each is asked for every time, and its download ends by
// itself, thrown away when the text is known.
export async function runLinkedPdfRegressions() {
	const originalFetch = globalThis.fetch;
	const requests = [];
	const files = new Map();
	const versions = new Map();
	globalThis.fetch = async (address, { signal } = {}) => {
		const url = address.replace(/#.*$/, "");
		const request = { url, signal, read: false, thrownAway: "" };
		requests.push(request);
		const response = await files.get(url)(request);
		const { redirectedTo = url, ...headers } = versions.get(url);
		for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
		const { body } = response;
		const getReader = () => { request.read = true; return ReadableStream.prototype.getReader.call(body); };
		const pipeTo = (sink) => {
			request.thrownAway = "started";
			const piped = ReadableStream.prototype.pipeTo.call(body, sink);
			piped.then(() => { request.thrownAway = "to the end"; }, () => { request.thrownAway = "stopped"; });
			return piped;
		};
		return Object.defineProperties(response, { url: { value: redirectedTo }, body: { value: Object.assign(body, { getReader, pipeTo }) } });
	};
	const serve = (name, answer, version = { etag: `"${versions.size}-${requests.length}"` }) => {
		const url = `https://course.test/${name}.pdf`;
		versions.set(url, version);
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
		return { result, count: requests.slice(before).filter((request) => request.read).length };
	};
	try {
		forgetLinkedPdfText();
		const lectures = ["dropout", "pruning", "momentum", "attention", "tokens"].map((topic) => serve(topic, pdfWith(`Course overview of ${topic}`, `The ${topic} technique explained`)));
		const first = await requestsDuring(() => search(lectures, "pruning technique"));
		assert.equal(first.count, 5);
		assert.equal(pagesFound(first.result)[0], "pruning#2");
		const again = await requestsDuring(() => search(lectures, "pruning technique"));
		assert.equal(again.count, 0, "a second search of the same linked PDFs reads none of them");
		assert.equal(requests.length, 10);
		await wait(0);
		assert.ok(requests.slice(5).every((request) => request.thrownAway === "to the end" && !request.signal.aborted), "and lets their downloads end");
		assert.deepEqual(again.result, first.result, "and answers the same");
		const other = await requestsDuring(() => search([{ title: "Week 3", url: `${lectures[2].url}#page=2` }], "momentum technique"));
		assert.equal(other.count, 0, "another question, link text and place in the file still use the kept text");
		assert.equal(pagesFound(other.result)[0], "Week 3#2");

		// Letters of every kind come back as they were, page by page.
		const marks = serve("marks", pdfWith("Caf\\351 \\225 na\\357ve \\223quoted\\224 words", "", "Third page of caf\\351 words"));
		const read = await search([marks], "words");
		assert.match(read.retrievalCandidates[0].matches[0].excerpt, /[^\0-\xff]/);
		assert.deepEqual(await search([marks], "words"), read);

		// A replaced file is read at once, by whichever header tells.
		serve("pruning", pdfWith("Rewritten lecture about quantization"));
		const replaced = await requestsDuring(() => search(lectures, "quantization lecture"));
		assert.equal(replaced.count, 1, "only the file that was replaced is read again");
		assert.deepEqual(pagesFound(replaced.result), ["pruning#1"]);
		const day = "Mon, 05 Jan 2026 10:00:00 GMT";
		const [dated, longer] = ["900", "901"].map((length) => ({ "last-modified": day, "content-length": length }));
		const later = { ...longer, "last-modified": "Tue, 06 Jan 2026 10:00:00 GMT" };
		const versionsOfOne = [[dated, 1], [dated, 0], [longer, 1], [later, 1], [{ ...later, etag: "1" }, 1], [{ etag: "1" }, 1], [{ etag: "1" }, 0], [{ "last-modified": day }, 1], [{ "last-modified": day }, 1], [{}, 1], [{}, 1], [{ "content-length": "900" }, 1], [{ "content-length": "900" }, 1]];
		for (const [version, count] of versionsOfOne) {
			const source = serve("dated", pdfWith("Dated lecture"), version);
			assert.equal((await requestsDuring(() => search([source], "dated lecture"))).count, count, JSON.stringify(version));
		}
		// Another file can have the same ETag, also at the same path. Storage sites
		// sign each redirect anew.
		const redirects = [
			["1.pdf", 1], ["2.pdf", 1], ["2.pdf?document=1", 1], ["2.pdf?document=2", 1], ["2.pdf?document=2&page=3", 1], ["2.pdf?document=2&page=3", 0],
			["2.pdf?document=2&Expires=1&Signature=a&Key-Pair-Id=k", 1], ["2.pdf?document=2&Expires=2&Signature=b&Key-Pair-Id=l", 0], ["2.pdf?document=3&Expires=2&Signature=b&Key-Pair-Id=l", 1],
			["2.pdf?X-Amz-Date=1&X-Amz-Expires=300&X-Amz-Signature=a&versionId=1", 1], ["2.pdf?X-Amz-Date=2&X-Amz-Expires=299&X-Amz-Signature=b&versionId=1", 0], ["2.pdf?X-Amz-Date=2&X-Amz-Expires=299&X-Amz-Signature=b&versionId=2", 1],
			["2.pdf?X-Goog-Signature=a", 1], ["2.pdf?X-Goog-Signature=b", 0], ["2.pdf?token=a", 1], ["2.pdf?token=b", 1],
		];
		for (const [address, count] of redirects) {
			const source = serve("moved", pdfWith("Moved lecture"), { redirectedTo: `https://files.test/${address}`, etag: '"1"' });
			assert.equal((await requestsDuring(() => search([source], "moved lecture"))).count, count, address);
		}
		// Text goes ten minutes after the download, used in between or not.
		await wait(9 * 60 * 1000);
		assert.equal((await requestsDuring(() => search([lectures[2]], "momentum technique"))).count, 0);
		await wait(60 * 1000);
		assert.equal((await requestsDuring(() => search([lectures[2]], "momentum technique"))).count, 1);
		const { now } = Date;

		// A file that could not be read is asked for again, not remembered as empty.
		const good = pdfWith("Entropy measures surprise");
		const failures = {
			refused: () => new Response(good, { status: 503 }),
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
		// in part: one saved for the web has a trailer and an end near its start too.
		const lateWords = pdfWith("Entropy measures surprise", "Closing words on perplexity", ...Array(20).fill("")).toString("latin1");
		const whole = Buffer.from(lateWords.replace("\n", "\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n"), "latin1");
		const partly = serve("partly", whole.subarray(0, whole.indexOf("28 0 obj")), { etag: "one" });
		const part = await search([partly], "closing perplexity");
		assert.deepEqual([part.readableSourceCount, pagesFound(part)], [1, []], "the cut file opens without its last page's text");
		serve("partly", whole, { etag: "one" });
		assert.deepEqual(pagesFound(await search([partly], "closing perplexity")), ["partly#2"], "half a file is not kept as the whole one");
		// A scan has no text however often it is read, so that is kept.
		const scan = serve("scan", pdfWith("", ""));
		assert.equal((await search([scan], "entropy")).readableSourceCount, 1);
		const scanAgain = await requestsDuring(() => search([scan], "entropy"));
		assert.equal(scanAgain.count, 0);
		assert.equal(scanAgain.result.readableSourceCount, 1);
		// Searches at once ask for it together, and each gets the kept text, also
		// when the one that asked has run out of time.
		serve("scan", async () => { await wait(2000); return new Response(pdfWith("", "")); }, versions.get(scan.url));
		const asking = requests.length;
		const together = await requestsDuring(() => Promise.all([1000, 5000, 5000].map((overallTimeoutMs) => search([scan], "entropy", { overallTimeoutMs }))));
		assert.deepEqual(together.result.map((result) => result.readableSourceCount), [0, 1, 1]);
		assert.deepEqual([together.count, requests.length - asking], [0, 1]);

		// The rest of a download that is thrown away keeps nobody waiting. It ends
		// when a search that reads it would have ended: at that search's deadline, at
		// the time limit of one download or at the size limit.
		const endless = serve("scan", held(good).answer, versions.get(scan.url));
		for (const [options, end] of [[{ overallTimeoutMs: 5000 }, 5000], [{ overallTimeoutMs: 9000, fetchTimeoutMs: 3000 }, 3000]]) {
			const asked = Date.now();
			assert.equal((await search([endless], "entropy", options)).readableSourceCount, 1);
			assert.ok(Date.now() - asked < 100, "the answer does not wait for the download");
			await wait(end - 200);
			assert.equal(requests.at(-1).thrownAway, "started");
			await wait(400);
			assert.deepEqual([requests.at(-1).thrownAway, requests.at(-1).signal.aborted], ["stopped", true]);
		}
		serve("scan", () => new Response(new Uint8Array(6000)), versions.get(scan.url));
		await search([endless], "entropy", { maxPdfBytes: 5000 });
		await wait(100);
		assert.equal(requests.at(-1).thrownAway, "stopped");

		// Some sites refuse a file while a few others download. Downloads that are
		// thrown away cost no search a file there, nor one that follows at once.
		const refusals = {
			busy: () => new Response("", { status: 503 }),
			"too-many": () => new Response("", { status: 429 }),
			forbidden: () => new Response("", { status: 403 }),
			closed: failures.offline,
			cut: failures.cutoff,
		};
		const siteWithLimit = (name, limit, refusal, { count = 9, arrives = () => 0, lasts = () => 1000 } = {}) => {
			let going = 0;
			let asked = 0;
			return Array.from({ length: count }, (_, index) => serve(`${name}-${index}`, async ({ signal }) => {
				await wait(arrives(index, asked++));
				if (going >= limit) return refusal();
				going += 1;
				const { answer, release } = held(good);
				const end = () => { going -= 1; release(); };
				const timer = setTimeout(end, lasts(index));
				signal.addEventListener("abort", () => { clearTimeout(timer); end(); });
				await wait(50);
				return answer({ signal });
			}));
		};
		for (const limit of [3, 4]) {
			for (const [name, refusal] of Object.entries(refusals)) {
				// A new connection takes longer, so one request can overtake another.
				const site = siteWithLimit(`${name}-${limit}`, limit, refusal, { arrives: (_, asked) => asked % 3 * 100 });
				// One file sends no version, so it is read every time.
				versions.set(site[4].url, {});
				for (const question of ["first", "second", "third"]) {
					const before = requests.length;
					const answered = await search(site, "entropy surprise", { concurrency: 3 });
					assert.equal(answered.readableSourceCount, 9, `${question} question, ${name} beyond ${limit} downloads`);
					assert.ok(requests.length - before <= 9 + 3, `${requests.length - before} requests: after a refusal the site gets no more at a time than it takes`);
					// Cut off after the headers, a file whose text is known was not refused.
					if (name !== "cut") assert.ok(requests.every(({ thrownAway }) => thrownAway !== "started"), "a PDF opened next is not refused either");
				}
				await wait(2000);
			}
		}
		// Refused after the last of them has ended, or overtaken by the one that
		// came on top.
		const lateRefusal = siteWithLimit("late-refusal", 1, async () => { await wait(1500); return refusals.busy(); }, { count: 2 });
		const overtaken = siteWithLimit("overtaken", 2, refusals.busy, { count: 3, arrives: (index) => index === 1 ? 300 : 0 });
		for (const [site, concurrency] of [[lateRefusal, 1], [overtaken, 2]]) {
			for (const question of ["first", "second"]) {
				assert.equal((await search(site, "entropy", { concurrency })).readableSourceCount, site.length, `${question} question, ${site[0].title}`);
			}
			await wait(2000);
		}
		// A site can count the requests in a time instead: eight here, and one more
		// every 340 ms, which is as fast as a search without kept text asks.
		let left = 8;
		let counted = Date.now();
		const paced = siteWithLimit("paced", 99, null, { count: 12 });
		for (const { url } of paced) {
			const answer = files.get(url);
			files.set(url, (request) => {
				left = Math.min(8, left + (Date.now() - counted) / 340);
				counted = Date.now();
				if (left < 1) return refusals["too-many"]();
				left -= 1;
				return answer(request);
			});
		}
		for (const question of ["first", "second", "third"]) {
			assert.equal((await search(paced, "entropy", { concurrency: 3 })).readableSourceCount, 12, `${question} question, requests counted`);
		}
		await wait(2000);
		// One long download does not hold up the others.
		const withLong = siteWithLimit("with-long", 3, refusals.busy, { lasts: (index) => index ? 1000 : 12000 });
		await search(withLong, "entropy", { concurrency: 3 });
		const besideLong = await search(withLong, "entropy", { concurrency: 3, overallTimeoutMs: 8000 });
		assert.deepEqual([besideLong.readableSourceCount, besideLong.deadlineExceeded], [9, false]);
		// Not even one that another search left running, beyond the deadline.
		await search([withLong[0]], "entropy");
		const startedAt = Date.now();
		assert.equal((await search(withLong.slice(1), "entropy", { concurrency: 3, overallTimeoutMs: 6000 })).readableSourceCount, 8);
		assert.ok(Date.now() - startedAt < 6100, `${Date.now() - startedAt} ms`);
		await wait(10000);
		// Nobody waits for a file that is not there, too large or no PDF, and one
		// refused for good is asked for three times.
		const site = siteWithLimit("open", 99, null, { lasts: (index) => index ? 1000 : 3000 });
		await search(site, "entropy");
		const links = {
			"not-there": [() => new Response("", { status: 404 }), 1],
			"too-large": [() => new Response(good, { headers: { "content-length": "50000000" } }), 1],
			"sign-in": [failures["sign-in-page"], 1],
			"refused-for-good": [refusals.forbidden, 3],
		};
		for (const [name, [answer, asks]] of Object.entries(links)) {
			const link = serve(name, answer, {});
			const [asked, before] = [Date.now(), requests.length];
			assert.equal((await search([...site.slice(0, 4), link, ...site.slice(4)], "entropy")).readableSourceCount, 9);
			assert.equal(requests.slice(before).filter(({ url }) => url === link.url).length, asks, name);
			assert.equal(Date.now() - asked > 900, asks > 1, `${name}: ${Date.now() - asked} ms`);
			await wait(4000);
		}
		// Whoever waits to ask again leaves at the deadline and asks for nothing more.
		const slow = siteWithLimit("slow", 4, refusals.busy);
		await search(slow, "entropy");
		const outOfTime = await search(slow, "entropy", { overallTimeoutMs: 700 });
		assert.equal(outOfTime.deadlineExceeded, true);
		const asksBefore = requests.length;
		await wait(5000);
		assert.equal(requests.length, asksBefore, "no file is asked for after the deadline");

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
		const before = requests.length;
		await Promise.all([1000, 2000].map((overallTimeoutMs) => search([abandoned], "entropy", { overallTimeoutMs })));
		assert.equal(requests.at(-1).signal.aborted, true, "the download stops when nobody waits for it");
		assert.equal(requests.length - before, 1, "and nobody without time left starts another");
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
		for (const deadlines of [[5000, 120000], [120000, 5000]]) {
			const long = serve("long", pdfWith(...Array.from({ length: 100 }, () => "")));
			await inRealTime(async () => {
				let looks = 0;
				Date.now = () => now() + 50 * looks++;
				try {
					const results = await Promise.all(deadlines.map((overallTimeoutMs) => search([long], "entropy", { overallTimeoutMs })));
					const [short, patient] = deadlines[0] === 5000 ? results : results.reverse();
					assert.equal(short.deadlineExceeded, true, `deadlines ${deadlines}`);
					assert.equal(patient.readableSourceCount, 1);
					assert.ok(looks > 200 && looks * 50 < 100000, `${looks} looks`);
				} finally {
					Date.now = now;
				}
			});
		}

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
		// Also while the server is asked whether the file is still the same.
		const asked = requestsDuring(() => search([secret], "entropy"));
		forgetLinkedPdfText();
		assert.equal((await asked).count, 1);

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
