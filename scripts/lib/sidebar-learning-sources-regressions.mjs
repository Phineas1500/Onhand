import assert from "node:assert/strict";

// The learning panel looks up a source for every concept among all the marks of
// the session. It does that when something it is drawn from has changed, not on
// every state poll, and never from what an earlier state said.
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const PAPER = { url: "https://example.test/paper.pdf", title: "Paper" };
const LESSON = { url: "https://example.test/lesson", title: "Lesson" };
const PASSAGES = ["osmosis moves water", "enzymes lower activation energy", "ribosomes assemble proteins", "membranes hold a potential", "glucose feeds respiration"];

function highlight(id, text, page = PAPER) {
	const pdf = page === PAPER ? { pdfAnchor: { pageNumber: 3, textQuote: { exact: text }, document: { pdfUrl: page.url } } } : {};
	return { key: `highlight:${id}`, type: "annotation", annotationId: id, label: "Highlighted text", detail: text, citationText: text, ...page, ...pdf };
}

function note(id, text, page = PAPER) {
	return { key: `note:${id}`, type: "note", annotationId: id, label: "Added note", detail: text, citationText: text, ...page };
}

function turn(id, pageActions, userPrompt = "What does this mean?", reply = "It is explained on the page.") {
	return { id, userPrompt, reply, activities: [], pageActions, pending: false, error: false, createdAt: "2026-05-12T10:00:00.000Z" };
}

function concept(id, label, page = PAPER, annotationId = `gone-${id}`) {
	return { conceptId: `concept_${id}`, label, lastSeenAt: "2026-05-12T10:00:00.000Z", sources: [{ url: page.url, tabTitle: page.title, annotationId, matchedText: label }] };
}

function check(id, conceptId, annotationId) {
	return { checkId: id, kind: "retrieval", conceptId: `concept_${conceptId}`, promptText: "What happens next?", annotationId };
}

async function openPanel({ renderSidebar, createLearningState }, parts) {
	const state = { ...createLearningState(), pageActions: [], ...parts };
	state.learnerState = { mode: "learning", conceptsIntroduced: [], openChecks: [], ...parts.learnerState };
	const dom = await renderSidebar(state, []);
	// As the browser does it: no two answers share an object, and the finished
	// turns are left out when the panel already has them.
	const send = dom.window.chrome.runtime.sendMessage;
	let revision = 1;
	dom.window.chrome.runtime.sendMessage = async (message) => {
		if (message?.type !== "sidebar:fetch-state") return send(message);
		const historyUnchanged = message.knownHistoryRevision === String(revision);
		const { turns, messages, ...live } = structuredClone(state);
		return { ok: true, state: historyUnchanged ? live : { ...live, turns, messages }, historyRevision: String(revision), historyUnchanged };
	};
	const panel = dom.window.document.querySelector("#onhand-extension-sidebar-host").shadowRoot.getElementById("learnerPanel");
	const poll = async ({ newHistory = false } = {}) => {
		if (newHistory) revision += 1;
		await dom.window.__onhandSidebarTestHooks.requestState();
		await tick();
	};
	return {
		state, dom, panel, poll,
		source: (id) => panel.querySelector(`[data-learner-annotation-id="${id}"]`)?.dataset.actionKey || "",
		// Texts are split into words to compare them; the panel's other parts split some too.
		async splits(action) {
			const prototype = dom.window.String.prototype;
			const split = prototype.split;
			let calls = 0;
			prototype.split = function (...args) {
				calls += 1;
				return split.apply(this, args);
			};
			try { await action(); } finally { prototype.split = split; }
			return calls;
		},
	};
}

function longSession(turnCount) {
	const turns = Array.from({ length: turnCount }, (_, index) => {
		const text = `${PASSAGES[index % PASSAGES.length]} in case ${index}`;
		return turn(`turn-${index}`, [highlight(`a${index}`, text), note(`a${index}`, `Look at ${text}.`), highlight(`b${index}`, `A second passage, number ${index}`)]);
	});
	return {
		turns,
		learnerState: {
			conceptsIntroduced: turns.map((_, index) => concept(index, PASSAGES[index % PASSAGES.length])),
			openChecks: turns.slice(0, turnCount / 2).map((_, index) => check(`check-${index}`, index, `a${index}`)),
		},
	};
}

async function assertSourcesAreLookedUpOnce(helpers) {
	const added = [];
	for (const turnCount of [20, 40]) {
		const panel = await openPanel(helpers, longSession(turnCount));
		await panel.poll();
		const drawn = panel.panel.innerHTML;
		assert.equal(panel.panel.querySelectorAll(".onhand-learner-item").length, turnCount * 1.5);
		const idle = await panel.splits(() => panel.poll());
		const copied = await panel.splits(() => panel.poll({ newHistory: true }));
		panel.state.preferences.learningMode = false;
		await panel.poll();
		const without = await panel.splits(() => panel.poll());
		assert.ok(idle <= without + 2, `a poll with nothing new looks for no source: ${idle} splits, ${without} without the learning panel`);
		assert.ok(copied <= without + 2, `nor does one that brings the same turns again: ${copied} splits`);
		panel.state.preferences.learningMode = true;
		await panel.poll();
		assert.equal(panel.panel.innerHTML, drawn, "learning mode off and on again shows the same panel");

		panel.state.learnerState.conceptsIntroduced.push(concept("new", "ribosomes assemble proteins"));
		added.push(await panel.splits(() => panel.poll()) - without);
		assert.match(panel.panel.textContent, new RegExp(`${turnCount + 1} concepts`));
		panel.dom.window.close();
	}
	// Before each mark was read once, 20 questions took 476,000 splits and 40 took 3,747,000.
	assert.ok(added[0] < 5000, `one more concept takes one look at each mark: ${added[0]} splits`);
	assert.ok(added[1] < added[0] * 3, `twice the questions take about twice the work: ${added.join(" and ")} splits`);
}

async function assertEveryChangeReachesThePanel(helpers) {
	const panel = await openPanel(helpers, {
		turns: [
			turn("one", [highlight("water", "osmosis moves water"), note("water", "Water follows the salt.")]),
			turn("two", [highlight("web-water", "osmosis moves water", LESSON), highlight("energy", "enzymes lower activation energy")]),
		],
		learnerState: { conceptsIntroduced: [concept("osmosis", "osmosis moves water"), concept("osmosis-web", "osmosis moves water", LESSON)], openChecks: [check("c1", "osmosis", "gone-check")] },
	});
	const { state, poll, source } = panel;
	await poll({ newHistory: true });
	assert.equal(source("gone-osmosis"), "highlight:water", "a mark in a PDF");
	assert.equal(source("gone-osmosis-web"), "highlight:web-water", "the same words on another page");
	assert.equal(source("gone-check"), "note:water", "an open check goes to the note");

	// Only the wording of a finished turn's mark differs.
	state.turns[1].pageActions[1] = highlight("energy", "osmosis moves water, and osmosis moves water uphill");
	state.turns[0].pageActions = [highlight("water", "salt")];
	await poll({ newHistory: true });
	assert.equal(source("gone-osmosis"), "highlight:energy", "a mark that was edited");

	state.turns[1].pageActions.pop();
	await poll({ newHistory: true });
	assert.equal(source("gone-osmosis"), "highlight:water", "a mark that was removed leaves the only one on the page");

	// Two marks fit equally well until one of the answers names the concept.
	state.turns = [turn("three", [highlight("left", "osmosis, first")]), turn("four", [highlight("right", "osmosis, again")])];
	state.learnerState.conceptsIntroduced[0].label = "osmosis pressure";
	await poll({ newHistory: true });
	assert.equal(source("gone-osmosis"), "", "a tie has no source of its own");
	state.turns[1].reply = "This is the pressure that osmosis builds.";
	await poll({ newHistory: true });
	assert.equal(source("gone-osmosis"), "highlight:right", "only an answer's text changed");

	// The rest arrives without new turns.
	state.pageActions = [highlight("gone-osmosis", "osmosis pressure, seen now")];
	await poll();
	assert.equal(source("gone-osmosis"), "highlight:gone-osmosis", "a mark of the question being answered");
	state.pageActions = [];
	await poll();
	assert.equal(source("gone-osmosis"), "highlight:right");
	state.learnerState.conceptsIntroduced[0].label = "osmosis, first";
	await poll();
	assert.equal(source("gone-osmosis"), "highlight:left", "a renamed concept");
	state.learnerState.openChecks = [];
	await poll();
	assert.doesNotMatch(panel.panel.textContent, /To answer/);

	// Folding the panel and following a source draw it too.
	const click = (element) => element.dispatchEvent(new panel.dom.window.MouseEvent("click", { bubbles: true }));
	click(panel.panel.querySelector("[data-learner-toggle]"));
	assert.equal(panel.panel.querySelector(".onhand-learner-body").hidden, true);
	await poll();
	assert.equal(panel.panel.querySelector(".onhand-learner-body").hidden, true, "a poll leaves it folded");
	click(panel.panel.querySelector("[data-learner-toggle]"));
	assert.equal(panel.panel.querySelector(".onhand-learner-body").hidden, false);
	click(panel.panel.querySelector('[data-learner-annotation-id="gone-osmosis"]'));
	assert.match(panel.panel.textContent, /Opening source/);
	await tick(20);
	assert.match(panel.panel.textContent, /Jumped to source/);
	await poll({ newHistory: true });
	assert.match(panel.panel.textContent, /Jumped to source/, "a poll leaves the message");

	// Another conversation, and an empty one after it.
	state.currentSession = { sessionId: "session-other", sessionName: "Other" };
	state.turns = [turn("five", [highlight("cells", "ribosomes assemble proteins")])];
	state.learnerState = { mode: "learning", conceptsIntroduced: [concept("ribosomes", "ribosomes")], openChecks: [] };
	await poll({ newHistory: true });
	assert.equal(source("gone-ribosomes"), "highlight:cells");
	assert.equal(source("gone-osmosis"), "");
	state.learnerState = { mode: "learning", conceptsIntroduced: [], openChecks: [] };
	await poll();
	assert.equal(panel.panel.hidden, true);
	assert.equal(panel.panel.childElementCount, 0);
	panel.dom.window.close();
}

export async function runSidebarLearningSourcesRegressions(helpers) {
	await assertSourcesAreLookedUpOnce(helpers);
	await assertEveryChangeReachesThePanel(helpers);
}
