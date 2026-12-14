import assert from "node:assert/strict";

// A session remembers the text it read and the highlights it made by the
// page's address. A page can change under its address: an exercise page that
// swaps each question in place, an app that redraws its view. A follow-up
// question was then told that the earlier text was "already read from the
// active page" and that the earlier highlights were "already available", and
// the model quoted text that was gone and scrolled to highlights that were
// gone, question after question through a long session. The page is now asked
// what it still holds before a follow-up is put together.
export async function runChangedPageRegressions({ installChromeStorageStub, createReplayHost, waitForRuntimeCompletion }) {
	installChromeStorageStub();
	const { createOnhandBrowserRuntime, __browserRuntimeTest: test } = await import("../../packages/browser-extension/onhand-runtime.bundle.js");
	const compact = (value) => String(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, "");

	// ---- Pieces of a passage to look for on the page ----
	{
		const pieces = test.stillShownPiecesForTest;
		assert.deepEqual(pieces("Um gás ideal ocupa 2,0 litros a uma pressão de 3,0 atmosferas."), ["Um gás ideal ocupa 2,0 litros a", "uma pressão de 3,0 atmosferas."]);
		assert.deepEqual(pieces("a) 1,0 atmosfera"), ["a) 1,0 atmosfera"], "a short passage is looked for whole");
		assert.deepEqual(pieces("ok"), [], "too little to tell a page by");
		assert.deepEqual(pieces("…"), []);
		assert.deepEqual(pieces("   "), []);
		// What an extract writes itself is not the page's text: heading marks,
		// links, list dashes and numbers, table bars, cut-off marks.
		const fromExtract = pieces("## Questão 1 Um gás ideal ocupa 2,0 litros a uma pressão de 3,0 atmosferas. [Lei de Boyle](https://example.test/boyle) explica o resultado desta transformação isotérmica. - Mantendo a temperatura constante o volume aumenta 1. Qual é a pressão final do gás ideal…", 8);
		for (const piece of fromExtract) {
			assert.doesNotMatch(piece, /[#\[\]|*_]|https?:|…|(^|\s)-(\s|$)|(^|\s)1\.(\s|$)/, `a piece holds only the page's own words: ${piece}`);
			assert.ok(piece.split(" ").length >= 4, `a piece is long enough to tell a page by: ${piece}`);
		}
		assert.ok(fromExtract.includes("Questão 1 Um gás ideal ocupa 2,0"), "a heading's words run on into the text under it, as on the page");
		assert.ok(fromExtract.some((piece) => piece.startsWith("Mantendo a temperatura constante")));
		assert.ok(fromExtract.some((piece) => piece.startsWith("Qual é a pressão final")));
		// Spread over a long passage, and bounded.
		const long = Array.from({ length: 140 }, (_, index) => `palavra${index}`).join(" ");
		const spread = pieces(long, 4);
		assert.equal(spread.length, 4);
		assert.ok(spread[0].startsWith("palavra0 "), "from the start");
		assert.ok(spread.at(-1).endsWith("palavra139"), "to the end");
		assert.equal(pieces(long).length, 4, "four pieces unless asked otherwise");
		// Scripts without spaces between words are looked for whole when short.
		assert.deepEqual(pieces("理想气体的内能只取决于温度。"), ["理想气体的内能只取决于温度。"]);
		// Citation markers an answer added are not the page's.
		assert.equal(pieces("Segundo a lei de Boyle [[cite:onhand-1]] o produto permanece constante").some((piece) => /cite|onhand-1/.test(piece)), false);
	}

	// A read of a page without headings is kept whole, with the lines Onhand
	// wrote around the page's text. Those lines are not on the page: looking
	// for them would call a short page "changed" when it had not.
	{
		const saved = "Readable content from Aviso da turma - https://curso.example.test/aviso [tabId 5]:\nSource frame: Aviso · https://curso.example.test.\nReadable body excerpt:\nA prova de termodinâmica foi adiada para a próxima sexta-feira.\n\n(Note: readable body excerpt was truncated; use the heading outline to notice later sections.)";
		assert.deepEqual(test.savedReadPiecesForTest(saved), ["A prova de termodinâmica foi adiada para"], "the page's own words; a few words left over at the end are too little to look for");
		assert.deepEqual(test.savedReadPiecesForTest("Readable body excerpt (continuing from block 12):\nO calor flui do corpo quente para o frio."), ["O calor flui do corpo quente para"]);
		assert.deepEqual(test.savedReadPiecesForTest("Readable content from Aviso - https://curso.example.test/aviso [tabId 5]:\n(No readable content returned.)"), []);
		// Words of a style rule that a read picked up are not the page's text.
		assert.deepEqual(test.savedReadPiecesForTest("## Evolution\n.mw-parser-output .hlist dl,.mw-parser-output .hlist ol,.mw-parser-output .hlist ul{margin:0;padding:0}.mw-parser-output .hlist dd{display:inline}"), []);
		// A section that is a heading alone has no run of the page's own words.
		// Its line was once looked for whole, "###" included, and a reloaded
		// encyclopedia article was called "changed".
		assert.deepEqual(test.savedReadPiecesForTest("### Carbon concentrating mechanisms"), []);
		assert.deepEqual(test.savedReadPiecesForTest("## Questão 2\n\n- a) Paris\n- b) Lyon"), []);
		assert.deepEqual(test.stillShownPiecesForTest("a) 1,0 atmosfera"), ["a) 1,0 atmosfera"], "a highlight's few words are the page's own, and are looked for whole");
		const shortPage = {
			turns: [{
				createdAt: "2026-12-12T12:00:00.000Z",
				toolTraces: [{ toolName: "browser_extract_content", state: "complete", resultDetails: { tab: { id: 5, title: "Aviso da turma", url: "https://curso.example.test/aviso" } }, resultSummary: saved }],
				pageActions: [],
			}],
		};
		const avisoTab = { id: 5, windowId: 1, active: true, title: "Aviso da turma", url: "https://curso.example.test/aviso" };
		const askedShort = test.earlierPageCheckItemsForTest(shortPage, avisoTab, "Quando é a prova de termodinâmica?");
		assert.equal(askedShort.items.length, 1);
		const pageText = compact("Aviso da turma A prova de termodinâmica foi adiada para a próxima sexta-feira.");
		assert.ok(askedShort.items[0].pieces.every((piece) => pageText.includes(compact(piece))), "every piece asked for is the page's own text");
	}

	// ---- A session with two answers on one address ----
	const lessonUrl = "https://curso.example.test/lista/termodinamica";
	const lessonTab = { id: 4, windowId: 1, active: true, title: "Lista de exercícios: Termodinâmica", url: `${lessonUrl}#q2` };
	const questionOne = "## Questão 1\nUm gás ideal ocupa 2,0 litros a uma pressão de 3,0 atmosferas. Mantendo a temperatura constante, o volume é aumentado para 6,0 litros. Segundo a lei de Boyle, o produto da pressão pelo volume permanece constante em uma transformação isotérmica. Qual é a pressão final do gás?";
	const questionTwo = "## Questão 2\nA energia interna de um gás ideal depende apenas da sua temperatura absoluta. Em uma expansão livre no vácuo o gás não realiza trabalho e não troca calor com a vizinhança. O que acontece com a temperatura do gás durante a expansão?";
	const extractTrace = (body, url = lessonUrl) => ({
		toolName: "browser_extract_content",
		state: "complete",
		resultDetails: { tab: { id: 4, title: lessonTab.title, url }, content: { url } },
		resultSummary: `Readable content from ${lessonTab.title}:\nPage heading outline with section snippets:\n${body}`,
	});
	const highlightAction = (annotationId, text, extra = {}) => ({
		key: `highlight:${annotationId}`,
		type: "annotation",
		label: "Highlighted text",
		detail: text,
		citationText: text,
		annotationId,
		title: lessonTab.title,
		url: lessonUrl,
		tabId: 4,
		...extra,
	});
	const session = {
		turns: [
			{
				createdAt: "2026-12-12T13:20:00.000Z",
				toolTraces: [extractTrace(questionOne)],
				pageActions: [
					highlightAction("mark-boyle", "Segundo a lei de Boyle, o produto da pressão pelo volume permanece constante em uma transformação isotérmica."),
					highlightAction("mark-given", "Um gás ideal ocupa 2,0 litros a uma pressão de 3,0 atmosferas."),
					highlightAction("mark-option", "a) 1,0 atmosfera"),
				],
			},
			{
				createdAt: "2026-12-12T13:24:00.000Z",
				toolTraces: [],
				pageActions: [
					highlightAction("mark-paper", "Attention lets the model weigh every token against every other token.", { title: "1706.03762", url: "https://arxiv.org/pdf/1706.03762", pdfAnchor: { pageNumber: 3 }, tabId: 9 }),
					highlightAction("mark-wiki", "A lei de Boyle-Mariotte relaciona pressão e volume de um gás.", { title: "Lei de Boyle-Mariotte", url: "https://pt.example.test/wiki/Lei_de_Boyle", tabId: 6 }),
				],
			},
		],
	};
	const prompt = "E a pressão final do gás, qual é?";
	const details = { activeTab: lessonTab, text: "" };

	// What the page is asked.
	const asked = test.earlierPageCheckItemsForTest(session, lessonTab, prompt);
	assert.deepEqual(asked.marks.map((mark) => mark.annotationId), ["mark-boyle", "mark-given", "mark-option"], "only this page's highlights: not a PDF's, not another page's");
	assert.equal(asked.sectionTexts.length, 1, "the section of the earlier read that bears on the question");
	assert.deepEqual(asked.items.map((item) => item.key), ["mark:mark-boyle", "mark:mark-given", "mark:mark-option", "section:0"]);
	assert.equal(asked.items[0].annotationId, "mark-boyle");
	assert.ok(asked.items.every((item) => item.pieces.length >= 1 && item.pieces.length <= 4));
	assert.equal(test.earlierPageCheckItemsForTest(session, { ...lessonTab, url: "https://outro.example.test/pagina", title: "Outra página" }, prompt).items.length, 0, "another page is not asked about this one's content");
	assert.equal(test.earlierPageCheckItemsForTest({ ...session, connector: { chat: "c" } }, lessonTab, prompt).marks.length, 0, "a chat app's session keeps its own highlights");

	// A page that answers from its text, as the in-page check does.
	const pageHost = (pageText, { marked = [], known = true, fail = false, slow = 0 } = {}) => {
		const calls = [];
		return {
			calls,
			async runCommand(name, args = {}) {
				calls.push({ name, args });
				if (name !== "check_still_shown") return {};
				if (fail) throw new Error("Page toolkit scripting timed out: checkStillShown");
				if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
				if (!known) return { known: false, items: [] };
				const text = compact(pageText);
				return {
					known: true,
					items: args.items.map((item) => ({
						key: item.key,
						marked: marked.includes(item.annotationId),
						found: item.pieces.filter((piece) => text.includes(compact(piece))).length,
						pieces: item.pieces.length,
					})),
				};
			},
		};
	};
	const pageOne = questionOne.replace("## ", "") + " a) 1,0 atmosfera b) 2,0 atmosferas";
	const pageTwo = questionTwo.replace("## ", "") + " a) aumenta b) permanece constante";
	const check = (host, tabDetails = details, question = prompt, inSession = session) => test.findEarlierPageContentThatIsGoneForTest(host, inSession, tabDetails, question);
	const gone = (result) => ({ marks: [...result.goneAnnotationIds].sort(), sections: result.goneSections.size });

	// The page still shows the first question: nothing changes, with the
	// highlights on the page or lost to a reload.
	{
		const stillThere = pageHost(pageOne, { marked: ["mark-boyle", "mark-given", "mark-option"] });
		assert.deepEqual(gone(await check(stillThere)), { marks: [], sections: 0 });
		assert.equal(stillThere.calls.length, 1, "one call to the page");
		assert.equal(stillThere.calls[0].args.tabId, 4);
		assert.deepEqual(gone(await check(pageHost(pageOne))), { marks: [], sections: 0 }, "a reload drops the highlights and keeps their words, so they can be put back");
	}

	// The page moved on to the second question at the same address.
	const movedOn = await check(pageHost(pageTwo));
	assert.deepEqual(gone(movedOn), { marks: ["mark-boyle", "mark-given", "mark-option"], sections: 1 });

	// A page that lost one of three highlighted passages keeps the other two.
	assert.deepEqual(gone(await check(pageHost(pageOne.replace("a) 1,0 atmosfera", "")))), { marks: ["mark-option"], sections: 0 });
	// A highlight that is still drawn is there whatever the text comparison says.
	assert.deepEqual(gone(await check(pageHost(pageTwo, { marked: ["mark-given"] }))).marks, ["mark-boyle", "mark-option"]);

	// Content read or highlighted inside a frame of the page (a lesson in a
	// course site's frame) is asked about with a "frame" mark, so the page's
	// frames answer for it, and an item the page is unsure of is never gone.
	{
		const framed = {
			turns: [{
				createdAt: "2026-12-12T13:20:00.000Z",
				toolTraces: [
					{ ...extractTrace(questionOne), resultDetails: { tab: { id: 4, title: lessonTab.title, url: lessonUrl }, content: { url: lessonUrl, source: "debugger-frame-readable-content", frameUrl: "https://conteudo.example.test/licao" } } },
					{ toolName: "browser_highlight_text", state: "complete", resultDetails: { tab: { id: 4, url: lessonUrl }, annotation: { annotationId: "mark-boyle", pageToolkitFrameFallback: { attempted: true, ok: true, frameUrl: "https://conteudo.example.test/licao" } } } },
					{ toolName: "browser_highlight_text", state: "complete", resultDetails: { tab: { id: 4, url: lessonUrl }, annotation: { annotationId: "mark-given" } } },
				],
				pageActions: session.turns[0].pageActions,
			}],
		};
		const askedFramed = test.earlierPageCheckItemsForTest(framed, lessonTab, prompt);
		const frameOf = Object.fromEntries(askedFramed.items.map((item) => [item.key, item.frame === true]));
		assert.deepEqual(frameOf, { "mark:mark-boyle": true, "mark:mark-given": false, "mark:mark-option": false, "section:0": true });
		assert.equal(asked.items.some((item) => item.key.startsWith("mark:") && item.frame), false, "a highlight made in the page's own document carries no frame mark");
		assert.equal(asked.items.filter((item) => item.key.startsWith("section:")).every((item) => item.frame === true), true, "a read does not always say it came from a frame, so the frames are asked about any section the page lacks");
		// A highlight put back under a new id is still known by the id it was made with.
		const restored = { turns: [{ ...framed.turns[0], pageActions: [{ ...highlightAction("mark-boyle", "Segundo a lei de Boyle, o produto da pressão pelo volume permanece constante em uma transformação isotérmica."), annotationId: "mark-boyle-restored", citationAnnotationIds: ["mark-boyle"] }] }] };
		assert.equal(test.earlierPageCheckItemsForTest(restored, lessonTab, prompt).items.find((item) => item.key === "mark:mark-boyle-restored")?.frame, true);

		const unsureHost = {
			async runCommand(_name, args) {
				return { known: true, items: args.items.map((item) => ({ key: item.key, marked: false, found: 0, pieces: item.pieces.length, ...(item.frame ? { unsure: true } : {}) })) };
			},
		};
		assert.deepEqual(gone(await check(unsureHost, details, prompt, framed)), { marks: ["mark-given", "mark-option"], sections: 0 }, "what the frames could not answer for stays as it was");
	}

	// A read and the page it was made from differ here and there (a heading's
	// edit link, a box of links read in another order), so a section counts
	// as gone only when the page holds none of at least two pieces of it.
	{
		const answerWith = (counts) => ({ async runCommand(_name, args) { return { known: true, items: args.items.map((item) => ({ key: item.key, marked: true, ...counts(item) })) }; } });
		const sections = (result) => result.goneSections.size;
		assert.equal(asked.items.find((item) => item.key === "section:0").pieces.length >= 2, true);
		assert.equal(sections(await check(answerWith((item) => ({ found: 0, pieces: item.pieces.length })))), 1, "none of several pieces");
		assert.equal(sections(await check(answerWith((item) => ({ found: 1, pieces: item.pieces.length })))), 0, "one piece found: the passage is still there in part");
		assert.equal(sections(await check(answerWith(() => ({ found: 0, pieces: 1 })))), 0, "one piece that is not found says too little");
	}

	// When the page cannot be asked, nothing changes.
	for (const [label, host] of [
		["the page does not know", pageHost(pageTwo, { known: false })],
		["the call fails", pageHost(pageTwo, { fail: true })],
		["an older background script without the command", { async runCommand() { return { tab: {}, ok: true }; } }],
		["the command is refused", { async runCommand() { throw new Error("Unknown command: check_still_shown"); } }],
	]) {
		assert.deepEqual(gone(await check(host)), { marks: [], sections: 0 }, label);
	}
	// Never asked: a PDF in Onhand's viewer, a Google Doc, a tab that is not a
	// page, a session with nothing remembered for this page.
	for (const [label, tabDetails, inSession] of [
		["Onhand's PDF viewer", { activeTab: { ...lessonTab, url: "chrome-extension://abc/pdf-viewer.html?url=https%3A%2F%2Fexample.test%2Fa.pdf" } }, session],
		["a PDF", { activeTab: { ...lessonTab, url: "https://example.test/paper.pdf" }, pdf: { viewer: "onhand-pdf-viewer" } }, session],
		["a Google Doc", { activeTab: { ...lessonTab, url: "https://docs.google.com/document/d/abc/edit" } }, session],
		["a browser page", { activeTab: { ...lessonTab, url: "about:newtab" } }, session],
		["no tab", {}, session],
		["a new session", details, { turns: [] }],
	]) {
		const host = pageHost(pageTwo);
		assert.deepEqual(gone(await check(host, tabDetails, prompt, inSession)), { marks: [], sections: 0 }, label);
		assert.equal(host.calls.length, 0, `${label}: the page is not asked`);
	}

	// ---- What the follow-up is given ----
	const anchors = (goneIds) => test.buildExistingAnchorContextForTest(session, 8, goneIds);
	const before = anchors(null);
	for (const id of ["mark-boyle", "mark-given", "mark-option", "mark-paper", "mark-wiki"]) assert.match(before, new RegExp(`annotationId=${id}\\b`), `${id} is listed when the page is as it was`);
	assert.equal(anchors(new Set()), before, "nothing gone, nothing changed");
	const after = anchors(movedOn.goneAnnotationIds);
	for (const id of ["mark-boyle", "mark-given", "mark-option"]) assert.doesNotMatch(after, new RegExp(`annotationId=${id}\\b`), `${id} is no longer offered`);
	assert.doesNotMatch(after, /lei de Boyle, o produto|2,0 litros|1,0 atmosfera/, "nor are their words");
	assert.match(after, /annotationId=mark-paper\b/, "a highlight in a PDF stays listed");
	assert.match(after, /annotationId=mark-wiki\b/, "a highlight on another page stays listed: its page can be reopened");
	assert.equal(test.buildExistingAnchorContextForTest({ turns: [session.turns[0]] }, 8, movedOn.goneAnnotationIds), "", "no list when every highlight is gone");

	const prior = (options) => test.buildPriorExtractedPageContextForTest(session, lessonTab, prompt, options);
	const cached = prior();
	assert.match(cached, /^Session page context already read from the active page:/);
	assert.match(cached, /Um gás ideal ocupa 2,0 litros/);
	assert.equal(prior({}), cached);
	assert.equal(prior({ goneSections: new Set() }), cached, "nothing gone, nothing changed");
	assert.equal(prior({ goneSections: movedOn.goneSections }), "", "a section the page no longer shows is not offered as read from the active page");
	// The read this request already carries is not repeated from the cache.
	assert.equal(prior({ freshRead: `Readable content:\n${questionOne}` }), "", "the same section twice in one request");
	assert.equal(prior({ freshRead: `Readable content:\n${questionTwo}` }), cached, "a fresh read of other content does not hide the cached section by itself");
	// A second read at the same address is kept when the page shows it.
	const twoReads = { turns: [session.turns[0], { createdAt: "2026-12-12T13:30:00.000Z", toolTraces: [extractTrace(questionTwo)], pageActions: [] }] };
	const askedTwo = test.earlierPageCheckItemsForTest(twoReads, lessonTab, "gás ideal");
	assert.equal(askedTwo.sectionTexts.length, 2);
	const nowTwo = await check(pageHost(pageTwo), details, "gás ideal", twoReads);
	assert.equal(nowTwo.goneSections.size, 1);
	const keptTwo = test.buildPriorExtractedPageContextForTest(twoReads, lessonTab, "gás ideal", { goneSections: nowTwo.goneSections });
	assert.match(keptTwo, /A energia interna de um gás ideal/, "the question the page shows is still offered");
	assert.doesNotMatch(keptTwo, /2,0 litros/, "the question it replaced is not");
	// A page read under another address in the session is left as it was.
	const otherPage = { turns: [{ createdAt: "2026-12-12T13:00:00.000Z", toolTraces: [extractTrace(questionOne, "https://curso.example.test/lista/gases")], pageActions: [] }] };
	const refersBack = "On the previous page, what was the final pressure of the gás ideal?";
	const otherAsked = test.earlierPageCheckItemsForTest(otherPage, lessonTab, refersBack);
	assert.equal(otherAsked.items.length, 0, "only text read at this page's address is checked against this page");

	// ---- The notice ----
	assert.equal(test.buildPageChangedNoticeForTest({ goneAnnotationIds: new Set(), goneSections: new Set(), earlierContent: [], changedSinceLastUse: false }), "");
	const notice = test.buildPageChangedNoticeForTest(movedOn);
	assert.match(notice, /^The page in front has changed since earlier in this session: it has the same address, but it no longer shows what was read or highlighted on it before\./);
	assert.match(notice, /3 earlier highlights are no longer on it and are not listed\./);
	assert.match(notice, /Decide from the question and the conversation which content the question is about\./, "a follow-up may be about the exercise that was showing before: the model decides");
	assert.match(notice, /answer it from the conversation and from the earlier text when it is given below, and tell the reader in a few words that the page no longer shows that passage\./);
	// Told only that the earlier passage could not be highlighted, the model
	// followed the rules that ask every answer for a source highlight and put
	// one on the exercise now showing.
	assert.match(notice, /Place no highlight and no note for that answer, and do not scroll to earlier highlights: the earlier passage is gone, and what the page shows now is not what the answer rests on, so the rules below that ask for a source highlight do not apply to it\./);
	{
		// The turn's policy line names the only answers that may go without a
		// highlight. On such a turn it names this one too: the notice alone did
		// not outweigh it, and the model tried to highlight the earlier passage.
		assert.match(test.pageChangedPolicyForTest, /^One more case without highlights: an answer about content this page no longer shows \(see the notice above that the page in front has changed\)\. Give that answer in chat only, with no browser_highlight_text, browser_show_note or browser_scroll_to_annotation call, and say the page has moved on\.$/);
		const { readFile } = await import("node:fs/promises");
		const runtimeSource = await readFile(new URL("../../packages/browser-extension/src/browser-runtime.ts", import.meta.url), "utf8");
		assert.match(runtimeSource, /activeRequest\.pageChangedNoticeGiven = Boolean\(pageChangedNotice\);\n\s*if \(pageChangedNotice\) reasoningProfile\.promptPolicy = `\$\{reasoningProfile\.promptPolicy\} \$\{PAGE_CHANGED_POLICY\}`;/, "and only on a turn that got the notice");
	}
	{
		// The rule that sends an answer back for a missing highlight stands down
		// for such an answer: sent back, it could only mark the passage now showing.
		const asksForEvidence = { displayPrompt: "Why is it not option b? Show me where the page says so.", toolTraces: [] };
		assert.equal(test.shouldRequirePageSourceMarkerRetryForTest(asksForEvidence, "Because the pressure falls to 1.0 atm."), true, "an answer with no highlight is sent back as before");
		assert.equal(test.shouldRequirePageSourceMarkerRetryForTest({ ...asksForEvidence, pageChangedNoticeGiven: true }, "Because the pressure falls to 1.0 atm. The page no longer shows that question."), false, "but not in the first question after the page moved on");
		const structured = {
			displayPrompt: "Compare the two methods on this page and highlight the evidence for each.",
			pageChangedNoticeGiven: true,
			toolTraces: [{ toolName: "browser_highlight_text", state: "complete", args: { text: "Method one heats the bar." }, resultSummary: "Highlighted \"Method one heats the bar.\" on Lesson [tabId 4]. annotationId: onhand-1-a." }],
		};
		assert.equal(
			test.shouldRequirePageSourceMarkerRetryForTest(structured, "Method one heats the bar; method two cools it."),
			test.shouldRequirePageSourceMarkerRetryForTest({ ...structured, pageChangedNoticeGiven: false }, "Method one heats the bar; method two cools it."),
			"an answer that did mark the page as it is now is held to the usual count",
		);
	}
	assert.match(notice, /If it is about what the page shows now, mark and quote only what the page shows now\.$/);
	assert.match(test.buildPageChangedNoticeForTest({ goneAnnotationIds: new Set(["a"]), goneSections: new Set(), earlierContent: [], changedSinceLastUse: true }), /1 earlier highlight is no longer on it and is not listed\./);
	assert.doesNotMatch(test.buildPageChangedNoticeForTest({ goneAnnotationIds: new Set(), goneSections: new Set(["s"]), earlierContent: [], changedSinceLastUse: true }), /earlier highlights? (?:is|are) no longer on it/);
	assert.equal(movedOn.changedSinceLastUse, true);

	// Said in the first question after the change, not in every one after it.
	// Once an answer has read or marked the page as it is now, a highlight
	// from before that is gone is only left out of the list: told again each
	// time, a plain "and this one?" was pulled back to the exercise before.
	{
		const usedSince = {
			turns: [
				session.turns[0],
				{ createdAt: "2026-12-12T13:26:00.000Z", toolTraces: [], pageActions: [highlightAction("mark-now", "A dilatação linear é proporcional ao comprimento inicial e à variação de temperatura.")] },
			],
		};
		const after = await check(pageHost(pageTwo, { marked: ["mark-now"] }), details, prompt, usedSince);
		assert.deepEqual([...after.goneAnnotationIds].sort(), ["mark-boyle", "mark-given", "mark-option"], "the highlights from before are still known to be gone");
		assert.equal(after.changedSinceLastUse, false);
		assert.equal(test.buildPageChangedNoticeForTest(after), "");
		assert.equal(test.buildEarlierPageContentForTest(after), "");
		const listed = test.buildExistingAnchorContextForTest(usedSince, 8, after.goneAnnotationIds);
		assert.match(listed, /annotationId=mark-now/);
		assert.doesNotMatch(listed, /mark-boyle|mark-given|mark-option/);
		// The page moves on once more: that is a change since the last use.
		assert.equal((await check(pageHost("Questão 3 Uma máquina térmica recebe 800 joules de calor da fonte quente."), details, prompt, usedSince)).changedSinceLastUse, true);
	}
	assert.doesNotMatch(notice, /gás|Boyle|litros/, "the notice carries none of the page's words");

	// ---- What the page showed before stays with the question, said to be gone ----
	// The latest read at this address is kept for a follow-up about it, whatever
	// words the question uses, under a line that says the page has moved on.
	assert.deepEqual(movedOn.earlierContent.length, 1);
	const earlier = test.buildEarlierPageContentForTest(movedOn);
	assert.match(earlier, /^Read earlier in this session at this page's address, and no longer shown on the page \(for a question about it; it cannot be highlighted\):\n/);
	assert.match(earlier, /Segundo a lei de Boyle/);
	assert.doesNotMatch(earlier, /already read from the active page|Use this cached extract/);
	assert.equal(test.buildEarlierPageContentForTest({ goneAnnotationIds: new Set(), goneSections: new Set(), earlierContent: [], changedSinceLastUse: false }), "");
	assert.equal(test.buildEarlierPageContentForTest({ ...movedOn, changedSinceLastUse: false }), "");
	{
		// A follow-up that shares no word with the earlier read still gets it.
		const whyNot = "Por que não é a alternativa b?";
		const asksLatest = test.earlierPageCheckItemsForTest(session, lessonTab, whyNot);
		assert.equal(asksLatest.items.filter((item) => item.key.startsWith("section:")).length >= 1, true);
		assert.equal((await check(pageHost(pageTwo), details, whyNot)).earlierContent.length, 1);
		// The page still shows what was read: nothing is offered as earlier content.
		assert.deepEqual((await check(pageHost(pageOne, { marked: ["mark-boyle", "mark-given", "mark-option"] }), details, whyNot)).earlierContent, []);
		// A later read of the page as it is now is the latest one: it is not gone.
		const readAgain = { turns: [session.turns[0], { createdAt: "2026-12-12T13:30:00.000Z", toolTraces: [extractTrace(questionTwo)], pageActions: [] }] };
		assert.deepEqual((await check(pageHost(pageTwo), details, whyNot, readAgain)).earlierContent, []);

		// A read as it is saved: an outline of short snippets, then the body.
		// When the page has moved on from the read, the body is kept: it has
		// the exercise's options, which the outline's snippet leaves out.
		const title = "Lista de exercícios: Termodinâmica";
		const savedRead = [
			`Readable content from ${title} - ${lessonUrl} [tabId 4]:`,
			"Page heading outline with section snippets:",
			`# ${title}`,
			"## Questão 1 Um gás ideal ocupa 2,0 litros a uma pressão de 3,0 atmosferas. Segundo a lei de Boyle, o produto da pressão pelo volume permanece constante…",
			"",
			"Readable body excerpt:",
			`# ${title}`,
			"",
			"## Questão 1",
			"",
			"Um gás ideal ocupa 2,0 litros a uma pressão de 3,0 atmosferas. Mantendo a temperatura constante, o volume é aumentado para 6,0 litros.",
			"",
			"Segundo a lei de Boyle, o produto da pressão pelo volume permanece constante em uma transformação isotérmica.",
			"",
			"- a) 1,0 atmosfera",
			"- b) 2,0 atmosferas",
			"- c) 9,0 atmosferas",
			"",
			"(Note: readable body excerpt was truncated; use the heading outline to notice later sections.)",
		].join("\n");
		const withBody = { turns: [{ ...session.turns[0], toolTraces: [{ ...extractTrace(""), resultSummary: savedRead }] }] };
		const movedOnFromRead = await check(pageHost(`${title} ${pageTwo}`), details, whyNot, withBody);
		assert.equal(movedOnFromRead.earlierContent.length, 1);
		assert.match(movedOnFromRead.earlierContent[0], /Um gás ideal ocupa 2,0 litros[\s\S]*b\) 2,0 atmosferas/);
		assert.doesNotMatch(movedOnFromRead.earlierContent[0], /Readable body excerpt|Note: readable|Page heading outline|Readable content from/, "without the lines Onhand wrote around the page's text");
		assert.match(test.buildEarlierPageContentForTest(movedOnFromRead), /no longer shown on the page \(for a question about it; it cannot be highlighted\):\n# Lista de exercícios/);
		assert.deepEqual((await check(pageHost(`${title} ${pageOne}`, { marked: ["mark-boyle", "mark-given", "mark-option"] }), details, whyNot, withBody)).earlierContent, [], "the exercise is still showing");
	}

	// ---- A quote that misses because the page moved on ----
	{
		const held = test.sessionHeldPassageForTest;
		const quote = test.stillShownPiecesForTest("Segundo a lei de Boyle, o produto da pressão pelo volume permanece constante", 3);
		assert.equal(held(session, quote), true, "read earlier in the session");
		assert.equal(held(session, quote, lessonTab), true, "and on this page");
		assert.equal(held(session, quote, { ...lessonTab, url: "https://outro.example.test/pagina", title: "Outra página" }), false, "not on another page");
		assert.equal(held(session, test.stillShownPiecesForTest("A frase que o modelo inventou não estava em página nenhuma", 3)), false, "a made-up quote was never read");
		assert.equal(held(session, test.stillShownPiecesForTest("a) 1,0 atmosfera", 3), lessonTab), true, "a highlighted passage counts as read");
		assert.equal(held(session, []), false);
		assert.equal(held({ ...session, connector: { chat: "c" } }, quote), false);

		const tab = { id: 4, windowId: 1, active: true, title: lessonTab.title, url: lessonUrl };
		const makeTools = (goneHighlightMiss) => {
			const host = {
				async runCommand(name, args = {}) {
					if (name === "highlight_text") throw new Error(`No visible text matched: ${args.text}`);
					return { tab };
				},
				async snapshotState() {
					return { windows: [{ id: 1, focused: true, tabs: [tab] }] };
				},
				log() {},
			};
			return test.createToolsForTest(host, {}, (params) => params, undefined, () => {}, () => null, async () => null, () => {}, async () => null, () => "", undefined, () => "", goneHighlightMiss);
		};
		const text = "Segundo a lei de Boyle, o produto da pressão pelo volume permanece constante.";
		const hookCalls = [];
		const highlight = makeTools(async (params, lastError) => {
			hookCalls.push({ params, lastError: String(lastError?.message || lastError) });
			return "No visible text matched: the quote\nThat passage was on this page earlier in this session, but the page no longer shows it: its content has changed under the same address.\nDo not try other wordings of it.";
		}).find((tool) => tool.name === "browser_highlight_text");
		await assert.rejects(highlight.execute("h1", { text }), /but the page no longer shows it/, "the model is told why the quote missed");
		assert.equal(hookCalls.length, 1, "asked once, after every wording has missed");
		assert.equal(hookCalls[0].params.text, text);
		assert.match(hookCalls[0].lastError, /No visible text matched/);

		const plain = makeTools(async () => "").find((tool) => tool.name === "browser_highlight_text");
		await assert.rejects(plain.execute("h2", { text }), (error) => /^No visible text matched/.test(error.message) && !/no longer shows/.test(error.message), "any other miss keeps the page's own message");
		const broken = makeTools(async () => {
			throw new Error("check broke");
		}).find((tool) => tool.name === "browser_highlight_text");
		await assert.rejects(broken.execute("h3", { text }), /^Error: No visible text matched|No visible text matched/, "a failed check keeps the page's own message too");
		const untouched = makeTools(undefined).find((tool) => tool.name === "browser_highlight_text");
		await assert.rejects(untouched.execute("h4", { text }), /No visible text matched/);

		// Telemetry: its own name, with no page text.
		const reasons = (error, args = {}) => test.summarizeToolReliabilityForTest([], [], [{ toolName: "browser_highlight_text", state: "error", error, args, duration_ms: 20 }]).tool_failure_reasons;
		const goneError = "No visible text matched: a private sentence\nThat passage was on this page earlier in this session, but the page no longer shows it: its content has changed under the same address.\nDo not try other wordings of it. Quote only text the page shows now (read the page again if you have not this turn), or answer without that highlight.";
		assert.equal(reasons(goneError), "highlight_text:gone*1");
		assert.equal(reasons(goneError, { text: "理想气体的内能只取决于温度" }), "highlight_text:gone_nl*1");
		assert.equal(reasons("No visible text matched: a private sentence"), "highlight_text:no_match*1", "a quote that was never on the page is still a plain miss");
		assert.equal(reasons("No visible text matched: x. The closest text only shares part of it."), "highlight_text:weak*1");
		assert.match("gone_nl", /^[a-z_]{1,16}$/, "the Worker accepts the name");
		const scrollGone = "Annotation not found: onhand-1-abc. That highlight was on content this page no longer shows: the page has changed under the same address since it was made. Do not highlight its text again and do not call browser_scroll_to_annotation for it again. If the answer needs a source, mark a passage of the page as it is now.";
		assert.equal(test.summarizeToolReliabilityForTest([], [], [{ toolName: "browser_scroll_to_annotation", state: "error", error: scrollGone, duration_ms: 20 }]).tool_failure_reasons, "scroll_to_annotation:stale_mark*1", "a scroll to a highlight of the earlier content is still a lost mark");
	}

	// ---- A whole follow-up turn that scrolls to a highlight of the earlier content ----
	// The first turn highlights a passage; the page then swaps its content in
	// place, and the follow-up scrolls to the highlight the session remembers.
	// The page has neither the highlight nor its words, so nothing is put back,
	// no other page is opened, and the model is told why.
	if (createReplayHost && waitForRuntimeCompletion) {
		const runFollowUp = async ({ pageAnswers }) => {
			installChromeStorageStub();
			const tab = { id: 7, windowId: 3, active: true, title: "Replay smoke page", url: "https://example.test/replay-smoke" };
			const page = { changed: false };
			const host = createReplayHost({ tabs: [tab], strictTabIds: true, rejectHighlightText: () => page.changed, highlightAnnotationId: () => "smoke-highlight" });
			const runCommand = host.runCommand.bind(host);
			host.runCommand = async (name, args = {}) => {
				if (page.changed && name === "scroll_to_annotation") {
					host.calls.push({ name, args });
					throw new Error(`No annotation found with id: ${args.annotationId}`);
				}
				if (name === "check_still_shown") {
					host.calls.push({ name, args });
					return pageAnswers(page, args);
				}
				if (page.changed && name === "run_js") {
					host.calls.push({ name, args });
					return { tab, result: { present: false } };
				}
				return runCommand(name, args);
			};
			const runtime = createOnhandBrowserRuntime(host);
			await runtime.updateSettings({ aiProvider: "onhand-smoke", aiModel: "onhand-smoke-learning-1", aiApiKey: "test", authMode: "api-key", learningMode: true });
			await runtime.submitPrompt({ prompt: "Teach this page concept in Learning Mode.", displayPrompt: "learning smoke", attachments: [], learningMode: true });
			const taught = await waitForRuntimeCompletion(runtime);
			assert.equal(taught?.activeRequestId, null, "the first turn did not finish");
			page.changed = true;
			const callsBefore = host.calls.length;
			await runtime.submitPrompt({
				prompt: "I think the Alpha smoke content plays the role of confirming extraction works.",
				displayPrompt: "I think the Alpha smoke content plays the role of confirming extraction works.",
				sessionId: taught.currentSession.sessionId,
				attachments: [],
				learningMode: true,
			});
			const answered = await waitForRuntimeCompletion(runtime);
			assert.equal(answered?.activeRequestId, null, "the follow-up turn did not finish");
			return { answered, calls: host.calls.slice(callsBefore) };
		};
		const answerFrom = (found) => (_page, args) => ({ known: true, items: args.items.map((item) => ({ key: item.key, marked: false, found: found ? item.pieces.length : 0, pieces: item.pieces.length })) });

		const { answered, calls } = await runFollowUp({ pageAnswers: answerFrom(false) });
		const scrollTrace = (answered.turns.at(-1).toolTraces || []).find((trace) => trace.toolName === "browser_scroll_to_annotation");
		assert.equal(scrollTrace.state, "error");
		assert.match(scrollTrace.error, /^Annotation not found: smoke-highlight\. That highlight was on content this page no longer shows: the page has changed under the same address since it was made\. Do not highlight its text again/);
		assert.equal(test.summarizeToolReliabilityForTest([], [], [{ toolName: "browser_scroll_to_annotation", state: "error", error: scrollTrace.error, duration_ms: 20 }]).tool_failure_reasons, "scroll_to_annotation:stale_mark*1");
		assert.equal(calls.some((call) => call.name === "navigate"), false, "the page is open: nothing is reopened");
		assert.ok(calls.some((call) => call.name === "check_still_shown" && call.args.tabId === 7), "the page was asked");
		assert.ok(String(answered.turns.at(-1).reply || "").length > 0, "the turn still answers");

		// The page still has the words (the restore failed for another reason),
		// or cannot say: the page's own miss stands, as before.
		for (const [label, pageAnswers] of [["the words are there", answerFrom(true)], ["the page cannot say", () => ({ known: false, items: [] })], ["the check fails", () => { throw new Error("Page toolkit scripting timed out: checkStillShown"); }]]) {
			const other = await runFollowUp({ pageAnswers });
			const trace = (other.answered.turns.at(-1).toolTraces || []).find((entry) => entry.toolName === "browser_scroll_to_annotation");
			assert.equal(trace.state, "error", label);
			assert.match(trace.error, /^No annotation found with id: smoke-highlight/, label);
		}
	}

	console.log("A page that changed under its address: earlier text and highlights are not offered passed");
}
