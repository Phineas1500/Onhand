import assert from "node:assert/strict";

// The background says when something changed, and an open panel asks for its
// state then instead of at its next poll (900 ms). Reading and drawing a long
// conversation is work, so the panel rests after each time: these tests count
// how often it asks, on the test clock.
const POLL_MS = 900;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// An answer under way. `reading` is how long the background takes to give the
// state, which stands in for all the time a refresh costs.
async function openPanel({ renderSidebar, createState }) {
	const state = createState();
	state.activeRequestId = state.currentTurnId = "streaming";
	state.messages = [
		{ id: "user:streaming", text: "Continue", createdAt: "2026-12-25T12:00:00.000Z" },
		{ id: "assistant:streaming", text: "w0", pending: true, createdAt: "2026-12-25T12:00:00.000Z" },
	];
	const dom = await renderSidebar(state, []);
	const { window } = dom;
	const panel = { dom, window, state, reading: 0, asked: [], under: 0, mostUnder: 0 };
	const send = window.chrome.runtime.sendMessage;
	window.chrome.runtime.sendMessage = async (message) => {
		if (message?.type !== "sidebar:fetch-state") return send(message);
		panel.asked.push(performance.now());
		panel.mostUnder = Math.max(panel.mostUnder, ++panel.under);
		const answer = { ok: true, state: structuredClone(state) };
		await sleep(panel.reading);
		panel.under -= 1;
		return answer;
	};
	const host = window.document.querySelector("#onhand-extension-sidebar-host");
	// jsdom takes the focused element for the one being pressed.
	panel.pressed = false;
	const matches = host.matches.bind(host);
	host.matches = (selector) => (selector === ":active" ? panel.pressed : matches(selector));
	panel.shadow = host.shadowRoot;
	panel.answer = () => panel.shadow.querySelector("[data-onhand-turn-id='streaming'] .onhand-response");
	panel.shown = () => panel.answer()?.textContent.match(/w\d+/)?.[0];
	panel.tell = (now = false) => { void dom.dispatchRuntimeMessage({ type: "sidebar:state-changed", now }); };
	panel.write = (text, now) => { state.messages[1].text = text; panel.tell(now); };
	// Settles whatever a test before left waiting: the next poll reads it.
	panel.afterPoll = async () => {
		const count = panel.asked.length;
		while (panel.asked.length === count) await sleep(5);
		await sleep(panel.reading + 5);
	};
	// Words arrive every 20 ms for `ms`; returns how often the panel asked.
	panel.stream = async (ms, textAt = (n) => `w${n}`) => {
		panel.asked.length = 0;
		for (let at = 0, n = 1; at < ms; at += 20, n += 1) {
			panel.write(textAt(n));
			await sleep(20);
		}
		return panel.asked.length;
	};
	return panel;
}

async function assertTextFlows(helpers) {
	const panel = await openPanel(helpers);
	await panel.afterPoll();
	const asked = await panel.stream(3000);
	assert.ok(asked >= 25 && asked <= 38, `3 s of text is shown in steps of about 80 ms, not in 3 of a poll each (${asked})`);
	assert.equal(panel.mostUnder, 1, "the panel never asks while an answer is on its way: the later request would throw the earlier answer away");
	await sleep(100);
	assert.equal(panel.shown(), "w150", "the last word is there without waiting for a poll");

	// Nothing new: the polls alone, as before.
	panel.asked.length = 0;
	await sleep(POLL_MS * 10);
	assert.ok(panel.asked.length >= 9 && panel.asked.length <= 11, `an idle panel only polls (${panel.asked.length} in 9 s)`);

	// A message that got lost is made good by the next poll.
	panel.state.messages[1].text = "w999";
	await sleep(POLL_MS + 50);
	assert.equal(panel.shown(), "w999");
	panel.window.close();
}

async function assertLongConversationsRest(helpers) {
	const panel = await openPanel(helpers);
	// 60 ms for each refresh: it may take a tenth of the time.
	panel.reading = 60;
	await panel.afterPoll();
	const some = await panel.stream(6000);
	assert.ok(some >= 8 && some <= 11, `a refresh of 60 ms comes every 600 ms (${some} in 6 s)`);
	// 200 ms: the rest would outlast a poll, so the polls are all there is.
	panel.reading = 200;
	await panel.afterPoll();
	const slow = await panel.stream(9000);
	assert.ok(slow >= 9 && slow <= 11, `where a refresh is slow, the panel asks no more often than it polls (${slow} in 9 s)`);
	assert.equal(panel.mostUnder, 1);

	// A question taken, an answer complete: not held up by the rest.
	await panel.afterPoll();
	panel.reading = 5;
	panel.write("w5000", true);
	await sleep(20);
	assert.equal(panel.shown(), "w5000", "what a reader waits for is shown at once");
	panel.window.close();
}

async function assertChangesDuringARefreshAreNotLost(helpers) {
	const panel = await openPanel(helpers);
	await panel.afterPoll();
	panel.reading = 30;
	panel.write("w1", true);
	await sleep(10);
	panel.write("w2", true); // the answer on its way does not have this
	await sleep(75);
	assert.equal(panel.shown(), "w2");
	assert.equal(panel.mostUnder, 1);
	panel.window.close();
}

// A reader who clicked in the answer, or selected words in it, keeps the focus
// and the words, and the text goes on in small steps all the same.
async function assertTextFlowsUnderTheReadersHands(helpers) {
	const panel = await openPanel(helpers);
	const { window, shadow } = panel;
	const story = (n) => `The pool is warm.\n\nThe water${" rises".repeat(n)}`;
	panel.write(story(1));
	await panel.afterPoll();
	const summary = shadow.querySelector("[data-onhand-turn-id='streaming'] summary");
	summary.focus();
	const [warm, water] = [...panel.answer().querySelectorAll("p")].map((paragraph) => paragraph.firstChild);
	const pick = (from, start, to, end) => {
		const range = window.document.createRange();
		range.setStart(from, start);
		range.setEnd(to, end);
		return range;
	};
	const picked = [pick(warm, 4, warm, 8), pick(water, 4, water, water.length), pick(warm, 12, water, 9)];
	const words = picked.map(String);
	// jsdom has no selection inside a shadow root.
	shadow.getSelection = () => ({ isCollapsed: false, anchorNode: water, focusNode: water });
	const asked = await panel.stream(3000, story);
	assert.ok(asked >= 25 && asked <= 38, `3 s of text is shown in steps of about 80 ms (${asked})`);
	assert.equal(shadow.activeElement, summary, "the focus stays");
	assert.deepEqual(picked.map(String), words, "selected words stay selected: in a finished paragraph, up to the end of the growing one, and across both");

	// Only while a button is held down does new text wait for the next poll.
	await panel.afterPoll();
	panel.pressed = true;
	const node = panel.answer();
	assert.equal(await panel.stream(700), 0, "a button held down: no refresh but the poll's");
	assert.equal(panel.answer(), node);
	panel.pressed = false;
	await panel.afterPoll();
	assert.ok(await panel.stream(700) >= 5, "text flows again afterwards");
	window.close();
}

// What an answer can hold, cut off at every point while it is written.
const ANSWER = [
	"## What the page says", "First **bold words**, *light words*, `code()` and [a link](https://example.org/a?b=1&c=2). [[cite:one]]",
	"- a point with \\(a_1^2\\)\n- **another** point [[cite:two]]\n- a third", "| Pool | Oxygen |\n| --- | --- |\n| shallow | $x_1$ |\n| deep | much [[cite:one]] |",
	"```js\nif (a < b) return \"|x|\";\n```", "1. one\n2. two", "> a quoted line", "$$\\frac{a}{b} = 1$$", "The last words, once more from the first source. [[cite:one,two]]",
].join("\n\n");

// The answer being written grows in place: at every step it reads exactly like
// one drawn in one go, and what was there already keeps its elements.
async function assertTheAnswerGrowsInPlace(helpers) {
	const panel = await openPanel(helpers);
	const whole = await openPanel(helpers);
	const { state, shadow } = panel;
	const action = (id) => ({ key: `highlight:${id}`, type: "annotation", annotationId: id, title: "Tide pools", url: "https://example.test/", citationText: `The passage called ${id}.` });
	const refresh = (which) => which.window.__onhandSidebarTestHooks.requestState();
	const turn = (which) => which.shadow.querySelector("[data-onhand-turn-id='streaming']");
	const step = async (text) => {
		state.messages[1].text = text;
		await refresh(panel);
		// Another turn in its place first, so that this one is drawn from nothing.
		Object.assign(whole.state, structuredClone(state), { activeRequestId: "other", currentTurnId: "other", messages: [{ id: "user:other", text: "Other" }] });
		await refresh(whole);
		Object.assign(whole.state, structuredClone(state));
		await refresh(whole);
		assert.equal(turn(panel).outerHTML, turn(whole).outerHTML, `the answer after ${JSON.stringify(text.slice(-30))}`);
	};
	state.pageActions = [action("one"), action("two")];
	await step("");
	const kept = { answer: turn(panel), log: turn(panel).querySelector(".onhand-progress > summary"), sources: turn(panel).querySelector(".onhand-source-summary") };
	kept.log.focus();
	let added = 0;
	new panel.window.MutationObserver((list) => {
		for (const { addedNodes } of list) for (const node of addedNodes) added += node.nodeType === 1 ? 1 + node.querySelectorAll("*").length : 0;
	}).observe(shadow.getElementById("messages"), { subtree: true, childList: true });
	for (let end = 5; end < ANSWER.length; end += 5) await step(ANSWER.slice(0, end));
	await step(ANSWER);
	const chips = [...turn(panel).querySelectorAll(".onhand-cite")];
	assert.ok(chips.length >= 5);
	const elements = turn(panel).querySelectorAll("*").length;
	assert.ok(added < elements * 5, `${added} elements were made for an answer of ${elements}, in ${Math.ceil(ANSWER.length / 5)} steps`);
	await step(`${ANSWER} And`);
	assert.deepEqual([...turn(panel).querySelectorAll(".onhand-cite")], chips, "a source button that is there can be pressed while text arrives");
	for (const [name, node] of Object.entries(kept)) assert.ok(turn(panel).contains(node), `${name} keeps its element`);
	assert.equal(shadow.activeElement, kept.log, "the focus stays");

	// The connection dropped: the text is taken back and written again.
	await step("");
	await step("Once **more");
	await step("Once **more** [[cite:two]]");
	// Complete, but not in the saved turns yet, and then one of them.
	const paragraph = turn(panel).querySelector(".onhand-response > p");
	state.answeredRequestId = "streaming";
	state.messages[1].pending = false;
	await step("Once **more** [[cite:two]] and done.");
	assert.equal(turn(panel).querySelector(".onhand-response > p"), paragraph);
	state.turns = [...state.turns, { id: "streaming", userPrompt: "Continue", reply: "Once **more** [[cite:two]] and done.", activities: [], pageActions: state.pageActions, createdAt: state.messages[0].createdAt }];
	Object.assign(state, { activeRequestId: null, messages: [], pageActions: [] });
	for (const which of [panel, whole]) { Object.assign(which.state, structuredClone(state)); await refresh(which); }
	assert.equal(turn(panel).outerHTML, turn(whole).outerHTML);
	assert.equal(turn(panel).querySelector(".onhand-response > p"), paragraph, "a complete answer keeps its elements too");

	// The next answer. A press on its step log does its work once, however often
	// the text has grown.
	Object.assign(state, { activeRequestId: "next", currentTurnId: "next", messages: [{ id: "user:next", text: "And then?" }, { id: "assistant:next", text: "", pending: true }] });
	await refresh(panel);
	const log = shadow.querySelector("[data-onhand-turn-id='next'] .onhand-progress");
	for (const open of [false, true, false]) {
		for (const word of ["More ", "and ", "more. "]) {
			state.messages[1].text += word;
			await refresh(panel);
		}
		log.querySelector("summary").click();
		assert.equal(log.open, open);
	}
	await refresh(panel);
	assert.equal(shadow.querySelector("[data-onhand-turn-id='next'] .onhand-progress"), log);
	assert.equal(log.open, false, "a step log the reader closed stays closed");
	for (const which of [panel, whole]) which.window.close();
}

async function assertHiddenAndClosedPanelsStayQuiet(helpers) {
	const panel = await openPanel(helpers);
	await panel.afterPoll();
	let hidden = true;
	Object.defineProperty(panel.window.document, "hidden", { configurable: true, get: () => hidden });
	const asked = await panel.stream(4500);
	assert.ok(asked >= 4 && asked <= 6, `a panel nobody sees only polls (${asked} in 4.5 s)`);
	hidden = false;
	await panel.afterPoll();
	panel.write("w7");
	panel.shadow.getElementById("closeButton").click();
	panel.asked.length = 0;
	await panel.stream(2000);
	assert.equal(panel.asked.length, 0, "a closed panel does not ask");
	panel.window.close();
}

export async function runSidebarStateChangeRegressions(helpers) {
	await assertTextFlows(helpers);
	await assertLongConversationsRest(helpers);
	await assertChangesDuringARefreshAreNotLost(helpers);
	await assertTextFlowsUnderTheReadersHands(helpers);
	await assertTheAnswerGrowsInPlace(helpers);
	await assertHiddenAndClosedPanelsStayQuiet(helpers);
	console.log("Panel hears of changes: text in steps of about 80 ms, slow refreshes at the pace of the poll, urgent changes at once, nothing while idle");
}
