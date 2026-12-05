// Draws one note inside Onhand's own frame.
//
// A note that may quote another tab (one an outside app wrote through the
// connector) is not put into the page it sits on, where that page's scripts
// could read it. The page gets a card holding this frame; the frame's origin
// is the extension's, so the page cannot look inside. The address carries a
// random name for the note; its title and text are collected from the
// extension's session storage, which a web page cannot reach.
(async () => {
	const name = location.hash.slice(1);
	if (!/^[0-9a-f]{64}$/.test(name)) return;
	const key = `onhandNoteFrame:${name}`;
	const record = (await chrome.storage.session.get(key))?.[key];
	if (!record || typeof record.text !== "string" || !record.text) return;

	const params = new URLSearchParams(location.search);
	const fill = params.get("layout") === "fill";
	const toolkit = globalThis.__onhandPageToolkitFactory({
		fontUrls: record.fontUrls,
		katexUrl: record.katexUrl,
		theme: params.get("theme") === "dark" ? "dark" : "light",
	});
	const content = await toolkit.drawNoteInFrame(record.text, { label: record.label, layout: fill ? "fill" : "fit" });
	document.documentElement.style.background = getComputedStyle(content).backgroundColor;
	// Measure with the note's own fonts, not the stand-ins shown while they
	// load: a hidden tab would never report the corrected size.
	await Promise.race([Promise.allSettled(Array.from(document.fonts, (face) => face.load())), new Promise((resolve) => setTimeout(resolve, 500))]);

	// The page learns the note's size and nothing more. Measured on demand,
	// because a hidden tab runs no resize callbacks.
	let lastSize = "";
	// Until the browser has given this frame's window a size, nothing in it
	// is laid out and the note measures as nothing (or, for a moment, as one
	// letter wide and very tall). On a tab in the background, which is where
	// a chat app's notes are usually drawn since the person is in the chat,
	// that size can arrive after the note is ready to be measured, and no
	// event says when: a hidden tab gets no resize callbacks.
	const sized = () => window.innerWidth > 0;
	const report = () => {
		if (!sized()) return;
		let width = content.getBoundingClientRect().width;
		if (!fill) {
			// The width the note would take with room to spare: the page sizes
			// the frame to it, capped by the card's own limit.
			content.style.setProperty("width", "max-content", "important");
			content.style.setProperty("max-width", "none", "important");
			width = content.getBoundingClientRect().width + 1;
			content.style.removeProperty("width");
			content.style.removeProperty("max-width");
		}
		const size = { width: Math.ceil(width), height: Math.ceil(content.getBoundingClientRect().height) };
		const signature = `${size.width}x${size.height}`;
		if (signature === lastSize) return;
		lastSize = signature;
		window.parent.postMessage({ type: "onhand-note-frame-size", token: name, ...size }, "*");
	};
	report();
	if (!sized()) {
		// Looked for between tasks, which a hidden tab does not slow down as
		// it does timers; the size usually comes within a few milliseconds.
		// Timers after that, for a frame that is given a size late.
		const channel = new MessageChannel();
		const started = performance.now();
		channel.port1.onmessage = () => {
			if (sized()) {
				channel.port1.close();
				report();
			} else if (performance.now() - started < 300) {
				channel.port2.postMessage(0);
			} else {
				channel.port1.close();
				for (const ms of [500, 1500, 4000]) setTimeout(report, ms);
			}
		};
		channel.port2.postMessage(0);
	}
	new ResizeObserver(report).observe(content);
	document.fonts.addEventListener("loadingdone", report);
	document.addEventListener("visibilitychange", report);
	// The page asks for a fresh measurement when the card's width changes; an
	// off-screen frame is not told about its new size any other way. The
	// second look is for a request that arrives before the new size does.
	window.addEventListener("message", (event) => {
		if (event.source !== window.parent || event.data?.type !== "onhand-note-frame-measure") return;
		report();
		setTimeout(report, 150);
	});
})();
