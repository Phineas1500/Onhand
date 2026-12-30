// What follows an answer in the side panel: the suggested follow-up as a
// button that asks it, and, for a first question asked on the welcome page,
// the tip that sends the reader to their own reading.
import assert from "node:assert/strict";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const SUGGESTION = "Why do proposals get rejected so often?";
const WELCOME = "https://useonhand.com/welcome.html";

function turn(id, extra = {}) {
	return {
		id, userPrompt: `Question ${id}`, reply: `Answer ${id}.`, pageActions: [], activities: [], toolTraces: [],
		pending: false, error: false, createdAt: "2026-12-30T12:00:00.000Z", ...extra,
	};
}

async function harness(renderSidebar, state, options = {}) {
	const runtimeMessages = [];
	const dom = await renderSidebar(state, runtimeMessages, options);
	const shadow = dom.window.document.querySelector("#onhand-extension-sidebar-host").shadowRoot;
	const refresh = async () => {
		await dom.window.__onhandSidebarTestHooks.requestState();
		await tick();
		await tick();
	};
	await refresh();
	return {
		dom, shadow, refresh,
		input: shadow.getElementById("input"),
		followUp: shadow.getElementById("followUp"),
		button: shadow.getElementById("followUpButton"),
		tip: shadow.getElementById("firstAnswerTip"),
		submitted: () => runtimeMessages.filter((message) => message?.type === "sidebar:submit-prompt"),
	};
}

async function assertATapAsksTheSuggestion({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [turn("first", { suggestedFollowUp: "An older suggestion?" }), turn("second")];
	const h = await harness(renderSidebar, state);
	try {
		assert.equal(h.followUp.hidden, true, "an earlier answer's suggestion is not offered");
		// The suggestion arrives a moment after the answer: the answer's own
		// nodes stay, so words the reader has selected in it stay selected.
		const answer = h.shadow.querySelector('[data-onhand-turn-id="second"]');
		state.turns = [state.turns[0], { ...state.turns[1], suggestedFollowUp: SUGGESTION }];
		await h.refresh();
		assert.equal(h.followUp.hidden, false);
		assert.equal(h.button.textContent, SUGGESTION);
		assert.equal(h.shadow.querySelector('[data-onhand-turn-id="second"]'), answer, "the answer above is not redrawn");
		assert.equal(h.followUp.previousElementSibling, h.shadow.getElementById("messages"), "it follows the latest answer");
		const label = h.button.firstChild;
		await h.refresh();
		assert.equal(h.button.firstChild, label, "a poll leaves the button alone, so a click on it is not lost");

		// The reader was part-way through a question of their own.
		h.input.value = "also, what about";
		h.input.dispatchEvent(new h.dom.window.Event("input", { bubbles: true }));
		h.button.click();
		assert.equal(h.followUp.hidden, true, "it goes as soon as it is asked");
		h.button.click();
		await tick();
		await tick();
		const sent = h.submitted();
		assert.equal(sent.length, 1, "one question, however often it is tapped");
		assert.equal(sent[0].prompt, SUGGESTION);
		assert.equal(sent[0].displayPrompt, SUGGESTION);
		assert.equal(sent[0].entry, "followup", "counted as a suggested follow-up");
		assert.equal(sent[0].attachments.length, 0, "nothing the reader attached rides along");
		assert.equal(h.input.value, "also, what about", "the reader's unsent words stay in the composer");
	} finally {
		h.dom.window.close();
	}
}

// The runtime says whether the page in front is one the answer was about
// (lib/follow-up-page-regressions.mjs).
async function assertTheSuggestionStaysWithItsPage({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [turn("latest", { suggestedFollowUp: SUGGESTION })];
	state.followUpFitsPage = true;
	const h = await harness(renderSidebar, state);
	const helper = h.shadow.getElementById("helper");
	const pressTab = () => {
		const event = new h.dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
		h.input.dispatchEvent(event);
		return event.defaultPrevented;
	};
	try {
		assert.equal(h.followUp.hidden, false);
		state.followUpFitsPage = false;
		await h.refresh();
		assert.equal(h.followUp.hidden, true, "not offered on another page");
		assert.doesNotMatch(helper.textContent, /suggestion/, "nor by the hint under the composer");
		assert.equal(pressTab(), false, "and Tab moves focus as usual");
		assert.equal(h.input.value, "");
		h.button.click();
		await tick();
		assert.equal(h.submitted().length, 0);
		state.followUpFitsPage = true;
		await h.refresh();
		assert.equal(h.followUp.hidden, false, "it is back with its page");
		assert.equal(h.button.textContent, SUGGESTION);
		assert.match(helper.textContent, /^tab use suggestion/);
		assert.equal(pressTab(), true);
		assert.equal(h.input.value, SUGGESTION);
	} finally {
		h.dom.window.close();
	}
}

async function assertTheTipOnTheWelcomePageLeadsToTheReadersOwn({ renderSidebar, createState }) {
	const open = async (url) => {
		const state = createState();
		state.tab = { id: 7, url, title: "A page" };
		const h = await harness(renderSidebar, state, { storage: { onhandAnsweredQuestions: 0 } });
		await h.dom.window.chrome.storage.local.set({ onhandAnsweredQuestions: 1 });
		await tick();
		await tick();
		const ask = async () => {
			state.activeRequestId = "request-running";
			await h.refresh();
			assert.equal(h.tip.hidden, true, "no tip while Onhand answers");
			state.activeRequestId = null;
			await h.refresh();
		};
		return { ...h, state, ask };
	};

	const h = await open(WELCOME);
	try {
		assert.equal(h.tip.hidden, false);
		assert.match(h.tip.textContent, /Open an article or PDF in this window and ask about it here\./);
		assert.doesNotMatch(h.tip.textContent, /quiz you/, "it says one thing, not a list of features");
		await h.ask();
		assert.equal(h.tip.hidden, false, "it is back after another question on the welcome page");
		h.state.tab = { id: 8, url: "https://example.test/article", title: "An article" };
		await h.refresh();
		assert.equal(h.tip.hidden, false, "it still says what to do once the reader's page is open");
		await h.ask();
		assert.equal(h.tip.hidden, true, "a question on the reader's own page ends it");
		h.state.tab = { id: 7, url: WELCOME, title: "Welcome" };
		await h.refresh();
		assert.equal(h.tip.hidden, true, "for good");
	} finally {
		h.dom.window.close();
	}

	for (const url of ["https://example.test/article", "https://example.test/?from=https://useonhand.com/welcome.html", "https://useonhand.com/support.html"]) {
		const other = await open(url);
		try {
			assert.match(other.tip.textContent, /quiz you on a page/, `the tip on ${url} stays as it was`);
			await other.ask();
			assert.equal(other.tip.hidden, false, "and stays until the reader closes it");
		} finally {
			other.dom.window.close();
		}
	}
}

export async function runSidebarFollowUpRegressions(helpers) {
	await assertATapAsksTheSuggestion(helpers);
	await assertTheSuggestionStaysWithItsPage(helpers);
	await assertTheTipOnTheWelcomePageLeadsToTheReadersOwn(helpers);
	console.log("Side panel: the suggested follow-up button and the tip on the welcome page passed");
}
