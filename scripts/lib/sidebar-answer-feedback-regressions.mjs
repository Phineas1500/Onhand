// "Not helpful" under an answer: the card it opens, what the card says would
// be sent, and that nothing leaves until the reader presses Send.
import assert from "node:assert/strict";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function turn(id, extra = {}) {
	return {
		id, userPrompt: `Question ${id}`, reply: `Answer ${id}.`, pageActions: [], activities: [],
		pending: false, error: false, createdAt: "2026-11-24T12:00:00.000Z", ...extra,
	};
}

const REPORT = {
	reason: "", comment: "", extension_version: "0.4.22", runtime_revision: "rev-test", auth_mode: "free", ai_provider: "onhand-free",
	ai_model: "gpt-6-luna", learning_mode: false, page_kind: "pdf", duration_ms: 18250, question_chars: 12, answer_chars: 10, action_count: 2,
	tool_failure_reasons: "highlight_text:no_match*1",
	activity_summary: [{ kind: "tool", tool_name: "read_page", state: "complete" }, { kind: "tool", tool_name: "highlight_text", state: "error" }],
	dev_build: false,
};

async function harness(renderSidebar, state, { submit } = {}) {
	const runtimeMessages = [];
	const dom = await renderSidebar(state, runtimeMessages);
	const originalSend = dom.window.chrome.runtime.sendMessage;
	dom.window.chrome.runtime.sendMessage = async (message) => {
		if (message?.type === "sidebar:fetch-state") return { ok: true, state: structuredClone(state) };
		if (message?.type === "sidebar:preview-answer-feedback") {
			runtimeMessages.push(message);
			return { ok: true, result: { report: structuredClone(REPORT) } };
		}
		if (message?.type === "sidebar:submit-answer-feedback") {
			runtimeMessages.push(message);
			return submit ? submit(message, state) : { ok: true, result: { sent: true } };
		}
		return originalSend(message);
	};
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
		button: (id) => entry(id)?.querySelector("[data-feedback-turn-id]") || null,
		card: () => messages.querySelector("[data-feedback-card]"),
		cards: () => [...messages.querySelectorAll("[data-feedback-card]")],
		sent: (type) => runtimeMessages.filter((message) => message?.type === type),
		type(text) {
			const field = messages.querySelector("[data-feedback-comment]");
			field.value = text;
			field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		},
	};
}

// GOOD TEST: fails on the side panel from before the fix, 2026-11.
async function assertButtonOnlyOnFinishedAnswers({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [
		turn("fine"),
		turn("failed", { error: true, reply: "Error: the model could not be reached." }),
		turn("reported", { answerFeedback: { reason: "slow", sentAt: "2026-11-24T12:05:00.000Z" } }),
		turn("from-chat", { connectorOrigin: "Claude", reply: "Claude marked 1 passage on “Lease”:" }),
		// Passages a chat app saved for pages it found by searching: one waiting
		// for its page to be opened (with its note), one made since, one the
		// page did not have.
		turn("saved-from-chat", {
			connectorOrigin: "Claude",
			reply: "Claude saved 1 passage for “example.org/a”. The page opens when you follow one:\n\n- A note. [[cite:saved-1]]",
			pageActions: [
				{ key: "highlight:saved-1", type: "annotation", annotationId: "saved-1", label: "Saved highlight", detail: "Waiting", unopened: true },
				{ key: "note:saved-1", type: "note", annotationId: "saved-1", label: "Added note", detail: "A note.", framed: true, unopened: true },
				{ key: "highlight:saved-2", type: "annotation", annotationId: "live-2", label: "Highlighted text", detail: "Made" },
				{ key: "highlight:saved-3", type: "annotation", annotationId: "saved-3", label: "Saved highlight", detail: "Absent", missed: true },
			],
		}),
		// A chat app's turn whose heading shares words with a passage on another
		// page: only the lines that name a mark get its chip.
		turn("chat-headings", {
			connectorOrigin: "Claude",
			reply: "Claude marked 1 passage on “Why cakes rise”:\n\n- The lift. [[cite:c1]]\n\nClaude marked 1 passage on “Ovens and heat”:\n\n- Why a fan oven is quicker. [[cite:c2]]",
			pageActions: [
				{ key: "highlight:c1", type: "annotation", annotationId: "c1", label: "Highlighted text", title: "Why cakes rise", detail: "Baking soda releases carbon dioxide.", citationText: "Baking soda releases carbon dioxide." },
				{ key: "highlight:c2", type: "annotation", annotationId: "c2", label: "Highlighted text", title: "Ovens and heat", detail: "Why a fan oven makes the cake rise sooner.", citationText: "Why a fan oven makes the cake rise sooner." },
			],
		}),
	];
	const h = await harness(renderSidebar, state);
	try {
		assert.equal(h.entry("chat-headings").querySelectorAll(".onhand-cite").length, 2, "a chat app's turn has one chip per mark it names");
		assert.equal([...h.entry("chat-headings").querySelectorAll("p")].filter((paragraph) => /^Claude marked/.test(paragraph.textContent.trim()) && paragraph.querySelector(".onhand-cite")).length, 0, "its headings get no chip from words they share with a passage");
		assert.equal(h.button("fine").textContent, "Not helpful");
		assert.equal(h.button("fine").getAttribute("aria-expanded"), "false");
		assert.equal(h.button("fine").previousElementSibling.dataset.copyTurnId, "fine", "it sits beside Copy");
		assert.equal(h.button("failed"), null, "a failed turn has the error report instead");
		assert.equal(h.button("reported"), null, "an answer is reported once");
		assert.match(h.entry("reported").querySelector(".onhand-feedback-note").textContent, /Feedback sent/);
		assert.equal(h.button("from-chat"), null, "marks a chat app made are not Onhand's answer to report");
		assert.ok(h.entry("from-chat").querySelector("[data-copy-turn-id]"), "its list of marks can still be copied");
		assert.match(
			h.entry("saved-from-chat").querySelector(".onhand-support").textContent.replace(/\s+/g, " ").trim(),
			/^(?:>\s*)?Done · highlighted 1 passage · saved 1 passage · 1 passage not found(?! ·)/,
			"a passage that is on no page yet is not counted as highlighted, and its note not as added",
		);
		assert.equal(h.card(), null, "no card until the reader asks for one");
		assert.equal(h.sent("sidebar:preview-answer-feedback").length, 0);
	} finally {
		h.dom.window.close();
	}
}

async function assertCardShowsWhatIsSentAndSendsOnlyOnSend({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [turn("first"), turn("second")];
	const h = await harness(renderSidebar, state, {
		submit(message, liveState) {
			liveState.turns = liveState.turns.map((entry) => entry.id === message.turnId ? { ...entry, answerFeedback: { reason: message.reason, sentAt: "2026-11-24T12:10:00.000Z" } } : entry);
			return { ok: true, result: { sent: true } };
		},
	});
	try {
		h.button("second").click();
		await tick();
		const card = h.card();
		assert.ok(card, "the card opens under the answer");
		assert.equal(card.previousElementSibling, h.entry("second").querySelector(".onhand-copy-row"));
		assert.equal(h.button("second").getAttribute("aria-expanded"), "true");
		assert.deepEqual(h.sent("sidebar:preview-answer-feedback").map((message) => message.turnId), ["second"]);
		assert.equal(h.sent("browser-runtime:track-event").filter((message) => message.data?.result === "feedback_opened").length, 1);
		const send = card.querySelector("[data-feedback-send]");
		assert.equal(send.disabled, true, "nothing to send until a reason is chosen");
		assert.deepEqual(
			[...card.querySelectorAll("[data-feedback-reason]")].map((chip) => chip.dataset.feedbackReason),
			["wrong", "off_topic", "unclear", "marks", "slow", "other"],
		);
		assert.match(card.querySelector(".onhand-feedback-note").textContent, /Not your question, the answer, or the page\./);

		// The disclosure holds the report itself, and follows what the reader picks and types.
		const shown = () => JSON.parse(card.querySelector("[data-feedback-payload]").textContent);
		assert.deepEqual(shown(), REPORT);
		card.querySelector('[data-feedback-reason="marks"]').click();
		assert.equal(send.disabled, false);
		assert.deepEqual([...card.querySelectorAll('[aria-pressed="true"]')].map((chip) => chip.dataset.feedbackReason), ["marks"]);
		h.type("  It marked the wrong paragraph. ");
		assert.deepEqual(shown(), { ...REPORT, reason: "marks", comment: "It marked the wrong paragraph." });
		for (const hidden of ["Question second", "Answer second"]) assert.ok(!card.textContent.includes(hidden), "the question and the answer are not in the report");

		// State polls and a finished second answer leave the card, and the text in it, alone.
		const field = card.querySelector("[data-feedback-comment]");
		await h.refresh();
		state.turns.push(turn("third"));
		await h.refresh();
		assert.equal(h.card(), card);
		assert.equal(h.card().querySelector("[data-feedback-comment]"), field);
		assert.equal(field.value, "  It marked the wrong paragraph. ");
		// A re-rendered answer (its text changed) gets the card back with the draft in it.
		state.turns = state.turns.map((entry) => entry.id === "second" ? { ...entry, reply: "Answer second, edited." } : entry);
		await h.refresh();
		assert.equal(h.cards().length, 1);
		assert.notEqual(h.card(), card, "the answer was drawn again");
		assert.equal(h.card().querySelector("[data-feedback-comment]").value, "  It marked the wrong paragraph. ");
		assert.equal(h.card().querySelector('[aria-pressed="true"]').dataset.feedbackReason, "marks");
		assert.equal(h.card().querySelector("[data-feedback-send]").disabled, false);
		assert.equal(h.sent("sidebar:submit-answer-feedback").length, 0, "nothing has been sent yet");

		// One card at a time: opening another answer's closes this one.
		h.button("first").click();
		await tick();
		assert.deepEqual(h.cards().map((node) => node.dataset.feedbackCard), ["first"]);
		assert.equal(h.button("second").getAttribute("aria-expanded"), "false");
		h.card().querySelector('[data-feedback-reason="wrong"]').click();
		h.type("Made up a date.");
		h.card().querySelector("[data-feedback-send]").click();
		await tick();
		await tick();
		// (Copied out of the page's realm before comparing.)
		assert.deepEqual(JSON.parse(JSON.stringify(h.sent("sidebar:submit-answer-feedback"))), [{ type: "sidebar:submit-answer-feedback", turnId: "first", reason: "wrong", comment: "Made up a date." }]);
		assert.equal(h.card(), null, "the card goes once the report is sent");
		assert.equal(h.button("first"), null);
		assert.match(h.entry("first").querySelector(".onhand-feedback-note").textContent, /Feedback sent/);
		assert.ok(h.button("second"), "other answers can still be reported");
	} finally {
		h.dom.window.close();
	}
}

async function assertCancelEscapeAndFailure({ renderSidebar, createState }) {
	const state = createState();
	state.turns = [turn("only")];
	let attempts = 0;
	const h = await harness(renderSidebar, state, {
		submit() {
			attempts += 1;
			return attempts === 1 ? { ok: false, error: "Could not send feedback. Check your connection and try again." } : { ok: true, result: { sent: true } };
		},
	});
	try {
		// Cancel and Escape close the card and send nothing.
		h.button("only").click();
		await tick();
		h.card().querySelector('[data-feedback-reason="slow"]').click();
		h.card().querySelector("[data-feedback-cancel]").click();
		assert.equal(h.card(), null);
		h.button("only").click();
		await tick();
		assert.equal(h.card().querySelector('[aria-pressed="true"]'), null, "a cancelled draft is not kept");
		h.card().querySelector("[data-feedback-comment]").dispatchEvent(new h.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		assert.equal(h.card(), null);
		// The button toggles too.
		h.button("only").click();
		await tick();
		h.button("only").click();
		await tick();
		assert.equal(h.card(), null);
		assert.equal(h.sent("sidebar:submit-answer-feedback").length, 0);

		// A failed send says so and keeps what was typed.
		h.button("only").click();
		await tick();
		h.card().querySelector('[data-feedback-reason="other"]').click();
		h.type("Kept after a failure.");
		h.card().querySelector("[data-feedback-send]").click();
		await tick();
		await tick();
		assert.match(h.card().querySelector(".onhand-feedback-error").textContent, /Could not send feedback/);
		assert.equal(h.card().querySelector("[data-feedback-comment]").value, "Kept after a failure.");
		assert.equal(h.card().querySelector('[aria-pressed="true"]').dataset.feedbackReason, "other");
		assert.equal(h.card().querySelector("[data-feedback-send]").disabled, false);
		h.card().querySelector("[data-feedback-send]").click();
		await tick();
		await tick();
		assert.equal(attempts, 2);
		assert.equal(h.card(), null);
	} finally {
		h.dom.window.close();
	}
}

export async function runSidebarAnswerFeedbackRegressions(helpers) {
	await assertButtonOnlyOnFinishedAnswers(helpers);
	await assertCardShowsWhatIsSentAndSendsOnlyOnSend(helpers);
	await assertCancelEscapeAndFailure(helpers);
}
