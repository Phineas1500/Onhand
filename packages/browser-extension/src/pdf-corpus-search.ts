import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.mjs";
import type { PdfCorpusEvidenceSlot, PdfCorpusPage, PdfCorpusSource } from "./research/evidence-types";

// MV3 extension service workers cannot start PDF.js's normal nested worker or
// dynamically import its fallback worker reliably. Supplying the bundled
// handler lets PDF.js use its in-process fake-worker path without opening tabs.
(globalThis as any).pdfjsWorker ||= { WorkerMessageHandler };

const DEFAULT_PDF_FETCH_TIMEOUT_MS = 15000;
const DEFAULT_MAX_PDF_BYTES = 40 * 1024 * 1024;
const DEFAULT_CORPUS_SEARCH_TIMEOUT_MS = 30000;

// One question can search the same linked PDFs twice, and the next question about
// the page searches them again. Their text stays in memory for ten minutes, and is
// used when the server or the browser's cache answers with the same version of the
// file. The download carries no sign-in, so the text is what anyone with the link
// can read.
const KEPT_TEXT_LIFE_MS = 10 * 60 * 1000;
const MAX_KEPT_TEXT_BYTES = 5_000_000;

const STOP_WORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "into", "is", "it", "of", "on", "or", "that", "the", "their", "this", "to", "using", "what", "when", "with",
]);

function compactText(value: unknown, maxChars = 1200) {
	const text = String(value || "").replace(/\s+/g, " ").trim();
	return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}…` : text;
}

const TOKEN_PATTERN = /[a-z0-9][a-z0-9'-]{2,}/g;
const SUFFIXES = ["ations", "ation", "ments", "ment", "ingly", "edly", "ing", "ized", "izes", "ize", "ed", "es", "s"];

type PreparedQuery = { normalized: string; tokens: string[] };
type CorpusPage = { source: PdfCorpusSource; page: PdfCorpusPage; matched: Set<string> };
type ScoredPage = { entry: CorpusPage; score: number };

function prepareQuery(query: string): PreparedQuery {
	const normalized = query.toLowerCase();
	const tokens = Array.from(new Set(normalized.match(TOKEN_PATTERN) || [])).filter((token) => !STOP_WORDS.has(token));
	return { normalized, tokens };
}

// Two words match if they share a stem after removing at most one suffix
// from each. Invert that rule once for the query words, so a page word costs
// one lookup across all slots. A form may match several distinct query words.
function indexQueryForms(tokens: Set<string>) {
	const index = new Map<string, Set<string>>();
	for (const token of tokens) {
		const stems = [token];
		for (const suffix of SUFFIXES) {
			if (token.endsWith(suffix) && token.length - suffix.length >= 4) stems.push(token.slice(0, -suffix.length));
		}
		for (const stem of stems) {
			const forms = stem.length >= 4 ? [stem, ...SUFFIXES.map((suffix) => stem + suffix)] : [stem];
			for (const form of forms) {
				const matches = index.get(form);
				if (matches) matches.add(token);
				else index.set(form, new Set([token]));
			}
		}
	}
	return index;
}

function matchedQueryTokens(text: string, forms: Map<string, Set<string>>) {
	const matched = new Set<string>();
	for (const word of text.match(TOKEN_PATTERN) || []) {
		const tokens = forms.get(word);
		if (tokens) for (const token of tokens) matched.add(token);
	}
	return matched;
}

// Density counts literal, non-overlapping substrings, even within longer
// words. Stop at the scoring cap instead of splitting the entire page.
function cappedOccurrences(text: string, token: string) {
	let start = 0;
	for (let count = 0; count < 3; count++) {
		const index = text.indexOf(token, start);
		if (index < 0) return count;
		start = index + token.length;
	}
	return 3;
}

function scoreTextForQuery(normalizedText: string, pageMatches: Set<string>, query: PreparedQuery) {
	const { normalized, tokens } = query;
	if (!tokens.length) return 0;
	const matched = tokens.filter((token) => pageMatches.has(token));
	const coverage = matched.length / tokens.length;
	if (!matched.length || (tokens.length >= 3 && coverage < 0.34)) return 0;
	const exactBonus = normalizedText.includes(normalized) ? 8 : 0;
	const densityBonus = matched.reduce((sum, token) => sum + cappedOccurrences(normalizedText, token), 0) * 0.15;
	return exactBonus + coverage * 5 + matched.length * 0.45 + densityBonus;
}

function bestExcerpt(text: string, queries: PreparedQuery[], maxChars = 900) {
	const normalized = text.toLowerCase();
	let bestIndex = -1;
	for (const query of queries) {
		const exact = normalized.indexOf(query.normalized);
		if (exact >= 0 && (bestIndex < 0 || exact < bestIndex)) bestIndex = exact;
		for (const token of query.tokens) {
			const index = normalized.indexOf(token);
			if (index >= 0 && (bestIndex < 0 || index < bestIndex)) bestIndex = index;
		}
	}
	if (bestIndex < 0) return compactText(text, maxChars);
	const start = Math.max(0, bestIndex - Math.floor(maxChars * 0.3));
	return compactText(`${start > 0 ? "…" : ""}${text.slice(start, start + maxChars)}${start + maxChars < text.length ? "…" : ""}`, maxChars + 2);
}

// Paraphrase recall. Course slides rarely word a concept the way a homework
// prompt does ("randomly dropping units" for dropout, "an L0 penalty" for a
// loss term), and a page sharing under a third of a query's words scored 0,
// so the semantic reranker never saw it and the Learning turn started with no
// candidates. A slot with no such match takes the pages that share its rarer
// words instead; the reranker judges whether they support the slot. Words on
// over half the pages ("model", "training" in an ML course) carry no signal.
function relatedWordRecall(pages: CorpusPage[], queries: PreparedQuery[]): ScoredPage[] {
	const tokens = new Set(queries.flatMap((query) => query.tokens));
	const weights = new Map<string, number>();
	for (const token of tokens) {
		const frequency = pages.filter((entry) => entry.matched.has(token)).length;
		if (!frequency || (pages.length >= 4 && frequency / pages.length > 0.5)) continue;
		weights.set(token, Math.log(1 + pages.length / frequency));
	}
	const matches: ScoredPage[] = [];
	for (const entry of pages) {
		let score = 0;
		for (const [token, weight] of weights) if (entry.matched.has(token)) score += weight;
		if (score > 0) matches.push({ entry, score });
	}
	return matches;
}

export function rankPdfCorpusTextPages(
	sources: Array<PdfCorpusSource & { pages: PdfCorpusPage[] }>,
	evidenceSlots: PdfCorpusEvidenceSlot[],
	maxMatchesPerSlot = 3,
) {
	const maxMatches = Math.max(1, Math.min(8, maxMatchesPerSlot));
	const slots = evidenceSlots.map((slot) => {
		const queries = Array.from(new Set([
			...(Array.isArray(slot.queries) ? slot.queries : []),
			slot.description || "",
		].map((query) => compactText(query, 300)).filter(Boolean)));
		const prepared = queries.map(prepareQuery);
		return { slot, queries, prepared, matches: [] as ScoredPage[] };
	});
	const queries = slots.flatMap((slot) => slot.prepared);
	const forms = indexQueryForms(new Set(queries.flatMap((query) => query.tokens)));
	const pages: CorpusPage[] = [];
	// Score all slots while the lowercase page is in hand. Only the matching
	// query tokens need to survive for the rare-word fallback.
	for (const source of sources) {
		if (!forms.size) break;
		for (const page of source.pages) {
			const text = page.text.toLowerCase();
			const matched = matchedQueryTokens(text, forms);
			const entry = { source, page, matched };
			pages.push(entry);
			if (!matched.size) continue;
			for (const { prepared, matches } of slots) {
				const scores = prepared.map((query) => scoreTextForQuery(text, matched, query))
					.filter((score) => score > 0).sort((a, b) => b - a);
				if (!scores.length) continue;
				const score = scores[0] + scores.slice(1).reduce((sum, value) => sum + value * 0.35, 0);
				matches.push({ entry, score });
			}
		}
	}
	return slots.map(({ slot, queries, prepared, matches }) => {
		const candidates = matches.length ? matches : relatedWordRecall(pages, prepared);
		// Ties are decided on rounded scores. Build excerpts only for the winners.
		for (const candidate of candidates) candidate.score = Number(candidate.score.toFixed(3));
		candidates.sort((a, b) => b.score - a.score
			|| a.entry.source.url.localeCompare(b.entry.source.url)
			|| a.entry.page.pageNumber - b.entry.page.pageNumber);
		return {
			id: compactText(slot.id, 80),
			description: compactText(slot.description, 300),
			queries,
			matches: candidates.slice(0, maxMatches).map(({ entry: { source, page }, score }) => ({
				title: compactText(source.title || source.url, 240),
				url: source.url,
				pageNumber: page.pageNumber,
				score,
				excerpt: bestExcerpt(page.text, prepared),
			})),
		};
	});
}

function pdfSizeLimitError() {
	return new Error("PDF exceeds the corpus-search size limit");
}

async function readResponseBytes(response: Response, controller: AbortController, maxPdfBytes: number) {
	const contentLength = Number(response.headers.get("content-length") || 0);
	if (contentLength > maxPdfBytes) {
		const error = pdfSizeLimitError();
		controller.abort(error);
		throw error;
	}
	if (!response.body) {
		const data = new Uint8Array(await response.arrayBuffer());
		if (data.byteLength > maxPdfBytes) throw pdfSizeLimitError();
		return data;
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let byteLength = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
			byteLength += chunk.byteLength;
			if (byteLength > maxPdfBytes) {
				const error = pdfSizeLimitError();
				await reader.cancel(error).catch(() => {});
				controller.abort(error);
				throw error;
			}
			chunks.push(chunk);
		}
	} finally {
		reader.releaseLock();
	}
	const data = new Uint8Array(byteLength);
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return data;
}

type CorpusSearch = { controller: AbortController; deadlineAt: number; fetchTimeoutMs: number; maxPdfBytes: number; privateWindow: boolean; concurrency: number; refused: boolean };
// One download, and the searches waiting for it.
type PdfRead = { controller: AbortController; searches: Set<CorpusSearch>; version: string; received: boolean; pages: Promise<PdfCorpusPage[]> };
type KeptText = { bytes: Uint8Array; version: string; dropTimer: ReturnType<typeof setTimeout> };

const activeReads = new Map<string, PdfRead>();
// Files being asked for or read, and downloads that are thrown away; then only those.
const downloads = new Set<Promise<void>>();
const thrownAway = new Set<Promise<void>>();
const keptTexts = new Map<string, KeptText>();
let keptBytes = 0;
// Between two pages. compactText leaves none of these in a page.
const PAGE_BREAK = "\f";

function dropKeptText(key: string) {
	const kept = keptTexts.get(key);
	if (!kept) return;
	clearTimeout(kept.dropTimer);
	keptTexts.delete(key);
	keptBytes -= kept.bytes.length;
}

function keepText(key: string, pages: PdfCorpusPage[], version: string) {
	dropKeptText(key);
	// Bytes, not strings: one for most characters, where a string takes two for
	// all of a page with a single bullet or curly quote in it.
	const bytes = new TextEncoder().encode(pages.map((page) => page.text).join(PAGE_BREAK));
	// Nothing makes room for new text. A page whose PDFs do not all fit would
	// push out the first ones just before the next question asks for them.
	if (keptBytes + bytes.length > MAX_KEPT_TEXT_BYTES) return;
	keptBytes += bytes.length;
	keptTexts.set(key, { bytes, version, dropTimer: setTimeout(() => dropKeptText(key), KEPT_TEXT_LIFE_MS) });
}

function keptPages(kept: KeptText): PdfCorpusPage[] {
	return new TextDecoder().decode(kept.bytes).split(PAGE_BREAK).map((text, index) => ({ pageNumber: index + 1, text }));
}

export function forgetLinkedPdfText() {
	for (const key of [...keptTexts.keys()]) dropKeptText(key);
	// What is being read right now is not kept either.
	activeReads.clear();
}

function startPdfRead(key: string, source: PdfCorpusSource, search: CorpusSearch) {
	const read = { controller: new AbortController(), searches: new Set(), version: "", received: false } as PdfRead;
	read.pages = readPdfPagesInTurn(source, search, read, search.privateWindow ? undefined : key).then((pages) => {
		if (read.version && activeReads.get(key) === read) keepText(key, pages, read.version);
		return pages;
	}).finally(() => {
		if (activeReads.get(key) === read) activeReads.delete(key);
	});
	// Every search may have left by the time it fails.
	read.pages.catch(() => {});
	return read;
}

function track(download: Promise<unknown>, ...sets: Set<Promise<void>>[]) {
	const ended = download.then(() => {}, () => {}).then(() => sets.forEach((set) => set.delete(ended)));
	sets.forEach((set) => set.add(ended));
}

// Whatever else is running, these fail again.
const FINAL_FAILURE = /^HTTP (401|404|410)$|size limit$/;

// Some sites refuse a file while several others download, or after many requests
// at once, and downloads that are thrown away come on top of what a search reads.
// After such a refusal the search has no more running at a time than if it had to
// read every file, and asks for that one again; the last time when none is thrown
// away any more.
async function readPdfPagesInTurn(source: PdfCorpusSource, search: CorpusSearch, read: PdfRead, key?: string) {
	const { signal } = read.controller;
	for (let refusals = 0; ; refusals += 1) {
		while (search.refused && thrownAway.size && (refusals > 1 || downloads.size >= search.concurrency)) await Promise.race(downloads);
		if (signal.aborted) throw signal.reason;
		const beside = thrownAway.size;
		const pages = readPdfPages(source, search.fetchTimeoutMs, search.maxPdfBytes, read, key);
		track(pages, downloads);
		try {
			return await pages;
		} catch (error: any) {
			if (refusals > 1 || read.received || !(beside || thrownAway.size) || FINAL_FAILURE.test(error?.message)) throw error;
			search.refused = true;
		}
	}
}

// A search that runs out of time leaves; the download stops with the last one.
function waitForPdfRead(read: PdfRead, search: CorpusSearch) {
	const { signal } = search.controller;
	let leave = () => {};
	read.searches.add(search);
	return new Promise<PdfCorpusPage[]>((resolve, reject) => {
		leave = () => {
			read.searches.delete(search);
			if (!read.searches.size) read.controller.abort(signal.reason);
			reject(signal.reason);
		};
		signal.addEventListener("abort", leave, { once: true });
		read.pages.then(resolve, reject);
	}).finally(() => signal.removeEventListener("abort", leave));
}

async function linkedPdfPages(source: PdfCorpusSource, search: CorpusSearch): Promise<PdfCorpusPage[]> {
	const key = source.url.replace(/#.*$/, "");
	// Text from a private window stays out of the memory all windows share.
	if (search.privateWindow) return await waitForPdfRead(startPdfRead(key, source, search), search);
	const shared = activeReads.get(key);
	if (!shared) {
		const read = startPdfRead(key, source, search);
		activeReads.set(key, read);
		return await waitForPdfRead(read, search);
	}
	try {
		return await waitForPdfRead(shared, search);
	} catch (error) {
		// The other search's download failed, perhaps on a connection that is back.
		if (search.controller.signal.aborted) throw error;
		return await linkedPdfPages(source, search);
	}
}

// Storage sites (Amazon, Google, CloudFront) sign a link anew for every redirect.
const SIGNATURE_PARAMETER = /^[?&](x-(amz|goog)-(algorithm|credential|date|expires|security-token|signature|signedheaders)|awsaccesskeyid|googleaccessid|key-pair-id|expires|signature)=/i;

// What tells one version of a file from the next, or nothing if the server
// does not say enough. Such a file is read every time. An ETag belongs to one
// address, so where a redirect led counts too, except for its signature.
function fileVersion({ headers, url }: Response) {
	const [etag, modified, length] = ["etag", "last-modified", "content-length"].map((name) => headers.get(name) || "");
	const address = url.replace(/[?&][^&]*/g, (parameter) => SIGNATURE_PARAMETER.test(parameter) ? "" : parameter);
	return etag || (modified && length) ? `${address} ${etag} ${modified} ${length}` : "";
}

// Lets the download of a file whose text is kept come to its end, but no later
// than it would have ended if the search had read it. Stopping it would close the
// connection, which the next file can use, and leave a part of the file in the
// browser's cache, which some sites complete with the end of a newer version.
async function finishDownload(response: Response, controller: AbortController, maxPdfBytes: number, endsAt: number) {
	const timer = setTimeout(() => controller.abort(), endsAt - Date.now());
	let byteLength = 0;
	await response.body?.pipeTo(new WritableStream<Uint8Array>({
		write(chunk) {
			byteLength += chunk.byteLength;
			if (byteLength > maxPdfBytes) throw pdfSizeLimitError();
		},
	})).catch(() => {});
	clearTimeout(timer);
}

// A connection closed early can leave a file that PDF.js still opens in part.
function hasPdfEnd(data: Uint8Array) {
	return new TextDecoder("latin1").decode(data.subarray(-1024)).includes("%%EOF");
}

async function readPdfPages(source: PdfCorpusSource, fetchTimeoutMs: number, maxPdfBytes: number, read: PdfRead, key?: string) {
	// Corpus candidates are normally public course/paper PDFs. Cross-origin
	// credentialed fetches from an extension worker are rejected by many servers
	// that otherwise serve the PDF, so keep the batch path credential-free. An
	// authenticated PDF can still fall back to the normal tab/viewer workflow.
	const controller = new AbortController();
	let timeoutTriggered = false;
	let corpusDeadlineTriggered = false;
	let loadingTask: any = null;
	let destroyLoadingTaskPromise: Promise<void> | null = null;
	const destroyLoadingTask = () => {
		if (!loadingTask) return Promise.resolve();
		if (!destroyLoadingTaskPromise) {
			destroyLoadingTaskPromise = Promise.resolve(loadingTask.destroy()).then(() => undefined).catch(() => undefined);
		}
		return destroyLoadingTaskPromise;
	};
	const abortForCorpusDeadline = () => {
		corpusDeadlineTriggered = true;
		controller.abort(corpusSignal.reason || new Error("PDF corpus search deadline exceeded"));
		void destroyLoadingTask();
	};
	const corpusSignal = read.controller.signal;
	const enforceCorpusDeadline = () => {
		for (const search of read.searches) {
			if (Date.now() >= search.deadlineAt) search.controller.abort(new Error("PDF corpus search deadline exceeded"));
		}
		if (corpusSignal.aborted) throw new Error("PDF corpus search deadline exceeded");
	};
	corpusSignal.addEventListener("abort", abortForCorpusDeadline, { once: true });
	const fetchEndsAt = Date.now() + fetchTimeoutMs;
	const timeoutId = setTimeout(
		() => {
			timeoutTriggered = true;
			controller.abort(new Error(`PDF fetch timed out after ${fetchTimeoutMs}ms`));
		},
		fetchTimeoutMs,
	);
	try {
		const response = await fetch(source.url, { credentials: "omit", signal: controller.signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const version = fileVersion(response);
		const kept = key && keptTexts.get(key);
		if (version && kept && kept.version === version) {
			const searchEndsAt = Math.max(...Array.from(read.searches, (search) => search.deadlineAt));
			track(finishDownload(response, controller, maxPdfBytes, Math.min(fetchEndsAt, searchEndsAt)), downloads, thrownAway);
			return keptPages(kept);
		}
		const data = await readResponseBytes(response, controller, maxPdfBytes);
		read.received = true;
		clearTimeout(timeoutId);
		enforceCorpusDeadline();
		if (hasPdfEnd(data)) read.version = version;
		// The corpus path extracts text only. Supplying browser font/CMap URLs makes
		// PDF.js's display-layer fetch helper read `document.baseURI`, which does not
		// exist in an MV3 service worker. Embedded text extraction works without
		// those display resources and keeps the batch reader DOM-free.
		loadingTask = getDocument({ data });
		const document = await loadingTask.promise;
		enforceCorpusDeadline();
		const pages: PdfCorpusPage[] = [];
		for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
			enforceCorpusDeadline();
			const page = await document.getPage(pageNumber);
			try {
				enforceCorpusDeadline();
				const content = await page.getTextContent();
				enforceCorpusDeadline();
				const text = (content.items as any[]).map((item) => String(item?.str || "")).filter(Boolean).join(" ");
				pages.push({ pageNumber, text: compactText(text, 24000) });
			} finally {
				page.cleanup();
			}
		}
		return pages;
	} catch (error) {
		if (timeoutTriggered) throw new Error(`PDF fetch timed out after ${fetchTimeoutMs}ms`);
		if (corpusDeadlineTriggered || corpusSignal.aborted) throw new Error("PDF corpus search deadline exceeded");
		throw error;
	} finally {
		clearTimeout(timeoutId);
		corpusSignal.removeEventListener("abort", abortForCorpusDeadline);
		await destroyLoadingTask();
	}
}

export async function searchPdfCorpus(options: {
	sources: PdfCorpusSource[];
	evidenceSlots: PdfCorpusEvidenceSlot[];
	maxSources?: number;
	maxMatchesPerSlot?: number;
	concurrency?: number;
	fetchTimeoutMs?: number;
	maxPdfBytes?: number;
	overallTimeoutMs?: number;
	privateWindow?: boolean;
}) {
	GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.mjs", import.meta.url).href;
	const maximum = Math.max(1, Math.min(50, Number(options.maxSources) || 30));
	const seen = new Set<string>();
	const sources = (Array.isArray(options.sources) ? options.sources : []).map((source) => ({
		title: compactText(source?.title, 240),
		url: String(source?.url || "").trim(),
	})).filter((source) => {
		if (!/^https?:\/\//i.test(source.url) || !/\.pdf(?:[?#]|$)/i.test(source.url)) return false;
		const key = source.url.replace(/#.*$/, "");
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	}).slice(0, maximum);
	const readable: Array<PdfCorpusSource & { pages: PdfCorpusPage[] }> = [];
	const failures: Array<{ title: string; url: string; error: string }> = [];
	const fetchTimeoutMs = Math.max(100, Math.min(60000, Number(options.fetchTimeoutMs) || DEFAULT_PDF_FETCH_TIMEOUT_MS));
	const maxPdfBytes = Math.max(1024, Math.min(DEFAULT_MAX_PDF_BYTES, Number(options.maxPdfBytes) || DEFAULT_MAX_PDF_BYTES));
	const overallTimeoutMs = Number(options.overallTimeoutMs) > 0
		? Math.max(100, Math.min(120000, Number(options.overallTimeoutMs)))
		: DEFAULT_CORPUS_SEARCH_TIMEOUT_MS;
	const corpusController = new AbortController();
	const search: CorpusSearch = {
		controller: corpusController,
		deadlineAt: Date.now() + overallTimeoutMs,
		fetchTimeoutMs,
		maxPdfBytes,
		privateWindow: options.privateWindow === true,
		concurrency: Math.max(1, Math.min(4, Number(options.concurrency) || 2)),
		refused: false,
	};
	let deadlineExceeded = false;
	let deadlineId: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((passed) => {
		deadlineId = setTimeout(() => {
			corpusController.abort(new Error("PDF corpus search deadline exceeded"));
			passed();
		}, overallTimeoutMs);
	});
	let cursor = 0;
	let searchedSourceCount = 0;
	const worker = async () => {
		while (cursor < sources.length && !corpusController.signal.aborted) {
			const source = sources[cursor++];
			searchedSourceCount += 1;
			try {
				readable.push({ ...source, pages: await linkedPdfPages(source, search) });
			} catch (error: any) {
				failures.push({ ...source, error: compactText(error?.message || error, 300) });
			}
		}
	};
	try {
		await Promise.all(Array.from({ length: search.concurrency }, worker));
		deadlineExceeded = corpusController.signal.aborted;
		// Such a site would refuse the PDF that is opened next, too.
		if (search.refused) await Promise.race([Promise.all(thrownAway), deadline]);
	} finally {
		clearTimeout(deadlineId);
	}
	return {
		searchedSourceCount,
		readableSourceCount: readable.length,
		deadlineExceeded,
		// These are recall candidates only. The browser runtime gives this broad
		// pool to a model that decides semantic relevance and evidence coverage.
		retrievalCandidates: rankPdfCorpusTextPages(readable, options.evidenceSlots || [], options.maxMatchesPerSlot),
		failures: failures.slice(0, 12),
	};
}
