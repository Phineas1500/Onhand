import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// One real turn made 26 failed tool calls, 16 of them highlights whose reason
// reached telemetry only as "other". These pin what was learned from it: the
// refusals that never reach a matcher have their own reason names, a missed
// quote in Onhand's PDF viewer keeps the matcher's message, and a run of
// misses ends highlighting whatever landed earlier.
export async function runHighlightRefusalRegressions({ installChromeStorageStub }) {
	installChromeStorageStub();
	const { __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const failed = (toolName, error, args = {}) => ({ toolName, state: "error", error, duration_ms: 100, args });
	const reasons = (traces, context) => test.summarizeToolReliabilityForTest([], [], traces, context).tool_failure_reasons;
	const highlightReason = (error, context) => reasons([failed("browser_highlight_text", error, { text: "a private sentence" })], context);

	// Refusals, each named for its cause.
	assert.equal(highlightReason("Unsupported PDF annotation surface: PDF surface has no readable text layer"), "highlight_text:pdf_surface*1");
	assert.equal(
		highlightReason(
			"No visible text matched: a private sentence\nThis page shows a PDF in an embedded viewer that Onhand cannot mark in place. If the quote is from that PDF, open it with browser_open_pdf_in_onhand_viewer (pdfUrl: https://example.edu/handout.pdf) and highlight it there.",
		),
		"highlight_text:pdf_surface*1",
		"a miss on a page around an embedded PDF is told apart from a miss on an ordinary page",
	);
	assert.equal(highlightReason("Onhand page tools only run on web or local-file tabs, not New Tab"), "highlight_text:tab_kind*1");
	assert.equal(highlightReason("This page has extractable text; anchor with an exact text quote instead of a region."), "highlight_text:region*1");
	assert.equal(highlightReason("A region highlight requires pdfAnchor.pageNumber."), "highlight_text:region*1");
	assert.equal(highlightReason("highlight_text requires a non-empty 'text'"), "highlight_text:bad_args*1");
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", "This tab is a web page, not a PDF file, although its address looks like one, so it was not opened in Onhand's PDF viewer.")]),
		"open_pdf_in_onhand_viewer:not_pdf*1",
	);
	assert.equal(reasons([failed("browser_open_pdf_in_onhand_viewer", "Could not determine a PDF URL for the Onhand viewer. Open a direct PDF tab.")]), "open_pdf_in_onhand_viewer:not_pdf*1");
	// The PDF tab shows the browser's own error page (a reader whose VPN changed
	// country mid-session, 2026-11-28). Its wording once held "invalid
	// certificate", and the failure was filed as bad arguments.
	const backgroundSource = await readFile(new URL("../../packages/browser-extension/background.js", import.meta.url), "utf8");
	const classifierStart = backgroundSource.indexOf("function classifyBlockedNavigation(");
	const classifyBlockedNavigation = new Function(`${backgroundSource.slice(classifierStart, backgroundSource.indexOf("\n}\n", classifierStart) + 2)}\nreturn classifyBlockedNavigation;`)();
	const runInNewContextBlocked = (url, probeError, title = "") => classifyBlockedNavigation({ url, title }, probeError ? new Error(probeError) : null).detail;
	const blockedTab = (url, probeError, title = "") => `The PDF tab is blocked before it can load. ${runInNewContextBlocked(url, probeError, title)}`;
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", blockedTab("https://papers.example/a.pdf", "Frame with ID 0 is showing error page"))]),
		"open_pdf_in_onhand_viewer:error_page*1",
		"an https PDF tab on the browser's error page has its own name",
	);
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", blockedTab("http://papers.example/a.pdf", "Frame with ID 0 is showing error page"))]),
		"open_pdf_in_onhand_viewer:error_page*1",
		"and so does a plain-HTTP one",
	);
	assert.match(
		runInNewContextBlocked("http://papers.example/a.pdf", "Frame with ID 0 is showing error page"),
		/error page or not-secure warning[\s\S]*could not be reached[\s\S]*tell them it did not load and to reload it/,
		"a plain-HTTP error page is not described as only a not-secure warning",
	);
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", blockedTab("https://papers.example/a.pdf", "", "Just a moment..."))]),
		"open_pdf_in_onhand_viewer:bot_wall*1",
	);
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", blockedTab("https://papers.example/a.pdf", "The page did not respond to scripts within 5000ms."))]),
		"open_pdf_in_onhand_viewer:unresponsive*1",
	);
	// A PDF tab whose site has not answered: one bounded wait, then its own name.
	const stillLoading = backgroundSource.match(/const TAB_STILL_LOADING_MESSAGE =\s+"([^"]+)";/)?.[1] || "";
	assert.ok(stillLoading, "the still-loading message is defined");
	assert.equal(reasons([failed("browser_open_pdf_in_onhand_viewer", stillLoading)]), "open_pdf_in_onhand_viewer:tab_loading*1");
	assert.match(
		backgroundSource,
		/const sourceTab = await settlePendingPdfSourceTab\(await resolveTargetTab\(args\), args, openStartedAt\);/,
		"the open step settles a tab that is mid-navigation before any step that reads it",
	);
	assert.match(
		backgroundSource,
		/if \(pdfTabLoadGaveUpRecently\(namedTab, targetArgs\)\) throw new Error\(TAB_STILL_LOADING_MESSAGE\);\s+\}\s+const tab = await resolveTargetTab\(targetArgs\);\s+if \(pdfTabLoadGaveUpRecently\(tab, targetArgs\)\) throw/,
		"a second open of the same waiting tab is refused before another wait for it to load",
	);
	// The model hears it once, before its first call, with the tab named.
	const unloaded = test.buildUnloadedPdfTabContextForTest({ message: stillLoading, tabId: 41 });
	assert.match(unloaded, /\(tabId 41\) did not load: its site has not answered yet/);
	assert.match(unloaded, /reply now, in one or two sentences and without calling tools/, "a question about that tab is answered at once");
	assert.match(unloaded, /Read other open tabs only when the question names them or is plainly about them\./, "other tabs stay usable when asked for");
	assert.match(
		test.buildUnloadedPdfTabContextForTest({ message: blockedTab("https://papers.example/a.pdf", "Frame with ID 0 is showing error page") }),
		/The PDF tab the user is on did not load: the browser is showing its own error or warning page there/,
	);
	assert.equal(test.buildUnloadedPdfTabContextForTest({ message: "This tab is a web page, not a PDF file" }), "", "other open failures add nothing");
	assert.equal(test.buildUnloadedPdfTabContextForTest(undefined), "");
	// The viewer is up but the PDF is not in it. The words are the ones the
	// open step and the viewer's own tools use.
	const arriving = `The PDF ${/function unfinishedPdfDownloadMessage[\s\S]{0,400}`The PDF ([a-z ]+)\(/.exec(backgroundSource)?.[1]}(8.1 of 25.0 MB so far).`;
	const handoff = (viewerReady) => ({ tab: { id: 41, title: "slow.pdf", url: "https://papers.example/slow.pdf" }, pdfUrl: "https://papers.example/slow.pdf", viewerReady });
	const stillArriving = test.buildUnloadedPdfViewerContextForTest(handoff({ ok: false, error: arriving }));
	assert.match(stillArriving, /The PDF has not finished downloading \(8\.1 of 25\.0 MB so far\)\. It goes on loading in tabId 41\./, "the model is told how much of the PDF is here");
	assert.match(stillArriving, /It has not failed[\s\S]*do not call PDF tools on it or open it again this turn\. Tell the user how much has arrived/);
	assert.doesNotMatch(stillArriving, /failed to load|could not be loaded|scan/, "and not that it failed");
	const didNotLoad = test.buildUnloadedPdfViewerContextForTest(handoff({ ok: false, error: "Onhand PDF viewer failed to load the PDF: Timed out loading the PDF." }));
	assert.match(didNotLoad, /failed to load the PDF: Onhand PDF viewer failed to load the PDF: Timed out loading the PDF\.[\s\S]*Do not claim the viewer opened successfully/);
	assert.equal(test.buildUnloadedPdfViewerContextForTest(handoff({ ok: false, error: "Timed out waiting for inline Onhand PDF viewer to finish rendering." })), "", "a viewer that is only slow to draw can be read");
	assert.equal(test.buildUnloadedPdfViewerContextForTest(handoff({ ok: true, ready: true })), "");
	assert.equal(test.buildUnloadedPdfViewerContextForTest(handoff(null)), "");
	assert.equal(reasons([failed("browser_pdf_read_pages", "This PDF has not finished downloading (8.1 of 25.0 MB so far), so nothing in it can be read, searched or marked yet.")]), "pdf_read_pages:pdf_load*1");
	// A PDF tool aimed at a web page (a course site's file page).
	assert.equal(reasons([failed("browser_pdf_search", "That tab is a web page, not a PDF in Onhand's viewer, so the PDF tools have nothing to read there. Read it with the page tools. If it links to a PDF file, open that link with browser_open_pdf_in_onhand_viewer (pdfUrl) and use the tab id it returns.")]), "pdf_search:not_pdf*1");
	assert.equal(reasons([failed("browser_pdf_read_pages", "No PDF page text returned.")]), "pdf_read_pages:pdf_load*1");
	// A scan has its own name, on the read and on a highlight that could not land.
	assert.equal(reasons([failed("browser_pdf_read_pages", "No PDF page text returned. This PDF appears to be a scanned image without an extractable text layer, so text search and exact-text highlights cannot work here.")]), "pdf_read_pages:scanned*1");
	assert.equal(reasons([failed("browser_highlight_text", "No visible text matched: no quote can match here. This PDF appears to be a scanned image without an extractable text layer, so text search and exact-text highlights cannot work here.")]), "highlight_text:scanned*1");
	assert.equal(reasons([failed("browser_pdf_read_pages", "No PDF page text returned. Pages 1-12 of 40 hold no extractable text (pictures of pages, such as a cover or scanned slides), but other pages of this PDF do.")]), "pdf_read_pages:pdf_load*1");
	assert.equal(reasons([failed("browser_open_pdf_in_onhand_viewer", "Onhand PDF viewer failed to load the PDF: Invalid PDF structure.")]), "open_pdf_in_onhand_viewer:pdf_load*1");
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", "Onhand PDF viewer failed to load the PDF: Unexpected server response (403).")]),
		"open_pdf_in_onhand_viewer:network*1",
		"a refused download stays a network failure",
	);
	// A download link that expired, with no copy of the file left to open.
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", "Onhand PDF viewer failed to load the PDF: This PDF's link has stopped working (the file host answered HTTP 403) and the browser kept no copy Onhand could use. Download links often expire: open the PDF again from the page that links to it, then ask again.")]),
		"open_pdf_in_onhand_viewer:expired_link*1",
	);
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", "Onhand PDF viewer failed to load the PDF: This link did not return a PDF (the file host answered HTTP 403). Download links often expire: reload the page that links to it and open the PDF from there.")]),
		"open_pdf_in_onhand_viewer:expired_link*1",
	);
	// A PDF behind its site's sign-in, in Onhand's own viewer tab, on a browser
	// that left no way to load it signed in (no debugger). Neither wording is
	// filed under "tab", "restricted" or "bad_args".
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", "Onhand PDF viewer failed to load the PDF: This PDF needs your sign-in to its site, and Onhand could not use that sign-in from its own viewer tab in this browser. Open the PDF in a tab by itself and ask again from there.")]),
		"open_pdf_in_onhand_viewer:signin_pdf*1",
	);
	assert.equal(
		reasons([failed("browser_pdf_read_pages", "This PDF needs your sign-in to its site, and Firefox does not let Onhand load it with that sign-in. Download the PDF and open the downloaded file in Firefox, then ask again.")]),
		"pdf_read_pages:signin_pdf*1",
	);
	// An address the browser saved as a file (a course site's "Download" link):
	// not a page to read, and not a PDF the viewer could open.
	assert.equal(
		reasons([failed("browser_navigate", "That address did not open a page: the browser saves it as a file (it is most likely in the reader's Downloads now), so there is nothing to read in a tab. If the file is a PDF, open the address with browser_open_pdf_in_onhand_viewer (pdfUrl). Otherwise tell the reader the file was downloaded.")]),
		"navigate:download*1",
	);
	assert.equal(
		reasons([failed("browser_open_pdf_in_onhand_viewer", "Onhand PDF viewer failed to load the PDF: Invalid PDF structure. This address is a download link rather than a page, so there is no tab to read it from either.")]),
		"open_pdf_in_onhand_viewer:download*1",
	);
	// The page scan's message means the quote is nowhere on the page: a miss.
	assert.equal(highlightReason("Saved source text is not currently loaded in this page: a private sentence", { pdf: true }), "highlight_text:no_match_pdf*1");
	// The older reasons are what they were.
	assert.equal(highlightReason("browser_highlight_text tool call timed out after 12000ms"), "highlight_text:timeout*1");
	assert.equal(highlightReason("Something nobody has seen before"), "highlight_text:other*1");
	for (const entry of [
		highlightReason("Unsupported PDF annotation surface: PDF surface has no readable text layer"),
		highlightReason("Onhand page tools only run on web or local-file tabs, not New Tab"),
		highlightReason("A region highlight requires pdfAnchor.pageNumber."),
		reasons([failed("browser_open_pdf_in_onhand_viewer", "This tab is a web page, not a PDF file, although its address looks like one.")]),
		reasons([failed("browser_pdf_read_pages", "No PDF page text returned.")]),
	]) {
		assert.match(entry, /^[a-z0-9_]{1,48}:[a-z_]{1,16}\*\d{1,3}$/, `the worker accepts ${entry}`);
	}

	// Onhand's viewer searches the whole PDF itself, so a missed quote there
	// isn't followed by a scroll through the tab.
	const onViewer = test.highlightTargetIsOnhandPdfViewerForTest;
	const done = (toolName, details) => ({ toolName, state: "complete", resultDetails: details });
	const pdfRead = done("browser_pdf_read_pages", { tab: { id: 7, url: "https://example.edu/paper.pdf" } });
	assert.equal(onViewer({ toolTraces: [pdfRead] }, 7), true, "a PDF read on the tab this turn");
	assert.equal(onViewer({ toolTraces: [pdfRead] }, 8), false, "another tab is not that viewer");
	assert.equal(onViewer({ toolTraces: [done("browser_open_pdf_in_onhand_viewer", { tab: { id: 7 } })] }, 7), true);
	assert.equal(onViewer({ toolTraces: [done("browser_highlight_text", { tab: { id: 7 }, annotation: { kind: "pdf" } })] }, 7), true, "a PDF highlight landed there");
	assert.equal(onViewer({ toolTraces: [{ ...pdfRead, state: "error" }] }, 7), false, "a failed PDF read proves nothing");
	assert.equal(
		onViewer({ toolTraces: [done("browser_extract_content", { tab: { id: 7, url: "https://example.edu/article" } })] }, 7),
		false,
		"a web page keeps its scan (text that loads on scroll)",
	);
	assert.equal(onViewer({ toolTraces: [], initialActiveTab: { id: 9, url: "chrome-extension://onhand-test/pdf-viewer.html?url=https%3A%2F%2Fexample.edu%2Fpaper.pdf" } }, 9), true);
	assert.equal(onViewer({ toolTraces: [pdfRead] }, 0), false);

	// When the scan does run and finds nothing, the matcher's miss is the one
	// the model and the miss reasons get.
	const prefer = test.preferredHighlightMissErrorForTest;
	const weakMiss = new Error('No visible text matched the quoted passage; the closest text only shares part of it: "x".');
	const notLoaded = new Error("Saved source text is not currently loaded in this page: a private sentence");
	const timedOut = new Error("browser_highlight_text timed out after 12000ms");
	assert.equal(prefer(weakMiss, notLoaded), weakMiss);
	assert.equal(prefer(null, notLoaded), notLoaded, "with nothing better, the scan's message stands");
	assert.equal(prefer(weakMiss, timedOut), timedOut, "any other scan failure is still reported");
	assert.equal(prefer(weakMiss, null), weakMiss);
	// Firefox, on a page whose policy refuses script given as text: the scan
	// could not run, which says nothing about the quote (ONH-89).
	const refusedByPage = new Error("call to eval() blocked by CSP");
	assert.equal(prefer(weakMiss, refusedByPage), weakMiss, "a scan the page did not let run does not replace the miss");
	assert.equal(prefer(null, refusedByPage), refusedByPage);

	// The failure limit.
	const guard = (toolTraces) => test.buildRepeatedHighlightFailureGuardResultForTest("browser_highlight_text", "highlight_text", { displayPrompt: "Take notes on this chapter for me.", toolTraces });
	const miss = () => failed("browser_highlight_text", "No visible text matched: a private sentence");
	const landed = () => ({ toolName: "browser_highlight_text", state: "complete", resultSummary: 'Highlighted "x" on Chapter 3 [tabId 1]. annotationId: onhand-1-a' });
	const blocked = () => ({ ...miss(), resultDetails: { guardrail: { kind: "weak_structured_highlight_text" } } });
	const switchTab = (url) => ({ toolName: "browser_activate_tab", state: "complete", resultDetails: { tab: { id: 2, url } } });
	const times = (count, make) => Array.from({ length: count }, make);

	assert.equal(guard(times(3, miss)), null);
	assert.match(guard(times(4, miss)).guardrail.message, /durable source highlights are not available here/, "four misses with nothing landed: as before");

	assert.equal(guard([landed(), ...times(3, miss)]), null, "three misses after a landed highlight may still be bad luck");
	const afterLanded = guard([landed(), ...times(4, miss)]);
	assert.equal(afterLanded?.guardrail?.kind, "repeated_highlight_failure", "four misses in a row end highlighting even after one landed");
	assert.match(afterLanded.guardrail.message, /Keep the highlights that landed/);
	assert.doesNotMatch(afterLanded.guardrail.message, /not available here/, "highlights do work on this page");
	assert.equal(guard([landed(), ...times(3, miss), landed(), ...times(3, miss)]), null, "a landed highlight starts the run again");
	assert.equal(guard([landed(), ...times(3, miss), ...times(5, blocked)]), null, "attempts a guard turned away are not misses");

	// Over the whole turn, whatever landed and whichever pages were tried.
	const interleaved = [];
	for (let index = 0; index < 8; index += 1) interleaved.push(landed(), miss());
	assert.equal(guard(interleaved.slice(0, 14)), null, "seven scattered misses among landed highlights");
	assert.equal(guard(interleaved)?.guardrail?.kind, "repeated_highlight_failure", "eight misses in one turn end highlighting");
	const acrossPages = [...times(4, miss), switchTab("https://example.edu/reader/chapter-3"), ...times(3, miss), switchTab("https://example.edu/reader/chapter-4")];
	assert.equal(guard(acrossPages), null, "a new page gets its own tries");
	const stopped = guard([...acrossPages, miss()]);
	assert.equal(stopped?.guardrail?.kind, "repeated_highlight_failure", "switching pages no longer buys tries without end");
	assert.match(stopped.guardrail.message, /Answer the user's question now/);
	assert.doesNotMatch(stopped.guardrail.message, /Keep the highlights that landed/, "nothing landed to keep");
	assert.equal(test.buildRepeatedHighlightFailureGuardResultForTest("browser_show_note", "show_note", { displayPrompt: "Take notes.", toolTraces: [landed(), ...times(9, miss)] }), null, "notes are not highlights");
	console.log("Highlight refusal reasons, the viewer scan skip and the failure limit passed");
}
