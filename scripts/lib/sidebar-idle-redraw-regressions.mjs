import assert from "node:assert/strict";

// An open panel asks for its state about once a second. While nothing changes,
// the sections it renders from that state keep their nodes; when something does
// change, they still follow it.
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runSidebarIdleRedrawRegressions({ renderSidebar, createLearningState }) {
	const state = createLearningState();
	state.tab = { id: 42, title: "BayesianDL", url: "https://example.test/bayesian-dl" };
	state.page = { annotations: [{ annotationId: "ann-first", kind: "block", matchedText: "Rejected samples", note: { text: "Why they are rejected.", label: "Onhand" } }] };
	// A saved page with no screenshot, which Review shows in a frame.
	const savedPage = { artifactId: "artifact-sidebar-replay", title: "BayesianDL", url: "https://example.test/bayesian-dl", hasHtml: true, outerHTML: "<main><p>Rejection sampling rejects too many samples.</p></main>", annotations: [] };
	const dom = await renderSidebar(state, [], {
		respond: (message) => (message?.type === "sidebar:get-replay-artifact" ? { ok: true, artifact: savedPage } : undefined),
	});
	try {
		// Answers cross a structured clone in the browser, so no two are the same object.
		const send = dom.window.chrome.runtime.sendMessage;
		let connected = true;
		dom.window.chrome.runtime.sendMessage = async (message) => {
			if (message?.type !== "sidebar:fetch-state") return send(message);
			if (!connected) throw new Error("Extension context is gone.");
			return { ok: true, state: structuredClone(state) };
		};
		const shadow = dom.window.document.querySelector("#onhand-extension-sidebar-host").shadowRoot;
		const refresh = async () => {
			await dom.window.__onhandSidebarTestHooks.requestState().catch(() => {});
			await tick();
		};
		const sections = Object.fromEntries(["meta", "learnerPanel", "pageIndex", "replayView"].map((id) => [id, shadow.getElementById(id)]));
		for (const [id, element] of Object.entries(sections)) assert.ok(element, `the panel has #${id}`);
		sections.replayView.querySelector("[data-replay-toggle]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		await tick(80);
		await refresh();

		const drawn = [];
		const observer = new dom.window.MutationObserver((records) => {
			for (const record of records) drawn.push(Object.keys(sections).find((id) => sections[id].contains(record.target)));
		});
		for (const element of Object.values(sections)) observer.observe(element, { childList: true, subtree: true, characterData: true });
		const changedSections = async () => {
			drawn.length = 0;
			await refresh();
			return [...new Set(drawn)].sort();
		};

		const frame = sections.replayView.querySelector(".onhand-replay-frame");
		assert.match(frame?.srcdoc || "", /Rejection sampling rejects/, "Review shows the saved page");
		for (let poll = 0; poll < 3; poll += 1) assert.deepEqual(await changedSections(), [], "a poll with nothing new draws none of these sections");
		assert.equal(sections.replayView.querySelector(".onhand-replay-frame"), frame, "the saved page in Review is not loaded again");

		// Each section follows its own part of the state, and only that section is drawn.
		state.status = "Reading the page";
		assert.deepEqual(await changedSections(), ["meta"]);
		assert.match(sections.meta.textContent, /Reading the page/);
		state.learnerState.openChecks = [];
		assert.deepEqual(await changedSections(), ["learnerPanel"]);
		assert.doesNotMatch(sections.learnerPanel.textContent, /To answer/);
		state.page.annotations.push({ annotationId: "ann-second", kind: "block", matchedText: "Averages over samples" });
		assert.deepEqual(await changedSections(), ["pageIndex"]);
		assert.match(sections.pageIndex.textContent, /2 highlights, 1 note/);

		// Emptied and filled again with the same content, a section comes back.
		const annotations = state.page.annotations;
		state.page.annotations = [];
		await refresh();
		assert.equal(sections.pageIndex.childElementCount, 0);
		state.page.annotations = annotations;
		await refresh();
		assert.match(sections.pageIndex.textContent, /2 highlights, 1 note/);

		// Closing and opening Review draws it, with the saved page in place.
		const toggle = () => sections.replayView.querySelector("[data-replay-toggle]").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		toggle();
		assert.equal(sections.replayView.querySelector(".onhand-replay-body").hidden, true);
		toggle();
		assert.equal(sections.replayView.querySelector(".onhand-replay-body").hidden, false);
		assert.match(sections.replayView.querySelector(".onhand-replay-frame")?.srcdoc || "", /Rejection sampling rejects/);
		observer.disconnect();

		// A lost connection disables the sections' buttons in place. Once it is back
		// they work again, though nothing about the sections has changed.
		const buttons = () => ["learnerPanel", "pageIndex", "replayView"].flatMap((id) => [...sections[id].querySelectorAll("button[data-action-key], button[data-annotation-id], button[data-replay-restore]")]);
		const working = buttons().map((button) => !button.disabled);
		assert.ok(working.includes(true), "the sections have working buttons");
		const before = buttons();
		connected = false;
		await refresh();
		assert.ok(before.every((button) => button.disabled), "no button works without a connection");
		connected = true;
		await refresh();
		assert.deepEqual(buttons().map((button) => !button.disabled), working, "every button is back as it was");
	} finally {
		dom.window.close();
	}
}
