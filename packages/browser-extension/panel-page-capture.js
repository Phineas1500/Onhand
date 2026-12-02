// The side panel's look at the page in front.
//
// The panel asks for its state as soon as it opens and about once a second
// after that, and each answer carries a snapshot of the page in front: its
// title, its kind, the marks on it. Taking one means running a script in that
// page, and the page answers when it can: at once on most pages, after many
// seconds on one that is busy, still starting up, or stuck.
//
// The conversation used to wait for that snapshot, so the panel opened on a
// blank conversation for as long as the page took (seven seconds beside a
// heavy page, December 2026). Now an answer waits only a moment. A snapshot
// that is not back in time keeps going on its own, one at a time for each
// tab, and the next answer that finds it done carries it.
export function createPanelPageCapture({
	capture,
	ttlMs = 2500,
	waitMs = 250,
	now = () => Date.now(),
	delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
	// The last snapshot taken: { tab, page, capturedAt }.
	let last = null;
	// Snapshots being taken, by window and tab.
	const inFlight = new Map();

	const lastIsOf = (tabId) => {
		const lastTabId = typeof last?.tab?.id === "number" ? last.tab.id : null;
		return Boolean(last) && (lastTabId == null || tabId == null || lastTabId === tabId);
	};
	const lastSeen = () => ({ tab: last.tab, page: last.page });

	function take(windowId, tabId) {
		const key = `${windowId ?? ""}:${tabId ?? ""}`;
		let taking = inFlight.get(key);
		if (taking) return taking;
		taking = Promise.resolve()
			.then(() => capture({ windowId }))
			.then(
				(captured) => {
					last = { tab: captured?.tab || null, page: captured?.page || null, capturedAt: now() };
					return lastSeen();
				},
				(error) => ({ error }),
			)
			.finally(() => {
				if (inFlight.get(key) === taking) inFlight.delete(key);
			});
		inFlight.set(key, taking);
		return taking;
	}

	return {
		// What was last seen of this tab, however old, without asking the page
		// anything: while Onhand is working, a new snapshot would queue behind
		// the turn's own work on the tab.
		cached(tabId) {
			return lastIsOf(tabId) ? lastSeen() : null;
		},

		// A snapshot for an answer to the panel. Resolves with one of:
		//   { tab, page }                 a snapshot young enough, or just taken
		//   { pending: true, tab?, page? } still being taken; what was last
		//                                  seen of this tab, if anything
		//   { error }                     the page could not be read
		async look({ windowId, tabId = null }) {
			if (lastIsOf(tabId) && now() - (last.capturedAt || 0) < ttlMs) return lastSeen();
			const taken = await Promise.race([take(windowId, tabId), delay(waitMs).then(() => null)]);
			if (taken?.error) return { error: taken.error };
			if (taken) return taken;
			return { pending: true, ...(lastIsOf(tabId) ? lastSeen() : {}) };
		},
	};
}
