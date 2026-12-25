import assert from "node:assert/strict";

// The runtime says when what a side panel shows has changed. It says so once,
// and again only after a panel has asked for the state: however many pieces an
// answer comes in, there is at most one message for each time a panel asks.
export async function runSidebarToldOfChangesRegressions({ installChromeStorageStub, configureSmokeRuntime, createReplayHost, waitForRuntimeCompletion }) {
	installChromeStorageStub();
	const answer = async (onTold) => {
		const told = [];
		const replay = createReplayHost();
		const host = {
			...replay,
			// Every step on the page takes a moment, as in a browser.
			async runCommand(...args) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return await replay.runCommand(...args);
			},
			onSidebarStateChanged(change) {
				told.push(change);
				onTold?.(runtime, change);
			},
		};
		const runtime = await configureSmokeRuntime(host);
		told.length = 0;
		await runtime.getSidebarState();
		await runtime.submitPrompt({ prompt: "Highlight Alpha smoke content and answer briefly.", targetWindowId: 3 });
		await waitForRuntimeCompletion(runtime);
		return { runtime, told };
	};

	// No panel open: only what a reader waits for is told each time.
	const alone = await answer();
	const urgent = alone.told.filter((change) => change.now).length;
	assert.ok(urgent >= 3, `the question, its answer and the end of the turn are urgent (${urgent})`);
	assert.ok(alone.told.length <= urgent + 1, `with no panel asking, one message stands for all the rest (${alone.told.length})`);
	for (const change of alone.told) assert.deepEqual(Object.keys(change), ["now"], "a message carries nothing of the conversation");

	// A panel that asks each time it is told is told again, and never misses the end.
	let asked = 0;
	let last = null;
	const watched = await answer((runtime) => {
		setTimeout(async () => {
			asked += 1;
			last = (await runtime.getSidebarState()).state;
		}, 0);
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	const watchedUrgent = watched.told.filter((change) => change.now).length;
	assert.ok(watched.told.length > watchedUrgent + 1, "a panel that asks hears of the next change");
	assert.ok(watched.told.length <= asked + watchedUrgent, `one message for each time it asked (${watched.told.length} for ${asked})`);
	assert.equal(last.activeRequestId, null);
	assert.equal(last.turns.at(-1).pending, false, "the last message comes after the last change");

	// Nothing changes: nothing is said, however often the panel polls.
	watched.told.length = 0;
	for (let poll = 0; poll < 50; poll += 1) {
		await watched.runtime.getSidebarState();
		await new Promise((resolve) => setTimeout(resolve, 900));
	}
	assert.deepEqual(watched.told, [], "an idle panel is sent nothing");
	console.log(`Side panel told of changes: ${watched.told.length} messages while idle, ${alone.told.length} for an answer no panel shows`);
}
