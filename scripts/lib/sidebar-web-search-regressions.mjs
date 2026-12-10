// "Search the web" under an answer: which answers carry it, that only the
// latest one shows it, and that a tap sends its question without taking what
// the reader was typing in the composer.
import assert from "node:assert/strict";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function turn(id, extra = {}) {
	return {
		id, userPrompt: `Question ${id}`, reply: `Answer ${id}.`, pageActions: [], activities: [], toolTraces: [],
		pending: false, error: false, createdAt: "2026-12-10T12:00:00.000Z", ...extra,
	};
}

async function harness(renderSidebar, state) {
	const runtimeMessages = [];
	const dom = await renderSidebar(state, runtimeMessages);
	const shadow = dom.window.document.querySelector("#onhand-extension-sidebar-host").shadowRoot;
	const messages = shadow.getElementById("messages");
	const refresh = async () => {
		await dom.window.__onhandSidebarTestHooks.requestState();
		await tick();
	};
	await refresh();
	await refresh();
	const entry = (id) => [...messages.querySelectorAll(".onhand-entry")].find((node) => node.dataset.onhandTurnId === id);
	return {
		dom, shadow, messages, runtimeMessages, refresh, entry,
		input: shadow.getElementById("input"),
		button: (id) => entry(id)?.querySelector("[data-web-search-turn-id]") || null,
		submitted: () => runtimeMessages.filter((message) => message?.type === "sidebar:submit-prompt"),
	};
}

async function assertWhichAnswersCarryTheButton({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [
		turn("earlier"),
		turn("failed", { error: true, reply: "Error: the model could not be reached." }),
		turn("stopped", { interrupted: true }),
		turn("from-chat", { connectorOrigin: "Claude", reply: "Claude marked 1 passage on “Lease”:" }),
		turn("spoken", { voiceOrigin: "live" }),
		turn("searched", { toolTraces: [
			{ toolName: "browser_navigate", state: "complete", args: { url: "https://www.google.com/search?q=lease+terms" } },
			{ toolName: "browser_highlight_text", state: "complete", args: { text: "a fixed term" } },
		] }),
		turn("latest", { toolTraces: [{ toolName: "browser_extract_content", state: "complete", args: {} }, { toolName: "browser_highlight_text", state: "complete", args: { text: "a fixed term" } }] }),
	];
	const h = await harness(renderSidebar, state);
	try {
		const button = h.button("latest");
		assert.equal(button.textContent, "Search the web");
		assert.equal(button.getAttribute("aria-label"), "Search the web for this");
		assert.equal(button.parentElement, h.entry("latest").querySelector(".onhand-copy-row"), "it sits in the row under the answer");
		assert.equal(button.previousElementSibling.dataset.feedbackTurnId, "latest", "after Copy and Not helpful");
		assert.ok(h.button("earlier"), "an earlier answer that stayed on the page carries it too, unseen");
		assert.equal(h.button("failed"), null, "a failed turn has the error report instead");
		assert.equal(h.button("stopped"), null, "a stopped answer is not asked again this way");
		assert.equal(h.button("from-chat"), null, "marks a chat app made are not Onhand's answer");
		assert.equal(h.button("spoken"), null, "a voice answer has none");
		assert.equal(h.button("searched"), null, "an answer that already opened or searched for a page has no need of it");
		// The style sheet, not a redraw of earlier answers, keeps it to the latest answer.
		const css = [...h.shadow.querySelectorAll("style")].map((style) => style.textContent).join("\n");
		assert.match(css, /\.onhand-entry:not\(:last-of-type\) \.onhand-web-search-button\s*\{\s*display:\s*none;/);
		const entries = [...h.messages.children];
		assert.equal(entries.at(-1), h.entry("latest"), "the latest answer is the last entry in the list");
		assert.ok(entries.every((node) => node.tagName === entries[0].tagName), "every entry is the same kind of element, so :last-of-type picks the latest");
	} finally {
		h.dom.window.close();
	}
}

async function assertATapAsksWithoutTakingTheComposer({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [turn("first"), turn("second")];
	const h = await harness(renderSidebar, state);
	try {
		// The reader was part-way through a question of their own.
		h.input.value = "also, what about subletting";
		h.input.dispatchEvent(new h.dom.window.Event("input", { bubbles: true }));
		h.button("second").click();
		await tick();
		await tick();
		const sent = h.submitted();
		assert.equal(sent.length, 1, "one tap, one question");
		assert.equal(sent[0].prompt, "Search the web for this.");
		assert.equal(sent[0].displayPrompt, "Search the web for this.");
		assert.equal(sent[0].entry, "web-search", "counted by where it came from");
		assert.equal(sent[0].attachments.length, 0, "nothing the reader attached rides along");
		assert.equal(sent[0].source, "sidebar");
		assert.equal(h.input.value, "also, what about subletting", "the reader's unsent words stay in the composer");
	} finally {
		h.dom.window.close();
	}
}

async function assertNothingIsSentWhileAnAnswerIsRunning({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [turn("first")];
	state.activeRequestId = "request-running";
	const h = await harness(renderSidebar, state);
	try {
		h.button("first")?.click();
		await tick();
		assert.equal(h.submitted().length, 0, "a tap during an answer sends nothing");
	} finally {
		h.dom.window.close();
	}
}

export async function runSidebarWebSearchRegressions(helpers) {
	await assertWhichAnswersCarryTheButton(helpers);
	await assertATapAsksWithoutTakingTheComposer(helpers);
	await assertNothingIsSentWhileAnAnswerIsRunning(helpers);
	console.log("Side panel: Search the web under an answer that stayed on the page passed");
}
