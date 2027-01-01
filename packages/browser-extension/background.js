import "./live-voice.js";
import "./live-interruptions.js";
import "./connector.js";
import { uploadLiveImage, uploadLiveText } from "./live-responses-files.js";
import { createPanelPageCapture } from "./panel-page-capture.js";
import { ONHAND_EXTENSION_RUNTIME_REVISION } from "./runtime-revision.js";
import { createOnhandBrowserRuntime } from "./onhand-runtime.bundle.js";
import { forgetLinkedPdfText, searchPdfCorpus } from "./pdf-corpus-search.bundle.js";

const SCREENSHOT_DELAY_MS = 150;
const SCRIPT_EXECUTION_TIMEOUT_MS = 2500;
const PAGE_TOOLKIT_ANNOTATION_TIMEOUT_MS = 12000;
const PDF_READER_FRAME_EXECUTION_TIMEOUT_MS = 6000;
const TAB_COMMAND_TIMEOUT_MS = 15000;
const DEBUGGER_COMMAND_TIMEOUT_MS = 3000;
const PDF_PAGE_DETECTOR_TIMEOUT_MS = 2500;
const PDF_SELECTION_HANDOFF_TIMEOUT_MS = 4000;
const DEBUGGER_ATTACH_RETRY_DELAY_MS = 150;
const SIDEBAR_WINDOW_STATES_KEY = "onhandSidebarWindowStates";
const SIDEBAR_QUICK_OPEN_REQUEST_KEY = "onhandSidebarQuickOpenRequest";
const SIDEBAR_QUICK_OPEN_RETRY_DELAYS_MS = [0, 80, 240, 600];
const ONHAND_SIDEBAR_PANEL_PATH = "sidepanel.html";
const OPERA_TOOLBAR_POPUP_PATH = "opera-sidebar-help.html";
const OPERA_TOOLBAR_ACTION_TITLE = "Onhand: open from Opera's sidebar";
const OPERA_TOOLBAR_HINT_BADGE_TEXT = "Side";
const OPERA_TOOLBAR_HINT_DURATION_MS = 4000;
const ONHAND_THEME_STORAGE_KEY = "onhandSidebarTheme";
const ONHAND_THEME_VALUES = new Set(["system", "light", "dark"]);
const ONHAND_FREE_TOKEN_STORAGE_KEY = "onhandFreeTierToken";
const ONHAND_FREE_QUOTA_BYPASS_STORAGE_KEY = "onhandFreeTierQuotaBypassSecret";
const ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT_STORAGE_KEY = "onhandFreeTierQuotaBypassExpiresAt";
const ONHAND_FREE_QUOTA_BYPASS_MIN_LENGTH = 16;
const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";
const GOOGLE_DOCS_CLIPBOARD_MARKER_PREFIX = "__ONHAND_GOOGLE_DOCS_SELECTION_PROBE__";
const BROWSER_SELECTION_CLIPBOARD_MARKER_PREFIX = "__ONHAND_BROWSER_SELECTION_PROBE__";
const GOOGLE_SCHOLAR_READER_EXTENSION_ID = "dahenjhkoodjbpjheillcadbppiidmhp";
const GOOGLE_SCHOLAR_READER_FRAME_PREFIX = `chrome-extension://${GOOGLE_SCHOLAR_READER_EXTENSION_ID}/reader.html`;
const NATIVE_CHROME_PDF_VIEWER_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";
const NATIVE_CHROME_PDF_VIEWER_PREFIX = `chrome-extension://${NATIVE_CHROME_PDF_VIEWER_EXTENSION_ID}/`;
// Firefox has no debugger API. Every debugger path has a scripting fallback
// that runs when the debugger fails, so stand in an API that rejects cleanly
// rather than throwing a TypeError on debuggerApi.
// Firefox exposes runtime.getBrowserInfo; Chromium browsers don't.
const IS_FIREFOX = typeof globalThis.browser?.runtime?.getBrowserInfo === "function";
const DEBUGGER_UNAVAILABLE_EVENT = Object.freeze({ addListener() {}, removeListener() {}, hasListener: () => false });
const debuggerApi =
	chrome.debugger ??
	Object.freeze({
		attach: async () => {
			throw new Error("This browser doesn't support the debugger API.");
		},
		detach: async () => {},
		sendCommand: async () => {
			throw new Error("This browser doesn't support the debugger API.");
		},
		getTargets: async () => [],
		onEvent: DEBUGGER_UNAVAILABLE_EVENT,
		onDetach: DEBUGGER_UNAVAILABLE_EVENT,
	});
const FONT_ASSET_PATHS = Object.freeze({
	newYorkRegular: "fonts/NewYork.woff2",
	newYorkItalic: "fonts/NewYorkItalic.woff2",
	ioskeleyRegular: "fonts/IoskeleyMono-Regular.woff2",
	ioskeleyBold: "fonts/IoskeleyMono-Bold.woff2",
	ioskeleyItalic: "fonts/IoskeleyMono-Italic.woff2",
});

let creatingOffscreenDocument = null;
let onhandBrowserRuntime = null;
// The sidebar polls fetch-state every 900ms while the panel is open; a fresh
// full-page capture per poll costs 50-700ms of renderer work on the active
// tab. Idle polls reuse a short-lived capture instead.
const FETCH_STATE_PAGE_CAPTURE_TTL_MS = 2500;
// How long an answer to the panel waits for a new capture. Most pages answer
// well inside this; one that does not must not hold the conversation back
// (panel-page-capture.js).
const FETCH_STATE_PAGE_CAPTURE_WAIT_MS = 250;
const panelPageCapture = createPanelPageCapture({
	capture: ({ windowId }) => handleCommand("capture_state", { windowId }),
	ttlMs: FETCH_STATE_PAGE_CAPTURE_TTL_MS,
	waitMs: FETCH_STATE_PAGE_CAPTURE_WAIT_MS,
});
const debuggerTaskChains = new Map();
const tabCommandTaskChains = new Map();
let operaToolbarHintTimer = null;

function log(...args) {
	console.log("[onhand-extension]", ...args);
}

// For a listener that tidies up what is kept in memory about a tab. Firefox
// starts a sleeping background for every event that a listener of its start-up
// takes, and without a filter that is every page load in every tab. A background
// that has just started remembers no tab, so there these are added before it
// first does: by the first command, or by the first page asked whether it has
// loaded (pageArrival), which a change of theme and the PDF viewer also do.
const tidyListenersToAdd = [];
function tidyOnTabEvent(event, listener, firefoxFilter) {
	if (IS_FIREFOX) tidyListenersToAdd.push(() => event.addListener(listener, ...(firefoxFilter ? [firefoxFilter] : [])));
	else event.addListener(listener);
}
function addTidyListeners() {
	for (const addListener of tidyListenersToAdd.splice(0)) addListener();
}

function getOnhandBrowserRuntime() {
	if (!onhandBrowserRuntime) {
		onhandBrowserRuntime = createOnhandBrowserRuntime({
			runCommand: (name, args = {}) => handleCommand(name, args),
			snapshotState,
			log,
			notifyAuthProgress: (event) => {
				chrome.runtime
					.sendMessage({
						type: "browser-runtime:auth-progress",
						...event,
					})
					.catch(() => {});
			},
			extensionVersion: chrome.runtime.getManifest().version,
			runtimeRevision: ONHAND_EXTENSION_RUNTIME_REVISION,
			// A page that draws itself again after loading drops the highlights
			// made before: they are looked for at these times and put back.
			keepMarksChecksMs: [1500, 4000, 8000],
			getInstallType: async () => (await chrome.management.getSelf())?.installType || "",
			onPromptFinished: (event) => {
				void recordAnsweredQuestion(event).catch((error) => log("Could not count the answered question", error?.message || String(error)));
			},
			// Signed in to an Onhand account, this browser gets Onhand Free's
			// higher daily limit: its requests carry a signature, never its key.
			getFreeTierAccountHeader: async () => globalThis.OnhandConnector.usageHeader(await connectorAccount()),
			// Says only that something changed. An open side panel asks for its
			// state then (sidebar.js: noteStateChange); with none open, no one hears it.
			onSidebarStateChanged: ({ now }) => {
				chrome.runtime.sendMessage({ type: "sidebar:state-changed", now }).catch(() => {});
			},
			// Firefox stops a background that has made no extension call for 30 s,
			// and one that waits for a model makes none. Chrome has the offscreen
			// page's heartbeat instead (offscreen.js).
			stayAwake: IS_FIREFOX ? () => void chrome.runtime.getPlatformInfo().catch(() => {}) : undefined,
		});
	}
	return onhandBrowserRuntime;
}

function configureSidePanelActionClick() {
	if (!chrome.sidePanel?.setPanelBehavior) return;
	chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error) => {
		log("Could not configure side panel action behavior", error?.message || String(error));
	});
}

// Firefox shows the manifest's sidebar_action panel through browser.sidebarAction,
// and only in response to a user action, so the toolbar click toggles it before
// awaiting anything.
function getFirefoxSidebarAction() {
	const sidebarAction = globalThis.browser?.sidebarAction;
	return typeof sidebarAction?.toggle === "function" ? sidebarAction : null;
}

function getOperaSidebarAction() {
	return globalThis.opr?.sidebarAction || null;
}

function configureOperaSidebarAction() {
	const sidebarAction = getOperaSidebarAction();
	if (!sidebarAction) return;
	try {
		sidebarAction.setTitle?.({ title: "Onhand" });
	} catch (error) {
		log("Could not configure Opera sidebar title", error?.message || String(error));
	}
	try {
		sidebarAction.setPanel?.({ panel: ONHAND_SIDEBAR_PANEL_PATH });
	} catch (error) {
		log("Could not configure Opera sidebar panel", error?.message || String(error));
	}
	chrome.action.setTitle({ title: OPERA_TOOLBAR_ACTION_TITLE }).catch((error) => {
		log("Could not configure Opera toolbar action title", error?.message || String(error));
	});
	chrome.action.setPopup({ popup: OPERA_TOOLBAR_POPUP_PATH }).catch((error) => {
		log("Could not configure Opera toolbar action popup", error?.message || String(error));
	});
}

function restrictStorageToTrustedContexts() {
	if (!chrome.storage?.local?.setAccessLevel) return;
	chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch((error) => {
		log("Could not restrict extension storage access", error?.message || String(error));
	});
}

async function hashFreeTierToken(token) {
	const compact = String(token || "").replace(/\s+/g, " ").trim().slice(0, 512);
	if (!compact) return "";
	const bytes = new TextEncoder().encode(compact);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("")
		.slice(0, 32);
}

async function freeTierBypassState(action = "status") {
	const stored = await chrome.storage.local.get({
		[ONHAND_FREE_TOKEN_STORAGE_KEY]: "",
		[ONHAND_FREE_QUOTA_BYPASS_STORAGE_KEY]: "",
		[ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT_STORAGE_KEY]: "",
	});
	const token = String(stored[ONHAND_FREE_TOKEN_STORAGE_KEY] || "");
	const expiresAt = String(stored[ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT_STORAGE_KEY] || "").trim();
	const expiresAtMs = expiresAt ? Date.parse(expiresAt) : NaN;
	const expired = Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
	return {
		ok: true,
		action,
		enabled: String(stored[ONHAND_FREE_QUOTA_BYPASS_STORAGE_KEY] || "").trim().length >= ONHAND_FREE_QUOTA_BYPASS_MIN_LENGTH && !expired,
		expiresAt,
		expired,
		hasFreeTierToken: Boolean(token),
		deviceHash: await hashFreeTierToken(token),
	};
}

function initializeExtensionSurface() {
	restrictStorageToTrustedContexts();
	getOnhandBrowserRuntime()
		.startErrorReporting()
		.catch((error) => log("Could not start error reporting", error?.message || String(error)));
	// Diagnostics an earlier run could not deliver, then today's "still installed" event.
	getOnhandBrowserRuntime()
		.sendQueuedDiagnostics()
		.catch(() => {})
		.then(() => trackActiveDay())
		.catch((error) => log("Could not record the active day", error?.message || String(error)));
	getOnhandBrowserRuntime()
		.prepareSessions()
		.catch((error) => log("Could not read the sessions ahead", error?.message || String(error)));
	configureSidePanelActionClick();
	configureOperaSidebarAction();
	ensureOffscreenDocument().catch((error) => {
		log("Could not initialize offscreen runtime document", error?.message || String(error));
	});
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function getExtensionFontUrls() {
	return Object.fromEntries(Object.entries(FONT_ASSET_PATHS).map(([key, path]) => [key, chrome.runtime.getURL(path)]));
}

// Light unless the reader picked Dark or System in the sidebar's Theme menu.
const ONHAND_DEFAULT_THEME = "light";

function normalizeOnhandTheme(value) {
	const theme = String(value || ONHAND_DEFAULT_THEME).toLowerCase();
	return ONHAND_THEME_VALUES.has(theme) ? theme : ONHAND_DEFAULT_THEME;
}

async function getOnhandThemePreference() {
	try {
		const stored = await chrome.storage.local.get({ [ONHAND_THEME_STORAGE_KEY]: ONHAND_DEFAULT_THEME });
		return normalizeOnhandTheme(stored[ONHAND_THEME_STORAGE_KEY]);
	} catch {
		return ONHAND_DEFAULT_THEME;
	}
}

async function ensureOffscreenDocument() {
	if (!chrome.offscreen?.createDocument) return;

	const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
	const existingContexts = await chrome.runtime.getContexts({
		contextTypes: ["OFFSCREEN_DOCUMENT"],
		documentUrls: [offscreenUrl],
	});

	if (existingContexts.length > 0) {
		return;
	}

	if (creatingOffscreenDocument) {
		await creatingOffscreenDocument;
		return;
	}

	creatingOffscreenDocument = chrome.offscreen
		.createDocument({
			url: OFFSCREEN_DOCUMENT_PATH,
			reasons: ["WORKERS", "CLIPBOARD"],
			justification: "Maintain the Onhand browser runtime and recover selected Google Docs text in Chrome MV3.",
		})
		.finally(() => {
			creatingOffscreenDocument = null;
		});

	await creatingOffscreenDocument;
}

async function getSidebarWindowStates() {
	const stored = await chrome.storage.local.get({ [SIDEBAR_WINDOW_STATES_KEY]: {} });
	return stored[SIDEBAR_WINDOW_STATES_KEY] || {};
}

async function setSidebarWindowOpen(windowId, open) {
	if (typeof windowId !== "number") return;
	const states = await getSidebarWindowStates();
	if (open) {
		states[String(windowId)] = true;
	} else {
		delete states[String(windowId)];
	}
	await chrome.storage.local.set({ [SIDEBAR_WINDOW_STATES_KEY]: states });
}

async function isSidebarOpenForWindow(windowId) {
	if (typeof windowId !== "number") return false;
	const states = await getSidebarWindowStates();
	return Boolean(states[String(windowId)]);
}

async function resolveSidebarWindowId(args = {}) {
	if (typeof args.windowId === "number") return args.windowId;
	const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
	if (typeof activeTab?.windowId === "number") return activeTab.windowId;
	const windowInfo = await chrome.windows.getLastFocused();
	return windowInfo?.id ?? null;
}

async function resolveSidebarMessageWindowId(message, sender) {
	if (typeof message?.windowId === "number") return message.windowId;
	if (typeof sender?.tab?.windowId === "number") return sender.tab.windowId;
	try {
		return await resolveSidebarWindowId({});
	} catch {
		return null;
	}
}

async function openSidebarForWindow(windowId) {
	if (typeof windowId !== "number") {
		throw new Error("No browser window is available for the Onhand sidebar.");
	}
	if (!chrome.sidePanel?.open && getOperaSidebarAction()) {
		return await handleOperaToolbarAction(windowId);
	}
	const firefoxSidebarAction = chrome.sidePanel?.open ? null : getFirefoxSidebarAction();
	if (firefoxSidebarAction) {
		try {
			await firefoxSidebarAction.open();
		} catch (error) {
			const message = error?.message || String(error);
			if (/user input|user action/i.test(message)) {
				throw new Error("Firefox only opens the sidebar from a click. Click the Onhand toolbar button.");
			}
			throw error;
		}
		await setSidebarWindowOpen(windowId, true);
		return { windowId, open: true };
	}
	if (!chrome.sidePanel?.open) {
		throw new Error("This browser does not expose a native side panel API for Onhand.");
	}
	try {
		await chrome.sidePanel.open({ windowId });
	} catch (error) {
		const message = error?.message || String(error);
		if (/user gesture|may only be called/i.test(message)) {
			throw new Error("Chrome blocked auto-opening the side panel. Click the Onhand extension icon once.");
		}
		throw error;
	}
	await setSidebarWindowOpen(windowId, true);
	return { windowId, open: true };
}

function createQuickOpenRequest(windowId) {
	const randomId =
		typeof globalThis.crypto?.randomUUID === "function"
			? globalThis.crypto.randomUUID()
			: `quick-open-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	return {
		id: randomId,
		windowId,
		createdAt: Date.now(),
	};
}

async function requestSidebarQuickOpen(windowId, extra = {}) {
	const request = { ...createQuickOpenRequest(windowId), ...extra };
	await chrome.storage.local.set({ [SIDEBAR_QUICK_OPEN_REQUEST_KEY]: request });
	for (const delayMs of SIDEBAR_QUICK_OPEN_RETRY_DELAYS_MS) {
		setTimeout(() => {
			chrome.runtime
				.sendMessage({
					type: "sidebar:quick-open",
					request,
				})
				.catch(() => {});
		}, delayMs);
	}
	return request;
}

async function showOperaToolbarInstruction(tabId) {
	if (operaToolbarHintTimer) {
		clearTimeout(operaToolbarHintTimer);
		operaToolbarHintTimer = null;
	}
	const details = typeof tabId === "number" ? { tabId } : {};
	try {
		await chrome.action.setTitle?.({
			...details,
			title: "Use the Onhand button in Opera's left sidebar",
		});
		await chrome.action.setBadgeText?.({
			...details,
			text: OPERA_TOOLBAR_HINT_BADGE_TEXT,
		});
		await chrome.action.setBadgeBackgroundColor?.({
			...details,
			color: "#4f46e5",
		});
	} catch (error) {
		log("Could not show Opera toolbar sidebar hint", error?.message || String(error));
	}
	operaToolbarHintTimer = setTimeout(() => {
		Promise.all([
			chrome.action.setTitle?.({ ...details, title: OPERA_TOOLBAR_ACTION_TITLE }),
			chrome.action.setBadgeText?.({ ...details, text: "" }),
		]).catch((error) => {
			log("Could not clear Opera toolbar sidebar hint", error?.message || String(error));
		});
		operaToolbarHintTimer = null;
	}, OPERA_TOOLBAR_HINT_DURATION_MS);
}

async function handleOperaToolbarAction(windowId, tabId) {
	await showOperaToolbarInstruction(tabId);
	return {
		windowId,
		open: false,
		surface: "opera-sidebar-instructions",
	};
}

async function closeSidebarForWindow(windowId) {
	if (typeof windowId !== "number") return { windowId, open: false };
	if (chrome.sidePanel?.close) {
		await chrome.sidePanel.close({ windowId });
	}
	await setSidebarWindowOpen(windowId, false);
	return { windowId, open: false };
}

// What a page needs to decide whether a mark placed during an answer may move
// it (decidePageMove, in the page toolkit and in the PDF viewer). The tab whose
// selected text the question was about is told to stay where the reader is.
function pageMoveForTab(pageMove, tab) {
	const turn = typeof pageMove?.turn === "string" ? pageMove.turn.slice(0, 80) : "";
	if (!turn) return {};
	const since = Number(pageMove.since);
	return {
		pageMove: {
			turn,
			since: Number.isFinite(since) ? since : 0,
			...(Number(pageMove.stillTabId) === tab?.id ? { still: true } : {}),
		},
	};
}

function simplifyTab(tab) {
	return {
		id: tab.id,
		windowId: tab.windowId,
		index: tab.index,
		active: Boolean(tab.active),
		pinned: Boolean(tab.pinned),
		audible: Boolean(tab.audible),
		muted: Boolean(tab.mutedInfo?.muted),
		title: tab.title || "",
		url: tab.url || "",
		status: tab.status || "unknown",
		discarded: Boolean(tab.discarded),
	};
}

function simplifyWindow(windowInfo) {
	return {
		id: windowInfo.id,
		focused: Boolean(windowInfo.focused),
		type: windowInfo.type,
		state: windowInfo.state,
		// nextUrl: where the tab is going, while that page has not answered.
		tabs: (windowInfo.tabs || []).map((tab) => ({ ...simplifyTab(tab), ...(tab.pendingUrl ? { nextUrl: tab.pendingUrl } : {}) })),
	};
}

async function snapshotState(args = {}) {
	const requestedWindowId = typeof args.windowId === "number" && Number.isFinite(args.windowId) ? args.windowId : undefined;
	const windows = await chrome.windows.getAll({ populate: true });
	const focusedWindow = windows.find((windowInfo) => windowInfo.focused);
	const visibleWindows = requestedWindowId === undefined ? windows : windows.filter((windowInfo) => windowInfo.id === requestedWindowId);
	return {
		capturedAt: Date.now(),
		focusedWindowId: focusedWindow?.id ?? null,
		windows: visibleWindows.map(simplifyWindow),
	};
}

async function focusTab(tabId) {
	const tab = await chrome.tabs.get(tabId);
	if (typeof tab.windowId === "number") {
		await chrome.windows.update(tab.windowId, { focused: true });
	}
	await chrome.tabs.update(tabId, { active: true });
	return await chrome.tabs.get(tabId);
}

// Memory Saver discards background tabs (status "unloaded"), and a tab opened
// moments ago can still be loading with only a pendingUrl. Page commands on
// either failed: a discarded tab timed out its evaluate after 9 s, and a
// loading tab was refused as not being a web page. Reload a discarded tab in
// place (it stays in the background) and wait for either to finish loading.
const TAB_WAKE_TIMEOUT_MS = 10000;

// A tab whose address has been asked for and has not answered: a reload over
// a connection that just changed (a reader whose VPN moved country), or a
// site that is down. Commands sent to it each waited out their own limit, one
// after another: a question on such a PDF tab took 137 s to say it could not
// read the tab, and the open step alone 95 s (measured 2026-11-29). Once one
// command has waited out a limit there, the tab is remembered, and the next
// ones are refused at once until its site answers.
const TAB_STILL_LOADING_MESSAGE =
	"This tab is still loading: its site has not answered, so nothing in it can be opened, read or marked yet. Do not call tools on this tab again this turn. If the question needs this tab, tell the user it has not finished loading and to check their connection or reload the tab, then ask again.";
const STUCK_PENDING_TAB_MEMORY_MS = 60000;
const STUCK_PENDING_TAB_MIN_WAIT_MS = 4000;
const stuckPendingTabs = new Map();

// A tab that has asked its site for a page and has nothing from it yet.
// Chromium names the address it is waiting for (pendingUrl). Firefox has no
// such field: there, a tab waiting for its first page is a blank page that is
// still loading.
function tabNavigationIsPending(tab) {
	if (tab?.status !== "loading") return false;
	if (/^https?:\/\//i.test(String(tab.pendingUrl || ""))) return true;
	return tab.pendingUrl === undefined && (!tab.url || tab.url === "about:blank");
}

function pendingTabAddress(tab) {
	return String(tab?.pendingUrl || "").split("#")[0];
}

function tabIsStuckPending(tab) {
	const stuck = stuckPendingTabs.get(tab?.id);
	if (!stuck) return false;
	if (tabNavigationIsPending(tab) && pendingTabAddress(tab) === stuck.address && Date.now() - stuck.at < STUCK_PENDING_TAB_MEMORY_MS) return true;
	stuckPendingTabs.delete(tab?.id);
	return false;
}

function markTabStuckPending(tab) {
	if (!tabNavigationIsPending(tab)) return false;
	if (stuckPendingTabs.size > 200) stuckPendingTabs.clear();
	stuckPendingTabs.set(tab.id, { address: pendingTabAddress(tab), at: Date.now() });
	return true;
}

async function refuseStuckPendingTab(tabId, options = {}) {
	if (options.allowStuckPendingTab === true || !stuckPendingTabs.has(tabId)) return;
	if (tabIsStuckPending(await chrome.tabs.get(tabId).catch(() => null))) throw new Error(TAB_STILL_LOADING_MESSAGE);
}

function tabIsAsleep(tab) {
	return Boolean(tab?.discarded) || tab?.status === "unloaded";
}

// Waits for the page of a tab that was already open. The browser loads a
// sleeping tab only when it is shown: waiting for one in the background without
// reloading it ran out the whole limit (15 s) and returned it still asleep.
async function waitForOpenTab(tab, timeoutMs) {
	if (tabIsAsleep(tab)) {
		if (IS_FIREFOX) return await wakeTabInFirefox(tab, timeoutMs);
		log("Reloading a discarded tab", tab.id);
		await chrome.tabs.reload(tab.id);
	}
	return await waitForTabComplete(tab.id, timeoutMs);
}

// A reload in Firefox keeps what the reader typed in the sleeping page, and its
// place in it, as a click on the tab does. The tab then reads "complete" at its
// address twice: blank, and once its page is there. Only the end of the load
// tells the two apart. A tab that an extension opened blank, and sent to its
// address later, can end as a blank page: that one is committed after the
// address. It is sent to its address, in place of the history entry it is on.
async function wakeTabInFirefox(tab, timeoutMs) {
	const canBeSent = isHttpLikeUrl(tab.url) || isOwnExtensionPdfViewerUrl(tab.url);
	// Reader view, and other pages that Onhand cannot read.
	if (!canBeSent && !isFileUrl(tab.url)) return tab;
	log("Reloading a discarded tab", tab.id);
	const startedAt = Date.now();
	// A tab that is blank before its address is committed is not restored yet: a
	// slow computer needs seconds. Sent then, it would lose what the reader typed.
	let atAddress = false;
	let blankAfter = false;
	const onCommit = ({ tabId, frameId, url }) => {
		if (tabId !== tab.id || frameId !== 0) return;
		blankAfter = atAddress && url === "about:blank";
		if (url !== "about:blank") atAddress = true;
	};
	let ended = false;
	const onEnd = (details) => {
		if (details.tabId === tab.id && details.frameId === 0 && details.url !== "about:blank" && details.error !== FIREFOX_NAVIGATION_DROPPED) ended = true;
	};
	// A page that could not be opened is blank before its error page shows.
	const showsPage = ({ url }) => ended && url !== "about:blank";
	const leftBlank = ({ url }) => canBeSent && !ended && blankAfter && url === "about:blank";
	const { onCommitted, onCompleted, onErrorOccurred } = chrome.webNavigation;
	onCommitted.addListener(onCommit);
	onCompleted.addListener(onEnd);
	onErrorOccurred.addListener(onEnd);
	try {
		await chrome.tabs.reload(tab.id);
		const opened = await waitForTabComplete(tab.id, timeoutMs, { showing: (current) => showsPage(current) || leftBlank(current) });
		if (!leftBlank(opened)) return opened;
		await chrome.tabs.update(tab.id, { url: tab.url, loadReplace: true });
		return await waitForTabComplete(tab.id, timeoutMs - (Date.now() - startedAt), { showing: showsPage });
	} finally {
		onCommitted.removeListener(onCommit);
		onCompleted.removeListener(onEnd);
		onErrorOccurred.removeListener(onEnd);
	}
}

async function wakeTabForPageCommand(tab) {
	const unloaded = tabIsAsleep(tab);
	const stillOpening = tab?.status === "loading" && (Boolean(tab.pendingUrl) || !tab.url || tab.url === "about:blank");
	if (!tab?.id || (!unloaded && !stillOpening) || (unloaded && !tab.url)) return tab;
	// Already found waiting on its site: the command is refused, not waited for.
	if (tabIsStuckPending(tab)) return tab;
	const opened = await waitForOpenTab(tab, TAB_WAKE_TIMEOUT_MS);
	// The viewer is open before its PDF is, and has nothing to read until then.
	// In Chrome the command itself waits for it.
	if (IS_FIREFOX && unloaded && isOwnExtensionPdfViewerUrl(opened.url)) {
		const pdfUrl = extractPdfSourceUrlFromViewerLikeUrl(opened.url);
		await safeWaitForOnhandPdfViewerReady(opened.id, TAB_WAKE_TIMEOUT_MS, pdfUrl, { spentMs: 0, signal: AbortSignal.timeout(TAB_WAKE_TIMEOUT_MS) });
	}
	return opened;
}

// loadsTab: the command shows the tab or sends it to another address, which
// loads it. A tab found by its title is then not woken first.
async function resolveTargetTab(args = {}, { loadsTab = false } = {}) {
	if (typeof args.tabId === "number") {
		return await wakeTabForPageCommand(await chrome.tabs.get(args.tabId));
	}

	const titleNeedle = String(args.titleContains || "").trim().toLowerCase();
	const urlNeedle = String(args.urlContains || "").trim().toLowerCase();
	const windowId = typeof args.windowId === "number" && Number.isFinite(args.windowId) ? args.windowId : undefined;
	if (titleNeedle || urlNeedle) {
		const scopedWindowId = windowId === undefined ? (await chrome.windows.getLastFocused())?.id : windowId;
		const tabs = await chrome.tabs.query(scopedWindowId === undefined ? { active: true, lastFocusedWindow: true } : { windowId: scopedWindowId });
		const matches = tabs.filter((tab) => {
			const titleMatches = !titleNeedle || String(tab.title || "").toLowerCase().includes(titleNeedle);
			const urlMatches = !urlNeedle || String(tab.url || "").toLowerCase().includes(urlNeedle);
			return tab.id && titleMatches && urlMatches;
		});
		if (!matches.length) {
			throw new Error(`No tab matched ${titleNeedle ? `title "${args.titleContains}"` : ""}${titleNeedle && urlNeedle ? " and " : ""}${urlNeedle ? `URL "${args.urlContains}"` : ""}`);
		}
		const match = matches.find((tab) => tab.active) || matches[0];
		if (loadsTab) return match;
		const tab = await wakeTabForPageCommand(match);
		// Its site did not answer: the command is refused, not waited for again.
		if (tabIsAsleep(match)) markTabStuckPending(tab);
		return tab;
	}

	const [tab] = await chrome.tabs.query(
		windowId === undefined ? { active: true, lastFocusedWindow: true } : { active: true, windowId },
	);
	if (!tab?.id) {
		throw new Error("No active tab found");
	}
	return tab;
}

function hasTabMatchSelector(args = {}) {
	return Boolean(String(args.titleContains || "").trim() || String(args.urlContains || "").trim());
}

async function resolveReadTargetTab(args = {}) {
	if (hasTabMatchSelector(args)) {
		throw new Error(
			"Reading page content by titleContains or urlContains is not supported. Omit the selector to read the active tab, or call browser_list_tabs and pass that tab's exact tabId.",
		);
	}
	return await resolveTargetTab(args);
}

function isDebuggerAttachConflict(error) {
	return /another debugger|already attached/i.test(error?.message || String(error));
}

// The debugger could not be used at all, which is not the same as a step
// failing inside it. Chrome answers "Cannot attach to this target." on every
// tab when developer tools are turned off by whoever manages the device (a
// school Chromebook), another debugger can already hold the tab, and Firefox
// has no debugger. A step that ends here is treated as it is where the
// debugger is absent: another route runs it, or the error of the route that
// did run is the one reported.
function isDebuggerUnavailableError(error) {
	return /Cannot attach to this target|doesn't support the debugger API|another debugger|already attached/i.test(error?.message || String(error));
}

// A page's own policy refused script given as text ("unsafe-eval" missing
// from its Content-Security-Policy, or Trusted Types required).
function isEvaluationRefusedByPage(error) {
	return /unsafe-eval|Content Security Policy|Trusted ?(?:Type|Script)|call to eval\(\) blocked/i.test(error?.message || String(error));
}

function isRestrictedScriptingError(error) {
	return /Cannot access contents of url|chrome-error:\/\/chromewebdata|Cannot access a chrome:\/\/ URL|Cannot access a chrome-extension:\/\/ URL|Cannot access a file:\/\/ URL|The extensions gallery cannot be scripted|Missing host permission/i.test(
		error?.message || String(error),
	);
}

function describeTabForError(tab) {
	return tab?.title || tab?.url || `tab ${tab?.id || "(unknown)"}`;
}

function isFileUrl(value) {
	try {
		return new URL(String(value || "")).protocol === "file:";
	} catch {
		return false;
	}
}

function localFileAccessMessage(tab, error = null) {
	if (IS_FIREFOX) {
		const firefoxSuffix = error ? ` Firefox reported: ${error?.message || String(error)}` : "";
		return `This is a local file tab. Firefox doesn't let extensions read files on your computer, so Onhand can't open it. Serve the file over localhost and open the http://localhost URL instead.${firefoxSuffix}`;
	}
	const suffix = error ? ` Chrome reported: ${error?.message || String(error)}` : "";
	return `This is a local file tab. Onhand can read files on your computer only after you allow it: click "Allow access to local files" in Onhand's options (or open chrome://extensions, find Onhand and turn on "Allow access to file URLs"), then reload this tab. A local PDF can also be opened without that: choose Open PDF in Onhand's menu and pick the file.${suffix}`;
}

async function isAllowedFileSchemeAccess() {
	try {
		return await new Promise((resolve) => chrome.extension.isAllowedFileSchemeAccess((allowed) => resolve(Boolean(allowed))));
	} catch {
		return false;
	}
}

// pdf-viewer.html is web-accessible, so any site can open it with a
// url=file:/// parameter. The viewer therefore refuses to read local bytes
// unless the launch was granted by this background (handoff or session
// restore). Grants are one-shot per file URL with a short TTL, then
// remembered per tab (chrome.storage.session) so in-tab reloads keep working.
const ONHAND_PDF_VIEWER_FILE_GRANT_TTL_MS = 2 * 60 * 1000;
const ONHAND_PDF_VIEWER_FILE_AUTH_STORAGE_KEY = "onhand:pdf-viewer-file-auth";
const pendingOnhandPdfViewerFileGrants = new Map();

// Credentialed retries need the same trust boundary as local-file reads.
// pdf-viewer.html is web-accessible, so never let an arbitrary page turn it
// into an authenticated cross-origin fetcher. A retry is allowed only for the
// exact HTTPS source + tab pair that this background explicitly handed off,
// and the authorization is remembered only for that viewer tab's reloads, and
// for as long as that viewer's own download goes on.
const ONHAND_PDF_VIEWER_CREDENTIAL_GRANT_TTL_MS = 2 * 60 * 1000;
const ONHAND_PDF_VIEWER_CREDENTIAL_AUTH_STORAGE_KEY = "onhand:pdf-viewer-credential-auth";
const pendingOnhandPdfViewerCredentialGrants = new Map();
const ONHAND_AUTHENTICATED_PDF_MAX_BYTES = 24 * 1024 * 1024;
// How long the reader's own tab may take to hand over a PDF it is signed in
// for. Some sites build the file afresh for every request and let the browser
// keep no copy: a Gradescope graded copy (no-store, 5.8 MB) sent its first
// byte after 10.7 s, and at 10 s the viewer gave up on a PDF the tab was showing.
const ONHAND_AUTHENTICATED_PDF_LOAD_TIMEOUT_MS = 45000;
// While the viewer says the file is still coming from its site, whoever
// waits for the viewer waits this long before calling it failed.
const ONHAND_PDF_VIEWER_SLOW_SITE_READY_TIMEOUT_MS = 70000;
// While a PDF's bytes keep coming the wait goes on too, and ends this long
// after the last of them.
const ONHAND_PDF_VIEWER_QUIET_DOWNLOAD_MS = 10000;
// One answer waits this long for PDFs that don't arrive, all of them together:
// less when their size is unknown, as nobody can say then whether it is worth
// it. After that each PDF gets a moment, or the usual wait if it will do.
const ONHAND_PDF_DOWNLOADS_WAIT_MS = 70000;
const ONHAND_PDF_DOWNLOADS_OF_UNKNOWN_SIZE_WAIT_MS = 30000;
const ONHAND_PDF_DOWNLOAD_LEAST_WAIT_MS = 5000;
const ONHAND_PDF_VIEWER_FETCHING_FROM_SITE_ATTRIBUTE = "data-onhand-pdf-fetching-from-site";
const ONHAND_AUTHENTICATED_PDF_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const ONHAND_SAVED_PDF_COPY_STEP_TIMEOUT_MS = 4000;

function isHttpsUrl(value) {
	try {
		return new URL(String(value || "")).protocol === "https:";
	} catch {
		return false;
	}
}

function onhandPdfViewerCredentialGrantKey(tabId, pdfUrl) {
	const key = stripUrlHash(String(pdfUrl || ""));
	return typeof tabId === "number" && key && isHttpsUrl(key) ? `${tabId}:${key}` : "";
}

function grantOnhandPdfViewerCredentialedSource(tabId, pdfUrl) {
	const grantKey = onhandPdfViewerCredentialGrantKey(tabId, pdfUrl);
	if (!grantKey) return;
	pendingOnhandPdfViewerCredentialGrants.set(grantKey, Date.now() + ONHAND_PDF_VIEWER_CREDENTIAL_GRANT_TTL_MS);
	if (pendingOnhandPdfViewerCredentialGrants.size > 32) {
		const now = Date.now();
		for (const [key, expiresAt] of pendingOnhandPdfViewerCredentialGrants) {
			if (expiresAt < now) pendingOnhandPdfViewerCredentialGrants.delete(key);
		}
	}
}

async function authorizeOnhandPdfViewerCredentialedSource(sender, pdfUrl, stillDownloading = false) {
	const senderUrl = String(sender?.url || "");
	if (!isOwnExtensionPdfViewerUrl(senderUrl)) return false;
	const grantKey = onhandPdfViewerCredentialGrantKey(sender?.tab?.id, pdfUrl);
	if (!grantKey) return false;
	let remembered = {};
	try {
		remembered =
			(await chrome.storage.session.get(ONHAND_PDF_VIEWER_CREDENTIAL_AUTH_STORAGE_KEY))?.[
				ONHAND_PDF_VIEWER_CREDENTIAL_AUTH_STORAGE_KEY
			] || {};
	} catch {}
	const rememberedAt = Number(remembered[grantKey] || 0);
	const allowed = rememberedAt && Date.now() - rememberedAt <= ONHAND_PDF_VIEWER_CREDENTIAL_GRANT_TTL_MS;
	if (allowed && !stillDownloading) return true;
	if (allowed) {
		remembered[grantKey] = Date.now();
		try {
			await chrome.storage.session.set({ [ONHAND_PDF_VIEWER_CREDENTIAL_AUTH_STORAGE_KEY]: remembered });
		} catch {}
		return true;
	}
	if (rememberedAt) {
		delete remembered[grantKey];
		try {
			await chrome.storage.session.set({ [ONHAND_PDF_VIEWER_CREDENTIAL_AUTH_STORAGE_KEY]: remembered });
		} catch {}
	}
	const expiresAt = pendingOnhandPdfViewerCredentialGrants.get(grantKey);
	if (!expiresAt || expiresAt < Date.now()) return false;
	pendingOnhandPdfViewerCredentialGrants.delete(grantKey);
	remembered[grantKey] = Date.now();
	try {
		await chrome.storage.session.set({ [ONHAND_PDF_VIEWER_CREDENTIAL_AUTH_STORAGE_KEY]: remembered });
	} catch {}
	return true;
}

function pdfUrlForAuthorizedViewerTab(tab) {
	const tabUrl = String(tab?.url || "");
	return isOnhandPdfViewerLikeUrl(tabUrl) ? extractPdfSourceUrlFromViewerLikeUrl(tabUrl) : stripUrlHash(tabUrl);
}

function decodeDebuggerStreamChunk(payload) {
	const data = String(payload?.data || "");
	if (!data) return new Uint8Array();
	if (payload?.base64Encoded) {
		const binary = atob(data);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
		return bytes;
	}
	return new TextEncoder().encode(data);
}

function encodeBytesAsBase64(bytes) {
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)));
	}
	return btoa(binary);
}

function looksLikePdfBytes(bytes) {
	const header = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(1024, bytes.byteLength)));
	return header.includes("%PDF-");
}

async function readDebuggerStream(send, handle) {
	const chunks = [];
	let byteLength = 0;
	try {
		while (true) {
			const payload = await send("IO.read", {
				handle,
				size: ONHAND_AUTHENTICATED_PDF_STREAM_CHUNK_BYTES,
			});
			const chunk = decodeDebuggerStreamChunk(payload);
			byteLength += chunk.byteLength;
			if (byteLength > ONHAND_AUTHENTICATED_PDF_MAX_BYTES) {
				throw new Error(`The protected PDF is larger than Onhand's ${Math.floor(ONHAND_AUTHENTICATED_PDF_MAX_BYTES / 1024 / 1024)} MB browser-context limit.`);
			}
			if (chunk.byteLength) chunks.push(chunk);
			if (payload?.eof) break;
		}
	} finally {
		try {
			await send("IO.close", { handle });
		} catch {}
	}
	const bytes = new Uint8Array(byteLength);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

async function loadAuthorizedPdfBytesFromTab(sender, pdfUrl, savedCopyOnly = false) {
	if (!(await authorizeOnhandPdfViewerCredentialedSource(sender, pdfUrl))) {
		throw new Error("The authenticated PDF retry was not authorized for this viewer tab.");
	}
	const tabId = sender?.tab?.id;
	if (typeof tabId !== "number") throw new Error("The authenticated PDF retry has no source tab.");
	const tab = await chrome.tabs.get(tabId);
	const trustedSourceUrl = pdfUrlForAuthorizedViewerTab(tab);
	if (stripUrlHash(trustedSourceUrl) !== stripUrlHash(pdfUrl)) {
		throw new Error("The authenticated PDF retry no longer matches the source tab.");
	}

	// Onhand's viewer laid over the PDF's own tab, rather than a viewer tab.
	const overPdfTab = isHttpLikeUrl(tab.url) && !isOnhandPdfViewerLikeUrl(tab.url);
	// A download link from a course site (a signed Gradescope link, a Canvas
	// file link) stops working after a while, though the tab still shows the
	// PDF: every new request is refused, and the reader saw "could not load
	// the PDF (HTTP 403)" over a PDF they had been reading. The browser kept
	// the file it loaded, so that copy is tried before the file host is asked
	// again, and once more, another way, after the file host refuses.
	const saved = overPdfTab ? await loadSavedPdfCopyFromTabDocument(tabId, pdfUrl) : { bytes: null, documentType: "" };
	let bytes = saved.bytes;
	if (!bytes && savedCopyOnly) throw new Error("The browser kept no copy of this PDF.");
	if (!bytes) {
		try {
			try {
				bytes = await loadPdfBytesThroughTabDebugger(tabId, pdfUrl);
			} catch (error) {
				// What the file host answered stands. Any other failure is the
				// debugger's own: Chrome would not attach it (developer tools are
				// turned off by whoever manages the device, as on a school
				// Chromebook; the tab holds another extension's frame, a PDF reader
				// or a password manager laid over the page), it was cut off part
				// way, or the browser has none (Firefox). The reader saw the
				// debugger's wording ("Cannot attach to this target.") where the PDF
				// should be. A web page can still ask for its own file, signed in
				// as the reader is; Onhand's own viewer tab has no such page.
				if (isPdfFileHostAnswer(error)) throw error;
				if (!isHttpLikeUrl(tab.url)) throw new Error(signedInPdfOutOfReachMessage());
				bytes = await loadPdfBytesFromTabDocument(tabId, pdfUrl);
			}
			if (!bytes.byteLength || !looksLikePdfBytes(bytes)) {
				throw new Error("The authenticated browser tab returned a non-PDF response.");
			}
		} catch (error) {
			if (!overPdfTab || !isRefusedPdfLoadError(error)) throw error;
			// Only a tab that is showing the PDF has a copy worth looking for.
			const showsPdf = !saved.documentType || saved.documentType === "application/pdf";
			bytes = showsPdf ? await loadSavedPdfCopyThroughSpareTab(tab, pdfUrl) : null;
			if (!bytes) throw new Error(refusedPdfLinkMessage(error, showsPdf));
		}
	}
	return {
		dataBase64: encodeBytesAsBase64(bytes),
		byteLength: bytes.byteLength,
	};
}

// The request reached the file host: it refused, sent too large a file, or
// took too long. Asking again another way would get the same answer.
function isPdfFileHostAnswer(error) {
	return /could not load the PDF|browser-context limit|Timed out (?:loading the PDF|waiting for debugger task)/.test(String(error?.message || error));
}

const SIGNED_IN_PDF_OUT_OF_REACH_MESSAGE_START = "This PDF needs your sign-in to its site";

// Said in the viewer and to the model, with the route that is left: laid over
// the PDF's own tab the viewer has that page to ask, and in Firefox, where the
// viewer is always its own tab, a file from the disk is one the reader chooses.
function signedInPdfOutOfReachMessage() {
	return IS_FIREFOX
		? `${SIGNED_IN_PDF_OUT_OF_REACH_MESSAGE_START}, and Firefox does not let Onhand load it with that sign-in. Download the PDF and open the downloaded file in Firefox, then ask again.`
		: `${SIGNED_IN_PDF_OUT_OF_REACH_MESSAGE_START}, and Onhand could not use that sign-in from its own viewer tab in this browser. Open the PDF in a tab by itself and ask again from there.`;
}

// The file host answered, and the answer was a refusal or not the PDF.
function isRefusedPdfLoadError(error) {
	return /could not load the PDF \(HTTP \d{3}\)|returned a non-PDF response/.test(String(error?.message || error));
}

const REFUSED_PDF_LINK_MESSAGE_START = "This PDF's link has stopped working";

function refusedPdfLinkMessage(error, showsPdf) {
	const status = /\(HTTP (\d{3})\)/.exec(String(error?.message || error))?.[1];
	const answer = status ? `the file host answered HTTP ${status}` : "the file host sent something other than the PDF";
	return showsPdf
		? `${REFUSED_PDF_LINK_MESSAGE_START} (${answer}) and the browser kept no copy Onhand could use. Download links often expire: open the PDF again from the page that links to it, then ask again.`
		: `This link did not return a PDF (${answer}). Download links often expire: reload the page that links to it and open the PDF from there.`;
}

// The copy the browser kept when the tab loaded this file, read by the tab's
// own document without a request leaving the browser. This reaches the copy
// of a PDF opened from its own site, a bookmark or a typed address. Never
// throws: no bytes when there is no such copy or the tab can't be scripted.
async function loadSavedPdfCopyFromTabDocument(tabId, pdfUrl) {
	try {
		const loaded = await requestPdfFromTabDocument(tabId, pdfUrl, true);
		const bytes = typeof loaded?.dataBase64 === "string" ? decodeBase64Bytes(loaded.dataBase64) : null;
		return {
			bytes: bytes?.byteLength && looksLikePdfBytes(bytes) ? bytes : null,
			documentType: String(loaded?.documentType || "").toLowerCase(),
		};
	} catch {
		return { bytes: null, documentType: "" };
	}
}

// The copy of a PDF opened by a link on another site (the course page) is
// filed by the browser where no request from the tab can reach it: only a
// page load of the same kind gets it back. So that load is repeated in a
// spare background tab and its answer read through the debugger before the
// tab shows it. It is made as a step through the tab's history, which takes
// a saved copy as it is: an ordinary load would ask the file host whether
// an old copy is still good, be refused, and lose the copy. Returns null
// when the browser has no copy.
async function loadSavedPdfCopyThroughSpareTab(sourceTab, pdfUrl) {
	if (!chrome.debugger) return null;
	let spareTabId = null;
	try {
		const spare = await chrome.tabs.create({
			url: "about:blank",
			active: false,
			windowId: typeof sourceTab?.windowId === "number" ? sourceTab.windowId : undefined,
			index: typeof sourceTab?.index === "number" ? sourceTab.index + 1 : undefined,
		});
		spareTabId = spare.id;
		return await withDebuggerTarget({ tabId: spareTabId }, async ({ target, send }) => {
			const waiting = new Set();
			const onEvent = (source, method, params) => {
				if (source.tabId !== target.tabId) return;
				for (const waiter of [...waiting]) {
					if (waiter.method !== method) continue;
					waiting.delete(waiter);
					waiter.resolve(params);
				}
			};
			const nextEvent = (method) => {
				const waiter = { method, resolve: null };
				const arrived = new Promise((resolve) => {
					waiter.resolve = resolve;
				});
				waiting.add(waiter);
				const event = withOperationTimeout(arrived, ONHAND_SAVED_PDF_COPY_STEP_TIMEOUT_MS, `Timed out waiting for ${method}.`);
				// Awaited below; a step that fails first must not leave it unhandled.
				event.catch(() => waiting.delete(waiter));
				return event;
			};
			// "*" and "?" are wildcards in a debugger URL pattern.
			const pattern = String(pdfUrl).replace(/[\\*?]/g, "\\$&");
			debuggerApi.onEvent.addListener(onEvent);
			try {
				await send("Page.enable");
				// Put the address into this tab's history without asking anyone
				// for it. Refused here, the tab lands on an error page, which the
				// browser asks for again when stepped back to, rather than
				// restoring the page from memory.
				await send("Fetch.enable", { patterns: [{ urlPattern: pattern, requestStage: "Request" }] });
				let paused = nextEvent("Fetch.requestPaused");
				await send("Runtime.evaluate", { expression: `location.assign(${JSON.stringify(String(pdfUrl))})` });
				const refusedHere = await paused;
				const landed = nextEvent("Page.frameNavigated");
				await send("Fetch.failRequest", { requestId: refusedHere.requestId, errorReason: "Failed" });
				await landed;
				await send("Fetch.disable");
				// Step back to the blank page and forward again, holding the answer.
				await send("Fetch.enable", { patterns: [{ urlPattern: pattern, requestStage: "Response" }] });
				const history = await send("Page.getNavigationHistory");
				const entries = Array.isArray(history?.entries) ? history.entries : [];
				const index = Number(history?.currentIndex);
				if (!(index > 0) || !entries[index]) return null;
				const left = nextEvent("Page.frameNavigated");
				await send("Page.navigateToHistoryEntry", { entryId: entries[index - 1].id });
				await left;
				paused = nextEvent("Fetch.requestPaused");
				// Answers only once the held request is let go.
				send("Page.navigateToHistoryEntry", { entryId: entries[index].id }).catch(() => {});
				const answer = await paused;
				try {
					if (answer.responseStatusCode !== 200) return null;
					const taken = await send("Fetch.takeResponseBodyAsStream", { requestId: answer.requestId });
					const bytes = await readDebuggerStream(send, taken.stream);
					return bytes.byteLength && looksLikePdfBytes(bytes) ? bytes : null;
				} finally {
					// The spare tab never shows or downloads the file.
					await send("Fetch.failRequest", { requestId: answer.requestId, errorReason: "Aborted" }).catch(() => {});
				}
			} finally {
				debuggerApi.onEvent.removeListener(onEvent);
			}
		});
	} catch (error) {
		// A file past the size limit is said as such; anything else is no copy.
		if (/browser-context limit/.test(String(error?.message || error))) throw error;
		log("No saved PDF copy through a spare tab", error?.message || String(error));
		return null;
	} finally {
		if (typeof spareTabId === "number") await chrome.tabs.remove(spareTabId).catch(() => {});
	}
}

function decodeBase64Bytes(dataBase64) {
	const binary = atob(dataBase64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

async function loadPdfBytesThroughTabDebugger(tabId, pdfUrl) {
	return await withDebugger(tabId, async ({ target, send }) => {
		await send("Page.enable");
		const frameTree = await send("Page.getFrameTree");
		const frameId = frameTree?.frameTree?.frame?.id;
		if (!frameId) throw new Error("Could not resolve the PDF tab's browser frame.");
		const loaded = await withOperationTimeout(
			debuggerApi.sendCommand(target, "Network.loadNetworkResource", {
				frameId,
				url: pdfUrl,
				options: {
					disableCache: false,
					includeCredentials: true,
				},
			}),
			ONHAND_AUTHENTICATED_PDF_LOAD_TIMEOUT_MS,
			"Timed out loading the PDF through its authenticated browser tab.",
		);
		const resource = loaded?.resource || {};
		if (!resource.success || !resource.stream) {
			throw new Error(
				`The authenticated browser tab could not load the PDF${resource.httpStatusCode ? ` (HTTP ${resource.httpStatusCode})` : resource.netErrorName ? ` (${resource.netErrorName})` : ""}.`,
			);
		}
		return await readDebuggerStream(send, resource.stream);
		// The wait for the site's first byte, then the read of the file.
	}, ONHAND_AUTHENTICATED_PDF_LOAD_TIMEOUT_MS + 30000);
}

// The same request made by the tab's own document, for tabs the debugger
// can't attach to. The tab is showing this address, so the request is to its
// own site and carries the reader's sign-in.
async function loadPdfBytesFromTabDocument(tabId, pdfUrl) {
	const loaded = await requestPdfFromTabDocument(tabId, pdfUrl, false);
	if (loaded?.tooLarge) {
		throw new Error(`The protected PDF is larger than Onhand's ${Math.floor(ONHAND_AUTHENTICATED_PDF_MAX_BYTES / 1024 / 1024)} MB browser-context limit.`);
	}
	if (typeof loaded?.dataBase64 !== "string") {
		throw new Error(`The authenticated browser tab could not load the PDF${loaded?.error ? ` (${loaded.error})` : ""}.`);
	}
	return decodeBase64Bytes(loaded.dataBase64);
}

// The tab's own document asks for its file. With savedCopyOnly the browser
// answers from the copy it kept or not at all; otherwise it prefers that copy
// and asks the file host when it has none.
async function requestPdfFromTabDocument(tabId, pdfUrl, savedCopyOnly) {
	return await withOperationTimeout(
		executeScriptInTab(
			tabId,
			async (url, maxBytes, savedOnly) => {
				const documentType = String(document.contentType || "");
				try {
					// The tab has usually just loaded this file, and a download link
					// that works once would refuse a second request: take the copy
					// the browser kept when it has one.
					const response = await fetch(
						url,
						savedOnly ? { credentials: "include", cache: "only-if-cached", mode: "same-origin" } : { credentials: "include", cache: "force-cache" },
					);
					if (!response.ok) return { documentType, error: `HTTP ${response.status}` };
					const bytes = new Uint8Array(await response.arrayBuffer());
					if (bytes.byteLength > maxBytes) return { documentType, tooLarge: true };
					let binary = "";
					for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
						binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.byteLength, offset + 0x8000)));
					}
					return { documentType, dataBase64: btoa(binary) };
				} catch (error) {
					return { documentType, error: String(error?.message || error) };
				}
			},
			[pdfUrl, ONHAND_AUTHENTICATED_PDF_MAX_BYTES, savedCopyOnly === true],
		),
		ONHAND_AUTHENTICATED_PDF_LOAD_TIMEOUT_MS,
		"Timed out loading the PDF through its authenticated browser tab.",
	);
}

function grantOnhandPdfViewerFileSource(fileUrl) {
	const key = stripUrlHash(String(fileUrl || ""));
	if (!key || !isFileUrl(key)) return;
	pendingOnhandPdfViewerFileGrants.set(key, Date.now() + ONHAND_PDF_VIEWER_FILE_GRANT_TTL_MS);
	if (pendingOnhandPdfViewerFileGrants.size > 32) {
		const now = Date.now();
		for (const [grantKey, expiresAt] of pendingOnhandPdfViewerFileGrants) {
			if (expiresAt < now) pendingOnhandPdfViewerFileGrants.delete(grantKey);
		}
	}
}

async function authorizeOnhandPdfViewerFileSource(sender, fileUrl) {
	const senderUrl = String(sender?.url || "");
	if (!isOwnExtensionPdfViewerUrl(senderUrl)) return false;
	const key = stripUrlHash(String(fileUrl || ""));
	if (!key || !isFileUrl(key)) return false;
	const tabId = sender?.tab?.id;
	const tabKey = typeof tabId === "number" ? tabId + ":" + key : "";
	let remembered = {};
	try {
		remembered = (await chrome.storage.session.get(ONHAND_PDF_VIEWER_FILE_AUTH_STORAGE_KEY))?.[ONHAND_PDF_VIEWER_FILE_AUTH_STORAGE_KEY] || {};
	} catch {}
	if (tabKey && remembered[tabKey]) return true;
	const expiresAt = pendingOnhandPdfViewerFileGrants.get(key);
	if (!expiresAt || expiresAt < Date.now()) return false;
	pendingOnhandPdfViewerFileGrants.delete(key);
	if (tabKey) {
		remembered[tabKey] = Date.now();
		try {
			await chrome.storage.session.set({ [ONHAND_PDF_VIEWER_FILE_AUTH_STORAGE_KEY]: remembered });
		} catch {}
	}
	return true;
}

// Chrome forbids extensions to script the Web Store ("The extensions gallery
// cannot be scripted"). New users start on its listing page, where every page
// tool failed and the agent kept retrying; name the limit plainly instead.
function isChromeWebStoreUrl(value) {
	try {
		const url = new URL(String(value || ""));
		return url.hostname === "chromewebstore.google.com" || (url.hostname === "chrome.google.com" && url.pathname.startsWith("/webstore"));
	} catch {
		return false;
	}
}

const CHROME_WEB_STORE_PAGE_MESSAGE =
	"This tab is the Chrome Web Store. Chrome doesn't let extensions read or mark Web Store pages, so Onhand can't see it. Open the article, PDF, or doc you want help with and ask there.";

// Toolkit reads that answer with an unsupported-surface payload instead of failing.
const UNSUPPORTED_TAB_READ_METHODS = ["captureState", "getVisibleText", "getSelectionInfo", "getViewportHeadings", "getScrollState"];

function isUnreadableTabError(tab, error) {
	return (isFileUrl(tab?.url) || isChromeWebStoreUrl(tab?.url)) && isRestrictedScriptingError(error);
}

function unreadableTabMessage(tab, error = null) {
	return isChromeWebStoreUrl(tab?.url) ? CHROME_WEB_STORE_PAGE_MESSAGE : localFileAccessMessage(tab, error);
}

function createUnreadableTabError(tab, error) {
	return new Error(unreadableTabMessage(tab, error));
}

function unsupportedTabPayload(tab, error = null) {
	const message = unreadableTabMessage(tab, error);
	return {
		surface: isChromeWebStoreUrl(tab?.url) ? "chrome-web-store" : "local-file",
		unsupported: true,
		reason: message,
		text: message,
		markdown: message,
		url: tab?.url || "",
		title: tab?.title || "",
	};
}

function unsupportedTabToolkitPayload(methodName, tab, error = null) {
	const payload = unsupportedTabPayload(tab, error);
	if (methodName === "getSelectionInfo") {
		return {
			...payload,
			hasSelection: false,
			text: "",
		};
	}
	if (methodName === "getViewportHeadings") {
		return {
			...payload,
			currentHeading: null,
			headings: [],
		};
	}
	if (methodName === "getScrollState") {
		return {
			...payload,
			scrollY: 0,
			maxScrollY: 0,
			progressY: 0,
		};
	}
	return payload;
}

function isOwnExtensionPdfViewerUrl(value) {
	if (!value) return false;
	try {
		const url = new URL(String(value));
		const extensionUrl = new URL(chrome.runtime.getURL("pdf-viewer.html"));
		return url.origin === extensionUrl.origin && url.pathname === extensionUrl.pathname;
	} catch {
		return false;
	}
}

function isOnhandPdfViewerLikeUrl(value) {
	if (isOwnExtensionPdfViewerUrl(value)) return true;
	try {
		const url = new URL(String(value || ""));
		return /\/onhand-pdf-viewer\.html$/i.test(url.pathname);
	} catch {
		return false;
	}
}

function isHttpLikeUrl(value) {
	try {
		const protocol = new URL(String(value)).protocol;
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

function isLikelyPdfResourceUrl(value) {
	// Local file PDFs are handled by the Onhand viewer too (subject to the
	// "Allow access to file URLs" gate checked at handoff time).
	if (isFileUrl(value)) {
		try {
			return decodeURIComponent(new URL(String(value)).pathname || "").toLowerCase().endsWith(".pdf");
		} catch {
			return false;
		}
	}
	if (!isHttpLikeUrl(value)) return false;
	try {
		const url = new URL(String(value));
		const path = decodeURIComponent(url.pathname || "").toLowerCase();
		const search = decodeURIComponent(url.search || "").toLowerCase();
		return (
			path.endsWith(".pdf") ||
			path.includes(".pdf/") ||
			path.includes("/pdf/") ||
			path.endsWith("/pdf") ||
			search.includes(".pdf") ||
			search.includes("format=pdf") ||
			search.includes("contenttype=pdf") ||
			search.includes("content-type=application/pdf")
		);
	} catch {
		return false;
	}
}

function normalizePdfUrlCandidate(value, baseUrl = "", { allowFile = false } = {}) {
	const candidate = String(value || "").trim();
	if (!candidate) return "";
	try {
		const url = baseUrl ? new URL(candidate, baseUrl) : new URL(candidate);
		// file: is accepted only when the caller vouches for the source (the
		// user's own file:// tab or Onhand's own viewer URL) — never for
		// page-controlled candidates, or any web page could point Onhand's file
		// permission at an arbitrary local path. The viewer-handoff path
		// additionally gates on "Allow access to file URLs".
		if (url.protocol === "file:") return allowFile ? url.toString() : "";
		if (url.protocol !== "http:" && url.protocol !== "https:") return "";
		return url.toString();
	} catch {
		return "";
	}
}

function extractPdfSourceUrlFromViewerLikeUrl(value) {
	const baseUrl = String(value || "");
	if (!baseUrl) return "";
	try {
		const url = new URL(baseUrl);
		const acceptAnyHttpCandidate = isOnhandPdfViewerLikeUrl(baseUrl);
		// Only Onhand's own extension viewer is trusted to carry file: sources;
		// a web page merely *shaped* like the viewer is not.
		const allowFile = isOwnExtensionPdfViewerUrl(baseUrl);
		for (const key of ["url", "file", "pdf", "src"]) {
			const candidate = normalizePdfUrlCandidate(url.searchParams.get(key), baseUrl, { allowFile });
			if (candidate && (acceptAnyHttpCandidate || isLikelyPdfResourceUrl(candidate))) return candidate;
		}
	} catch {}
	return "";
}

function resolvePdfSourceUrlForViewer(args = {}, tab = null) {
	// An explicit file: pdfUrl is honored only when it IS the file the user
	// already has open (the tab's own file: URL, or the file source embedded in
	// Onhand's own viewer URL), compared hash-insensitively. Merely being on a
	// file: tab is not enough: a prompt-injected local HTML/PDF could otherwise
	// steer the model to open a DIFFERENT local file under Onhand's permission.
	const explicitCandidate = normalizePdfUrlCandidate(args.pdfUrl, "", { allowFile: true });
	if (explicitCandidate && isFileUrl(explicitCandidate)) {
		const trustedFileUrls = new Set();
		const currentTabUrl = String(tab?.url || "");
		if (isFileUrl(currentTabUrl)) trustedFileUrls.add(stripUrlHash(normalizePdfUrlCandidate(currentTabUrl, "", { allowFile: true })));
		const viewerEmbeddedSource = extractPdfSourceUrlFromViewerLikeUrl(currentTabUrl);
		if (viewerEmbeddedSource && isFileUrl(viewerEmbeddedSource)) trustedFileUrls.add(stripUrlHash(viewerEmbeddedSource));
		if (trustedFileUrls.has(stripUrlHash(explicitCandidate))) return explicitCandidate;
	} else if (explicitCandidate) {
		return explicitCandidate;
	}

	const tabUrl = String(tab?.url || "");
	if (isGoogleDocsDocumentUrl(tabUrl)) {
		const googleDocsPdfUrl = buildGoogleDocsPdfExportUrl(tabUrl);
		if (googleDocsPdfUrl) return googleDocsPdfUrl;
	}
	const nestedPdfUrl = extractPdfSourceUrlFromViewerLikeUrl(tabUrl);
	if (nestedPdfUrl) return nestedPdfUrl;

	// The tab's own URL is user-opened, so file: is trusted here.
	const directPdfUrl = normalizePdfUrlCandidate(tabUrl, "", { allowFile: true });
	if (directPdfUrl && isLikelyPdfResourceUrl(directPdfUrl)) return directPdfUrl;

	throw new Error(
		"Could not determine a PDF URL for the Onhand viewer. Open a direct PDF tab, a PDF reader URL with a file/url parameter, or pass pdfUrl explicitly.",
	);
}

function normalizePdfPageNumber(value) {
	const match = String(value ?? "").match(/\d+/);
	if (!match) return null;
	const pageNumber = Number.parseInt(match[0], 10);
	if (!Number.isFinite(pageNumber) || pageNumber <= 0) return null;
	return pageNumber;
}

function normalizePdfScrollRatio(value) {
	const ratio = Number(value);
	if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null;
	return Math.max(0, Math.min(1, ratio));
}

function normalizePdfPageDetection(value, source = "") {
	const rawPageNumber = value && typeof value === "object" ? value.pageNumber ?? value.page ?? value.currentPageNumber : value;
	const pageNumber = normalizePdfPageNumber(rawPageNumber);
	if (!pageNumber) return null;
	return {
		...(value && typeof value === "object" ? value : {}),
		pageNumber,
		source: String((value && typeof value === "object" ? value.source : "") || source || "pdf-page"),
	};
}

function normalizeNonDefaultPdfPageDetection(value, source = "") {
	const detection = normalizePdfPageDetection(value, source);
	if (!detection || detection.pageNumber <= 1) return null;
	return detection;
}

function inferPdfPageNumberFromUrl(value) {
	if (!value) return null;
	try {
		const url = new URL(String(value));
		for (const key of ["page", "pageNumber", "initialPage", "p"]) {
			const pageNumber = normalizePdfPageNumber(url.searchParams.get(key));
			if (pageNumber) return pageNumber;
		}
		const hash = String(url.hash || "").replace(/^#/, "");
		if (!hash) return null;
		const hashParams = new URLSearchParams(hash.includes("=") ? hash : `page=${hash}`);
		for (const key of ["page", "pageNumber", "initialPage", "p"]) {
			const pageNumber = normalizePdfPageNumber(hashParams.get(key));
			if (pageNumber) return pageNumber;
		}
		return normalizePdfPageNumber(hash.match(/\bpage[=/:-](\d+)\b/i)?.[1]);
	} catch {
		return null;
	}
}

function inferPdfPageNumberFromVisiblePayload(payload) {
	if (!payload || typeof payload !== "object") return null;
	const pages = (Array.isArray(payload.pages) && payload.pages.length ? payload.pages : payload.blocks) || [];
	const pageCandidates = pages
		.map((page) => {
			const pageNumber = normalizePdfPageNumber(page?.pageNumber);
			if (!pageNumber) return null;
			const rect = page?.rect && typeof page.rect === "object" ? page.rect : {};
			const top = Number.isFinite(Number(page?.top)) ? Number(page.top) : Number(rect.top);
			const bottom = Number.isFinite(Number(page?.bottom)) ? Number(page.bottom) : Number(rect.bottom);
			return {
				pageNumber,
				top: Number.isFinite(top) ? top : null,
				bottom: Number.isFinite(bottom) ? bottom : null,
			};
		})
		.filter(Boolean);
	if (!pageCandidates.length) return null;

	const viewportHeight = Number(payload.viewport?.height || 0);
	if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return pageCandidates[0].pageNumber;
	const centerY = viewportHeight / 2;
	const scored = pageCandidates.map((page) => {
		if (!Number.isFinite(page.top) || !Number.isFinite(page.bottom)) {
			return { pageNumber: page.pageNumber, score: Number.MAX_SAFE_INTEGER };
		}
		if (page.top <= centerY && page.bottom >= centerY) return { pageNumber: page.pageNumber, score: 0 };
		return { pageNumber: page.pageNumber, score: Math.min(Math.abs(page.top - centerY), Math.abs(page.bottom - centerY)) };
	});
	scored.sort((a, b) => a.score - b.score);
	return scored[0]?.pageNumber || pageCandidates[0].pageNumber;
}

function buildOnhandPdfViewerUrl(pdfUrl, options = {}) {
	const viewerUrl = new URL(chrome.runtime.getURL("pdf-viewer.html"));
	viewerUrl.searchParams.set("url", pdfUrl);
	const pageNumber = normalizePdfPageNumber(options.pageNumber ?? options.page ?? options.initialPageNumber ?? options.initialPage);
	if (pageNumber) viewerUrl.searchParams.set("page", String(pageNumber));
	const scrollRatio = normalizePdfScrollRatio(options.scrollRatio ?? options.initialScrollRatio);
	if (!pageNumber && scrollRatio) viewerUrl.searchParams.set("scrollRatio", String(Number(scrollRatio.toFixed(6))));
	return viewerUrl.toString();
}

function normalizePdfSelectionText(value) {
	return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizePdfSelectionForViewerHandoff(selection, pdfUrl = "") {
	const text = normalizePdfSelectionText(selection?.text || selection?.pdfAnchor?.matchedText || selection?.pdfAnchor?.textQuote?.exact || "");
	if (!text) return null;
	const pageNumber = normalizePdfPageNumber(selection?.pageNumber || selection?.container?.pageNumber || selection?.pdfAnchor?.pageNumber);
	const documentUrl =
		normalizePdfUrlCandidate(pdfUrl, "", { allowFile: true }) ||
		normalizePdfUrlCandidate(selection?.url, "", { allowFile: true }) ||
		normalizePdfUrlCandidate(selection?.pdfAnchor?.document?.url, "", { allowFile: true });
	const title = String(selection?.title || selection?.pdfAnchor?.document?.title || "").trim();
	const textQuote = selection?.pdfAnchor?.textQuote && typeof selection.pdfAnchor.textQuote === "object" ? { ...selection.pdfAnchor.textQuote, exact: text } : { exact: text };
	const pdfAnchor = {
		...(selection?.pdfAnchor && typeof selection.pdfAnchor === "object" ? selection.pdfAnchor : {}),
		surface: "pdf",
		viewer: "onhand-pdf-viewer",
		...(documentUrl || title ? { document: { ...(documentUrl ? { url: documentUrl } : {}), ...(title ? { title } : {}) } } : {}),
		...(pageNumber ? { pageNumber } : {}),
		matchedText: text,
		textQuote,
	};
	return {
		...selection,
		surface: "pdf",
		source: selection?.source || "pdf-selection-handoff",
		viewer: "onhand-pdf-viewer",
		hasSelection: true,
		isCollapsed: false,
		text,
		...(pageNumber ? { pageNumber } : {}),
		pdfAnchor,
	};
}

function getPdfPageNumberFromSelectionPayload(selection) {
	if (!selection || typeof selection !== "object") return null;
	return normalizePdfPageNumber(
		selection.pageNumber ||
			selection.page ||
			selection.currentPageNumber ||
			selection.container?.pageNumber ||
			selection.pdfAnchor?.pageNumber ||
			selection.googleScholarReader?.pageNumber,
	);
}

async function resolveInlineOnhandPdfViewerSourceUrl(tabId, tab = null) {
	// Do not trust inline viewer DOM attributes or iframe query strings here: they
	// live in the page DOM and can be spoofed by hostile page JavaScript. Derive
	// the source only from trusted extension-visible tab state (or explicit
	// caller-provided source URLs) so PDF commands cannot be routed cross-tab.
	return resolvePdfSourceUrlForViewer({}, tab || (await chrome.tabs.get(tabId)));
}

function inlinePdfViewerBridgeStorageKey(pdfUrl) {
	return `onhandInlinePdfViewerBridge:${encodeURIComponent(String(pdfUrl || ""))}`;
}

const ONHAND_PDF_VIEWER_PORT_NAME = "onhand-pdf-viewer";
const onhandPdfViewerPortRecords = new Map();

function onhandPdfViewerPortKey(tabId, pdfUrl) {
	return `${Number(tabId)}:${normalizePdfUrlCandidate(pdfUrl) || String(pdfUrl || "")}`;
}

function unregisterOnhandPdfViewerPort(port) {
	for (const [key, record] of onhandPdfViewerPortRecords.entries()) {
		if (record?.port === port) onhandPdfViewerPortRecords.delete(key);
	}
}

function registerOnhandPdfViewerPort(port, sourceUrl) {
	const tabId = port?.sender?.tab?.id;
	const normalizedSourceUrl = normalizePdfUrlCandidate(sourceUrl, "", { allowFile: true }) || extractPdfSourceUrlFromViewerLikeUrl(port?.sender?.url);
	if (!normalizedSourceUrl) return null;
	const record = {
		port,
	};
	if (typeof tabId === "number") {
		onhandPdfViewerPortRecords.set(onhandPdfViewerPortKey(tabId, normalizedSourceUrl), record);
	}
	return record;
}

// Whether Onhand's own viewer shows this tab's PDF and has its port open.
function isOnhandPdfViewerConnected(tab) {
	try {
		return onhandPdfViewerPortRecords.has(onhandPdfViewerPortKey(tab.id, resolvePdfSourceUrlForViewer({}, tab)));
	} catch {
		// The tab's address names no PDF.
		return false;
	}
}

function createBridgeToken() {
	const bytes = new Uint8Array(24);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function setInlinePdfViewerBridgeToken(pdfUrl, token) {
	await chrome.storage.session.set({
		[inlinePdfViewerBridgeStorageKey(pdfUrl)]: token,
	});
	return token;
}

async function getInlinePdfViewerBridgeToken(pdfUrl) {
	const key = inlinePdfViewerBridgeStorageKey(pdfUrl);
	const stored = await chrome.storage.session.get(key);
	return String(stored?.[key] || "");
}

async function ensureInlinePdfViewerBridgeToken(pdfUrl) {
	const existing = await getInlinePdfViewerBridgeToken(pdfUrl);
	if (existing) return existing;
	return await setInlinePdfViewerBridgeToken(pdfUrl, createBridgeToken());
}

async function installInlineOnhandPdfViewer(tabId, pdfUrl, options = {}) {
	const viewerUrl = buildOnhandPdfViewerUrl(pdfUrl, options);
	return await executeScriptInTab(
		tabId,
		(targetViewerUrl, targetPdfUrl) => {
			const rootId = "onhand-inline-pdf-viewer-root";
			const frameId = "onhand-inline-pdf-viewer-frame";
			if (!document.body) {
				document.documentElement.append(document.createElement("body"));
			}

			let root = document.getElementById(rootId);
			if (!root) {
				root = document.createElement("div");
				root.id = rootId;
				document.documentElement.append(root);
			}
			root.setAttribute("data-onhand-inline-pdf-viewer", "true");
			root.setAttribute("data-onhand-pdf-url", targetPdfUrl);
			Object.assign(root.style, {
				position: "fixed",
				inset: "0",
				zIndex: "2147483646",
				background: "#2f2f2f",
			});

			let frame = document.getElementById(frameId);
			// Reaching the installer means the background did not accept this
			// iframe as a healthy reusable viewer. Recreate an existing frame whose
			// URL is unchanged so a prior PDF.js error cannot poison every retry.
			if (frame && frame.getAttribute("src") === targetViewerUrl) {
				frame.remove();
				frame = null;
			}
			if (!frame) {
				frame = document.createElement("iframe");
				frame.id = frameId;
				frame.title = "Onhand PDF Viewer";
				frame.setAttribute("data-onhand-inline-pdf-frame", "true");
				frame.setAttribute("allow", "clipboard-read; clipboard-write");
				Object.assign(frame.style, {
					border: "0",
					width: "100%",
					height: "100%",
					display: "block",
					background: "#2f2f2f",
				});
				root.append(frame);
			}
			if (frame.getAttribute("src") !== targetViewerUrl) {
				frame.setAttribute("src", targetViewerUrl);
			}
			document.documentElement.setAttribute("data-onhand-inline-pdf-viewer", "true");
			document.body.style.overflow = "hidden";
			return {
				ok: true,
				viewerUrl: targetViewerUrl,
				pdfUrl: targetPdfUrl,
				frameId,
			};
		},
		[viewerUrl, pdfUrl],
	);
}

// Takes Onhand's viewer off a PDF tab again, leaving the browser's own view
// of the PDF as it was.
async function removeInlineOnhandPdfViewer(tabId) {
	return await executeScriptInTab(tabId, () => {
		const root = document.getElementById("onhand-inline-pdf-viewer-root");
		if (!root) return false;
		root.remove();
		document.documentElement.removeAttribute("data-onhand-inline-pdf-viewer");
		if (document.body) document.body.style.overflow = "";
		return true;
	});
}

function stripUrlHash(value) {
	try {
		const url = new URL(String(value || ""));
		url.hash = "";
		return url.toString();
	} catch {
		return String(value || "").split("#")[0];
	}
}

function navigationUrlMatchKey(value) {
	const raw = String(value || "").trim();
	if (!raw) return "";
	try {
		const url = new URL(raw);
		if (!/^https?:$/i.test(url.protocol)) return "";
		url.hash = "";
		return url.toString();
	} catch {
		return "";
	}
}

async function findExistingNavigationTab(url, windowId) {
	const key = navigationUrlMatchKey(url);
	if (!key) return null;
	const tabs = await chrome.tabs.query(typeof windowId === "number" ? { windowId } : {});
	const matches = tabs.filter((tab) => tab?.id && navigationUrlMatchKey(tab.url) === key);
	return matches.find((tab) => tab.active) || matches[0] || null;
}

function shouldInferPdfPageNumberFromTab(tab, pdfUrl) {
	const tabUrl = String(tab?.url || "");
	if (!tabUrl) return false;
	const pdfUrlWithoutHash = stripUrlHash(pdfUrl);
	const nestedPdfUrl = extractPdfSourceUrlFromViewerLikeUrl(tabUrl);
	if (nestedPdfUrl && (!pdfUrlWithoutHash || stripUrlHash(nestedPdfUrl) === pdfUrlWithoutHash)) return true;
	const directPdfUrl = normalizePdfUrlCandidate(tabUrl, "", { allowFile: true });
	if (directPdfUrl && isLikelyPdfResourceUrl(directPdfUrl) && (!pdfUrlWithoutHash || stripUrlHash(directPdfUrl) === pdfUrlWithoutHash)) return true;
	return false;
}

async function inferPdfPageNumberFromTabDom(tabId) {
	const detectPageFromCurrentDocument = () => {
		const normalizePageNumber = (value) => {
			const match = String(value ?? "").match(/\d+/);
			if (!match) return null;
			const pageNumber = Number.parseInt(match[0], 10);
			return Number.isFinite(pageNumber) && pageNumber > 0 ? pageNumber : null;
		};
		const normalizePageIndex = (value) => {
			const match = String(value ?? "").match(/\d+/);
			if (!match) return null;
			const pageIndex = Number.parseInt(match[0], 10);
			return Number.isFinite(pageIndex) && pageIndex >= 0 ? pageIndex : null;
		};
		const readElementPageNumber = (element) => {
			if (!(element instanceof Element)) return null;
			const candidates = [
				"value" in element ? element.value : "",
				element.getAttribute("aria-valuenow"),
				element.getAttribute("aria-valuetext"),
				element.getAttribute("value"),
				element.getAttribute("data-page-number"),
				element.getAttribute("data-page"),
				element.getAttribute("data-pn"),
				element.textContent,
			];
			for (const candidate of candidates) {
				const pageNumber = normalizePageNumber(candidate);
				if (pageNumber) return pageNumber;
			}
			return null;
		};
		const isOnhandPdfViewerElement = (element) =>
			Boolean(
				element instanceof Element &&
					element.closest?.(
						"#onhand-inline-pdf-viewer-root, #onhand-inline-pdf-viewer-frame, [data-onhand-inline-pdf-viewer], [data-onhand-inline-pdf-frame], [data-onhand-pdf-page], [data-onhand-pdf-text-layer]",
					),
			);
		const roots = [];
		const collectRoots = (root) => {
			if (!root || roots.includes(root) || roots.length > 120) return;
			roots.push(root);
			let elements = [];
			try {
				elements = Array.from(root.querySelectorAll("*")).slice(0, 6000);
			} catch {
				return;
			}
			for (const element of elements) {
				if (element.shadowRoot) collectRoots(element.shadowRoot);
			}
		};
		collectRoots(document);

		const controlSelectors = [
			'input[aria-label*="page" i]',
			'input[title*="page" i]',
			'input[name*="page" i]',
			'input[id*="page" i]',
			'[role="spinbutton"][aria-label*="page" i]',
			'[aria-valuenow][aria-label*="page" i]',
			'#pageSelector input',
			'#page-selector input',
			'#pageNumber',
			'#page-number',
		];
		const controlCandidates = [];
		for (const root of roots) {
			for (const selector of controlSelectors) {
				let matches = [];
				try {
					matches = Array.from(root.querySelectorAll(selector));
				} catch {
					continue;
				}
				for (const element of matches) {
					if (isOnhandPdfViewerElement(element)) continue;
					const pageNumber = readElementPageNumber(element);
					if (pageNumber) controlCandidates.push({ pageNumber, source: "page-control" });
				}
			}
		}
		const preferredControl = controlCandidates.find((candidate) => candidate.pageNumber > 1) || controlCandidates[0];
		if (preferredControl) return preferredControl;

		const pageSelectors = [
			".page[data-page-number]",
			".gsr-page[data-pn]",
			"[data-page-number]",
			"[data-page-index]",
			"[data-page]",
			'[role="region"][aria-label*="page" i]',
			'[aria-label^="Page "]',
			'[aria-label^="page "]',
		];
		const candidates = [];
		const seen = new Set();
		for (const root of roots) {
			for (const selector of pageSelectors) {
				let matches = [];
				try {
					matches = Array.from(root.querySelectorAll(selector));
				} catch {
					continue;
				}
				for (const element of matches) {
					if (!(element instanceof Element) || seen.has(element)) continue;
					if (isOnhandPdfViewerElement(element)) continue;
					seen.add(element);
					const rect = element.getBoundingClientRect();
					if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.width <= 0 || rect.height <= 0) continue;
					const pageIndex = normalizePageIndex(element.getAttribute("data-page-index"));
					const pageNumber =
						readElementPageNumber(element) ||
						normalizePageNumber(element.getAttribute("aria-label")?.match(/\bpage\s+(\d+)\b/i)?.[1]) ||
						(pageIndex !== null ? pageIndex + 1 : null);
					if (!pageNumber) continue;
					const centerY = window.innerHeight / 2;
					const score = rect.top <= centerY && rect.bottom >= centerY ? 0 : Math.min(Math.abs(rect.top - centerY), Math.abs(rect.bottom - centerY));
					candidates.push({ pageNumber, score });
				}
			}
		}
		if (!candidates.length) return null;
		candidates.sort((a, b) => a.score - b.score);
		return { pageNumber: candidates[0].pageNumber, source: "visible-page" };
	};

	try {
		const result = await executeScriptInTabMainWorld(tabId, detectPageFromCurrentDocument);
		if (result) return result;
	} catch {
	}
	try {
		const results = await executeScriptInAllFramesMainWorld(tabId, detectPageFromCurrentDocument);
		const candidates = results.map((entry) => entry?.result).filter(Boolean);
		return candidates.find((candidate) => normalizePdfPageNumber(candidate?.pageNumber) > 1) || candidates[0] || null;
	} catch {}
	return await executeScriptInTab(tabId, detectPageFromCurrentDocument);
}

async function inferPdfScrollRatioFromTabDom(tabId) {
	const detectScrollFromCurrentDocument = () => {
		const normalizeScrollRatio = (value) => {
			const ratio = Number(value);
			if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null;
			return Math.max(0, Math.min(1, ratio));
		};
		const roots = [];
		const collectRoots = (root) => {
			if (!root || roots.includes(root) || roots.length > 120) return;
			roots.push(root);
			let elements = [];
			try {
				elements = Array.from(root.querySelectorAll("*")).slice(0, 6000);
			} catch {
				return;
			}
			for (const element of elements) {
				if (element.shadowRoot) collectRoots(element.shadowRoot);
			}
		};
		collectRoots(document);
		const candidates = [];
		const addCandidate = (element, source) => {
			if (!element) return;
			const scrollTop = Number(element.scrollTop || 0);
			const scrollHeight = Number(element.scrollHeight || 0);
			const clientHeight = Number(element.clientHeight || 0);
			const maxScrollTop = scrollHeight - clientHeight;
			const ratio = normalizeScrollRatio(maxScrollTop > 0 ? scrollTop / maxScrollTop : null);
			if (ratio) candidates.push({ scrollRatio: ratio, source, scrollTop, scrollHeight, clientHeight });
		};
		addCandidate(document.scrollingElement, "document-scrolling-element");
		addCandidate(document.body, "document-body");
		for (const root of roots) {
			for (const selector of [
				"#viewerContainer",
				"#viewer",
				"#scroller",
				"pdf-viewer",
				".pdfViewer",
				".viewer",
				"[role='document']",
			]) {
				let matches = [];
				try {
					matches = Array.from(root.querySelectorAll(selector)).slice(0, 1000);
				} catch {
					continue;
				}
				for (const element of matches) addCandidate(element, `scroll-container:${selector}`);
			}
		}
		candidates.sort((a, b) => Math.max(b.scrollHeight || 0, b.clientHeight || 0) - Math.max(a.scrollHeight || 0, a.clientHeight || 0));
		return candidates[0] || null;
	};

	for (const readScroll of [
		() => executeScriptInTabMainWorld(tabId, detectScrollFromCurrentDocument),
		async () => {
			const results = await executeScriptInAllFramesMainWorld(tabId, detectScrollFromCurrentDocument);
			return results.map((entry) => entry?.result).filter(Boolean)[0] || null;
		},
		() => executeScriptInTab(tabId, detectScrollFromCurrentDocument),
		async () => {
			const results = await executeScriptInAllFrames(tabId, detectScrollFromCurrentDocument);
			return results.map((entry) => entry?.result).filter(Boolean)[0] || null;
		},
	]) {
		try {
			const result = await readScroll();
			const scrollRatio = normalizePdfScrollRatio(result?.scrollRatio);
			if (scrollRatio) return { ...result, scrollRatio };
		} catch {}
	}
	return null;
}

function inferPdfPageNumberFromAccessibilityNodes(nodes, sourcePrefix = "accessibility") {
	const readAxValue = (value) => {
		if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "value")) {
			return value.value;
		}
		return value;
	};
	const readAxProperty = (node, name) => {
		if (!node || !name) return undefined;
		if (Object.prototype.hasOwnProperty.call(node, name)) return readAxValue(node[name]);
		const property = node.properties?.find((candidate) => candidate?.name === name);
		return readAxValue(property?.value);
	};
	const readAxProperties = (node, names) => {
		for (const name of names) {
			const value = readAxProperty(node, name);
			if (value !== undefined && value !== null && String(value).trim()) return value;
		}
		return undefined;
	};
	const isSelected = (node) =>
		Boolean(
			node?.selected === true ||
				node?.properties?.some((property) => property?.name === "selected" && readAxValue(property?.value) === true),
		);
	const summaryText = (summary) => String(summary?.value ?? summary?.label ?? "").trim();
	const summaryLooksLikePageEntry = (summary) =>
		/text|spin|input/i.test(String(summary?.role || "")) || Boolean(summary?.value != null && String(summary.value).trim());
	const pageControlCandidates = [];
	const pageFractionCandidates = [];
	const thumbnailCandidates = [];
	const nodeSummaries = [];
	for (const node of nodes) {
		const name = String(readAxProperties(node, ["name"]) || "");
		const description = String(readAxProperties(node, ["description"]) || "");
		const role = String(readAxProperties(node, ["role"]) || "");
		const value = readAxProperties(node, ["value", "valuetext", "valuenow"]);
		const label = `${name} ${description}`.trim();
		nodeSummaries.push({ name, description, role, value, label });
		const roleLooksLikePageControl = /text|spin|input/i.test(role);
		if (!/page\s+number/i.test(label) && !(/page/i.test(label) && roleLooksLikePageControl) && !(/spin/i.test(role) && value != null)) continue;
		const pageNumber = normalizePdfPageNumber(value);
		if (pageNumber) pageControlCandidates.push({ pageNumber, source: `${sourcePrefix}-page-control` });
	}
	for (let index = 0; index < nodeSummaries.length; index += 1) {
		const summary = nodeSummaries[index];
		const candidateText = summaryText(summary);
		const inlineFraction = candidateText.match(/^\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*$/);
		const pageNumber = normalizePdfPageNumber(inlineFraction?.[1] || candidateText);
		if (!pageNumber || !summaryLooksLikePageEntry(summary)) continue;
		let totalPageCount = normalizePdfPageNumber(inlineFraction?.[2]);
		const nearby = nodeSummaries.slice(index + 1, index + 5);
		for (let offset = 0; offset < nearby.length && !totalPageCount; offset += 1) {
			const text = summaryText(nearby[offset]);
			const slashTotal = text.match(/^\s*\/\s*(\d{1,4})\s*$/);
			if (slashTotal) {
				totalPageCount = normalizePdfPageNumber(slashTotal[1]);
				break;
			}
			if (/^\s*\/\s*$/.test(text)) {
				for (const candidate of nearby.slice(offset + 1, offset + 4)) {
					totalPageCount = normalizePdfPageNumber(summaryText(candidate));
					if (totalPageCount) break;
				}
			}
		}
		if (totalPageCount && totalPageCount >= pageNumber && totalPageCount > 1) {
			pageFractionCandidates.push({ pageNumber, source: `${sourcePrefix}-page-fraction` });
		}
	}
	for (const node of nodes) {
		const name = String(readAxProperties(node, ["name"]) || "");
		const description = String(readAxProperties(node, ["description"]) || "");
		const role = String(readAxProperties(node, ["role"]) || "");
		if (!isSelected(node)) continue;
		const label = `${name} ${description}`.trim();
		if (!/thumbnail\s+for\s+page/i.test(label) && !/tab/i.test(role)) continue;
		const pageNumber = normalizePdfPageNumber(label);
		if (pageNumber) thumbnailCandidates.push({ pageNumber, source: `${sourcePrefix}-selected-thumbnail` });
	}
	const preferredThumbnail = thumbnailCandidates.find((candidate) => candidate.pageNumber > 1) || thumbnailCandidates[0];
	if (preferredThumbnail) return preferredThumbnail;
	const preferredFraction = pageFractionCandidates.find((candidate) => candidate.pageNumber > 1) || pageFractionCandidates[0];
	if (preferredFraction) return preferredFraction;
	const preferredControl = pageControlCandidates.find((candidate) => candidate.pageNumber > 1) || pageControlCandidates[0];
	if (preferredControl) return preferredControl;
	const hasNearbyPageNavigation = (index) => {
		const windowStart = Math.max(0, index - 5);
		const windowEnd = Math.min(nodeSummaries.length, index + 6);
		return nodeSummaries.slice(windowStart, windowEnd).some((summary) => /(?:previous|next)\s+page/i.test(summary.label));
	};
	for (let index = 0; index < nodeSummaries.length; index += 1) {
		const summary = nodeSummaries[index];
		const candidateText = String(summary.value ?? summary.label ?? "");
		const pageNumber = normalizePdfPageNumber(candidateText);
		if (!pageNumber || !hasNearbyPageNavigation(index)) continue;
		const nearby = nodeSummaries.slice(index + 1, index + 4);
		const hasFractionSeparator = nearby.some((candidate) => /^\s*\/\s*$/.test(String(candidate?.value ?? candidate?.label ?? "")));
		const hasTotalPageCount = nearby.some((candidate) => {
			const totalPageCount = normalizePdfPageNumber(candidate?.value ?? candidate?.label);
			return totalPageCount && totalPageCount >= pageNumber;
		});
		if (hasFractionSeparator && hasTotalPageCount) {
			return { pageNumber, source: `${sourcePrefix}-nearby-page-fraction` };
		}
	}
	for (let index = 0; index < nodeSummaries.length; index += 1) {
		const summary = nodeSummaries[index];
		if (!/page\s+number/i.test(`${summary.label} ${summary.role}`)) continue;
		for (const candidate of [summary, ...nodeSummaries.slice(index + 1, index + 6)]) {
			const candidateText = String(candidate?.value ?? candidate?.label ?? "");
			if (/^\s*\/\s*\d+\s*$/.test(candidateText)) continue;
			const pageNumber = normalizePdfPageNumber(candidateText);
			if (pageNumber) {
				return { pageNumber, source: `${sourcePrefix}-nearby-page-control` };
			}
		}
	}
	return null;
}

function collectDebuggerFrameEntries(frameTreeResponse) {
	const entries = [];
	const visit = (frameTree) => {
		const frame = frameTree?.frame;
		if (frame?.id) entries.push({ frameId: frame.id, url: String(frame.url || "") });
		for (const childFrame of frameTree?.childFrames || []) visit(childFrame);
	};
	visit(frameTreeResponse?.frameTree);
	return entries;
}

function frameOrContextLooksLikeNativeChromePdfViewer(frame, context) {
	const values = [
		frame?.url,
		frame?.urlFragment,
		context?.origin,
		context?.name,
		context?.auxData?.name,
	]
		.filter(Boolean)
		.map(String);
	return values.some((value) => value.startsWith(NATIVE_CHROME_PDF_VIEWER_PREFIX));
}

function nativeChromePdfTargetId(targetInfo) {
	return String(targetInfo?.id || targetInfo?.targetId || "");
}

function debuggerTargetId(targetInfo) {
	return String(targetInfo?.id || targetInfo?.targetId || "");
}

function debuggerTargetLooksLikeNativeChromePdfViewer(targetInfo) {
	return (
		String(targetInfo?.url || "").startsWith(NATIVE_CHROME_PDF_VIEWER_PREFIX) ||
		String(targetInfo?.extensionId || "") === NATIVE_CHROME_PDF_VIEWER_EXTENSION_ID
	);
}

function debuggerTargetLooksLikeGoogleScholarReader(targetInfo) {
	return (
		String(targetInfo?.url || "").startsWith(GOOGLE_SCHOLAR_READER_FRAME_PREFIX) ||
		String(targetInfo?.extensionId || "") === GOOGLE_SCHOLAR_READER_EXTENSION_ID
	);
}

async function getNativeChromePdfViewerDebuggerTargets(tab = null) {
	if (!chrome.debugger?.getTargets) return [];
	const targets = await debuggerApi.getTargets();
	const tabId = typeof tab?.id === "number" ? tab.id : null;
	const tabTitle = String(tab?.title || "");
	const candidates = (Array.isArray(targets) ? targets : [])
		.filter((targetInfo) => nativeChromePdfTargetId(targetInfo) && debuggerTargetLooksLikeNativeChromePdfViewer(targetInfo))
		.map((targetInfo) => {
			const targetTabId = typeof targetInfo.tabId === "number" ? targetInfo.tabId : null;
			let score = 10;
			if (tabId !== null && targetTabId === tabId) score = 0;
			else if (tabTitle && String(targetInfo.title || "").includes(tabTitle)) score = 1;
			else if (targetTabId === null) score = 4;
			return { targetInfo, score };
		})
		.filter(({ score }) => score < 10)
		.sort((a, b) => a.score - b.score);
	return candidates.map(({ targetInfo }) => targetInfo);
}

async function getGoogleScholarReaderDebuggerTargets(tab = null) {
	if (!chrome.debugger?.getTargets) return [];
	const targets = await debuggerApi.getTargets();
	const tabId = typeof tab?.id === "number" ? tab.id : null;
	const tabUrl = String(tab?.url || "");
	const candidates = (Array.isArray(targets) ? targets : [])
		.filter((targetInfo) => debuggerTargetId(targetInfo) && debuggerTargetLooksLikeGoogleScholarReader(targetInfo))
		.map((targetInfo) => {
			const targetTabId = typeof targetInfo.tabId === "number" ? targetInfo.tabId : null;
			let score = 10;
			if (tabId !== null && targetTabId === tabId) score = 0;
			else if (isLikelyPdfResourceUrl(tabUrl) && targetTabId === null) score = 2;
			else if (targetTabId === null) score = 4;
			return { targetInfo, score };
		})
		.filter(({ score }) => score < 10)
		.sort((a, b) => a.score - b.score);
	return candidates.map(({ targetInfo }) => targetInfo);
}

async function detectGoogleScholarReaderSurface(tab = null) {
	try {
		const targets = await getGoogleScholarReaderDebuggerTargets(tab);
		const target = targets.find(Boolean);
		if (!target) return null;
		return {
			detected: true,
			viewer: "google-scholar",
			readerName: "Google Scholar PDF Reader",
			targetId: debuggerTargetId(target),
			targetUrl: String(target.url || ""),
			targetTitle: String(target.title || ""),
		};
	} catch {
		return null;
	}
}

function markGoogleScholarReaderSelectionSurface(currentSelection, readerSurface = null, fallback = null) {
	const selection = currentSelection && typeof currentSelection === "object" ? currentSelection : {};
	const text = typeof selection.text === "string" ? selection.text : "";
	const hasSelection = Boolean(text) || selection.hasSelection === true;
	const source = String(selection.source || "");
	return {
		...selection,
		surface: "pdf",
		viewer: "google-scholar",
		source: source && !/native-chrome-pdf-viewer/i.test(source) ? source : "google-scholar-reader-detected",
		hasSelection,
		text,
		googleScholarReader: {
			...(selection.googleScholarReader && typeof selection.googleScholarReader === "object" ? selection.googleScholarReader : {}),
			...(readerSurface && typeof readerSurface === "object" ? readerSurface : {}),
			detected: true,
			viewer: "google-scholar",
			readerName: "Google Scholar PDF Reader",
			selectionTextAvailable: Boolean(text),
			selectionState: text ? "text" : hasSelection ? "selection-without-readable-text" : "unknown",
			...(fallback && typeof fallback === "object" ? { selectionFallback: fallback } : {}),
		},
	};
}

async function getDebuggerPageTargetForTab(tab = null) {
	if (!chrome.debugger?.getTargets || typeof tab?.id !== "number") return null;
	const targets = await debuggerApi.getTargets();
	const tabUrl = String(tab?.url || "");
	const candidates = (Array.isArray(targets) ? targets : [])
		.filter((targetInfo) => debuggerTargetId(targetInfo) && typeof targetInfo.tabId === "number" && targetInfo.tabId === tab.id)
		.map((targetInfo) => {
			const type = String(targetInfo.type || "");
			const url = String(targetInfo.url || "");
			let score = 10;
			if (type === "page" && url === tabUrl) score = 0;
			else if (type === "page") score = 1;
			else if (url === tabUrl) score = 2;
			return { targetInfo, score };
		})
		.filter(({ score }) => score < 10)
		.sort((a, b) => a.score - b.score);
	return candidates[0]?.targetInfo || null;
}

function getNativeChromePdfViewerPageExpression() {
	return `(() => {
		const normalizePageNumber = (value) => {
			const match = String(value ?? "").match(/\\d+/);
			if (!match) return null;
			const pageNumber = Number.parseInt(match[0], 10);
			return Number.isFinite(pageNumber) && pageNumber > 0 ? pageNumber : null;
		};
			const readElementPageNumber = (element) => {
				if (!(element instanceof Element)) return null;
				const candidates = [
					"value" in element ? element.value : "",
					element.getAttribute("aria-valuenow"),
					element.getAttribute("aria-valuetext"),
					element.getAttribute("value"),
					element.getAttribute("data-page-number"),
					element.getAttribute("data-page"),
					element.getAttribute("title"),
					element.getAttribute("aria-label"),
				element.textContent,
			];
			for (const candidate of candidates) {
				const pageNumber = normalizePageNumber(candidate);
				if (pageNumber) return pageNumber;
			}
			return null;
		};
		const roots = [];
		const collectRoots = (root) => {
			if (!root || roots.includes(root) || roots.length > 120) return;
			roots.push(root);
			let elements = [];
			try {
				elements = Array.from(root.querySelectorAll("*")).slice(0, 6000);
			} catch {
				return;
			}
			for (const element of elements) {
				if (element.shadowRoot) collectRoots(element.shadowRoot);
			}
		};
		collectRoots(document);

		const controlSelectors = [
			'input[aria-label*="page" i]',
			'input[title*="page" i]',
			'input[name*="page" i]',
			'input[id*="page" i]',
			'[role="spinbutton"][aria-label*="page" i]',
			'[aria-valuenow][aria-label*="page" i]',
			'viewer-page-selector input',
			'#pageSelector input',
			'#page-selector input',
				'#pageNumber',
				'#page-number',
			];
			const pageControlCandidates = [];
			for (const root of roots) {
				for (const selector of controlSelectors) {
					let matches = [];
					try {
						matches = Array.from(root.querySelectorAll(selector));
					} catch {
						continue;
					}
					for (const element of matches) {
						const pageNumber = readElementPageNumber(element);
						if (pageNumber) pageControlCandidates.push({ pageNumber, source: "native-pdf-viewer-page-control" });
					}
				}
			}
			const preferredPageControl = pageControlCandidates.find((candidate) => candidate.pageNumber > 1) || pageControlCandidates[0];
			if (preferredPageControl) return preferredPageControl;

			const pageFieldCandidates = [];
			for (const root of roots) {
				let matches = [];
				try {
					matches = Array.from(root.querySelectorAll("input, [role='spinbutton'], [aria-valuenow]")).slice(0, 6000);
				} catch {
					continue;
				}
				for (const element of matches) {
					const label = [
						element.getAttribute("aria-label"),
						element.getAttribute("aria-valuetext"),
						element.getAttribute("title"),
						element.getAttribute("name"),
						element.id,
						element.className,
					]
						.filter(Boolean)
						.join(" ");
					if (!/page/i.test(label)) continue;
					const pageNumber = readElementPageNumber(element);
					if (pageNumber) pageFieldCandidates.push({ pageNumber, source: "native-pdf-viewer-page-field" });
				}
			}
			const preferredPageField = pageFieldCandidates.find((candidate) => candidate.pageNumber > 1) || pageFieldCandidates[0];
			if (preferredPageField) return preferredPageField;

			const thumbnailCandidates = [];
			for (const root of roots) {
				let matches = [];
				try {
					matches = Array.from(root.querySelectorAll('[aria-selected="true"], [selected], .selected, [role="tab"][aria-selected="true"]')).slice(0, 1000);
				} catch {
					continue;
				}
				for (const element of matches) {
					const label = [
						element.getAttribute("aria-label"),
						element.getAttribute("aria-valuetext"),
						element.getAttribute("title"),
						element.textContent,
					]
					.filter(Boolean)
						.join(" ");
					if (!/(thumbnail\\s+for\\s+page|\\bpage\\s+\\d+\\b)/i.test(label)) continue;
					const pageNumber = normalizePageNumber(label);
					if (pageNumber) thumbnailCandidates.push({ pageNumber, source: "native-pdf-viewer-selected-thumbnail" });
				}
			}
			const preferredThumbnail = thumbnailCandidates.find((candidate) => candidate.pageNumber > 1) || thumbnailCandidates[0];
			if (preferredThumbnail) return preferredThumbnail;

		const propertyCandidates = [];
		for (const root of roots) {
			for (const selector of ["pdf-viewer", "viewer-page-selector", "viewer-toolbar"]) {
				let matches = [];
				try {
					matches = Array.from(root.querySelectorAll(selector));
				} catch {
					continue;
				}
				propertyCandidates.push(...matches);
			}
		}
		for (const candidate of propertyCandidates) {
			for (const path of [
				["page"],
				["pageNo"],
				["pageNo_"],
				["pageNumber"],
				["pageNumber_"],
				["currentPage"],
				["currentPage_"],
				["currentPageNumber"],
				["currentPageNumber_"],
				["index"],
				["index_"],
				["viewport", "page"],
				["viewport", "position", "page"],
				["viewport", "position_", "page"],
				["viewport", "pageNo"],
				["viewport_", "page"],
				["viewport_", "pageNo"],
				["viewport_", "position", "page"],
				["viewport_", "position_", "page"],
				["viewport_", "getMostVisiblePage"],
			]) {
				let value = candidate;
				for (const key of path) value = typeof value?.[key] === "function" ? value[key]() : value?.[key];
				const pageNumber = normalizePageNumber(value);
				if (pageNumber) return { pageNumber, source: "native-pdf-viewer-property" };
			}
		}

		return null;
	})()`;
}

async function inferPdfPageNumberFromNativeChromePdfViewerFrame(tabId) {
	return await evaluateInMatchingFrame(
		tabId,
		frameOrContextLooksLikeNativeChromePdfViewer,
		getNativeChromePdfViewerPageExpression(),
		"No Chrome PDF viewer frame context found",
	);
}

function getNativeChromePdfViewerSelectionExpression() {
	const pageExpression = getNativeChromePdfViewerPageExpression();
	return `(() => {
		const normalizeText = (value) => String(value ?? "").replace(/\\s+/g, " ").trim();
		const rectToObject = (rect) => rect
			? {
				x: Math.round(rect.x || rect.left || 0),
				y: Math.round(rect.y || rect.top || 0),
				left: Math.round(rect.left || 0),
				top: Math.round(rect.top || 0),
				right: Math.round(rect.right || 0),
				bottom: Math.round(rect.bottom || 0),
				width: Math.round(rect.width || 0),
				height: Math.round(rect.height || 0),
			}
			: null;
		const selection = window.getSelection?.() || document.getSelection?.();
		const text = normalizeText(selection?.toString?.() || "");
		let range = null;
		let rect = null;
		try {
			range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
			rect = range && typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
		} catch {}
		let pageDetection = null;
		try {
			pageDetection = (${pageExpression});
		} catch {}
		const pageNumber = pageDetection && Number.isFinite(Number(pageDetection.pageNumber)) ? Number(pageDetection.pageNumber) : null;
		return {
			surface: "pdf",
			viewer: "chrome-pdf-viewer",
			source: "native-chrome-pdf-viewer-selection",
			hasSelection: Boolean(text),
			isCollapsed: Boolean(selection?.isCollapsed),
			text,
			rangeCount: Number(selection?.rangeCount || 0),
			rect: rect && (rect.width || rect.height) ? rectToObject(rect) : null,
			container: pageNumber
				? {
					tag: "pdf-page",
					text: \`Page \${pageNumber}\`,
					pageNumber,
				}
				: null,
			pageNumber,
			pageSource: pageDetection?.source || "",
			pdfAnchor: text
				? {
					surface: "pdf",
					viewer: "chrome-pdf-viewer",
					pageNumber,
					matchedText: text,
					textQuote: { exact: text },
				}
				: null,
		};
		})()`;
}

function getGoogleScholarReaderPageExpression() {
	return `(() => {
		const normalizePageNumber = (value) => {
			const match = String(value ?? "").match(/\\d+/);
			if (!match) return null;
			const pageNumber = Number.parseInt(match[0], 10);
			return Number.isFinite(pageNumber) && pageNumber > 0 ? pageNumber : null;
		};
		const readElementPageNumber = (element) => {
			if (!(element instanceof Element)) return null;
			const candidates = [
				"value" in element ? element.value : "",
				element.getAttribute("aria-valuenow"),
				element.getAttribute("aria-valuetext"),
				element.getAttribute("value"),
				element.getAttribute("data-page-number"),
				element.getAttribute("data-page"),
				element.getAttribute("data-pn"),
				element.getAttribute("title"),
				element.getAttribute("aria-label"),
				element.textContent,
			];
			for (const candidate of candidates) {
				const pageNumber = normalizePageNumber(candidate);
				if (pageNumber) return pageNumber;
			}
			return null;
		};
		const candidates = [];
		const addCandidate = (pageNumber, source, score = 0) => {
			pageNumber = normalizePageNumber(pageNumber);
			if (!pageNumber) return;
			candidates.push({ pageNumber, source, score });
		};
		const addInputFractionCandidate = (element, source, score = -1) => {
			if (!(element instanceof Element)) return;
			const pageNumber = readElementPageNumber(element);
			if (!pageNumber) return;
			const nearbyText = [
				"value" in element ? element.value : "",
				element.parentElement?.textContent,
				element.closest?.('[role="toolbar"], header, nav, .toolbar, .gsr-toolbar')?.textContent,
			]
				.filter(Boolean)
				.join(" ");
			const fractionMatch = Array.from(nearbyText.matchAll(/(?:^|\\D)(\\d{1,4})\\s*\\/\\s*(\\d{1,4})(?!\\d)/g))
				.find((match) => normalizePageNumber(match?.[1]) === pageNumber);
			const totalPages = normalizePageNumber(fractionMatch?.[2]);
			if (totalPages && totalPages >= pageNumber && totalPages > 1) {
				addCandidate(pageNumber, source, score);
			}
		};
		for (const selector of [
			".gsr-tb-pn-input",
			'input[aria-label*="page" i]',
			'input[title*="page" i]',
			'[role="spinbutton"][aria-label*="page" i]',
			'[aria-valuenow][aria-label*="page" i]',
		]) {
			for (const element of Array.from(document.querySelectorAll(selector)).slice(0, 20)) {
				addCandidate(readElementPageNumber(element), "google-scholar-page-control", 0);
			}
		}
		for (const element of Array.from(document.querySelectorAll("input, [role='spinbutton']")).slice(0, 80)) {
			addInputFractionCandidate(element, "google-scholar-page-fraction", -1);
		}
		for (const element of Array.from(document.querySelectorAll(".gsr-thumbnail.gsr-select, .gsr-thumbnail[aria-selected='true'], [aria-selected='true']")).slice(0, 50)) {
			const label = [
				element.getAttribute("aria-label"),
				element.getAttribute("title"),
				element.textContent,
			]
				.filter(Boolean)
				.join(" ");
			if (!/(?:thumbnail\\s+for\\s+page|\\bpage\\s+\\d+\\b|^\\s*\\d+\\s*$)/i.test(label)) continue;
			addCandidate(readElementPageNumber(element) || label, "google-scholar-selected-thumbnail", 1);
		}
		const centerY = Math.max(1, Number(window.innerHeight || document.documentElement?.clientHeight || 1)) / 2;
		for (const element of Array.from(document.querySelectorAll(".gsr-page[data-pn], [data-pn], [data-page-number], [aria-label^='Page '], [aria-label^='page ']")).slice(0, 200)) {
			if (!(element instanceof Element)) continue;
			const rect = element.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
			const pageNumber = readElementPageNumber(element);
			if (!pageNumber) continue;
			const score = rect.top <= centerY && rect.bottom >= centerY ? 0 : Math.min(Math.abs(rect.top - centerY), Math.abs(rect.bottom - centerY)) + 10;
			addCandidate(pageNumber, "google-scholar-visible-page", score);
		}
		candidates.sort((left, right) => left.score - right.score || Number(right.pageNumber > 1) - Number(left.pageNumber > 1));
		return candidates[0] || null;
	})()`;
}

function getGoogleScholarReaderSelectionExpression() {
	return `(() => {
		const normalizeText = (value) => String(value ?? "").replace(/\\s+/g, " ").trim();
		const normalizePageNumber = (value) => {
			const match = String(value ?? "").match(/\\d+/);
			if (!match) return null;
			const pageNumber = Number.parseInt(match[0], 10);
			return Number.isFinite(pageNumber) && pageNumber > 0 ? pageNumber : null;
		};
		const selection = window.getSelection?.() || document.getSelection?.();
		const text = normalizeText(selection?.toString?.() || "");
		let range = null;
		let containerElement = null;
		try {
			range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
			containerElement = range?.commonAncestorContainer instanceof Element
				? range.commonAncestorContainer
			: range?.commonAncestorContainer?.parentElement || null;
		} catch {}
		const pageElement = containerElement?.closest?.(".gsr-page") || null;
		let pageDetection = null;
		try {
			pageDetection = (${getGoogleScholarReaderPageExpression()});
		} catch {}
		const pageNumber =
			normalizePageNumber(pageElement?.getAttribute?.("data-pn")) ||
			normalizePageNumber(pageDetection?.pageNumber) ||
			normalizePageNumber(document.querySelector(".gsr-tb-pn-input")?.value) ||
			normalizePageNumber(document.querySelector(".gsr-thumbnail.gsr-select")?.getAttribute?.("aria-label"));
		return {
			surface: "pdf",
			viewer: "google-scholar",
			source: "google-scholar-reader-target-selection",
			hasSelection: Boolean(text),
			isCollapsed: Boolean(selection?.isCollapsed),
			text,
			rangeCount: Number(selection?.rangeCount || 0),
			container: pageElement
				? {
					tag: pageElement.tagName?.toLowerCase?.() || "",
					className: String(pageElement.className || "").slice(0, 120),
					pageNumber,
				}
				: null,
			pageNumber,
			pageSource: pageDetection?.source || "",
			url: location.href,
			title: document.title,
			pdfAnchor: text
				? {
					surface: "pdf",
					viewer: "google-scholar",
					pageNumber,
					matchedText: text,
					textQuote: { exact: text },
				}
				: null,
		};
	})()`;
}

function selectionPayloadHasText(payload) {
	return Boolean(String(payload?.text || "").replace(/\s+/g, " ").trim());
}

function normalizeClipboardSelectionText(value) {
	return String(value ?? "")
		.replace(/\u00a0/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

// Spaces and line breaks don't count: a long paragraph is read in pieces, and
// Chinese or Japanese has no space where it is split.
function googleDocsExportTextContainsSelection(content, selectionText) {
	const bare = (value) => String(value ?? "").replace(/\s+/g, "").toLowerCase();
	const selection = bare(selectionText);
	return Boolean(selection) && bare(content?.text || content?.markdown).includes(selection);
}

function getGoogleDocsTextEventCopyExpression() {
	return `(() => {
		const frames = Array.from(document.querySelectorAll("iframe.docs-texteventtarget-iframe"));
		const attempts = [];
		for (const frame of frames) {
			const frameClass = String(frame.className || "");
			try {
				const doc = frame.contentDocument;
				const win = frame.contentWindow;
				if (!doc || !win) {
					attempts.push({ ok: false, frameClass, reason: "missing contentDocument" });
					continue;
				}
				const selection = win.getSelection?.();
				const activeElement = doc.activeElement || doc.body;
				frame.focus?.();
				win.focus?.();
				activeElement?.focus?.();
				const ok = Boolean(doc.execCommand?.("copy"));
				attempts.push({
					ok,
					frameClass,
					activeTag: activeElement?.tagName || "",
					selectionTextLength: String(selection?.toString?.() || "").replace(/\\s+/g, " ").trim().length,
					rangeCount: Number(selection?.rangeCount || 0),
				});
				if (ok) return { ok: true, source: "google-docs-text-event-iframe", attempts };
			} catch (error) {
				attempts.push({ ok: false, frameClass, error: error?.message || String(error) });
			}
		}
		return { ok: false, source: "google-docs-text-event-iframe", attempts };
	})()`;
}

async function sendOffscreenClipboardMessage(type, payload = {}) {
	await ensureOffscreenDocument();
	const response = await chrome.runtime.sendMessage({
		target: "offscreen",
		type,
		...payload,
	});
	if (!response?.ok) throw new Error(response?.error || `Offscreen clipboard message failed: ${type}`);
	return response;
}

async function sendSidebarClipboardMessage(type, payload = {}) {
	const response = await chrome.runtime.sendMessage({
		target: "sidebar",
		type,
		...payload,
	});
	if (!response?.ok) throw new Error(response?.error || `Sidebar clipboard message failed: ${type}`);
	return response;
}

async function readTextFromOffscreenClipboard() {
	const response = await sendOffscreenClipboardMessage("offscreen:clipboard-read");
	return String(response.text || "");
}

async function writeTextToOffscreenClipboard(text) {
	await sendOffscreenClipboardMessage("offscreen:clipboard-write", { text: String(text ?? "") });
}

async function readClipboardTextForRestore() {
	const snapshot = await sendOffscreenClipboardMessage("offscreen:clipboard-snapshot");
	if (snapshot.canRestoreTextOnly !== true) {
		throw new Error("Selection copy skipped to preserve non-text or unknown clipboard formats.");
	}
	return String(snapshot.text ?? "");
}

async function readTextFromExtensionClipboard() {
	const errors = [];
	try {
		const response = await sendSidebarClipboardMessage("sidebar:clipboard-read");
		return String(response.text || "");
	} catch (error) {
		errors.push(`sidebar: ${error?.message || String(error)}`);
	}
	try {
		return await readTextFromOffscreenClipboard();
	} catch (error) {
		errors.push(`offscreen: ${error?.message || String(error)}`);
	}
	throw new Error(`Could not read clipboard text (${errors.join("; ")})`);
}

async function writeTextToExtensionClipboard(text) {
	const value = String(text ?? "");
	const errors = [];
	try {
		await sendSidebarClipboardMessage("sidebar:clipboard-write", { text: value });
		return;
	} catch (error) {
		errors.push(`sidebar: ${error?.message || String(error)}`);
	}
	try {
		await writeTextToOffscreenClipboard(value);
		return;
	} catch (error) {
		errors.push(`offscreen: ${error?.message || String(error)}`);
	}
	throw new Error(`Could not write clipboard text (${errors.join("; ")})`);
}

async function copyGoogleDocsSelectionThroughTextEventIframe(tab) {
	return await withDebugger(tab.id, async ({ send }) => {
		const result = await evaluateDebuggerExpression(
			send,
			getGoogleDocsTextEventCopyExpression(),
			undefined,
			"Could not copy selected Google Docs text",
		);
		if (!result?.ok) {
			throw new Error("Google Docs text-event iframe did not report a successful copy.");
		}
		return result;
	});
}

async function maybeGetGoogleDocsClipboardSelection(tab, currentSelection) {
	if (selectionPayloadHasText(currentSelection)) return currentSelection;
	if (!isGoogleDocsDocumentUrl(tab?.url)) return currentSelection;

	let originalClipboard = "";
	let marker = "";
	let canRestoreClipboard = false;
	const fallback = {
		attempted: true,
		ok: false,
		source: "google-docs-text-event-iframe-copy",
	};
	try {
		originalClipboard = await readClipboardTextForRestore();
		marker = `${GOOGLE_DOCS_CLIPBOARD_MARKER_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2)}`;
		await writeTextToExtensionClipboard(marker);
		canRestoreClipboard = true;
		const copyResult = await copyGoogleDocsSelectionThroughTextEventIframe(tab);
		await delay(80);
		const copiedText = normalizeClipboardSelectionText(await readTextFromExtensionClipboard());
		if (!copiedText || copiedText === marker) {
			return {
				...(currentSelection || {}),
				googleDocsSelectionFallback: {
					...fallback,
					error: "Google Docs copy did not put selected text on the clipboard.",
					copyResult,
				},
			};
		}
		const content = await extractGoogleDocsTextExportForTab(tab, { maxChars: 50000 });
		const validatedAgainstExport = googleDocsExportTextContainsSelection(content, copiedText);
		if (!validatedAgainstExport && !content?.unsupported) {
			return {
				...(currentSelection || {}),
				googleDocsSelectionFallback: {
					...fallback,
					error: "Copied Google Docs text did not match the document text export.",
					copiedTextLength: copiedText.length,
					copyResult,
				},
			};
		}
		return {
			surface: "google-docs",
			source: "google-docs-text-event-iframe-copy",
			hasSelection: true,
			isCollapsed: false,
			text: copiedText,
			url: tab?.url || "",
			title: tab?.title || "",
			validatedAgainstExport,
			exportUrl: content?.exportUrl || "",
			googleDocsSelectionFallback: {
				...fallback,
				ok: true,
				copiedTextLength: copiedText.length,
				validatedAgainstExport,
				copyResult,
			},
		};
	} catch (error) {
		return {
			...(currentSelection || {}),
			googleDocsSelectionFallback: {
				...fallback,
				error: error?.message || String(error),
			},
		};
	} finally {
		if (canRestoreClipboard) {
			try {
				await writeTextToExtensionClipboard(originalClipboard);
			} catch {}
		}
	}
}

async function dispatchCopyShortcutToTab(tab) {
	if (!tab?.id) throw new Error("No tab available for browser selection copy.");
	const platform = await chrome.runtime.getPlatformInfo().catch(() => null);
	const modifier = platform?.os === "mac" ? 4 : 2;
	const pageTarget = await getDebuggerPageTargetForTab(tab).catch(() => null);
	const googleScholarTargets = await getGoogleScholarReaderDebuggerTargets(tab).catch(() => []);
	const nativePdfTargets = await getNativeChromePdfViewerDebuggerTargets(tab).catch(() => []);
	const sendCopy = async (send) => {
		await send("Input.dispatchKeyEvent", {
			type: "rawKeyDown",
			modifiers: modifier,
			key: "c",
			code: "KeyC",
			windowsVirtualKeyCode: 67,
			nativeVirtualKeyCode: 67,
		});
		await send("Input.dispatchKeyEvent", {
			type: "keyUp",
			modifiers: modifier,
			key: "c",
			code: "KeyC",
			windowsVirtualKeyCode: 67,
			nativeVirtualKeyCode: 67,
		});
	};
	const targetIds = [
		...googleScholarTargets,
		pageTarget,
		...nativePdfTargets,
	]
		.map((targetInfo) => debuggerTargetId(targetInfo))
		.filter(Boolean);
	const uniqueTargetIds = [...new Set(targetIds)];
	let lastError = null;
	for (const targetId of uniqueTargetIds) {
		try {
			await withDebuggerTarget({ targetId }, async ({ send }) => {
				await sendCopy(send);
			});
			return;
		} catch (error) {
			lastError = error;
		}
	}
	try {
		await withDebugger(tab.id, async ({ send }) => {
			await sendCopy(send);
		});
	} catch (error) {
		throw lastError || error;
	}
}

async function maybeGetBrowserClipboardPdfSelection(tab, currentSelection) {
	if (selectionPayloadHasText(currentSelection)) return currentSelection;
	if (!tab?.id || !isLikelyPdfResourceUrl(tab?.url)) return currentSelection;

	let originalClipboard = "";
	let marker = "";
	let canRestoreClipboard = false;
	const fallback = {
		attempted: true,
		ok: false,
		source: "browser-selection-keyboard-copy",
	};
	try {
		// Keep reads in extension contexts with clipboardRead permission. Reading
		// through the PDF page asks for site permission, even with no selection.
		// Abort if setup fails: without the marker, old clipboard text could be
		// mistaken for a selection, and Copy could overwrite data we cannot restore.
		originalClipboard = await readClipboardTextForRestore();
		marker = `${BROWSER_SELECTION_CLIPBOARD_MARKER_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2)}`;
		await writeTextToExtensionClipboard(marker);
		canRestoreClipboard = true;
		await focusTab(tab.id);
		await dispatchCopyShortcutToTab(tab);
		await delay(180);
		const copiedRawText = await readTextFromExtensionClipboard();
		const copiedText = normalizeClipboardSelectionText(copiedRawText);
		if (!copiedText || copiedText === marker) {
			return {
				...(currentSelection || {}),
				browserClipboardSelectionFallback: {
					...fallback,
					error: "Browser copy did not expose selected PDF text on the clipboard.",
				},
			};
		}
		let pageNumber = normalizePdfPageNumber(currentSelection?.pageNumber || currentSelection?.pdfAnchor?.pageNumber);
		if (!pageNumber) {
			try {
				const pageLocation = await inferInitialPdfViewerPageLocation({}, tab, normalizePdfUrlCandidate(tab.url, "", { allowFile: true }) || tab.url);
				pageNumber = normalizePdfPageNumber(pageLocation?.pageNumber);
			} catch {}
		}
		const pdfAnchor = {
			surface: "pdf",
			viewer: currentSelection?.viewer || "browser-pdf-selection",
			...(pageNumber ? { pageNumber } : {}),
			matchedText: copiedText,
			textQuote: { exact: copiedText },
		};
		return {
			surface: "pdf",
			viewer: currentSelection?.viewer || "browser-pdf-selection",
			source: "browser-selection-keyboard-copy",
			hasSelection: true,
			isCollapsed: false,
			text: copiedText,
			url: tab?.url || "",
			title: tab?.title || "",
			...(pageNumber ? { pageNumber } : {}),
			pdfAnchor,
			browserClipboardSelectionFallback: {
				...fallback,
				ok: true,
				copiedTextLength: copiedText.length,
			},
		};
	} catch (error) {
		return {
			...(currentSelection || {}),
			browserClipboardSelectionFallback: {
				...fallback,
				error: error?.message || String(error),
			},
		};
	} finally {
		if (canRestoreClipboard) {
			try {
				await writeTextToExtensionClipboard(originalClipboard);
			} catch {}
		}
	}
}

function getDebuggerFrameSelectionExpression() {
	return `(() => {
		const normalizeText = (value) => String(value ?? "").replace(/\\s+/g, " ").trim();
		const rectToObject = (rect) => rect
			? {
				x: Math.round(rect.x || rect.left || 0),
				y: Math.round(rect.y || rect.top || 0),
				left: Math.round(rect.left || 0),
				top: Math.round(rect.top || 0),
				right: Math.round(rect.right || 0),
				bottom: Math.round(rect.bottom || 0),
				width: Math.round(rect.width || 0),
				height: Math.round(rect.height || 0),
			}
			: null;
		const selection = window.getSelection?.() || document.getSelection?.();
		const text = normalizeText(selection?.toString?.() || "");
		let range = null;
		let rect = null;
		try {
			range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
			rect = range && typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
		} catch {}
		const containerElement = range?.commonAncestorContainer instanceof Element
			? range.commonAncestorContainer
			: range?.commonAncestorContainer?.parentElement || null;
		return {
			surface: "web",
			source: "debugger-frame-selection",
			hasSelection: Boolean(text),
			isCollapsed: Boolean(selection?.isCollapsed),
			text,
			rangeCount: Number(selection?.rangeCount || 0),
			rect: rect && (rect.width || rect.height) ? rectToObject(rect) : null,
			container: containerElement
				? {
					tag: containerElement.tagName?.toLowerCase?.() || "",
					id: containerElement.id || "",
					className: String(containerElement.className || "").slice(0, 120),
					text: normalizeText(containerElement.textContent || "").slice(0, 160),
				}
				: null,
			url: location.href,
			title: document.title,
			scrollX: window.scrollX,
			scrollY: window.scrollY,
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
		};
	})()`;
}

async function getDebuggerFrameSelection(tabId) {
	const expression = getDebuggerFrameSelectionExpression();
	return await withDebuggerFrameContexts(
		tabId,
		(frame, context) => {
			if (!context?.auxData?.isDefault) return false;
			const url = String(frame?.url || "");
			if (!url) return false;
			return /^(https?|file):/i.test(url);
		},
		async ({ send, candidates }) => {
			let bestSelection = null;
			let lastError = null;
			for (const context of candidates) {
				try {
					const selection = await evaluateDebuggerExpression(
						send,
						expression,
						context.id,
						"Could not read selected text from frame",
					);
					if (!selectionPayloadHasText(selection)) continue;
					if (!bestSelection || String(selection.text || "").length > String(bestSelection.text || "").length) {
						bestSelection = {
							...selection,
							frameId: context?.auxData?.frameId || "",
							contextOrigin: context?.origin || "",
						};
					}
				} catch (error) {
					lastError = error;
				}
			}
			if (bestSelection) return bestSelection;
			throw lastError || new Error("No selected text found in frame contexts");
		},
	);
}

async function maybeGetDebuggerFrameSelection(tab, currentSelection) {
	if (selectionPayloadHasText(currentSelection)) return currentSelection;
	let lastError = null;
	try {
		const selection = await getDebuggerFrameSelection(tab.id);
		if (selectionPayloadHasText(selection)) return selection;
	} catch (error) {
		lastError = error;
	}
	if (lastError && currentSelection && typeof currentSelection === "object") {
		return {
			...currentSelection,
			debuggerFrameSelectionFallback: {
				attempted: true,
				ok: false,
				error: lastError?.message || String(lastError),
			},
		};
	}
	return currentSelection;
}

function normalizeReadableContentText(payload) {
	return String(payload?.markdown || payload?.text || payload?.reason || "")
		.replace(/\s+/g, " ")
		.trim();
}

function readableContentQueryTokens(query) {
	const stopWords = new Set([
		"about",
		"also",
		"and",
		"are",
		"context",
		"does",
		"each",
		"for",
		"from",
		"have",
		"page",
		"same",
		"that",
		"the",
		"this",
		"three",
		"using",
		"what",
		"which",
		"with",
	]);
	return Array.from(
		new Set(
			String(query || "")
				.toLowerCase()
				.match(/[a-z][a-z0-9._-]{2,}|[0-9]+(?:\.[0-9]+)?%?/g) || [],
		),
	)
		.filter((token) => !stopWords.has(token))
		.slice(0, 32);
}

function readableContentQueryScore(text, tokens) {
	if (!tokens.length) return 0;
	const haystack = String(text || "").toLowerCase();
	let score = 0;
	for (const token of tokens) {
		if (!token) continue;
		if (haystack.includes(token)) score += /[0-9.%]/.test(token) ? 5 : Math.min(4, Math.max(1, token.length - 2));
		if (token.endsWith("s") && token.length > 4 && haystack.includes(token.slice(0, -1))) score += 1;
	}
	return score;
}

function isLikelyOnlineTextbookReaderUrl(url) {
	let parsed;
	try {
		parsed = new URL(String(url || ""));
	} catch {
		return false;
	}
	if (!/^(https?|file):$/i.test(parsed.protocol)) return false;
	const host = parsed.hostname.toLowerCase();
	if (
		/(^|\.)(vitalsource\.com|jigsaw\.vitalsource\.com|pearson\.com|cengage\.com|mheducation\.com|mcgrawhill\.com|redshelf\.com|brytewave\.com|perusall\.com|zybooks\.com)$/i.test(
			host,
		)
	) {
		return true;
	}
	const path = parsed.pathname.toLowerCase();
	return parsed.protocol === "file:" && /\b(ebook|textbook|courseware|reader)\b/.test(path);
}

function isLikelyOnlineTextbookReaderTab(tab) {
	return isLikelyOnlineTextbookReaderUrl(tab?.url);
}

function sameOriginUrls(firstUrl, secondUrl) {
	try {
		return new URL(String(firstUrl || "")).origin === new URL(String(secondUrl || "")).origin;
	} catch {
		return false;
	}
}

function readableContentLooksLikeReaderSearchUi(payload) {
	const text = normalizeReadableContentText(payload).toLowerCase();
	if (!text) return false;
	const searchChromeSignals = [
		/\bsearch across book\b/,
		/\bchapters containing search results?\b/,
		/\bcontent\s*\(\d+\)\s*figures\s*\(\d+\)\s*workbook\s*\(\d+\)/,
		/\bfigures\s*\(\d+\)\s*workbook\s*\(\d+\)/,
		/\b\d+\s+results?\b/,
	];
	const signalCount = searchChromeSignals.reduce((total, pattern) => total + (pattern.test(text) ? 1 : 0), 0);
	return signalCount >= 2 || (/^#\s*vitalsource bookshelf\b/.test(text) && /\bsearch\b/.test(text));
}

// An embedded-content shell: the top document carries only chrome/title text
// while the body lives in a cross-origin subframe (Claude artifact pages,
// sandboxed previews, embedded readers).
const EMBEDDED_CONTENT_SHELL_TOP_TEXT_MAX_CHARS = 600;

async function tabHasCrossOriginContentSubframe(tabId, tabUrl) {
	const frames = await getAllFramesForTab(tabId).catch(() => []);
	let tabHost = "";
	try {
		tabHost = new URL(String(tabUrl || "")).host;
	} catch {}
	return frames.some((frame) => {
		if (!frame || frame.frameId === 0) return false;
		const url = String(frame.url || "");
		if (!/^https?:/i.test(url)) return false;
		try {
			return new URL(url).host !== tabHost;
		} catch {
			return false;
		}
	});
}

async function shouldTryDebuggerFrameReadableContent(tab, currentContent, options = {}) {
	const url = String(tab?.url || "");
	if (!/^(https?|file):/i.test(url)) return false;
	const currentText = normalizeReadableContentText(currentContent);
	const currentLength = currentText.length;
	const tokens = readableContentQueryTokens(options.query);
	if (!isLikelyOnlineTextbookReaderTab(tab)) {
		// Embedded-content shells qualify too: the shape is chrome-thin top
		// text plus a cross-origin body frame. Anything else keeps the
		// single-frame fast path.
		if (currentLength >= EMBEDDED_CONTENT_SHELL_TOP_TEXT_MAX_CHARS) return false;
		return await tabHasCrossOriginContentSubframe(tab?.id, url);
	}
	if (readableContentLooksLikeReaderSearchUi(currentContent)) return true;
	if (tokens.length && readableContentQueryScore(currentText, tokens) <= 0) return true;
	if (currentLength < 5000) return true;
	const blockCount = Number(currentContent?.blockCount || currentContent?.blocks?.length || 0);
	return blockCount > 0 && blockCount < 5;
}

function debuggerFrameReadableContentIsBetter(candidate, currentContent, options = {}) {
	const candidateText = normalizeReadableContentText(candidate);
	const currentText = normalizeReadableContentText(currentContent);
	const candidateLength = candidateText.length;
	const currentLength = currentText.length;
	const tokens = readableContentQueryTokens(options.query);
	const candidateQueryScore = readableContentQueryScore(candidateText, tokens);
	const currentQueryScore = readableContentQueryScore(currentText, tokens);
	// A frame whose text has none of the query's terms while the top page has
	// them is an unrelated embed (ad, widget), not the body frame.
	if (tokens.length && candidateQueryScore <= 0 && currentQueryScore > 0) return false;
	if (candidateLength < 1000) {
		// A shell page whose top document is only chrome/title still gains
		// from a modest frame body; anything else needs a substantial one.
		if (!(currentLength < EMBEDDED_CONTENT_SHELL_TOP_TEXT_MAX_CHARS && candidateLength >= currentLength + 200)) return false;
	}
	if (readableContentLooksLikeReaderSearchUi(currentContent) && !readableContentLooksLikeReaderSearchUi(candidate)) return true;
	if (tokens.length && candidateQueryScore > currentQueryScore) return true;
	if (currentLength < 1000) return true;
	if (candidateLength >= currentLength + 1200 && (currentLength < 5000 || candidateLength >= currentLength * 1.5)) return true;
	return false;
}

async function getDebuggerFrameReadableContent(tabId, options = {}, currentContent = null, tab = null) {
	const extractOptions = {
		maxChars: options.maxChars,
		query: options.query,
		maxHeadingOutline: options.maxHeadingOutline,
	};
	const expression = `(${extractReadableContentInPage.toString()})(${JSON.stringify(extractOptions)})`;
	const queryTokens = readableContentQueryTokens(options.query);
	return await withDebuggerFrameContexts(
		tabId,
		(frame, context) => {
			if (!context?.auxData?.isDefault) return false;
			const url = String(frame?.url || "");
			if (!url || !/^(https?|file):/i.test(url)) return false;
			if (tab?.url && sameOriginUrls(tab.url, url)) return true;
			return isLikelyOnlineTextbookReaderUrl(url);
		},
		async ({ send, candidates }) => {
			let bestContent = null;
			let bestScore = -Infinity;
			let lastError = null;
			for (const context of candidates) {
				try {
					const content = await evaluateDebuggerExpression(
						send,
						expression,
						context.id,
						"Could not read readable content from frame",
					);
					if (!content || typeof content !== "object") continue;
					const text = normalizeReadableContentText(content);
					if (text.length < 1000) continue;
					const queryScore = readableContentQueryScore(text, queryTokens);
					const score = queryScore * 100000 + Math.min(text.length, 50000);
					const enriched = {
						...content,
						surface: content.surface || "web-frame",
						source: "debugger-frame-readable-content",
						frameId: context?.auxData?.frameId || "",
						contextOrigin: context?.origin || "",
						frameTitle: content.title || "",
						frameUrl: content.url || "",
					};
					if (score > bestScore && debuggerFrameReadableContentIsBetter(enriched, currentContent, options)) {
						bestScore = score;
						bestContent = enriched;
					}
				} catch (error) {
					lastError = error;
				}
			}
			if (bestContent) return bestContent;
			throw lastError || new Error("No readable nested frame content found");
		},
	);
}

// Readable extraction inside subframes via chrome.scripting (no debugger
// attach); returns the richest non-top-frame result from a DOMINANT frame or
// null. The dominance gate (frame viewport at least ~30% of the top frame's)
// keeps ad/widget iframes on short pages from being mistaken for the body
// frame. The extractor is injected directly as a function — string-eval
// injection would be blocked by frames whose CSP bans unsafe-eval (Claude
// artifact frames do).
// Frame viewport areas via a cheap scripting probe. Used to require that a
// frame chosen to replace top-document content is DOMINANT (>=30% of the top
// frame's viewport) — an ad/widget embed on a short page is not the body.
async function getFrameViewportAreasForTab(tabId) {
	const areas = new Map();
	try {
		const results = await executeScriptInAllFrames(tabId, () => ({ width: window.innerWidth, height: window.innerHeight }), []);
		for (const entry of Array.isArray(results) ? results : []) {
			if (entry?.result) areas.set(entry.frameId, Math.max(0, entry.result.width * entry.result.height));
		}
	} catch {}
	return areas;
}

function frameAreaIsDominant(areas, frameId) {
	const topArea = areas.get(0) || 0;
	if (topArea <= 0) return true;
	return (areas.get(frameId) || 0) >= topArea * 0.3;
}

async function getScriptingFrameReadableContent(tabId, options = {}) {
	const frameAreas = await getFrameViewportAreasForTab(tabId);
	const results = await executeScriptInAllFrames(tabId, extractReadableContentInPage, [
		{ maxChars: options.maxChars, query: options.query },
	]);
	let best = null;
	for (const entry of Array.isArray(results) ? results : []) {
		if (!entry || entry.frameId === 0) continue;
		if (!frameAreaIsDominant(frameAreas, entry.frameId)) continue;
		const value = entry.result;
		if (!value || typeof value !== "object") continue;
		const length = normalizeReadableContentText(value).length;
		if (!best || length > best.length) best = { value, length };
	}
	return best?.value || null;
}

async function maybeGetDebuggerFrameReadableContent(tab, currentContent, options = {}) {
	if (!(await shouldTryDebuggerFrameReadableContent(tab, currentContent, options))) return currentContent;
	try {
		const scriptingContent = await getScriptingFrameReadableContent(tab.id, options);
		if (debuggerFrameReadableContentIsBetter(scriptingContent, currentContent, options)) return scriptingContent;
	} catch {}
	try {
		const content = await getDebuggerFrameReadableContent(tab.id, options, currentContent, tab);
		if (debuggerFrameReadableContentIsBetter(content, currentContent, options)) return content;
	} catch {}
	return currentContent;
}

function isLikelyNativeChromePdfSelectionTab(tab) {
	const tabUrl = String(tab?.url || "");
	return tabUrl.startsWith(NATIVE_CHROME_PDF_VIEWER_PREFIX) || isLikelyPdfResourceUrl(tabUrl);
}

async function getNativeChromePdfViewerSelectionFromTarget(tab) {
	const expression = getNativeChromePdfViewerSelectionExpression();
	const targets = await getNativeChromePdfViewerDebuggerTargets(tab);
	let lastError = null;
	for (const targetInfo of targets) {
		const targetId = nativeChromePdfTargetId(targetInfo);
		if (!targetId) continue;
		try {
			return await withDebuggerTarget({ targetId }, async ({ send }) => {
				await send("Runtime.enable");
				return await evaluateDebuggerExpression(
					send,
					expression,
					undefined,
					"Could not read selection from Chrome PDF viewer target",
				);
			});
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError) throw lastError;
	return null;
}

async function getNativeChromePdfViewerSelectionFromFrame(tabId) {
	return await evaluateInMatchingFrame(
		tabId,
		frameOrContextLooksLikeNativeChromePdfViewer,
		getNativeChromePdfViewerSelectionExpression(),
		"No Chrome PDF viewer frame context found",
	);
}

async function getGoogleScholarReaderSelectionFromTarget(tab) {
	const expression = getGoogleScholarReaderSelectionExpression();
	const targets = await getGoogleScholarReaderDebuggerTargets(tab);
	let lastError = null;
	for (const targetInfo of targets) {
		const targetId = debuggerTargetId(targetInfo);
		if (!targetId) continue;
		try {
			return await withDebuggerTarget({ targetId }, async ({ send }) => {
				await send("Runtime.enable");
				return await evaluateDebuggerExpression(
					send,
					expression,
					undefined,
					"Could not read selection from Google Scholar PDF Reader target",
				);
			});
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError) throw lastError;
	return null;
}

async function inferPdfPageNumberFromGoogleScholarReaderTarget(tab) {
	const expression = getGoogleScholarReaderPageExpression();
	const targets = await getGoogleScholarReaderDebuggerTargets(tab);
	let lastError = null;
	for (const targetInfo of targets) {
		const targetId = debuggerTargetId(targetInfo);
		if (!targetId) continue;
		try {
			const detection = await withDebuggerTarget({ targetId }, async ({ send }) => {
				await send("Runtime.enable");
				return await evaluateDebuggerExpression(
					send,
					expression,
					undefined,
					"Could not infer page from Google Scholar PDF Reader target",
				);
			});
			const normalized = normalizePdfPageDetection(detection, "google-scholar-reader-target-page");
			if (normalized) {
				return {
					...normalized,
					source: `google-scholar-reader-target:${normalized.source}`,
				};
			}
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError) throw lastError;
	return null;
}

async function inferPdfPageNumberFromGoogleScholarReaderFrame(tabId) {
	const detection = await evaluateInMatchingFrame(
		tabId,
		frameOrContextLooksLikeGoogleScholarReader,
		getGoogleScholarReaderPageExpression(),
		"No Google Scholar PDF Reader frame context found",
	);
	const normalized = normalizePdfPageDetection(detection, "google-scholar-reader-frame-page");
	if (!normalized) return null;
	return {
		...normalized,
		source: `google-scholar-reader-frame:${normalized.source}`,
	};
}

async function inferPdfPageNumberFromGoogleScholarReaderContexts(tabId) {
	const expression = getGoogleScholarReaderPageExpression();
	return await withDebuggerFrameContexts(
		tabId,
		(frame, context) => !frameOrContextLooksLikeOwnExtension(frame, context),
		async ({ send, candidates }) => {
			if (!candidates.length) throw new Error("No debugger contexts found for PDF page detection");
			let lastError = null;
			const detections = [];
			for (const context of candidates) {
				try {
					const detection = await evaluateDebuggerExpression(
						send,
						expression,
						context.id,
						"Could not infer page from debugger context",
					);
					const normalized = normalizeNonDefaultPdfPageDetection(detection, "google-scholar-reader-context-page");
					if (!normalized) continue;
					detections.push({
						...normalized,
						source: `google-scholar-reader-context:${normalized.source}`,
						contextOrigin: context?.origin || "",
						contextName: context?.name || "",
					});
				} catch (error) {
					lastError = error;
				}
			}
			detections.sort((left, right) => Number(left.score ?? 0) - Number(right.score ?? 0) || left.pageNumber - right.pageNumber);
			if (detections[0]) return detections[0];
			throw lastError || new Error("No debugger context exposed a PDF page number");
		},
	);
}

async function maybeGetNativeChromePdfViewerSelection(tab, currentSelection) {
	if (selectionPayloadHasText(currentSelection)) return currentSelection;
	if (!isLikelyNativeChromePdfSelectionTab(tab)) return currentSelection;
	let lastError = null;
	for (const readNativeSelection of [
		() => getNativeChromePdfViewerSelectionFromTarget(tab),
		() => getNativeChromePdfViewerSelectionFromFrame(tab.id),
	]) {
		try {
			const selection = await readNativeSelection();
			if (selectionPayloadHasText(selection)) return selection;
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError && currentSelection && typeof currentSelection === "object") {
		return {
			...currentSelection,
			nativePdfSelectionFallback: {
				attempted: true,
				ok: false,
				error: lastError?.message || String(lastError),
			},
		};
	}
	return currentSelection;
}

async function maybeGetGoogleScholarReaderSelection(tab, currentSelection) {
	if (selectionPayloadHasText(currentSelection)) return currentSelection;
	if (!tab?.id || !isLikelyPdfResourceUrl(tab?.url)) return currentSelection;
	const readerSurface = await detectGoogleScholarReaderSurface(tab);
	let lastError = null;
	try {
		const selection = await getGoogleScholarReaderSelectionFromTarget(tab);
		if (selectionPayloadHasText(selection)) return selection;
		if (selection && typeof selection === "object") return markGoogleScholarReaderSelectionSurface(selection, readerSurface);
	} catch (error) {
		lastError = error;
	}
	if ((lastError || readerSurface) && currentSelection && typeof currentSelection === "object") {
		const fallback = {
			attempted: true,
			ok: false,
			error: lastError?.message || String(lastError || "Google Scholar PDF Reader selection text was not exposed"),
		};
		return markGoogleScholarReaderSelectionSurface(
			{
				...currentSelection,
				googleScholarReaderSelectionFallback: fallback,
			},
			readerSurface,
			fallback,
		);
	}
	return currentSelection;
}

async function getNativeChromePdfViewerSelectionForHandoff(tab, pdfUrl = "") {
	if (!tab?.id || !isLikelyNativeChromePdfSelectionTab(tab)) return null;
	const selection = await maybeGetNativeChromePdfViewerSelection(tab, {
		hasSelection: false,
		isCollapsed: true,
		text: "",
	});
	return normalizePdfSelectionForViewerHandoff(selection, pdfUrl);
}

async function getGoogleScholarReaderSelectionForHandoff(tab, pdfUrl = "") {
	if (!tab?.id || !isLikelyPdfResourceUrl(tab?.url)) return null;
	const selection = await maybeGetGoogleScholarReaderSelection(tab, {
		hasSelection: false,
		isCollapsed: true,
		text: "",
	});
	return normalizePdfSelectionForViewerHandoff(selection, pdfUrl);
}

async function getPdfSelectionForViewerHandoff(tab, pdfUrl = "") {
	if (!tab?.id) return null;
	let pageSelection = null;
	try {
		pageSelection = await runPageToolkitMethod(tab.id, "getSelectionInfo");
		const handoffSelection = normalizePdfSelectionForViewerHandoff(pageSelection, pdfUrl);
		if (handoffSelection) {
			return {
				...handoffSelection,
				source: handoffSelection.source || "pdf-reader-selection-handoff",
			};
		}
	} catch (error) {
		if (!isRestrictedScriptingError(error) || !isLikelyNativeChromePdfSelectionTab(tab)) {
			log("Could not read PDF selection from page toolkit for viewer handoff", error?.message || String(error));
		} else {
			pageSelection = {
				surface: "pdf",
				viewer: "chrome-pdf-viewer",
				source: "native-chrome-pdf-viewer-restricted-main-frame",
				hasSelection: false,
				text: "",
				mainFrameSelectionError: error?.message || String(error),
			};
		}
	}
	try {
		const googleScholarSelection = await getGoogleScholarReaderSelectionForHandoff(tab, pdfUrl);
		if (googleScholarSelection) return googleScholarSelection;
	} catch (error) {
		log("Could not capture Google Scholar PDF Reader selection for viewer handoff", error?.message || String(error));
	}
	try {
		const nativeSelection = await getNativeChromePdfViewerSelectionForHandoff(tab, pdfUrl);
		if (nativeSelection) return nativeSelection;
	} catch (error) {
		log("Could not capture native PDF selection for viewer handoff", error?.message || String(error));
	}
	try {
		const clipboardSelection = await maybeGetBrowserClipboardPdfSelection(tab, pageSelection || { hasSelection: false, isCollapsed: true, text: "" });
		const handoffSelection = normalizePdfSelectionForViewerHandoff(clipboardSelection, pdfUrl);
		if (handoffSelection) return handoffSelection;
	} catch (error) {
		log("Could not capture browser clipboard PDF selection for viewer handoff", error?.message || String(error));
	}
	try {
		const frameSelection = await maybeGetDebuggerFrameSelection(tab, pageSelection || { hasSelection: false, isCollapsed: true, text: "" });
		const handoffSelection = normalizePdfSelectionForViewerHandoff(frameSelection, pdfUrl);
		if (handoffSelection) {
			return {
				...handoffSelection,
				source: handoffSelection.source || "pdf-frame-selection-handoff",
			};
		}
	} catch (error) {
		log("Could not capture frame PDF selection for viewer handoff", error?.message || String(error));
	}
	return null;
}

async function inferPdfPageNumberFromNativeChromePdfViewerTarget(tab) {
	const targets = await getNativeChromePdfViewerDebuggerTargets(tab);
	let lastError = null;
	for (const targetInfo of targets) {
		const targetId = nativeChromePdfTargetId(targetInfo);
		if (!targetId) continue;
		try {
			const detection = await withDebuggerTarget({ targetId }, async ({ send }) => {
				try {
					await send("Runtime.enable");
					const expressionResult = await evaluateDebuggerExpression(
						send,
						getNativeChromePdfViewerPageExpression(),
						undefined,
						"Could not infer PDF page from Chrome PDF viewer target",
					);
					const expressionDetection = normalizePdfPageDetection(expressionResult, "native-pdf-target-expression");
					if (expressionDetection) {
						return {
							...expressionDetection,
							source: `native-pdf-target:${expressionDetection.source}`,
						};
					}
				} catch (error) {
					lastError = error;
				}
				try {
					await send("Accessibility.enable");
					const tree = await send("Accessibility.getFullAXTree");
					const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
					const accessibilityDetection = normalizePdfPageDetection(
						inferPdfPageNumberFromAccessibilityNodes(nodes, "native-pdf-target-accessibility"),
						"native-pdf-target-accessibility",
					);
					if (accessibilityDetection) {
						return {
							...accessibilityDetection,
							source: `native-pdf-target:${accessibilityDetection.source}`,
						};
					}
				} catch (error) {
					lastError = error;
				}
				return null;
			});
			if (detection) return detection;
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError) throw lastError;
	return null;
}

async function inferPdfPageNumberFromRelatedDebuggerTargets(tabId) {
	return await withDebugger(tabId, async ({ target, send }) => {
		const sessions = [];
		const seenSessionIds = new Set();
		const sendToSession = async (sessionId, method, params = {}) => {
			return await withOperationTimeout(
				debuggerApi.sendCommand({ ...target, sessionId }, method, params),
				DEBUGGER_COMMAND_TIMEOUT_MS,
				`Debugger session command timed out: ${method}`,
			);
		};
		const addSession = (sessionId, targetInfo = {}, source = "target") => {
			if (!sessionId || seenSessionIds.has(sessionId)) return;
			seenSessionIds.add(sessionId);
			sessions.push({ sessionId, targetInfo, source });
		};
		const onEvent = (source, method, params) => {
			if (source.tabId !== target.tabId || method !== "Target.attachedToTarget") return;
			const sessionId = params?.sessionId;
			addSession(sessionId, params?.targetInfo, "attached-target");
			if (!sessionId) return;
			const sessionTarget = { ...source, sessionId };
			debuggerApi.sendCommand(sessionTarget, "Runtime.enable").catch(() => {});
			debuggerApi.sendCommand(sessionTarget, "Accessibility.enable").catch(() => {});
			debuggerApi
				.sendCommand(sessionTarget, "Target.setAutoAttach", {
					autoAttach: true,
					waitForDebuggerOnStart: false,
					flatten: true,
				})
				.catch(() => {});
		};
		debuggerApi.onEvent.addListener(onEvent);
		try {
			await send("Target.setAutoAttach", {
				autoAttach: true,
				waitForDebuggerOnStart: false,
				flatten: true,
			});
			await delay(350);
			let lastError = null;
			const rankedSessions = sessions
				.map((session) => {
					const url = String(session.targetInfo?.url || "");
					const type = String(session.targetInfo?.type || "");
					const title = String(session.targetInfo?.title || "");
					let score = 5;
					if (url.startsWith(NATIVE_CHROME_PDF_VIEWER_PREFIX)) score = 0;
					else if (/pdf/i.test(`${type} ${title} ${url}`)) score = 1;
					else if (/iframe|other/i.test(type)) score = 2;
					return { ...session, score };
				})
				.sort((a, b) => a.score - b.score);
			for (const session of rankedSessions) {
				try {
					const expressionResult = await evaluateDebuggerExpression(
						(method, params = {}) => sendToSession(session.sessionId, method, params),
						getNativeChromePdfViewerPageExpression(),
						undefined,
						"Could not infer PDF page from related PDF viewer target",
					);
					const expressionDetection = normalizeNonDefaultPdfPageDetection(
						expressionResult,
						`related-target:${session.targetInfo?.type || "target"}:expression`,
					);
					if (expressionDetection) return expressionDetection;
				} catch (error) {
					lastError = error;
				}
				try {
					await sendToSession(session.sessionId, "Accessibility.enable");
					const tree = await sendToSession(session.sessionId, "Accessibility.getFullAXTree");
					const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
					const accessibilityDetection = normalizeNonDefaultPdfPageDetection(
						inferPdfPageNumberFromAccessibilityNodes(
							nodes,
							`related-target:${session.targetInfo?.type || "target"}:accessibility`,
						),
					);
					if (accessibilityDetection) return accessibilityDetection;
				} catch (error) {
					lastError = error;
				}
			}
			if (lastError) throw lastError;
			return null;
		} finally {
			debuggerApi.onEvent.removeListener(onEvent);
			try {
				await send("Target.setAutoAttach", {
					autoAttach: false,
					waitForDebuggerOnStart: false,
					flatten: true,
				});
			} catch {}
		}
	});
}

async function inferPdfPageNumberFromDebuggerDefaultContext(tabId) {
	return await withDebugger(tabId, async ({ send }) => {
		await send("Page.enable");
		await send("Runtime.enable");
		const response = await send("Runtime.evaluate", {
			expression: getNativeChromePdfViewerPageExpression(),
			awaitPromise: true,
			returnByValue: true,
			userGesture: true,
		});
		if (response.exceptionDetails) {
			throw new Error(
				response.exceptionDetails.exception?.description ||
					response.exceptionDetails.text ||
					"Could not infer PDF page from debugger default context",
			);
		}
		return normalizeRemoteObject(response.result);
	});
}

function getDebuggerDomNodeAttributes(node) {
	const attrs = {};
	const attributes = Array.isArray(node?.attributes) ? node.attributes : [];
	for (let index = 0; index < attributes.length; index += 2) {
		attrs[String(attributes[index] || "").toLowerCase()] = String(attributes[index + 1] ?? "");
	}
	return attrs;
}

async function readDebuggerDomNodeDetails(send, node) {
	const attrs = getDebuggerDomNodeAttributes(node);
	const staticDetails = {
		nodeName: String(node?.nodeName || node?.localName || ""),
		nodeValue: String(node?.nodeValue || ""),
		...attrs,
	};
	try {
		const resolved = await send("DOM.resolveNode", { nodeId: node.nodeId });
		const objectId = resolved?.object?.objectId;
		if (!objectId) return staticDetails;
		try {
				const response = await send("Runtime.callFunctionOn", {
					objectId,
					functionDeclaration: `function() {
						const closestToolbar = typeof this.closest === "function"
							? this.closest('[role="toolbar"], header, nav, .toolbar, .gsr-toolbar, .viewer-toolbar, viewer-toolbar')
							: null;
						return {
							value: "value" in this ? this.value : "",
							textContent: this.textContent || "",
							parentTextContent: this.parentElement?.textContent || "",
							toolbarTextContent: closestToolbar?.textContent || "",
							ariaValueNow: this.getAttribute?.("aria-valuenow") || "",
							ariaValueText: this.getAttribute?.("aria-valuetext") || "",
							ariaLabel: this.getAttribute?.("aria-label") || "",
							ariaSelected: this.getAttribute?.("aria-selected") || "",
							title: this.getAttribute?.("title") || "",
						name: this.getAttribute?.("name") || "",
						id: this.id || "",
						className: typeof this.className === "string" ? this.className : "",
						role: this.getAttribute?.("role") || "",
						selected: Boolean(this.selected),
					};
				}`,
				returnByValue: true,
			});
			return {
				...staticDetails,
				...(normalizeRemoteObject(response?.result) || {}),
			};
		} finally {
			try {
				await send("Runtime.releaseObject", { objectId });
			} catch {}
		}
	} catch {
		return staticDetails;
	}
}

function inferPdfPageNumberFromDebuggerDomDetails(details) {
	const values = [
		details?.value,
		details?.ariaValueNow,
		details?.ariaValueText,
		details?.["aria-valuenow"],
		details?.["aria-valuetext"],
		details?.value,
		details?.textContent,
		details?.nodeValue,
	];
	for (const value of values) {
		const pageNumber = normalizePdfPageNumber(value);
		if (pageNumber) return pageNumber;
	}
	return null;
}

function inferPdfPageFractionFromDebuggerDomDetails(details) {
	const pageNumber = normalizePdfPageNumber(
		details?.value ||
			details?.ariaValueNow ||
			details?.ariaValueText ||
			details?.["aria-valuenow"] ||
			details?.["aria-valuetext"] ||
			details?.nodeValue,
	);
	if (!pageNumber) return null;
	const nearbyText = [
		details?.value,
		details?.textContent,
		details?.parentTextContent,
		details?.toolbarTextContent,
		details?.ariaValueText,
		details?.["aria-valuetext"],
	]
		.filter(Boolean)
		.join(" ");
	for (const match of nearbyText.matchAll(/(?:^|\D)(\d{1,4})\s*\/\s*(\d{1,4})(?!\d)/g)) {
		const candidatePage = normalizePdfPageNumber(match?.[1]);
		const totalPages = normalizePdfPageNumber(match?.[2]);
		if (candidatePage === pageNumber && totalPages && totalPages >= pageNumber && totalPages > 1) {
			return pageNumber;
		}
	}
	return null;
}

async function inferPdfScrollRatioFromDebuggerLayout(tabId) {
	return await withDebugger(tabId, async ({ send }) => {
		await send("Page.enable");
		const metrics = await send("Page.getLayoutMetrics");
		const visualViewport = metrics?.cssVisualViewport || metrics?.visualViewport || {};
		const layoutViewport = metrics?.cssLayoutViewport || metrics?.layoutViewport || {};
		const contentSize = metrics?.cssContentSize || metrics?.contentSize || {};
		const pageY = Number(visualViewport.pageY ?? layoutViewport.pageY ?? 0);
		const viewportHeight = Number(visualViewport.clientHeight ?? layoutViewport.clientHeight ?? 0);
		const contentHeight = Number(contentSize.height ?? 0);
		const maxScrollY = contentHeight - viewportHeight;
		if (!Number.isFinite(pageY) || !Number.isFinite(maxScrollY) || maxScrollY <= 0) return null;
		const scrollRatio = normalizePdfScrollRatio(pageY / maxScrollY);
		if (!scrollRatio) return null;
		return {
			scrollRatio,
			pageY,
			viewportHeight,
			contentHeight,
			source: "debugger-layout-scroll",
		};
	});
}

function debuggerDomNodeLooksLikeOnhandPdfViewer(descriptor = "", details = {}) {
	const haystack = [
		descriptor,
		details?.ariaLabel,
		details?.["aria-label"],
		details?.title,
		details?.name,
		details?.id,
		details?.role,
		details?.className,
		details?.class,
		details?.["data-onhand-inline-pdf-viewer"],
		details?.["data-onhand-inline-pdf-frame"],
		details?.["data-onhand-pdf-page"],
		details?.["data-onhand-pdf-text-layer"],
	]
		.filter(Boolean)
		.join(" ");
	return /\bonhand-(?:inline-)?pdf\b/i.test(haystack) || /\bdata-onhand-pdf\b/i.test(haystack);
}

async function inferPdfPageNumberFromDebuggerDom(tabId) {
	return await withDebugger(tabId, async ({ send }) => {
		await send("Page.enable");
		await send("Runtime.enable");
		await send("DOM.enable");
		const response = await send("DOM.getFlattenedDocument", {
			depth: -1,
			pierce: true,
			});
			const nodes = Array.isArray(response?.nodes) ? response.nodes : [];
			const pageFractionCandidates = [];
			for (const node of nodes) {
				if (!node?.nodeId) continue;
				const attrs = getDebuggerDomNodeAttributes(node);
				const descriptor = [
					node.nodeName,
					node.localName,
					attrs["aria-label"],
					attrs.title,
					attrs.name,
					attrs.id,
					attrs.role,
					attrs.class,
				]
					.filter(Boolean)
					.join(" ");
				const looksLikePageFractionEntry =
					/\b(input|textbox|text\s*field|viewer-page-selector|viewer-toolbar|viewer-pdf-toolbar)\b/i.test(
						String(node.nodeName || node.localName || ""),
					) || /\b(input|textbox|text\s*field|spinbutton)\b/i.test(descriptor);
				if (!looksLikePageFractionEntry) continue;
				const details = await readDebuggerDomNodeDetails(send, node);
				if (debuggerDomNodeLooksLikeOnhandPdfViewer(descriptor, details)) continue;
				const pageNumber = inferPdfPageFractionFromDebuggerDomDetails(details);
				if (pageNumber) pageFractionCandidates.push({ pageNumber, source: "debugger-dom-page-fraction" });
			}
			const preferredPageFraction = pageFractionCandidates.find((candidate) => candidate.pageNumber > 1) || pageFractionCandidates[0];
			if (preferredPageFraction) return preferredPageFraction;

			const pageControlCandidates = [];
			for (const node of nodes) {
				if (!node?.nodeId) continue;
				const attrs = getDebuggerDomNodeAttributes(node);
			const descriptor = [
				node.nodeName,
				node.localName,
				attrs["aria-label"],
				attrs.title,
				attrs.name,
				attrs.id,
				attrs.role,
				attrs.class,
			]
				.filter(Boolean)
				.join(" ");
			const looksLikePageControl =
				/\b(input|viewer-page-selector|viewer-toolbar|viewer-pdf-toolbar)\b/i.test(String(node.nodeName || node.localName || "")) ||
				/page/i.test(descriptor) ||
				/spinbutton/i.test(descriptor);
			if (!looksLikePageControl) continue;
			const details = await readDebuggerDomNodeDetails(send, node);
			if (debuggerDomNodeLooksLikeOnhandPdfViewer(descriptor, details)) continue;
			const detailsDescriptor = [
				details.ariaLabel,
				details["aria-label"],
				details.title,
				details.name,
				details.id,
				details.role,
				details.className,
				details.class,
			]
				.filter(Boolean)
				.join(" ");
			if (!/page|spinbutton|viewer-page-selector/i.test(`${descriptor} ${detailsDescriptor}`)) continue;
			const pageNumber = inferPdfPageNumberFromDebuggerDomDetails(details);
			if (pageNumber) pageControlCandidates.push({ pageNumber, source: "debugger-dom-page-control" });
		}
		const preferredPageControl = pageControlCandidates.find((candidate) => candidate.pageNumber > 1) || pageControlCandidates[0];
		if (preferredPageControl) return preferredPageControl;

		const thumbnailCandidates = [];
		for (const node of nodes) {
			if (!node?.nodeId) continue;
			const attrs = getDebuggerDomNodeAttributes(node);
			const selected =
				/true/i.test(attrs["aria-selected"] || "") ||
				Object.prototype.hasOwnProperty.call(attrs, "selected") ||
				/\bselected\b/i.test(attrs.class || "");
			if (!selected) continue;
			const details = await readDebuggerDomNodeDetails(send, node);
			if (debuggerDomNodeLooksLikeOnhandPdfViewer("", details)) continue;
			const label = [
				details.ariaLabel,
				details["aria-label"],
				details.title,
				details.textContent,
				details.nodeValue,
			]
				.filter(Boolean)
				.join(" ");
			if (!/(thumbnail\s+for\s+page|page\s+\d+)/i.test(label)) continue;
			const pageNumber = normalizePdfPageNumber(label);
			if (pageNumber) thumbnailCandidates.push({ pageNumber, source: "debugger-dom-selected-thumbnail" });
		}
		const preferredThumbnail = thumbnailCandidates.find((candidate) => candidate.pageNumber > 1) || thumbnailCandidates[0];
		if (preferredThumbnail) return preferredThumbnail;
		return null;
	});
}

async function inferPdfPageNumberFromAccessibilityTree(tabId) {
	return await withDebugger(tabId, async ({ send }) => {
		try {
			await send("Accessibility.enable");
		} catch {}
		const readTree = async (params = {}, sourcePrefix = "accessibility") => {
			const tree = await send("Accessibility.getFullAXTree", params);
			const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
			return inferPdfPageNumberFromAccessibilityNodes(nodes, sourcePrefix);
		};

		let frameEntries = [];
		try {
			await send("Page.enable");
			frameEntries = collectDebuggerFrameEntries(await send("Page.getFrameTree"));
		} catch {}

		const ownExtensionRoot = chrome.runtime.getURL("");
		const readableFrameEntries = frameEntries
			.filter((entry) => entry.frameId && !entry.url.startsWith(ownExtensionRoot))
			.sort((a, b) => {
				const aIsNativePdfViewer = a.url.startsWith("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/");
				const bIsNativePdfViewer = b.url.startsWith("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/");
				return Number(bIsNativePdfViewer) - Number(aIsNativePdfViewer);
			});
		for (const entry of readableFrameEntries) {
			try {
				const result = await readTree({ frameId: entry.frameId }, "accessibility-frame");
				if (result) return result;
			} catch {}
		}

		return await readTree();
	});
}

async function inferPdfPageNumberFromOpenOnhandPdfViewer(tabId) {
	const statusCommand = { command: "status" };
	for (const readStatus of [
		() => callOnhandPdfViewerFrameViaRuntimePort(tabId, statusCommand, "No Onhand PDF viewer runtime port found"),
		() => callOnhandPdfViewerFrameViaBridge(tabId, statusCommand, "No Onhand PDF viewer frame context found"),
	]) {
		try {
			const status = await readStatus();
			const pageNumber = normalizePdfPageNumber(status?.pageNumber ?? status?.currentPageNumber ?? status?.page);
			if (pageNumber) return { pageNumber, source: "onhand-pdf-viewer-status" };
		} catch {}
	}
	return null;
}

function createPdfViewerHandoffDiagnostics(args = {}, tab = null, pdfUrl = "") {
	if (args.includeDiagnostics !== true && args.debug !== true) return null;
	return {
		startedAt: new Date().toISOString(),
		sourceTab: tab ? simplifyTab(tab) : null,
		pdfUrl,
		detectors: [],
	};
}

function recordPdfViewerHandoffDiagnostic(diagnostics, entry) {
	if (!diagnostics || !entry) return;
	diagnostics.detectors.push({
		...entry,
		durationMs: Number.isFinite(Number(entry.durationMs)) ? Math.max(0, Math.round(Number(entry.durationMs))) : undefined,
	});
	if (diagnostics.detectors.length > 30) diagnostics.detectors.splice(0, diagnostics.detectors.length - 30);
}

function summarizePdfPageDetectionForDiagnostics(value, fallbackSource = "") {
	const detection = normalizePdfPageDetection(value, fallbackSource);
	if (!detection) return null;
	return {
		pageNumber: detection.pageNumber,
		source: detection.source,
		...(detection.score !== undefined ? { score: detection.score } : {}),
		...(detection.scrollRatio !== undefined ? { scrollRatio: detection.scrollRatio } : {}),
		...(detection.contextOrigin ? { contextOrigin: detection.contextOrigin } : {}),
		...(detection.contextName ? { contextName: detection.contextName } : {}),
	};
}

async function runPdfPageLocationDetector(label, read, diagnostics, options = {}) {
	const timeoutMs = clampNumber(options.timeoutMs, PDF_PAGE_DETECTOR_TIMEOUT_MS, { min: 250, max: 10000 });
	const startedAt = Date.now();
	try {
		const raw = await withOperationTimeout(
			Promise.resolve().then(read),
			timeoutMs,
			`PDF page detector timed out: ${label}`,
		);
		const normalized = options.allowPageOne
			? normalizePdfPageDetection(raw, label)
			: normalizeNonDefaultPdfPageDetection(raw, label);
		recordPdfViewerHandoffDiagnostic(diagnostics, {
			label,
			ok: true,
			accepted: Boolean(normalized),
			detection: summarizePdfPageDetectionForDiagnostics(normalized || raw, label),
			durationMs: Date.now() - startedAt,
		});
		return normalized;
	} catch (error) {
		recordPdfViewerHandoffDiagnostic(diagnostics, {
			label,
			ok: false,
			error: error?.message || String(error),
			durationMs: Date.now() - startedAt,
		});
		return null;
	}
}

async function inferInitialPdfViewerPageLocation(args = {}, tab = null, pdfUrl = "", diagnostics = null) {
	const explicitPageNumber = normalizePdfPageNumber(args.pageNumber ?? args.page ?? args.initialPageNumber ?? args.initialPage);
	if (explicitPageNumber) {
		const detection = { pageNumber: explicitPageNumber, source: String(args.initialPageSource || "explicit") };
		recordPdfViewerHandoffDiagnostic(diagnostics, { label: "explicit", ok: true, accepted: true, detection, durationMs: 0 });
		return detection;
	}
	for (const candidateUrl of [pdfUrl, args.pdfUrl]) {
		const pageNumber = inferPdfPageNumberFromUrl(candidateUrl);
		if (pageNumber) {
			const detection = { pageNumber, source: "url" };
			recordPdfViewerHandoffDiagnostic(diagnostics, { label: "url", ok: true, accepted: true, detection, durationMs: 0 });
			return detection;
		}
	}
	if (!tab?.id || !shouldInferPdfPageNumberFromTab(tab, pdfUrl)) {
		recordPdfViewerHandoffDiagnostic(diagnostics, {
			label: "tab-eligibility",
			ok: false,
			error: !tab?.id ? "No source tab id." : "Source tab is not eligible for PDF page inference.",
			durationMs: 0,
		});
		return null;
	}

	const tabUrlPageNumber = inferPdfPageNumberFromUrl(tab.url);
	if (tabUrlPageNumber) {
		const detection = { pageNumber: tabUrlPageNumber, source: "tab-url" };
		recordPdfViewerHandoffDiagnostic(diagnostics, { label: "tab-url", ok: true, accepted: true, detection, durationMs: 0 });
		return detection;
	}

	const fallbackReaders = [
		{ label: "google-scholar-target", read: () => inferPdfPageNumberFromGoogleScholarReaderTarget(tab) },
		{ label: "google-scholar-frame", read: () => inferPdfPageNumberFromGoogleScholarReaderFrame(tab.id) },
		{ label: "google-scholar-contexts", read: () => inferPdfPageNumberFromGoogleScholarReaderContexts(tab.id) },
		{ label: "related-debugger-targets", read: () => inferPdfPageNumberFromRelatedDebuggerTargets(tab.id) },
		{ label: "native-chrome-target", read: () => inferPdfPageNumberFromNativeChromePdfViewerTarget(tab) },
		{ label: "native-chrome-frame", read: () => inferPdfPageNumberFromNativeChromePdfViewerFrame(tab.id) },
		{ label: "debugger-default-context", read: () => inferPdfPageNumberFromDebuggerDefaultContext(tab.id) },
		{ label: "debugger-dom", read: () => inferPdfPageNumberFromDebuggerDom(tab.id) },
		{ label: "accessibility-tree", read: () => inferPdfPageNumberFromAccessibilityTree(tab.id) },
		{ label: "tab-dom", read: () => inferPdfPageNumberFromTabDom(tab.id) },
	];

	for (const fallback of fallbackReaders) {
		const detection = await runPdfPageLocationDetector(fallback.label, fallback.read, diagnostics);
		if (detection) return detection;
	}

	const visibleDetection = await runPdfPageLocationDetector("visible-payload", async () => {
		const visible = await runPageToolkitMethod(tab.id, "getVisibleText", {
			maxPages: 4,
			maxBlocks: 8,
			maxChars: 2000,
		});
		const pageNumber = inferPdfPageNumberFromVisiblePayload(visible);
		return pageNumber ? { pageNumber, source: "visible-payload" } : null;
	}, diagnostics);
	if (visibleDetection) return visibleDetection;

	const onhandViewerDetection = await runPdfPageLocationDetector("open-onhand-viewer-status", async () => {
		const result = await inferPdfPageNumberFromOpenOnhandPdfViewer(tab.id);
		return normalizePdfPageDetection(result, "onhand-pdf-viewer-status");
	}, diagnostics, { allowPageOne: true });
	if (onhandViewerDetection) return onhandViewerDetection;

	return null;
}

async function assertDebuggerEligibleTab(tabId) {
	const tab = await chrome.tabs.get(tabId);
	if (!canRunPageToolkitOnTab(tab)) {
		throw new Error(`Onhand cannot attach the browser debugger to this non-web tab: ${describeTabForError(tab)}`);
	}
	return tab;
}

async function attachDebuggerWithRetry(target) {
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			await withOperationTimeout(
				debuggerApi.attach(target, "1.3"),
				DEBUGGER_COMMAND_TIMEOUT_MS,
				`Debugger attach timed out: ${target?.tabId || target?.targetId || "target"}`,
			);
			return;
		} catch (error) {
			lastError = error;
			if (!isDebuggerAttachConflict(error)) throw error;
			try {
				await debuggerApi.detach(target);
			} catch {}
			await delay(DEBUGGER_ATTACH_RETRY_DELAY_MS * (attempt + 1));
		}
	}
	throw lastError;
}

async function withDebugger(tabId, fn, timeoutMs = TAB_COMMAND_TIMEOUT_MS) {
	const previousTask = debuggerTaskChains.get(tabId) || Promise.resolve();
	const scheduledTask = withOperationTimeout(
		previousTask.catch(() => {}).then(async () => {
			await assertDebuggerEligibleTab(tabId);
			const target = { tabId };
			await attachDebuggerWithRetry(target);
			try {
				return await fn({
					target,
					send: async (method, params = {}) => {
						return await withOperationTimeout(
							debuggerApi.sendCommand(target, method, params),
							DEBUGGER_COMMAND_TIMEOUT_MS,
							`Debugger command timed out: ${method}`,
						);
					},
				});
			} finally {
				try {
					await debuggerApi.detach(target);
				} catch {}
			}
		}),
		timeoutMs,
		`Timed out waiting for debugger task on tab ${tabId}`,
	);

	const trackedTask = scheduledTask.finally(() => {
		if (debuggerTaskChains.get(tabId) === trackedTask) {
			debuggerTaskChains.delete(tabId);
		}
	});

	debuggerTaskChains.set(tabId, trackedTask);
	return await trackedTask;
}

async function withDebuggerTarget(target, fn) {
	const targetKey = `target:${target?.targetId || target?.tabId || ""}`;
	if (!target?.targetId && typeof target?.tabId !== "number") {
		throw new Error("Missing debugger target");
	}
	const previousTask = debuggerTaskChains.get(targetKey) || Promise.resolve();
	const scheduledTask = withOperationTimeout(
		previousTask.catch(() => {}).then(async () => {
			await attachDebuggerWithRetry(target);
			try {
				return await fn({
					target,
					send: async (method, params = {}) => {
						return await withOperationTimeout(
							debuggerApi.sendCommand(target, method, params),
							DEBUGGER_COMMAND_TIMEOUT_MS,
							`Debugger command timed out: ${method}`,
						);
					},
				});
			} finally {
				try {
					await debuggerApi.detach(target);
				} catch {}
			}
		}),
		TAB_COMMAND_TIMEOUT_MS,
		`Timed out waiting for debugger task on ${targetKey}`,
	);

	const trackedTask = scheduledTask.finally(() => {
		if (debuggerTaskChains.get(targetKey) === trackedTask) {
			debuggerTaskChains.delete(targetKey);
		}
	});

	debuggerTaskChains.set(targetKey, trackedTask);
	return await trackedTask;
}

// The browser freezes a tab that has sat in the background (it lets it run
// for a moment about once a minute). A frozen tab answers no script: each read
// waited out its limit before falling back to the debugger, some failed after
// 15 s, and a course page the reader had open next to the homework came back
// unread. The debugger wakes a tab in a few milliseconds; the browser freezes
// it again once it has sat idle.
const FROZEN_TAB_WAKE_TIMEOUT_MS = 1500;
const FROZEN_TAB_WAKE_RETRY_MS = 60000;
const frozenTabWakeFailures = new Map();

async function wakeFrozenTab(tabId) {
	if (typeof tabId !== "number" || !chrome.debugger) return false;
	let tab = null;
	try {
		tab = await chrome.tabs.get(tabId);
	} catch {
		return false;
	}
	if (tab?.frozen !== true) return false;
	// A tab the debugger may not attach to stays as it was: one try a minute.
	if (Date.now() - (frozenTabWakeFailures.get(tabId) || 0) < FROZEN_TAB_WAKE_RETRY_MS) return false;
	try {
		await withOperationTimeout(
			withDebugger(tabId, ({ send }) => send("Page.setWebLifecycleState", { state: "active" })),
			FROZEN_TAB_WAKE_TIMEOUT_MS,
			"Waking the tab timed out",
		);
		frozenTabWakeFailures.delete(tabId);
		return true;
	} catch {
		if (frozenTabWakeFailures.size > 200) frozenTabWakeFailures.clear();
		frozenTabWakeFailures.set(tabId, Date.now());
		return false;
	}
}

async function withTabCommand(tabId, fn, timeoutMs = TAB_COMMAND_TIMEOUT_MS, options = {}) {
	const enqueuedAt = Date.now();
	const previousTask = tabCommandTaskChains.get(tabId) || Promise.resolve();
	const scheduledTask = withOperationTimeout(
		previousTask
			.catch(() => {})
			.then(() => {
				// Command budgets start at enqueue, so queue congestion is
				// indistinguishable from slow execution in tool traces. Log the
				// wait separately to make the signature unmistakable.
				const queueWaitMs = Date.now() - enqueuedAt;
				if (queueWaitMs > 500) log("slow queue wait", `tab ${tabId}`, `${queueWaitMs}ms`);
				// Checked here, after the queue, so commands that were already
				// waiting behind the one that found the tab stuck are refused too.
				framesLeftOut.delete(tabId);
				return refuseStuckPendingTab(tabId, options).then(() => wakeFrozenTab(tabId)).then(() => fn());
			}),
		timeoutMs,
		`Timed out waiting for page command on tab ${tabId}`,
	);
	const trackedTask = scheduledTask
		.catch(async (error) => {
			// A command that waited out a limit on a tab whose site has not
			// answered. Noted inside the chain, so the commands queued behind
			// this one see it before they run.
			if (Date.now() - enqueuedAt >= STUCK_PENDING_TAB_MIN_WAIT_MS && /timed? ?out/i.test(String(error?.message || error))) {
				const tab = await chrome.tabs.get(tabId).catch(() => null);
				if (markTabStuckPending(tab)) log("tab is still waiting on its site; later commands on it are refused until it answers", tabId);
			}
			throw error;
		})
		.finally(() => {
			if (tabCommandTaskChains.get(tabId) === trackedTask) {
				tabCommandTaskChains.delete(tabId);
			}
		});
	tabCommandTaskChains.set(tabId, trackedTask);
	return await trackedTask;
}

function normalizeExecuteScriptValue(value) {
	if (value == null) return value;
	if (["string", "number", "boolean"].includes(typeof value)) return value;
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return String(value);
	}
}

async function withOperationTimeout(promise, timeoutMs, timeoutMessage) {
	let timeoutId = null;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timeoutId = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
			}),
		]);
	} finally {
		if (timeoutId) clearTimeout(timeoutId);
	}
}

async function evaluateExpressionViaScripting(executeScript, tabId, expression, timeoutMs) {
	const settledPayload = await withOperationTimeout(
		executeScript(
			tabId,
			async (source) => {
				try {
					const value = await (0, eval)(source);
					return {
						ok: true,
						value: (() => {
							if (value == null) return value;
							if (["string", "number", "boolean"].includes(typeof value)) return value;
							try {
								return JSON.parse(JSON.stringify(value));
							} catch {
								return String(value);
							}
						})(),
					};
				} catch (error) {
					return {
						ok: false,
						error: error?.message || String(error),
					};
				}
			},
			[expression],
		),
		timeoutMs,
		"Script evaluation timed out",
	);
	if (!settledPayload?.ok) {
		throw new Error(settledPayload?.error || "Script evaluation failed");
	}
	return normalizeExecuteScriptValue(settledPayload.value);
}

// The browser holds an injected script back until the page has fired
// DOMContentLoaded. A page whose HTML is still arriving has not, nor has one
// waiting for a script of its own that no server answers, and one whose
// connection broke off in the middle of the HTML never will, though its tab
// reads "complete". The reader sees such a page and asks about it, and every
// command waited out its own limit, one after another: the model was first
// asked after 37 s. Scripts go into such a page at once, when it has had
// PAGE_ARRIVAL_PATIENCE_MS to finish and has text to read. Any other page gets
// them when it always did.
const PAGE_ARRIVAL_PATIENCE_MS = 2000;
const PAGE_ARRIVAL_POLL_MS = 500;
// How long a quote that is not on such a page yet is waited for.
const PAGE_REST_WAIT_MS = 4000;
// How old a page may get while its text still grows and is waited for.
const PAGE_GROWTH_MAX_AGE_MS = 6000;
// As much as the model is given of one read (READABLE_EXCERPT_MODEL_CHARS).
const PAGE_READ_MODEL_CHARS = 8000;
// Tabs whose page has fired it, so that an ordinary page is asked once.
const arrivedTabs = new Set();
const injectionTimings = new Map();

tidyOnTabEvent(chrome.tabs.onUpdated, (tabId, changeInfo) => {
	if (changeInfo?.status === "loading") arrivedTabs.delete(tabId);
	if (changeInfo?.status === "loading") [-tabId, `busy ${tabId}`].forEach((key) => silentFrames.delete(key));
}, { properties: ["status"] });

// Runs in the page. Null once DOMContentLoaded has fired. document.readyState
// does not say: it is "loading" for good after a document.write() that was
// never closed, "interactive" while a deferred script is waited for, and
// "complete" on a page that was stopped, or is being left, half way.
function readArrivalInPage() {
	const { navigationStart, responseStart, domContentLoadedEventStart } = performance.timing;
	// No response: a blank page, or a browser that hides the times.
	if (domContentLoadedEventStart || !responseStart) return null;
	let chars = 0;
	const walker = document.body && document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	while (walker && chars < 200 && walker.nextNode()) {
		const { data, parentElement } = walker.currentNode;
		if (!parentElement?.closest("script, style, noscript, template")) chars += data.trim().length;
	}
	return { arrivingMs: performance.now() - (responseStart - navigationStart), hasText: chars >= 200, hasSelection: Boolean(String(document.getSelection()).trim()) };
}

// Null also for a page that cannot be asked: the real script then reports why.
async function pageArrival(tabId) {
	addTidyListeners();
	if (arrivedTabs.has(tabId)) return null;
	const results = await chrome.scripting.executeScript({ target: { tabId }, func: readArrivalInPage, injectImmediately: true }).catch(() => null);
	const arrival = results?.[0]?.result || null;
	if (results && !arrival) arrivedTabs.add(tabId);
	return arrival;
}

// Resolves when the browser would run a script in the page by itself: true, or
// false because the tab has left the page.
function pageArrived(tabId) {
	return chrome.scripting.executeScript({ target: { tabId }, func: () => true }).then((results) => results?.[0]?.result === true, () => false);
}

// What to add to a script's injection so that it runs in this tab. Commands that
// wait on one page wait together.
function injectionTiming(tabId) {
	if (!injectionTimings.has(tabId)) injectionTimings.set(tabId, findInjectionTiming(tabId).finally(() => injectionTimings.delete(tabId)));
	return injectionTimings.get(tabId);
}

async function findInjectionTiming(tabId) {
	const startedAt = Date.now();
	let arrived = null;
	while (Date.now() - startedAt < TAB_COMMAND_TIMEOUT_MS) {
		const arrival = await pageArrival(tabId);
		if (!arrival) break;
		const restMs = PAGE_ARRIVAL_PATIENCE_MS - arrival.arrivingMs;
		if (restMs <= 0 && arrival.hasText) return { injectImmediately: true };
		arrived ||= pageArrived(tabId).then(() => true);
		if (await Promise.race([arrived, delay(Math.max(restMs, PAGE_ARRIVAL_POLL_MS))])) break;
	}
	return {};
}

// Whether more of a page may have come since it was searched, after giving it
// the time to. The time is short enough for an answer's limits, and ends at an
// age of the page, so that several misses do not each wait it out. An earlier
// mark being put back has as long as it always had. Never true once the tab has
// left the page: the quote is not to be looked for in the next one.
async function waitForRestOfPage(tabId, puttingBack) {
	const arrival = await pageArrival(tabId);
	const limitMs = puttingBack ? PAGE_TOOLKIT_ANNOTATION_TIMEOUT_MS : PAGE_REST_WAIT_MS;
	const waitMs = arrival ? Math.min(limitMs, PAGE_ARRIVAL_PATIENCE_MS + 2 * limitMs - arrival.arrivingMs) : 0;
	// Nothing more comes over a connection that broke off.
	if (waitMs <= 0 || (await chrome.tabs.get(tabId)).status !== "loading") return false;
	return await Promise.race([pageArrived(tabId), delay(waitMs).then(() => true)]);
}

// Reads a page again while more of its text comes, so that its first part is
// not answered from. What has not grown in one look is not waited for (HTML
// that never ends), nor is text beyond what the model is given of a read. Nor
// is the rest of a page with a passage selected: the question is about that.
async function readWhilePageGrows(tabId, enoughChars, read) {
	let found = await read();
	let arrived = null;
	while (found.content?.unfinished && !found.content.truncated && found.content.text.length < enoughChars) {
		// Null: it has finished since. Nothing: it no longer answers.
		const arrival = await Promise.race([pageArrival(tabId), delay(SCRIPT_EXECUTION_TIMEOUT_MS)]);
		if (arrival !== null && !(arrival?.arrivingMs < PAGE_GROWTH_MAX_AGE_MS && !arrival.hasSelection && (await chrome.tabs.get(tabId).catch(() => null))?.status === "loading")) break;
		arrived ||= pageArrived(tabId);
		if ((await Promise.race([arrived, delay(PAGE_ARRIVAL_POLL_MS)])) === false) break;
		const next = await read().catch(() => null);
		// Another page is in the tab now (the text of this one can be a frame's).
		if (!next?.content || (next.content.url !== found.content.url && (await chrome.tabs.get(tabId).catch(() => null))?.url !== found.content.url)) break;
		// Shorter when the article has begun and what came before it is left out.
		const grew = next.content.root !== found.content.root || next.content.text.length > found.content.text.length;
		found = next;
		if (!grew || !arrival) break;
	}
	return found;
}

async function executeScriptInTab(tabId, func, args = []) {
	const results = await chrome.scripting.executeScript({
		...(await injectionTiming(tabId)),
		target: { tabId },
		world: "ISOLATED",
		func,
		args,
	});
	if (!Array.isArray(results) || results.length === 0) {
		throw new Error("No script result returned");
	}
	return results[0].result;
}

async function executeScriptInTabMainWorld(tabId, func, args = []) {
	const results = await chrome.scripting.executeScript({
		...(await injectionTiming(tabId)),
		target: { tabId },
		world: "MAIN",
		func,
		args,
	});
	if (!Array.isArray(results) || results.length === 0) {
		throw new Error("No main-world script result returned");
	}
	return results[0].result;
}

function normalizeRemoteObject(remoteObject) {
	if (!remoteObject) return null;
	if (Object.prototype.hasOwnProperty.call(remoteObject, "value")) {
		return remoteObject.value;
	}
	if (Object.prototype.hasOwnProperty.call(remoteObject, "unserializableValue")) {
		return remoteObject.unserializableValue;
	}
	return {
		type: remoteObject.type,
		subtype: remoteObject.subtype,
		description: remoteObject.description,
	};
}

function clampNumber(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.round(value)));
}

function truncateText(value, maxLength = 500) {
	const text = typeof value === "string" ? value : String(value ?? "");
	if (text.length <= maxLength) return text;
	return `${text.slice(0, maxLength)}…`;
}

function remoteObjectToText(remoteObject) {
	const value = normalizeRemoteObject(remoteObject);
	if (typeof value === "string") return value;
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (typeof value === "object") {
		const json = JSON.stringify(value);
		return json === undefined ? String(value) : json;
	}
	return String(value);
}

function normalizeHeaders(headers) {
	if (!headers || typeof headers !== "object") return undefined;
	const normalized = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value === undefined || value === null) continue;
		normalized[String(key)] = Array.isArray(value)
			? value.map((part) => String(part)).join(", ")
			: String(value);
	}
	return normalized;
}

function isTextualMimeType(mimeType, url = "") {
	const mime = String(mimeType || "").toLowerCase();
	if (
		mime.startsWith("text/") ||
		mime.includes("json") ||
		mime.includes("javascript") ||
		mime.includes("xml") ||
		mime.includes("svg") ||
		mime.includes("x-www-form-urlencoded")
	) {
		return true;
	}
	return /\.(?:txt|md|html?|json|js|mjs|css|xml|svg|csv)(?:[?#]|$)/i.test(url);
}

function decodeBase64Utf8(base64) {
	const binary = atob(base64);
	const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function formatResponseBodyPayload(bodyPayload, mimeType, maxChars) {
	if (!bodyPayload || typeof bodyPayload.body !== "string") {
		return undefined;
	}

	let text;
	let encoding = bodyPayload.base64Encoded ? "base64" : "text";
	try {
		text = bodyPayload.base64Encoded ? decodeBase64Utf8(bodyPayload.body) : bodyPayload.body;
	} catch {
		return {
			encoding,
			text: `[Body omitted: could not decode ${encoding} payload]`,
			truncated: false,
		};
	}

	if (!isTextualMimeType(mimeType)) {
		return {
			encoding,
			text: `[Body omitted: non-textual content type ${mimeType || "unknown"}]`,
			truncated: false,
		};
	}

	const truncated = text.length > maxChars;
	return {
		encoding,
		text: truncated ? text.slice(0, maxChars) : text,
		truncated,
	};
}

const clickElementInPage = async ({ selector }) => {
	const element = document.querySelector(selector);
	if (!element) {
		throw new Error(`No element matches selector: ${selector}`);
	}

	const rect = element.getBoundingClientRect();
	const style = window.getComputedStyle(element);
	if ((rect.width === 0 && rect.height === 0) || style.display === "none" || style.visibility === "hidden") {
		throw new Error(`Element matched ${selector} but is not visible`);
	}

	element.scrollIntoView?.({ block: "center", inline: "center" });
	element.focus?.({ preventScroll: true });

	if (typeof element.click === "function") {
		element.click();
	} else {
		element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
	}

	return {
		selector,
		tag: element.tagName.toLowerCase(),
		text: (element.innerText || element.textContent || "").trim().slice(0, 200),
	};
};

const typeIntoElementInPage = async ({ selector, text, clear = true, submit = false }) => {
	const element = document.querySelector(selector);
	if (!element) {
		throw new Error(`No element matches selector: ${selector}`);
	}

	const rect = element.getBoundingClientRect();
	const style = window.getComputedStyle(element);
	if ((rect.width === 0 && rect.height === 0) || style.display === "none" || style.visibility === "hidden") {
		throw new Error(`Element matched ${selector} but is not visible`);
	}

	element.scrollIntoView?.({ block: "center", inline: "center" });
	element.focus?.({ preventScroll: true });

	const elementSummary = {
		selector,
		tag: element.tagName.toLowerCase(),
		text: (element.innerText || element.textContent || "").trim().slice(0, 200),
	};

	if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
		const currentValue = element.value || "";
		const nextValue = clear ? text : `${currentValue}${text}`;
		const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
		if (setter) setter.call(element, nextValue);
		else element.value = nextValue;

		element.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
		element.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
		if (submit) {
			element.form?.requestSubmit?.();
		}

		return {
			...elementSummary,
			valueLength: element.value.length,
		};
	}

	if (element.isContentEditable) {
		const currentText = element.textContent || "";
		element.textContent = clear ? text : `${currentText}${text}`;
		element.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
		element.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
		return {
			...elementSummary,
			valueLength: (element.textContent || "").length,
		};
	}

	throw new Error(`Element matched ${selector} but is not text-editable`);
};

const waitForSelectorInPage = async ({ selector, timeoutMs = 10000, visible = false }) => {
	const describe = (element) => ({
		selector,
		tag: element.tagName.toLowerCase(),
		text: (element.innerText || element.textContent || "").trim().slice(0, 200),
	});

	const isVisible = (element) => {
		const rect = element.getBoundingClientRect();
		const style = window.getComputedStyle(element);
		return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
	};

	const findMatch = () => {
		const element = document.querySelector(selector);
		if (!element) return null;
		if (visible && !isVisible(element)) return null;
		return element;
	};

	const existing = findMatch();
	if (existing) {
		return describe(existing);
	}

	return await new Promise((resolve, reject) => {
		let settled = false;
		let observer;
		let intervalId;
		let timeoutId;

		const cleanup = () => {
			observer?.disconnect();
			if (intervalId) window.clearInterval(intervalId);
			if (timeoutId) window.clearTimeout(timeoutId);
		};

		const succeed = (element) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(describe(element));
		};

		const fail = (message) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error(message));
		};

		const check = () => {
			const element = findMatch();
			if (element) {
				succeed(element);
			}
		};

		observer = new MutationObserver(check);
		observer.observe(document.documentElement || document, {
			childList: true,
			subtree: true,
			attributes: visible,
		});
		intervalId = window.setInterval(check, 100);
		timeoutId = window.setTimeout(() => fail(`Timed out waiting for selector: ${selector}`), timeoutMs);
		check();
	});
};

const createPageToolkit = (options = {}) => {
	const toolkitOptions = options && typeof options === "object" ? options : {};
	const fontUrls = toolkitOptions.fontUrls && typeof toolkitOptions.fontUrls === "object" ? toolkitOptions.fontUrls : {};
	const katexUrl = typeof toolkitOptions.katexUrl === "string" ? toolkitOptions.katexUrl : "";
	const normalizeAnnotationTheme = (value) => {
		const theme = String(value || "light").toLowerCase();
		return theme === "light" || theme === "dark" || theme === "system" ? theme : "light";
	};
	const annotationTheme = normalizeAnnotationTheme(toolkitOptions.theme);
	// When a mark placed during an answer may move the page.
	//
	// Every highlight and note used to bring the page to itself, so one answer
	// moved the page several times and left it on its last mark, and a reader
	// who had kept reading lost their place each time. Now one answer moves a
	// page at most once, to its first mark, and not at all when the question
	// was about text the reader had selected or when they have used the page
	// since asking. The marks are still placed; the answer's links lead to them.
	//
	// "pageMove" comes with a mark the model placed: { turn, since, still }. A
	// call without it (the reader following a link from the side panel, a
	// session being put back) scrolls as it always did. The toolkit is made
	// anew for every command, so what it remembers lives on this world's global.
	const pageMoveState = globalThis.__onhandPageMoveState || (globalThis.__onhandPageMoveState = { readerInputAt: 0, answer: null, listening: false });
	if (!pageMoveState.listening && typeof window !== "undefined" && typeof window.addEventListener === "function") {
		pageMoveState.listening = true;
		for (const type of ["wheel", "touchstart", "touchmove", "keydown", "pointerdown", "mousedown"]) {
			window.addEventListener(type, (event) => {
				if (event.isTrusted) pageMoveState.readerInputAt = Date.now();
			}, { capture: true, passive: true });
		}
	}
	const decidePageMove = (moveOptions = {}, annotationId = "") => {
		if (moveOptions.scrollIntoView === false) return { move: false, held: "", turn: "" };
		const turn = String(moveOptions.pageMove?.turn || "");
		if (!turn) return { move: true, held: "", turn: "" };
		if (moveOptions.pageMove.still === true) return { move: false, held: "selection", turn };
		if (pageMoveState.readerInputAt && pageMoveState.readerInputAt >= Number(moveOptions.pageMove.since || 0)) return { move: false, held: "reader", turn };
		// A mark that was taken off again (a weak match the runtime undid) no
		// longer holds the answer's one move.
		const earlier = pageMoveState.answer?.turn === turn && findAnnotationElementOrNull(pageMoveState.answer.annotationId) ? pageMoveState.answer : null;
		// The page may go again to the mark it went to, or to that mark's note.
		if (earlier && earlier.annotationId !== String(annotationId || "")) return { move: false, held: "moved", turn };
		return { move: true, held: "", turn };
	};
	const recordPageMove = (decision, annotationId) => {
		if (decision.move && decision.turn && annotationId) pageMoveState.answer = { turn: decision.turn, annotationId: String(annotationId) };
	};
	const pageMoveResult = (decision) => ({ pageMoved: decision.move, ...(decision.held ? { pageHeld: decision.held } : {}) });
	const normalizeText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
	const lowerText = (value) => normalizeText(value).toLowerCase();
	const escapeHtml = (value) =>
		String(value ?? "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	const cssEscape = (value) => {
		if (window.CSS?.escape) return window.CSS.escape(String(value));
		return String(value).replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`);
	};
	const attrEscape = (value) => String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const cssUrl = (value) => {
		const url = String(value || "").trim();
		if (!url) return "";
		return `url("${url.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}")`;
	};
	const annotationFontFaces = () => {
		const newYorkRegular = cssUrl(fontUrls.newYorkRegular);
		const newYorkItalic = cssUrl(fontUrls.newYorkItalic);
		const ioskeleyRegular = cssUrl(fontUrls.ioskeleyRegular);
		const ioskeleyBold = cssUrl(fontUrls.ioskeleyBold);
		const ioskeleyItalic = cssUrl(fontUrls.ioskeleyItalic);
		if (!newYorkRegular || !newYorkItalic || !ioskeleyRegular || !ioskeleyBold || !ioskeleyItalic) return "";
		return `
			@font-face {
			  font-family: "New York";
			  font-style: normal;
			  font-weight: 400 1000;
			  font-display: swap;
			  src: ${newYorkRegular} format("woff2");
			}
			@font-face {
			  font-family: "New York";
			  font-style: italic;
			  font-weight: 400 1000;
			  font-display: swap;
			  src: ${newYorkItalic} format("woff2");
			}
			@font-face {
			  font-family: "Ioskeley Mono";
			  font-style: normal;
			  font-weight: 400;
			  font-display: swap;
			  src: ${ioskeleyRegular} format("woff2");
			}
			@font-face {
			  font-family: "Ioskeley Mono";
			  font-style: normal;
			  font-weight: 700;
			  font-display: swap;
			  src: ${ioskeleyBold} format("woff2");
			}
			@font-face {
			  font-family: "Ioskeley Mono";
			  font-style: italic;
			  font-weight: 400;
			  font-display: swap;
			  src: ${ioskeleyItalic} format("woff2");
			}
		`;
	};
	// Code and math are rendered first and stand in the text as markers until
	// the rest is escaped. The markers are private-use characters that are
	// stripped from the note before anything else, and each is swapped back
	// once, without rescanning what was swapped in. A note can therefore never
	// name a marker and have a rendered piece put where it chooses (inside an
	// attribute KaTeX wrote, for one).
	const NOTE_TOKEN_OPEN = "\uE000";
	const NOTE_TOKEN_CLOSE = "\uE001";
	const NOTE_TOKEN_MARKERS = /[\uE000\uE001]/g;
	const NOTE_TOKEN_PATTERN = /\uE000(\d+)\uE001/g;
	let noteKatexModule = null;
	let noteKatexLoadPromise = null;

	const createNoteTokenStore = () => {
		const tokens = [];
		return {
			replace(html, source = "") {
				const token = `${NOTE_TOKEN_OPEN}${tokens.length}${NOTE_TOKEN_CLOSE}`;
				tokens.push({ html, source });
				return token;
			},
			// Math that wraps an earlier piece (a code span inside a formula) is
			// rendered from the text as written, not from the marker.
			source(text) {
				return String(text || "").replace(NOTE_TOKEN_PATTERN, (_match, index) => tokens[Number(index)]?.source ?? "");
			},
			restore(text) {
				return String(text || "").replace(NOTE_TOKEN_PATTERN, (_match, index) => tokens[Number(index)]?.html ?? "");
			},
		};
	};

	const noteMayContainMath = (value) => /\\\(|\\\[|\$\$|\$(?!\$)/.test(String(value || ""));

	const renderNoteMathExpression = (source, displayMode = false) => {
		const expression = String(source || "").trim();
		if (!expression) return "";
		const tag = displayMode ? "div" : "span";
		const className = displayMode ? "onhand-note-math-block" : "onhand-note-math-inline";
		try {
			if (noteKatexModule?.renderToString) {
				const rendered = noteKatexModule.renderToString(expression, {
					displayMode,
					throwOnError: false,
					output: "mathml",
					strict: "ignore",
				});
				return `<${tag} class="${className}">${rendered}</${tag}>`;
			}
		} catch {}
		return `<${tag} class="${className} onhand-note-math-fallback">${escapeHtml(expression)}</${tag}>`;
	};

	const renderNoteRichText = (text) => {
		const store = createNoteTokenStore();
		let working = String(text || "").replace(NOTE_TOKEN_MARKERS, "").replace(/\r\n?/g, "\n");
		working = working.replace(/`([^`]+)`/g, (match, code) =>
			store.replace(`<code data-onhand-note-part="code">${escapeHtml(code)}</code>`, match),
		);
		const math = (displayMode) => (match, source) => store.replace(renderNoteMathExpression(store.source(source), displayMode), store.source(match));
		working = working.replace(/\\\[([\s\S]+?)\\\]/g, math(true));
		working = working.replace(/\$\$([\s\S]+?)\$\$/g, math(true));
		working = working.replace(/\\\(([\s\S]+?)\\\)/g, math(false));
		working = working.replace(/\$(?!\$)([^$\n]+?)\$/g, math(false));
		let html = escapeHtml(working);
		html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
		html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
		return store.restore(html);
	};

	const ensureNoteKatexLoaded = () => {
		if (noteKatexModule || !katexUrl) return Promise.resolve(noteKatexModule);
		if (noteKatexLoadPromise) return noteKatexLoadPromise;
		noteKatexLoadPromise = import(katexUrl)
			.then((module) => {
				noteKatexModule = module.default || module;
				return noteKatexModule;
			})
			.catch(() => null);
		return noteKatexLoadPromise;
	};

	const applyAnnotationThemeToElement = (element) => {
		if (!(element instanceof Element)) return false;
		if (annotationTheme === "system") {
			if (element.hasAttribute("data-onhand-theme")) {
				element.removeAttribute("data-onhand-theme");
			}
			return true;
		}
		if (element.getAttribute("data-onhand-theme") !== annotationTheme) {
			element.setAttribute("data-onhand-theme", annotationTheme);
		}
		return true;
	};

	const syncAnnotationThemeAttributes = () => {
		let updated = 0;
		for (const element of Array.from(
			document.querySelectorAll(
				'span[data-onhand-highlight-kind="inline"], [data-onhand-highlight-kind="block"], [data-onhand-highlight-kind="pdf"], [data-onhand-pdf-segment-kind="highlight"], [data-onhand-note-kind="card"]',
			),
		)) {
			if (applyAnnotationThemeToElement(element)) updated += 1;
		}
		return { theme: annotationTheme, updated };
	};

	const isVisible = (element) => {
		if (!(element instanceof Element)) return false;
		let style = null;
		try {
			style = window.getComputedStyle(element);
		} catch {
			return false;
		}
		if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
			return false;
		}
		const rect = element.getBoundingClientRect();
		if (rect.width > 0 && rect.height > 0) return true;
		// A background tab Chrome reloaded after discarding it has no viewport
		// (innerWidth 0) until it is shown, so every box is zero wide. Judge
		// such a page by CSS; checkVisibility also sees a hidden ancestor.
		return window.innerWidth === 0 && element.checkVisibility?.() === true;
	};

	const isClickable = (element) => {
		if (!(element instanceof Element)) return false;
		const tag = element.tagName.toLowerCase();
		if (["a", "button", "summary", "label"].includes(tag)) return true;
		if (tag === "input") {
			const type = String(element.getAttribute("type") || "text").toLowerCase();
			return type !== "hidden";
		}
		const role = String(element.getAttribute("role") || "").toLowerCase();
		if (["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"].includes(role)) {
			return true;
		}
		if (element.hasAttribute("onclick")) return true;
		return Number.isFinite(element.tabIndex) && element.tabIndex >= 0;
	};

	const isEditable = (element) => {
		if (!(element instanceof Element)) return false;
		if (element instanceof HTMLTextAreaElement) return true;
		if (element instanceof HTMLInputElement) {
			const type = String(element.type || "text").toLowerCase();
			return !["checkbox", "radio", "button", "submit", "reset", "file", "color", "range", "image", "hidden"].includes(type);
		}
		return element.isContentEditable;
	};

	const READABLE_TEXT_EXCLUDED_SELECTOR = [
		"script",
		"style",
		"noscript",
		".MathJax_Preview",
		".MJX_Assistive_MathML",
		"mjx-assistive-mml",
		".katex-mathml",
		"annotation",
		"annotation-xml",
		"semantics",
		// A note can stand inside a marked passage: its words are not the page's.
		"[data-onhand-note-kind]",
	].join(", ");

	const getElementText = (element) => {
		if (!(element instanceof Element)) return normalizeText(element?.textContent || "");
		const clone = element.cloneNode(true);
		if (clone instanceof Element) {
			for (const node of Array.from(clone.querySelectorAll(READABLE_TEXT_EXCLUDED_SELECTOR))) {
				node.remove();
			}
			return normalizeText(clone.textContent || "");
		}
		return normalizeText(element.innerText || element.textContent || "");
	};

	const getLabelTextForControl = (element) => {
		if (!(element instanceof Element)) return "";
		const texts = [];
		if ("labels" in element && element.labels) {
			for (const label of Array.from(element.labels)) {
				const text = getElementText(label);
				if (text) texts.push(text);
			}
		}
		const labelledBy = element.getAttribute?.("aria-labelledby");
		if (labelledBy) {
			for (const id of labelledBy.split(/\s+/).filter(Boolean)) {
				const labelEl = document.getElementById(id);
				const text = getElementText(labelEl);
				if (text) texts.push(text);
			}
		}
		return texts.join(" | ");
	};

	const scoreCandidateText = (candidateText, queryLower) => {
		const text = lowerText(candidateText);
		if (!text) return 0;
		if (text === queryLower) return 120;
		if (text.startsWith(queryLower)) return 95;
		if (text.includes(queryLower)) return 70;
		return 0;
	};

	const uniqueSelector = (selector, element) => {
		try {
			// Most tries fail on the page's first match, which is quick to find.
			return document.querySelector(selector) === element && document.querySelectorAll(selector).length === 1;
		} catch {
			return false;
		}
	};

	const buildSelector = (element) => {
		if (!(element instanceof Element)) return "";
		if (element.id) {
			const selector = `#${cssEscape(element.id)}`;
			if (uniqueSelector(selector, element)) return selector;
		}

		const tag = element.tagName.toLowerCase();
		const attributeSelectors = [
			element.getAttribute("data-testid") ? `[data-testid="${attrEscape(element.getAttribute("data-testid"))}"]` : null,
			element.getAttribute("name") ? `${tag}[name="${attrEscape(element.getAttribute("name"))}"]` : null,
			element.getAttribute("aria-label") ? `${tag}[aria-label="${attrEscape(element.getAttribute("aria-label"))}"]` : null,
			element.getAttribute("placeholder") ? `${tag}[placeholder="${attrEscape(element.getAttribute("placeholder"))}"]` : null,
		];
		for (const selector of attributeSelectors) {
			if (selector && uniqueSelector(selector, element)) return selector;
		}

		let current = element;
		const segments = [];
		while (current && current.nodeType === 1 && current !== document.documentElement) {
			let segment = current.tagName.toLowerCase();
			if (current.id) {
				segment += `#${cssEscape(current.id)}`;
				segments.unshift(segment);
				const selector = segments.join(" > ");
				if (uniqueSelector(selector, element)) return selector;
				break;
			}
			const classNames = Array.from(current.classList || [])
				.filter((cls) => cls && !/^(active|selected|hover|focus|open|closed|visited)$/i.test(cls))
				.slice(0, 2);
			if (classNames.length > 0) {
				segment += classNames.map((cls) => `.${cssEscape(cls)}`).join("");
			}
			const parent = current.parentElement;
			if (parent) {
				const sameTagSiblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
				if (sameTagSiblings.length > 1) {
					segment += `:nth-of-type(${sameTagSiblings.indexOf(current) + 1})`;
				}
			}
			segments.unshift(segment);
			const selector = segments.join(" > ");
			if (uniqueSelector(selector, element)) return selector;
			current = current.parentElement;
		}
		return segments.join(" > ");
	};

	const summarizeElement = (element, extra = {}) => ({
		selector: buildSelector(element),
		tag: element.tagName.toLowerCase(),
		text: getElementText(element).slice(0, 200) || null,
		role: element.getAttribute?.("role") || null,
		ariaLabel: normalizeText(element.getAttribute?.("aria-label") || "") || null,
		placeholder: normalizeText(element.getAttribute?.("placeholder") || "") || null,
		name: element.getAttribute?.("name") || null,
		id: element.id || null,
		href: element instanceof HTMLAnchorElement ? element.href || null : null,
		clickable: isClickable(element),
		editable: isEditable(element),
		labelText: getLabelTextForControl(element) || null,
		...extra,
	});

	const getInteractiveElements = () =>
		Array.from(
			new Set(
				Array.from(
					document.querySelectorAll(
						'a, button, input, textarea, select, label, summary, [role], [onclick], [contenteditable="true"], [contenteditable=true], [tabindex], [aria-label], [placeholder], [data-testid]'
					),
				),
			),
		);

	const getSearchElements = (interactiveOnly) =>
		interactiveOnly ? getInteractiveElements() : Array.from(document.querySelectorAll("body *")).slice(0, 4000);

	// Elements that show the text as their own and that the page marks as
	// clickable with a pointer cursor, innermost first: a click there reaches
	// whichever ancestor listens for it. A control's text is short, so a long
	// block that merely contains the words is not a match.
	const POINTER_TEXT_SCAN_LIMIT = 20000;
	const POINTER_TEXT_MAX_CHARS = 200;
	const findPointerElementsByText = (queryLower, { exact = false, includeHidden = false } = {}) => {
		const found = [];
		const elements = document.querySelectorAll("body *");
		const limit = Math.min(elements.length, POINTER_TEXT_SCAN_LIMIT);
		for (let index = 0; index < limit && found.length < 200; index += 1) {
			const element = elements[index];
			const tag = element.tagName.toLowerCase();
			if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") continue;
			if (element.hasAttribute("data-onhand-highlight-kind")) continue;
			// textContent costs nothing to read; the cleaned text is built only
			// for an element that could match.
			const raw = element.textContent || "";
			if (!raw || raw.length > POINTER_TEXT_MAX_CHARS * 4 || !lowerText(raw).includes(queryLower)) continue;
			const text = getElementText(element);
			if (!text || text.length > POINTER_TEXT_MAX_CHARS) continue;
			const score = scoreCandidateText(text, queryLower);
			if (score === 0 || (exact && score < 120)) continue;
			if (String(element.getAttribute("aria-disabled") || "").toLowerCase() === "true") continue;
			if (!includeHidden && !isVisible(element)) continue;
			if (window.getComputedStyle(element).cursor !== "pointer") continue;
			found.push({ element, score });
		}
		// The cursor is inherited, so a clickable card and the label inside it
		// both pass. Keep the innermost element that matches at least as well.
		return found.filter((entry) => !found.some((other) => other !== entry && other.score >= entry.score && entry.element.contains(other.element)));
	};

	// The buttons and choices a reader sees, by the words on them. Page text
	// leaves buttons out, so a practice question whose answers are buttons read
	// as a question with no answers, and the model took pictures of the page or
	// guessed at words to click (ONH-86).
	const CONTROL_SELECTOR =
		'button, [role="button"], [role="radio"], [role="checkbox"], [role="option"], [role="switch"], [role="tab"], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"], input[type="radio"], input[type="checkbox"]';
	// The site's own frame around the page: menus, search bars, account buttons.
	const SITE_CHROME_SELECTOR = 'nav, [role="navigation"], [role="banner"], [role="menubar"], [role="toolbar"], [role="contentinfo"], body > header, body > footer';
	const CONTROL_SCAN_LIMIT = 400;
	const CONTROL_LABEL_MAX_CHARS = 200;

	const buttonInputText = (element) =>
		element instanceof HTMLInputElement && /^(?:submit|button|reset|image)$/i.test(element.type)
			? normalizeText(element.value || element.alt || (element.type === "submit" ? "Submit" : element.type === "reset" ? "Reset" : ""))
			: "";

	const getControlLabel = (element) =>
		normalizeText(
			buttonInputText(element) ||
				(element instanceof HTMLInputElement ? "" : getElementText(element)) ||
				element.getAttribute("aria-label") ||
				getLabelTextForControl(element) ||
				element.getAttribute("title") ||
				"",
		);

	const listPageControls = () =>
		Array.from(document.querySelectorAll(CONTROL_SELECTOR))
			.slice(0, CONTROL_SCAN_LIMIT)
			.filter((element) => !element.closest(ONHAND_ANNOTATION_DOM_SELECTOR));

	// Choices built from plain elements: only a pointer cursor says they can be
	// clicked. The cursor is inherited, so the outermost element that has it is
	// the choice; one that holds a long text is a block of the page, not one.
	const SCRIPT_BUILT_CONTROL_LIMIT = 40;
	const listScriptBuiltControls = () => {
		const found = [];
		const seen = new Set();
		const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
		const isPointer = (element) => window.getComputedStyle(element).cursor === "pointer";
		let looked = 0;
		let node;
		while (found.length < SCRIPT_BUILT_CONTROL_LIMIT && looked < 1500 && (node = walker.nextNode())) {
			let element = node.parentElement;
			if (!element || seen.has(element) || !String(node.nodeValue || "").trim()) continue;
			seen.add(element);
			const rect = element.getBoundingClientRect();
			if (!rect.width || rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
			looked += 1;
			if (!isPointer(element) || element.closest(`a[href], label, summary, select, ${CONTROL_SELECTOR}, ${ONHAND_ANNOTATION_DOM_SELECTOR}`)) continue;
			while (element.parentElement && element.parentElement !== document.body && isPointer(element.parentElement)) element = element.parentElement;
			if (found.includes(element) || (element.textContent || "").length > CONTROL_LABEL_MAX_CHARS * 2) continue;
			found.push(element);
		}
		return found;
	};

	const controlIsOn = (element) =>
		Boolean(element.checked) || ["aria-checked", "aria-pressed", "aria-selected"].some((name) => element.getAttribute(name) === "true");

	const getVisibleControls = ({ siteChrome = false, limit = 24, maxChars = 1200 } = {}) => {
		const labelled = new Map();
		const unlabelled = [];
		let chars = 0;
		const markup = listPageControls();
		const byPlace = (left, right) => (left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
		for (const element of [...markup, ...listScriptBuiltControls()].sort(byPlace)) {
			if (labelled.size >= limit || chars >= maxChars) break;
			if (!siteChrome && element.closest(SITE_CHROME_SELECTOR)) continue;
			// A site often hides the real radio button and draws its label.
			const shown = isVisible(element) ? element : Array.from(element.labels || []).find((label) => isVisible(label));
			if (!shown) continue;
			const rect = shown.getBoundingClientRect();
			if (rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
			const label = getControlLabel(element).slice(0, CONTROL_LABEL_MAX_CHARS);
			if (!label) {
				if (unlabelled.length < 4) unlabelled.push(buildSelector(element));
				continue;
			}
			const on = controlIsOn(element);
			const off = Boolean(element.disabled) || element.getAttribute("aria-disabled") === "true";
			const known = labelled.get(label);
			if (known) {
				if (on) known.on = true;
				continue;
			}
			labelled.set(label, { text: label, ...(on ? { on } : {}), ...(off ? { off } : {}) });
			chars += label.length;
		}
		return { labelled: Array.from(labelled.values()), unlabelled };
	};

	const hasLargeFrameInView = (selector = "iframe, frame") =>
		Array.from(document.querySelectorAll(selector)).some((frame) => {
			const rect = frame.getBoundingClientRect();
			return rect.width >= 200 && rect.height >= 100 && rect.bottom > 0 && rect.top < window.innerHeight && isVisible(frame);
		});

	// What a click that found nothing could have been aimed at. It follows the
	// words asked for, so whatever hides those words from a report hides these.
	const describeControlsForMiss = () => {
		const { labelled, unlabelled } = getVisibleControls({ siteChrome: true, limit: 20, maxChars: 800 });
		return [
			labelled.length ? `Buttons and choices in view: ${labelled.map((control) => JSON.stringify(control.text)).join(", ")}.` : "No button or choice with words on it is in view.",
			unlabelled.length ? `In view with no words on them: ${unlabelled.join(", ")} (browser_click takes these selectors).` : "",
			hasLargeFrameInView() ? "Part of this page is a frame from another document, whose buttons cannot be clicked from here." : "",
		]
			.filter(Boolean)
			.join(" ");
	};

	// The page as a click finds it: every word it shows, and how its elements
	// stand (which is picked, open, switched off), as a number. Wherever the
	// page is scrolled to, since a click brings its target into view.
	const PAGE_LOOK_MAX_CHARS = 100000;
	const PAGE_LOOK_MAX_ELEMENTS = 8000;
	const PASSING_TEXT_MAX_CHARS = 80;
	const CHANGE_MAX_BLOCKS = 25;
	const CHANGE_MAX_CHARS = 2500;
	// The visible read leaves out loose text shorter than this ("3 / 14").
	const SMALL_TEXT_CHARS = 12;
	const PAGE_LOOK_ATTRIBUTES = ["class", "style", "hidden", "open", "aria-checked", "aria-pressed", "aria-selected", "aria-expanded", "aria-disabled", "aria-current", "src", "srcset"];
	// A picture can be written out in its own address, megabytes of it.
	const briefState = (value) => (value.length <= 400 ? value : `${value.length}${value.slice(0, 120)}${value.slice(value.length >> 1, (value.length >> 1) + 120)}${value.slice(-120)}`);
	const fieldState = (element) => {
		if (!/^(?:INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.type === "hidden") return "";
		return element.type === "password" ? String(Boolean(element.value)) : briefState(String(element.value || ""));
	};
	// Marks a page puts up while it waits for something. A bar that says how
	// far along it is counts questions as often as it counts seconds.
	const BUSY_SELECTOR = '[aria-busy="true"], [role="progressbar"]:not([aria-valuenow]), progress:not([value])';
	const isBusy = () =>
		Array.from(document.querySelectorAll(BUSY_SELECTOR)).some((element) => {
			const rect = element.getBoundingClientRect();
			return isVisible(element) && rect.bottom > 0 && rect.top < window.innerHeight;
		});
	const getPageLook = () => {
		let standing = 5381;
		const elements = document.querySelectorAll("body, body *");
		for (let index = 0; index < elements.length && index < PAGE_LOOK_MAX_ELEMENTS; index += 1) {
			const element = elements[index];
			if (element.closest(ONHAND_ANNOTATION_DOM_SELECTOR)) continue;
			const state = `${index}${PAGE_LOOK_ATTRIBUTES.map((name) => briefState(element.getAttribute(name) ?? "")).join("|")}${element.checked ? 1 : 0}${element.disabled ? 1 : 0}${fieldState(element)}`;
			for (let at = 0; at < state.length; at += 1) standing = (Math.imul(standing, 33) ^ state.charCodeAt(at)) >>> 0;
		}
		const text = normalizeText(document.body?.innerText || "");
		return { url: location.href, text: text.slice(0, PAGE_LOOK_MAX_CHARS), standing, busy: isBusy(), whole: text.length <= PAGE_LOOK_MAX_CHARS && elements.length <= PAGE_LOOK_MAX_ELEMENTS };
	};

	// Whether a text holds these words as words: "Question 1" is not in
	// "Question 10". Scripts written without spaces have no such edges.
	const NO_WORD_EDGE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
	const runsOn = (left, right) => /^(?:\p{N}\p{N}|\p{L}\p{L})$/u.test(`${left || ""}${right || ""}`) && !NO_WORD_EDGE.test(`${left}${right}`);
	const holdsWords = (text, words) => {
		for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) {
			if (!runsOn(text[at - 1], words[0]) && !runsOn(words[words.length - 1], text[at + words.length])) return true;
		}
		return false;
	};

	const hasUnseenPartInView = () =>
		hasLargeFrameInView("iframe, frame, canvas, video, object, embed") ||
		Array.from(document.querySelectorAll("body *")).some((element) => {
			if (!element.shadowRoot || element.closest(ONHAND_ANNOTATION_DOM_SELECTOR)) return false;
			const rect = element.getBoundingClientRect();
			return rect.width >= 200 && rect.height >= 100 && rect.bottom > 0 && rect.top < window.innerHeight;
		});

	// What has changed since that look, and the words in view that were not on
	// the page before. "none" is said only where Onhand could have seen it.
	// "passing" is a change that may not be the last one: the page shows it is
	// waiting, or it has put up a few words and nothing to choose, as "Loading"
	// is, in any language. "more" says that there are new words besides these.
	const getChangeSince = (before) => {
		const now = getPageLook();
		const textBefore = String(before?.text || "");
		const lowerBefore = textBefore.toLowerCase();
		const textChanged = now.text !== textBefore;
		const kind = now.url !== before?.url ? "address" : textChanged ? "text" : now.standing !== before?.standing ? "looks" : !now.whole || hasUnseenPartInView() ? "unseen" : "none";
		// Words are new when the page did not show them. Style can draw them in
		// another case than the page holds them, so a difference in case alone
		// counts only when the page now shows exactly these.
		const isNew = (text) => {
			const words = normalizeText(text);
			if (!words || holdsWords(textBefore, words)) return false;
			return !holdsWords(lowerBefore, words.toLowerCase()) || holdsWords(now.text, words);
		};
		const controls = getVisibleControls().labelled;
		const blocks = [];
		let chars = 0;
		let more = false;
		if (textChanged) {
			// All that is in view first, then what is new in it, then the limit:
			// a long passage that stays put would leave no room for the question.
			for (const block of getVisibleText({ maxBlocks: 80, maxChars: 20000 }).blocks.filter((candidate) => isNew(candidate.text))) {
				if (blocks.length >= CHANGE_MAX_BLOCKS || chars + block.text.length > CHANGE_MAX_CHARS) { more = true; break; }
				blocks.push(block);
				chars += block.text.length;
			}
			const told = lowerText([...blocks, ...controls].map((part) => part.text).join(" "));
			more ||= String(document.body?.innerText || "").slice(0, PAGE_LOOK_MAX_CHARS).split("\n").some((line) => {
				const words = normalizeText(line);
				return words.length >= SMALL_TEXT_CHARS && isNew(words) && !told.includes(words.toLowerCase());
			});
		}
		const busy = now.busy && !before?.busy;
		const passing = busy || (textChanged && !more && chars <= PASSING_TEXT_MAX_CHARS && !controls.some((control) => isNew(control.text)));
		return { kind, url: now.url, title: document.title, blocks, controls, ...(more ? { more } : {}), ...(busy ? { busy } : {}), ...(passing ? { passing } : {}), look: `${now.url}\n${now.text}\n${now.standing}` };
	};

	const findElementsByText = (query, options = {}) => {
		const queryLower = lowerText(query);
		if (!queryLower) throw new Error("A non-empty text query is required");
		const interactiveOnly = options.interactiveOnly !== false;
		const exact = Boolean(options.exact);
		const includeHidden = Boolean(options.includeHidden);
		const maxResults = Math.max(1, Math.min(50, Number(options.maxResults || 10)));
		const matches = [];
		const seen = new Map();
		const found = [];

		for (const element of getSearchElements(interactiveOnly)) {
			if (!(element instanceof Element)) continue;
			if (!includeHidden && !isVisible(element)) continue;
			if (interactiveOnly && !isClickable(element) && !isEditable(element) && element.tagName.toLowerCase() !== "label") {
				continue;
			}

			const textSources = [
				["text", getElementText(element)],
				["aria-label", element.getAttribute("aria-label") || ""],
				["title", element.getAttribute("title") || ""],
				["placeholder", element.getAttribute("placeholder") || ""],
				["name", element.getAttribute("name") || ""],
				["id", element.id || ""],
				["label", getLabelTextForControl(element)],
				["value", buttonInputText(element)],
			];

			let bestScore = 0;
			let matchedBy = null;
			for (const [source, text] of textSources) {
				const score = scoreCandidateText(text, queryLower);
				if (score > bestScore) {
					bestScore = score;
					matchedBy = source;
				}
			}

			if (bestScore === 0) continue;
			if (exact && bestScore < 120) continue;
			if (isClickable(element)) bestScore += 20;
			if (isEditable(element)) bestScore += 15;
			if (element.tagName.toLowerCase() === "label") bestScore += 10;
			if (includeHidden || isVisible(element)) bestScore += 5;

			found.push({ element, matchedBy, score: bestScore, textLength: textSources[0][1].slice(0, 200).length });
		}

		// Naming an element searches the page, and "Reply" can match thousands:
		// only the best are named. Where a name fits more than one element
		// (an id used twice), which of them keeps it depends on all of them.
		const summarize = ({ element, matchedBy, score }) => summarizeElement(element, { matchedBy, score });
		const best = [];
		for (const match of [...found].sort((a, b) => b.score - a.score || a.textLength - b.textLength)) {
			if (best.length === maxResults) break;
			const summary = summarize(match);
			// The page's root has no name, so it cannot be given back.
			if (!summary.selector) continue;
			if (!uniqueSelector(summary.selector, match.element)) {
				best.length = 0;
				break;
			}
			best.push(summary);
		}
		if (best.length) return best;
		for (const summary of found.map(summarize)) {
			if (!summary.selector) continue;
			const existing = seen.get(summary.selector);
			if (!existing || existing.score < summary.score) {
				seen.set(summary.selector, summary);
			}
		}

		// A control built from a plain <div> or <span> says nothing in its
		// markup about being clickable: a script listens for the click, and the
		// page shows a pointer cursor over it. Quiz steppers, accordions and app
		// menus are often built this way. Going by the markup alone, every
		// click on one was refused as "no interactive element", and the model
		// kept probing the page for a way in (2026-12-10: a reader's answers
		// each spent thirty model calls on that). So when nothing in the markup
		// carries the text, take what a person would click.
		if (interactiveOnly && seen.size === 0) {
			for (const { element, score } of findPointerElementsByText(queryLower, { exact, includeHidden })) {
				const summary = summarizeElement(element, { matchedBy: "text", score, clickable: true, clickableBy: "pointer" });
				if (summary.selector && !seen.has(summary.selector)) seen.set(summary.selector, summary);
			}
		}

		matches.push(...seen.values());
		matches.sort((a, b) => b.score - a.score || (a.text || "").length - (b.text || "").length);
		return matches.slice(0, maxResults);
	};

	// Citation lookup for web pages, the HTML counterpart of the PDF viewer's
	// find-citation: locate the quoted claim, take the reference markers right
	// after it, follow each to its entry in the page's references, and return
	// the entry text with its outside links. Short references ("Smith 2020,
	// p. 4") are followed one more hop to the full citation.
	const CITATION_MARKER_SELECTOR = 'sup a[href^="#"], a[href^="#cite_note"], a[href^="#fn"], a[href^="#footnote"], a[href^="#ref"], a[role="doc-noteref"], a.footnote-ref';
	const CITATION_BLOCK_SELECTOR = "p, li, dd, td, th, blockquote, figcaption";
	const citationClean = (value) => String(value || "").replace(/\s+/g, " ").trim();
	const citationBlockText = (root) => {
		// Block text with whitespace collapsed and citation markers left out,
		// plus each marker's offset in that text.
		let text = "";
		const markers = [];
		const append = (value) => {
			const piece = String(value || "").replace(/\s+/g, " ");
			text += text.endsWith(" ") && piece.startsWith(" ") ? piece.slice(1) : piece;
		};
		const walk = (node) => {
			if (node.nodeType === Node.TEXT_NODE) return append(node.nodeValue);
			if (!(node instanceof Element) || /^(?:SCRIPT|STYLE|NOSCRIPT)$/.test(node.tagName)) return;
			const markerAnchors = node.matches(CITATION_MARKER_SELECTOR) ? [node]
				: node.tagName === "SUP" ? [...node.querySelectorAll(CITATION_MARKER_SELECTOR)] : [];
			if (markerAnchors.length) {
				for (const anchor of markerAnchors) markers.push({ anchor, offset: text.trimEnd().length });
				return;
			}
			for (const child of node.childNodes) walk(child);
		};
		walk(root);
		return { text, markers };
	};
	const citationOutsideLinks = (element) => {
		const pageBase = location.href.split("#")[0];
		const links = [...element.querySelectorAll("a[href]")]
			.map((anchor) => ({ href: anchor.href, text: citationClean(anchor.textContent).slice(0, 120), external: anchor.classList.contains("external") }))
			.filter((link) => /^https?:/i.test(link.href) && !link.href.startsWith(`${pageBase}#`) && link.href !== pageBase);
		const offSite = links.filter((link) => { try { return new URL(link.href).hostname !== location.hostname; } catch { return false; } });
		const ordered = (offSite.length ? offSite : links).sort((a, b) => Number(b.external) - Number(a.external));
		const seen = new Set();
		return ordered.filter((link) => !seen.has(link.href) && seen.add(link.href)).slice(0, 6).map(({ href, text }) => ({ href, text }));
	};
	const resolveCitationEntry = (anchor) => {
		const id = decodeURIComponent(String(anchor.getAttribute("href") || "").slice(1));
		const target = id && (document.getElementById(id) || document.getElementsByName(id)[0]);
		if (!target) return { marker: citationClean(anchor.textContent), entryText: "", links: [], error: "The marker's reference entry was not found on the page." };
		const entry = target.tagName === "LI" ? target : target.closest("li") || target;
		const textElement = entry.querySelector(".reference-text") || entry;
		const result = { marker: citationClean(anchor.textContent), entryText: citationClean(textElement.textContent).slice(0, 600), links: citationOutsideLinks(textElement) };
		const shortRef = textElement.querySelector('a[href^="#CITEREF"], a[href^="#cite-"], a[href^="#bib"]');
		const fullTarget = shortRef && document.getElementById(decodeURIComponent(String(shortRef.getAttribute("href")).slice(1)));
		if (fullTarget) {
			const fullElement = fullTarget.closest("li, cite, p") || fullTarget;
			result.fullCitation = { text: citationClean(fullElement.textContent).slice(0, 600), links: citationOutsideLinks(fullElement) };
		}
		return result;
	};
	const findCitations = (claimText, options = {}) => {
		const claim = citationClean(claimText).toLowerCase().replace(/^["'“‘]+|["'”’]+$/g, "");
		const reference = String(options.reference || "").replace(/[[\]\s]/g, "");
		if (!claim && !reference) throw new Error("find_citation requires the claim text or a reference number");
		let block = null;
		let claimEnd = -1;
		let blockMarkers = [];
		if (claim) {
			const words = claim.split(" ");
			const needles = [claim, claim.slice(0, 160), words.slice(0, 12).join(" "), words.slice(-12).join(" ")].filter((needle) => needle.length >= 12);
			search: for (const candidate of document.querySelectorAll(CITATION_BLOCK_SELECTOR)) {
				if (candidate.closest("ol.references, .references, .reflist, #references, .footnotes")) continue;
				const { text, markers } = citationBlockText(candidate);
				const lower = text.toLowerCase();
				for (const needle of needles) {
					const index = lower.indexOf(needle);
					if (index < 0) continue;
					block = candidate;
					blockMarkers = markers;
					claimEnd = index + needle.length;
					if (needle !== claim && needle !== words.slice(-12).join(" ")) {
						const sentenceEnd = lower.slice(claimEnd).search(/[.!?](?:\s|$)/);
						if (sentenceEnd >= 0 && sentenceEnd < 400) claimEnd += sentenceEnd + 1;
					}
					break search;
				}
			}
			if (!block && !reference) return { matchedClaim: false, citations: [], note: "The claim text was not found on this page; quote it exactly as the page shows it." };
		}
		let chosen = [];
		if (reference) {
			const pool = block ? blockMarkers.map((entry) => entry.anchor) : [...document.querySelectorAll(CITATION_MARKER_SELECTOR)];
			chosen = pool.filter((anchor) => citationClean(anchor.textContent).replace(/[[\]\s]/g, "").toLowerCase() === reference.toLowerCase()).slice(0, 1);
		} else {
			const after = blockMarkers.filter((entry) => entry.offset >= claimEnd - 3);
			const adjacent = after.filter((entry) => entry.offset <= claimEnd + 3);
			const group = adjacent.length ? adjacent : after.length ? after.filter((entry) => entry.offset === after[0].offset) : [];
			chosen = group.slice(0, 3).map((entry) => entry.anchor);
		}
		if (!chosen.length) {
			return { matchedClaim: Boolean(block), citations: [], note: block ? "The claim was found, but no citation marker follows it on the page." : `No citation marker [${reference}] was found on this page.` };
		}
		return { matchedClaim: Boolean(block) || !claim, citations: chosen.map(resolveCitationEntry) };
	};

	const clickElement = (element, { pressFirst = false } = {}) => {
		if (!(element instanceof Element)) throw new Error("Target element not found");
		if (!isVisible(element)) throw new Error("Target element is not visible");
		element.scrollIntoView?.({ block: "center", inline: "center" });
		element.focus?.({ preventScroll: true });
		// A script-built control may listen for the press instead of the click,
		// so it is given the whole sequence a person's click produces.
		if (pressFirst) {
			const rect = element.getBoundingClientRect();
			const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0 };
			for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
				const pointer = type.startsWith("pointer") && typeof PointerEvent === "function";
				element.dispatchEvent(pointer ? new PointerEvent(type, { ...at, pointerId: 1, pointerType: "mouse", isPrimary: true }) : new MouseEvent(type, at));
			}
		}
		if (typeof element.click === "function") {
			element.click();
		} else {
			element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
		}
		return summarizeElement(element);
	};

	const setValueOnElement = (element, text, clear = true, submit = false) => {
		if (!(element instanceof Element)) throw new Error("Target element not found");
		if (!isVisible(element)) throw new Error("Target element is not visible");
		element.scrollIntoView?.({ block: "center", inline: "center" });
		element.focus?.({ preventScroll: true });

		if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
			const currentValue = element.value || "";
			const nextValue = clear ? text : `${currentValue}${text}`;
			const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
			const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
			if (setter) setter.call(element, nextValue);
			else element.value = nextValue;
			element.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
			element.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
			if (submit) element.form?.requestSubmit?.();
			return summarizeElement(element, { valueLength: element.value.length });
		}

		if (element.isContentEditable) {
			const currentText = element.textContent || "";
			element.textContent = clear ? text : `${currentText}${text}`;
			element.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
			element.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
			return summarizeElement(element, { valueLength: (element.textContent || "").length });
		}

		throw new Error("Target element is not editable");
	};

	const clickByText = (query, options = {}) => {
		const matches = findElementsByText(query, { ...options, interactiveOnly: true });
		if (matches.length === 0) throw new Error(`No visible interactive element matched text: ${query}. ${describeControlsForMiss()}`);
		const target = document.querySelector(matches[0].selector);
		if (!(target instanceof Element)) throw new Error(`Matched element no longer exists for selector: ${matches[0].selector}`);
		return {
			element: clickElement(target, { pressFirst: matches[0].clickableBy === "pointer" }),
			matches,
		};
	};

	const typeByLabel = (labelQuery, text, options = {}) => {
		const queryLower = lowerText(labelQuery);
		if (!queryLower) throw new Error("A non-empty label query is required");
		const includeHidden = Boolean(options.includeHidden);
		const clear = options.clear !== false;
		const submit = Boolean(options.submit);
		const exact = Boolean(options.exact);
		const candidates = [];

		const pushCandidate = (element, matchedBy, sourceText, bonus = 0) => {
			if (!(element instanceof Element)) return;
			if (!isEditable(element)) return;
			if (!includeHidden && !isVisible(element)) return;
			const score = scoreCandidateText(sourceText, queryLower);
			if (score === 0) return;
			if (exact && score < 120) return;
			candidates.push({
				element,
				matchedBy,
				sourceText: normalizeText(sourceText),
				score: score + bonus,
			});
		};

		for (const label of document.querySelectorAll("label")) {
			const labelText = getElementText(label);
			const control = label.control || (label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector('input, textarea, [contenteditable="true"], [contenteditable=true]'));
			pushCandidate(control, "label", labelText, 50);
		}

		for (const element of document.querySelectorAll('input, textarea, [contenteditable="true"], [contenteditable=true]')) {
			pushCandidate(element, "aria-label", element.getAttribute("aria-label") || "", 40);
			pushCandidate(element, "placeholder", element.getAttribute("placeholder") || "", 30);
			pushCandidate(element, "label", getLabelTextForControl(element), 45);
			pushCandidate(element, "name", element.getAttribute("name") || "", 10);
			pushCandidate(element, "id", element.id || "", 5);
		}

		const deduped = new Map();
		for (const candidate of candidates) {
			const selector = buildSelector(candidate.element);
			if (!selector) continue;
			const existing = deduped.get(selector);
			if (!existing || existing.score < candidate.score) {
				deduped.set(selector, { ...candidate, selector });
			}
		}

		const matches = Array.from(deduped.values()).sort((a, b) => b.score - a.score).slice(0, 10);
		if (matches.length === 0) throw new Error(`No editable field matched label: ${labelQuery}`);
		const target = document.querySelector(matches[0].selector);
		if (!(target instanceof Element)) throw new Error(`Matched editable field no longer exists for selector: ${matches[0].selector}`);
		return {
			element: setValueOnElement(target, text, clear, submit),
			matchedBy: matches[0].matchedBy,
			matches: matches.map((candidate) => ({
				selector: candidate.selector,
				matchedBy: candidate.matchedBy,
				sourceText: candidate.sourceText,
				score: candidate.score,
			})),
		};
	};

	const waitForLayout = (timeoutMs = 250) =>
		new Promise((resolve) => {
			// Hidden/occluded documents never fire rAF and throttle timers to ≥1s
			// ticks, so the nominal cap balloons into multi-second stalls that blow
			// the 6s annotation command budget. Layout is still computed
			// synchronously on demand (getBoundingClientRect), so with no paint
			// pending there is nothing to wait for.
			if (document.visibilityState === "hidden") {
				resolve();
				return;
			}
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				window.clearTimeout(timeoutId);
				resolve();
			};
			const timeoutId = window.setTimeout(finish, timeoutMs);
			window.requestAnimationFrame(() => window.requestAnimationFrame(finish));
		});

	const ensureAnnotationStyles = () => {
		const styleId = "onhand-browser-annotation-style";
		let style = document.getElementById(styleId);
		if (!(style instanceof HTMLStyleElement)) {
			style = document.createElement("style");
			style.id = styleId;
			(document.head || document.documentElement).appendChild(style);
		}
		const css = `
			${annotationFontFaces()}

			/* Palette is scoped to Onhand nodes only so we never leak into the host page. */
			span[data-onhand-highlight-kind="inline"],
			[data-onhand-highlight-kind="block"],
			[data-onhand-highlight-kind="pdf"],
			[data-onhand-pdf-segment-kind="highlight"],
			[data-onhand-note-kind="card"] {
			  --onhand-hl-bg: rgba(234, 157, 52, 0.32) !important;
			  --onhand-gold:  #ea9d34 !important;
			  --onhand-pine:  #286983 !important;
			  --onhand-mantle: #e6dbd1 !important;
			  --onhand-surface-2: #cac1b9 !important;
			  --onhand-text:  #575279 !important;
			  --onhand-subtext: #797593 !important;
			  --onhand-font-serif: "New York", "Iowan Old Style", Charter, Georgia, serif !important;
			  --onhand-font-mono: "Ioskeley Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace !important;
			}

			@media (prefers-color-scheme: dark) {
			  span[data-onhand-highlight-kind="inline"],
			  [data-onhand-highlight-kind="block"],
			  [data-onhand-highlight-kind="pdf"],
			  [data-onhand-pdf-segment-kind="highlight"],
			  [data-onhand-note-kind="card"] {
			    --onhand-hl-bg: rgba(246, 193, 119, 0.28) !important;
			    --onhand-gold:  #f6c177 !important;
			    --onhand-pine:  #9ccfd8 !important;
			    --onhand-mantle: #1f1d2e !important;
			    --onhand-surface-2: #44415a !important;
			    --onhand-text:  #e0def4 !important;
			    --onhand-subtext: #908caa !important;
			  }
			}

			span[data-onhand-highlight-kind="inline"][data-onhand-theme="light"],
			[data-onhand-highlight-kind="block"][data-onhand-theme="light"],
			[data-onhand-highlight-kind="pdf"][data-onhand-theme="light"],
			[data-onhand-pdf-segment-kind="highlight"][data-onhand-theme="light"],
			[data-onhand-note-kind="card"][data-onhand-theme="light"] {
			  --onhand-hl-bg: rgba(234, 157, 52, 0.32) !important;
			  --onhand-gold:  #ea9d34 !important;
			  --onhand-pine:  #286983 !important;
			  --onhand-mantle: #e6dbd1 !important;
			  --onhand-surface-2: #cac1b9 !important;
			  --onhand-text:  #575279 !important;
			  --onhand-subtext: #797593 !important;
			}

			span[data-onhand-highlight-kind="inline"][data-onhand-theme="dark"],
			[data-onhand-highlight-kind="block"][data-onhand-theme="dark"],
			[data-onhand-highlight-kind="pdf"][data-onhand-theme="dark"],
			[data-onhand-pdf-segment-kind="highlight"][data-onhand-theme="dark"],
			[data-onhand-note-kind="card"][data-onhand-theme="dark"] {
			  --onhand-hl-bg: rgba(246, 193, 119, 0.28) !important;
			  --onhand-gold:  #f6c177 !important;
			  --onhand-pine:  #9ccfd8 !important;
			  --onhand-mantle: #1f1d2e !important;
			  --onhand-surface-2: #44415a !important;
			  --onhand-text:  #e0def4 !important;
			  --onhand-subtext: #908caa !important;
			}

			/* Inline highlight — soft gold wash, no outline, no color override on the text */
			span[data-onhand-highlight-kind="inline"] {
			  background: var(--onhand-hl-bg) !important;
			  color: inherit !important;
			  border-radius: 2px !important;
			  padding: 0 0.08em !important;
			  box-decoration-break: clone !important;
			  -webkit-box-decoration-break: clone !important;
			  transition: background 150ms ease-out !important;
			}

			/* A display formula drawn inside a mark is a block: the mark's own wash does not reach it */
			span[data-onhand-highlight-kind="inline"] :is(.katex-display, mjx-container[display="true"], .MathJax_Display, .MathJax_SVG_Display, .MJXc-display) {
			  background: var(--onhand-hl-bg) !important;
			}

			/* Block highlight — left gold rail + faint wash, preserves surrounding text */
			[data-onhand-highlight-kind="block"] {
			  background: var(--onhand-hl-bg) !important;
			  border-left: 3px solid var(--onhand-gold) !important;
			  padding-left: 12px !important;
			  margin-left: -15px !important;
			  border-radius: 0 3px 3px 0 !important;
			  color: inherit !important;
			  scroll-margin-top: 20vh !important;
			  scroll-margin-bottom: 20vh !important;
			}

			li[data-onhand-highlight-kind="block"] {
			  margin-left: 0 !important;
			  padding-left: 10px !important;
			}

			/* PDF highlight — overlay geometry, not text-layer mutation */
			[data-onhand-highlight-kind="pdf"],
			[data-onhand-pdf-segment-kind="highlight"] {
			  position: absolute !important;
			  background: var(--onhand-hl-bg) !important;
			  border-radius: 2px !important;
			  pointer-events: none !important;
			  cursor: default !important;
			  user-select: none !important;
			  -webkit-user-select: none !important;
			  scroll-margin-top: 20vh !important;
			  scroll-margin-bottom: 20vh !important;
			}

			/* Note card — editorial callout, pine-barred */
			/* flow-root (a BFC) so the card can never slide under floated page
			   figures/infoboxes: beside a float it shrinks to the free space or
			   drops below, instead of overlapping the image the way a plain
			   block box does when a narrow viewport (open side panel) squeezes
			   the column. */
			[data-onhand-note-kind="card"] {
			  background: var(--onhand-mantle) !important;
			  color: var(--onhand-text) !important;
			  border: 1px solid var(--onhand-surface-2) !important;
			  border-left: 3px solid var(--onhand-pine) !important;
			  border-radius: 0 4px 4px 0 !important;
			  box-shadow: 0 1px 2px rgba(87, 82, 121, 0.06) !important;
			  margin: 14px 0 18px !important;
			  padding: 12px 14px !important;
			  display: flow-root !important;
			  width: fit-content !important;
			  inline-size: fit-content !important;
			  max-width: min(32rem, 100%) !important;
			  max-inline-size: min(32rem, 100%) !important;
			  font: 15px/1.55 var(--onhand-font-serif) !important;
			  position: relative !important;
			  z-index: auto !important;
			  scroll-margin-top: 20vh !important;
			  scroll-margin-bottom: 20vh !important;
			  white-space: normal !important;
			  overflow-wrap: anywhere !important;
			  vertical-align: top !important;
			  clear: none !important;
			}

			@media (prefers-color-scheme: dark) {
			  [data-onhand-note-kind="card"] {
			    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3) !important;
			  }
			}

			[data-onhand-note-kind="card"][data-onhand-theme="light"] {
			  box-shadow: 0 1px 2px rgba(87, 82, 121, 0.06) !important;
			}

			[data-onhand-note-kind="card"][data-onhand-theme="dark"] {
			  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3) !important;
			}

			/* Eyebrow label — mono, pine-toned, with a pine dot */
			[data-onhand-note-part="label"] {
			  font-family: var(--onhand-font-mono) !important;
			  color: var(--onhand-pine) !important;
			  font-size: 11px !important;
			  font-weight: 700 !important;
			  letter-spacing: 0.08em !important;
			  margin-bottom: 6px !important;
			  text-transform: uppercase !important;
			  display: flex !important;
			  align-items: center !important;
			  gap: 6px !important;
			}

			/* A note's own title keeps its casing (pH, mRNA, x) */
			[data-onhand-note-part="label"][data-onhand-note-titled="true"] {
			  text-transform: none !important;
			  letter-spacing: normal !important;
			}

			[data-onhand-note-part="label"]::before {
			  content: "" !important;
			  display: inline-block !important;
			  width: 5px !important;
			  height: 5px !important;
			  border-radius: 50% !important;
			  background: var(--onhand-pine) !important;
			}

			[data-onhand-note-part="header"] {
			  display: flex !important;
			  align-items: center !important;
			  justify-content: space-between !important;
			  gap: 10px !important;
			  margin-bottom: 6px !important;
			}

			[data-onhand-note-part="header"] [data-onhand-note-part="label"] {
			  margin-bottom: 0 !important;
			}

			[data-onhand-note-toggle] {
			  width: 22px !important;
			  height: 22px !important;
			  border: 1px solid var(--onhand-surface-2) !important;
			  border-radius: 3px !important;
			  background: color-mix(in srgb, var(--onhand-mantle) 70%, white) !important;
			  color: var(--onhand-pine) !important;
			  cursor: pointer !important;
			  font: 700 12px/1 var(--onhand-font-mono) !important;
			  padding: 0 !important;
			}

			[data-onhand-note-kind="card"][data-onhand-note-collapsed="true"] [data-onhand-note-part="label"],
			[data-onhand-note-kind="card"][data-onhand-note-collapsed="true"] [data-onhand-note-part="body"] {
			  display: none !important;
			}

			[data-onhand-note-kind="card"][data-onhand-note-collapsed="true"] [data-onhand-note-part="header"] {
			  margin: 0 !important;
			  width: 100% !important;
			  height: 100% !important;
			  display: flex !important;
			  align-items: center !important;
			  justify-content: center !important;
			}

			[data-onhand-note-kind="card"][data-onhand-note-collapsed="true"] {
			  opacity: 0.48 !important;
			}

			[data-onhand-note-kind="card"][data-onhand-note-collapsed="true"] [data-onhand-note-toggle] {
			  width: 100% !important;
			  height: 100% !important;
			  border: 0 !important;
			  background: transparent !important;
			}

			/* Body prose — New York-backed editorial serif */
			[data-onhand-note-part="body"] {
			  white-space: pre-wrap !important;
			  color: var(--onhand-text) !important;
			}

			[data-onhand-note-part="body"] strong {
			  font-weight: 700 !important;
			  color: var(--onhand-text) !important;
			}

			[data-onhand-note-part="body"] em {
			  font-style: italic !important;
			  color: var(--onhand-text) !important;
			}

			/* A framed note: Onhand's own frame draws the title and text, so the
			   page's scripts cannot read them. The card around it stays here. */
			iframe[data-onhand-note-part="body"] {
			  display: block !important;
			  border: 0 !important;
			  margin: 0 !important;
			  padding: 0 !important;
			  min-width: 0 !important;
			  max-width: 100% !important;
			  overflow: hidden !important;
			  background: transparent !important;
			}

			[data-onhand-note-kind="card"][data-onhand-pdf-note] iframe[data-onhand-note-part="body"] {
			  width: 100% !important;
			}

			/* The collapse button sits over the frame's title line. */
			[data-onhand-note-kind="card"][data-onhand-note-framed="true"]:not([data-onhand-note-collapsed="true"]) [data-onhand-note-part="header"] {
			  position: absolute !important;
			  top: 12px !important;
			  right: 14px !important;
			  margin: 0 !important;
			  z-index: 1 !important;
			}

			[data-onhand-note-part="code"] {
			  font-family: var(--onhand-font-mono) !important;
			  font-size: 0.9em !important;
			  background: color-mix(in srgb, var(--onhand-surface-2) 42%, transparent) !important;
			  border: 1px solid color-mix(in srgb, var(--onhand-surface-2) 72%, transparent) !important;
			  border-radius: 5px !important;
			  padding: 0.08em 0.32em !important;
			}

			.onhand-note-math-inline,
			.onhand-note-math-block {
			  color: var(--onhand-text) !important;
			  max-width: 100% !important;
			}

			.onhand-note-math-inline {
			  display: inline !important;
			}

			.onhand-note-math-block {
			  display: block !important;
			  margin: 8px 0 !important;
			  overflow-x: auto !important;
			  overflow-y: hidden !important;
			}

			.onhand-note-math-inline math,
			.onhand-note-math-block math {
			  color: var(--onhand-text) !important;
			  max-width: 100% !important;
			}

			.onhand-note-math-fallback {
			  font-style: italic !important;
			}
		`;
		// Each write makes the browser lay out the whole page again. A sheet that
		// the page's security policy refused, or that a script emptied or switched
		// off, still has its text.
		if (style.textContent !== css || !style.sheet?.cssRules.length || style.sheet.disabled) style.textContent = css;
		syncAnnotationThemeAttributes();
	};

	const nextAnnotationId = () => `onhand-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

	const ANNOTATION_CONTAINER_SELECTOR = [
		"p",
		"li",
		"blockquote",
		"pre",
		"code",
		"td",
		"th",
		"figcaption",
		"caption",
		"h1",
		"h2",
		"h3",
		"h4",
		"h5",
		"h6",
		"summary",
		'[data-testid="tweetText"]',
		// GitHub's file view draws each code line as a div (inside an
		// aria-hidden layer; a transparent textarea is the accessible copy),
		// so code lines matched no container and could never be marked.
		// Read-only view only: live editors (CodeMirror, Monaco) own their DOM.
		".react-code-line-contents",
	].join(", ");

		const MATH_CONTAINER_SELECTOR = [
			"mjx-container",
			".MathJax",
			".katex",
			".math",
			"math",
			'[role="math"]',
		].join(", ");

		const DISPLAY_MATH_HIGHLIGHT_TARGET_SELECTOR = [
			".MathJax_Display",
			"mjx-container",
			".katex-display",
			".katex",
			".math",
			"math",
			'[role="math"]',
		].join(", ");

	const EXCLUDED_ANNOTATION_ANCESTOR_SELECTOR = [
		"nav",
		"header",
		"footer",
		"aside",
		'[role="navigation"]',
		"#toc",
		".toc",
		".vector-toc",
		".navbox",
		".mw-portlet",
		".mw-jump-link",
	].join(", ");

	// A document masthead carries real prose (a dashboard's thesis, an
	// article's standfirst); a site-chrome header is mostly links and short
	// labels. Only the former may hold annotations.
	const isContentfulDocumentHeader = (headerElement) => {
		const text = (headerElement.innerText || "").trim();
		if (text.length < 160) return false;
		let linkTextLength = 0;
		for (const link of headerElement.querySelectorAll("a")) linkTextLength += (link.innerText || "").trim().length;
		return linkTextLength <= text.length * 0.3;
	};

	// Nearest-ancestor walk with the masthead exception: an allowed header may
	// itself sit inside a nav/aside that still excludes it, and a nav inside
	// an allowed header still excludes its own contents.
	const isInsideExcludedAnnotationAncestor = (element) => {
		let current = element instanceof Element ? element : element?.parentElement;
		while (current && current !== document.body) {
			const excludedAncestor = current.closest(EXCLUDED_ANNOTATION_ANCESTOR_SELECTOR);
			if (!excludedAncestor) return false;
			if (excludedAncestor.tagName === "HEADER" && isContentfulDocumentHeader(excludedAncestor)) {
				current = excludedAncestor.parentElement;
				continue;
			}
			return true;
		}
		return false;
	};

	const EXCLUDED_HIGHLIGHT_TEXT_ANCESTOR_SELECTOR = [
		".MathJax_Preview",
		".MJX_Assistive_MathML",
		"mjx-assistive-mml",
		".katex-mathml",
		"annotation",
		"annotation-xml",
		"semantics",
	].join(", ");

	const ONHAND_ANNOTATION_DOM_SELECTOR = [
		"[data-onhand-pdf-overlay-layer]",
		"[data-onhand-pdf-segment-kind]",
		"[data-onhand-highlight-kind]",
		"[data-onhand-note-kind]",
		"[data-onhand-note-part]",
	].join(", ");

	const PDF_VIEWER_UI_TEXT_EXCLUDED_SELECTOR = [
		"button",
		"input",
		"select",
		"textarea",
		'[role="button"]',
		'[role="dialog"]',
		'[role="menu"]',
		'[role="menubar"]',
		'[role="toolbar"]',
		'[aria-modal="true"]',
		'[contenteditable="true"]',
		"[contenteditable=true]",
		'[class*="comment" i]',
		'[class*="popup" i]',
		'[class*="popover" i]',
		'[class*="tooltip" i]',
		'[class*="toolbar" i]',
		'[data-testid*="comment" i]',
		'[data-testid*="popup" i]',
		'[data-testid*="toolbar" i]',
		'[aria-label*="comment" i]',
		'[aria-label*="toolbar" i]',
	].join(", ");

	const rectToObject = (rect) => ({
		top: rect.top,
		left: rect.left,
		width: rect.width,
		height: rect.height,
		bottom: rect.bottom,
		right: rect.right,
	});

	const isPdfLikeUrl = (value = location.href) => {
		try {
			const url = new URL(String(value || ""), location.href);
			if (/\.pdf$/i.test(url.pathname)) return true;
			if (/(?:^|\/)pdfs?(?:\/|$)/i.test(url.pathname)) return true;
			for (const [name, raw] of url.searchParams.entries()) {
				const key = String(name || "").toLowerCase();
				const parameterValue = String(raw || "").toLowerCase();
				if ((key === "format" || key === "type" || key === "output" || key === "view") && parameterValue === "pdf") return true;
				if (/\.pdf(?:[?#]|$)/i.test(parameterValue)) return true;
				if (isDirectPdfDocumentUrl(raw)) return true;
			}
			return false;
		} catch {
			const text = String(value || "");
			return /\.pdf(?:[?#]|$)/i.test(text) || /(?:^|\/)pdfs?(?:\/|$)/i.test(text) || /(?:[?&#](?:format|type|output|view)=pdf)(?:&|$)/i.test(text);
		}
	};

	const isDirectPdfDocumentUrl = (value = location.href) => {
		try {
			const url = new URL(String(value || ""), location.href);
			if (/\.pdf$/i.test(url.pathname)) return true;
			if (/(?:^|\/)pdfs?(?:\/|$)/i.test(url.pathname)) return true;
			for (const [name, raw] of url.searchParams.entries()) {
				const key = String(name || "").toLowerCase();
				const parameterValue = String(raw || "").toLowerCase();
				if ((key === "format" || key === "type" || key === "output" || key === "view") && parameterValue === "pdf") return true;
			}
			return false;
		} catch {
			const text = String(value || "");
			return /\.pdf(?:[?#]|$)/i.test(text) || /(?:^|\/)pdfs?(?:\/|$)/i.test(text) || /(?:[?&#](?:format|type|output|view)=pdf)(?:&|$)/i.test(text);
		}
	};

	const resolvePdfUrl = (value) => {
		if (!value || !isDirectPdfDocumentUrl(value)) return null;
		try {
			return new URL(String(value), location.href).href;
		} catch {
			return String(value);
		}
	};

	const PDF_DOCUMENT_URL_PARAM_NAMES = ["file", "url", "pdf", "pdfUrl", "src", "href"];
	const GOOGLE_SCHOLAR_READER_FRAME_URL_PREFIX = "chrome-extension://dahenjhkoodjbpjheillcadbppiidmhp/reader.html";
	const GOOGLE_SCHOLAR_READER_FRAME_SELECTOR = `iframe[src^="${GOOGLE_SCHOLAR_READER_FRAME_URL_PREFIX}"]`;

	const getSourceTabUrl = () => {
		const raw = typeof options.sourceTabUrl === "string" ? options.sourceTabUrl : "";
		if (!raw) return null;
		try {
			const url = new URL(raw);
			if (!/^https?:$/i.test(url.protocol)) return null;
			return url.href;
		} catch {
			return null;
		}
	};

	const getCurrentHttpUrl = () => {
		try {
			const url = new URL(location.href);
			if (!/^https?:$/i.test(url.protocol)) return null;
			return url.href;
		} catch {
			return null;
		}
	};

	const getSourceTabTitle = () => (typeof options.sourceTabTitle === "string" && options.sourceTabTitle.trim() ? options.sourceTabTitle.trim() : "");

	const getPdfViewerUrl = () => {
		const sourceTabUrl = getSourceTabUrl();
		if (sourceTabUrl && String(location.href || "").startsWith(GOOGLE_SCHOLAR_READER_FRAME_URL_PREFIX)) return sourceTabUrl;
		return location.href;
	};

	const getPdfUrlFromUrlParameters = (value) => {
		if (!value) return null;
		try {
			const url = new URL(String(value), location.href);
			for (const name of PDF_DOCUMENT_URL_PARAM_NAMES) {
				const raw = url.searchParams.get(name);
				const resolved = resolvePdfUrl(raw);
				if (resolved) return resolved;
			}
			for (const raw of url.searchParams.values()) {
				const resolved = resolvePdfUrl(raw);
				if (resolved) return resolved;
			}
		} catch {}
		return null;
	};

	// Only the reader's own markup or name counts. A "Google Scholar" label alone
	// is not a signal: journal article pages (Nature, Springer, ...) put a
	// "Google Scholar" link under every reference, and highlighting on them failed
	// as an unsupported PDF surface.
	const isGoogleScholarPdfReader = () => {
		if (document.querySelector(".gsr-page, .gsr-text-ctn")) return true;
		const text = normalizeText(
			[
				document.title,
				document.querySelector('[aria-label*="Scholar PDF Reader" i]')?.getAttribute?.("aria-label"),
				document.querySelector('[title*="Scholar PDF Reader" i]')?.getAttribute?.("title"),
			]
				.filter(Boolean)
				.join(" "),
		);
		return /\bscholar pdf reader\b/i.test(text);
	};

	const hasGoogleScholarReaderFrameEmbed = () => {
		try {
			return Boolean(document.querySelector(GOOGLE_SCHOLAR_READER_FRAME_SELECTOR));
		} catch {
			return false;
		}
	};

	const PDF_EMBED_SELECTOR = [
		'embed[type="application/pdf"]',
		'object[type="application/pdf"]',
		'iframe[src$=".pdf" i]',
		'iframe[src*=".pdf?" i]',
		'iframe[src*=".pdf#" i]',
		'embed[src$=".pdf" i]',
		'embed[src*=".pdf?" i]',
		'embed[src*=".pdf#" i]',
		'object[data$=".pdf" i]',
		'object[data*=".pdf?" i]',
		'object[data*=".pdf#" i]',
	].join(", ");

	const findPdfEmbedElement = () => document.querySelector(PDF_EMBED_SELECTOR);

	const getPdfDocumentUrl = () => {
		const currentUrl = resolvePdfUrl(location.href);
		if (currentUrl) return currentUrl;
		const parameterUrl = getPdfUrlFromUrlParameters(location.href);
		if (parameterUrl) return parameterUrl;
		const embed = findPdfEmbedElement();
		if (embed instanceof Element) {
			for (const attr of ["src", "data"]) {
				const raw = embed.getAttribute(attr);
				const resolved = resolvePdfUrl(raw) || getPdfUrlFromUrlParameters(raw);
				if (resolved) return resolved;
			}
		}
		if (hasGoogleScholarReaderFrameEmbed()) return getCurrentHttpUrl();
		const sourceTabUrl = getSourceTabUrl();
		if (sourceTabUrl && (isGoogleScholarPdfReader() || hasGoogleScholarReaderFrameEmbed() || isPdfLikeUrl(sourceTabUrl))) return sourceTabUrl;
		return null;
	};

	const buildPdfDocumentInfo = (surface = {}) => {
		const pdfUrl = surface.pdfUrl || getPdfDocumentUrl();
		const viewerUrl = surface.viewerUrl || getPdfViewerUrl();
		return {
			url: pdfUrl || viewerUrl,
			viewerUrl,
			title: getSourceTabTitle() || document.title || undefined,
			...(surface.pageCount ? { pageCount: surface.pageCount } : {}),
			...(pdfUrl ? { pdfUrl } : {}),
		};
	};

	const hasPdfEmbedElement = () => Boolean(findPdfEmbedElement());

	// The address of the PDF a page embeds (not the page's own address, which
	// on a publisher's "PDF" page looks like a PDF too).
	const getEmbeddedPdfUrl = () => {
		const embed = findPdfEmbedElement();
		if (!(embed instanceof Element)) return null;
		for (const attr of ["src", "data"]) {
			const raw = embed.getAttribute(attr);
			if (!raw) continue;
			const resolved = resolvePdfUrl(raw) || getPdfUrlFromUrlParameters(raw);
			if (resolved) return resolved;
			try {
				const url = new URL(raw, location.href);
				if (/^https?:$/i.test(url.protocol)) return url.href;
			} catch {}
		}
		return null;
	};

	const hasOnhandPdfViewerDocumentSignal = () =>
		Boolean(
			document.body?.getAttribute?.("data-onhand-pdf-rendered") === "true" ||
				document.body?.hasAttribute?.("data-onhand-pdf-url") ||
				document.querySelector("[data-onhand-pdf-viewer-root], [data-onhand-pdf-page], [data-onhand-pdf-text-layer]"),
		);

	const hasLikelyPdfDocumentSignal = () =>
		isPdfLikeUrl() || isGoogleScholarPdfReader() || hasGoogleScholarReaderFrameEmbed() || hasPdfEmbedElement() || hasOnhandPdfViewerDocumentSignal();

	const PDF_EXPLICIT_PAGE_SELECTORS = [
		".page[data-page-number]",
		".gsr-page[data-pn]",
		"[data-page-number]",
		"[data-onhand-pdf-page]",
		".page:has(.textLayer)",
		".page:has([data-onhand-pdf-text-layer])",
	];

	const PDF_GENERIC_PAGE_SELECTORS = [
		"[data-page-index]",
		"[data-page]",
		'[role="region"][aria-label*="page" i]',
		'[aria-label^="Page "]',
		'[aria-label^="page "]',
	];

	const PDF_PAGE_CLOSEST_SELECTOR = [
		".page[data-page-number]",
		".gsr-page[data-pn]",
		"[data-page-number]",
		"[data-page-index]",
		"[data-page]",
		"[data-onhand-pdf-page]",
		".page",
		'[role="region"][aria-label*="page" i]',
		'[aria-label^="Page "]',
		'[aria-label^="page "]',
	].join(", ");

	const isPdfPageCandidateElement = (element) => {
		if (!(element instanceof Element)) return false;
		try {
			if (element.matches(".page, .gsr-page[data-pn], [data-page-number], [data-page-index], [data-page], [data-onhand-pdf-page]")) return true;
		} catch {}
		const ariaLabel = element.getAttribute?.("aria-label") || "";
		return /\bpage\s+\d+\b/i.test(ariaLabel);
	};

	const PDF_TEXT_LAYER_SELECTORS = [
		".textLayer",
		".gsr-text-ctn",
		"[data-onhand-pdf-text-layer]",
		'[class*="selectable-text" i]',
		'[class*="selectable_text" i]',
		'[data-testid*="selectable-text" i]',
		'[aria-label*="selectable text" i]',
		'[class*="textlayer" i]',
		'[class*="text-layer" i]',
		'[class*="text_layer" i]',
		'[data-testid*="text-layer" i]',
		'[aria-label*="text layer" i]',
	];

	const collectPdfPageElements = (options = {}) => {
		const pages = [];
		const seen = new Set();
		const includeGeneric = options.includeGeneric === true;
		const selectors = [
			...PDF_EXPLICIT_PAGE_SELECTORS,
			...(includeGeneric ? PDF_GENERIC_PAGE_SELECTORS : []),
		];
		for (const selector of selectors) {
			let matches = [];
			try {
				matches = Array.from(document.querySelectorAll(selector));
			} catch {
				continue;
			}
			for (const match of matches) {
				const page = match.closest?.(PDF_PAGE_CLOSEST_SELECTOR) || match;
				if (!(page instanceof Element) || seen.has(page)) continue;
				if (!isPdfPageCandidateElement(page)) continue;
				seen.add(page);
				pages.push(page);
			}
		}
		return pages;
	};

	const getPdfPageNumber = (page, fallbackIndex = 0) => {
		const rawPageNumber =
			page?.getAttribute?.("data-page-number") ||
			page?.getAttribute?.("data-pn") ||
			page?.getAttribute?.("data-page") ||
			"";
		const parsedPageNumber = Number.parseInt(String(rawPageNumber || "").replace(/[^\d]/g, ""), 10);
		if (Number.isFinite(parsedPageNumber) && parsedPageNumber > 0) return parsedPageNumber;

		const rawPageIndex = page?.getAttribute?.("data-page-index") || "";
		const parsedPageIndex = Number.parseInt(String(rawPageIndex || "").replace(/[^\d]/g, ""), 10);
		if (Number.isFinite(parsedPageIndex) && parsedPageIndex >= 0) return parsedPageIndex + 1;

		const ariaPageNumber = page?.getAttribute?.("aria-label")?.match(/\bpage\s+(\d+)\b/i)?.[1] || "";
		const parsedAriaPageNumber = Number.parseInt(String(ariaPageNumber || "").replace(/[^\d]/g, ""), 10);
		if (Number.isFinite(parsedAriaPageNumber) && parsedAriaPageNumber > 0) return parsedAriaPageNumber;

		return fallbackIndex + 1;
	};

	const getPdfTextLayer = (page, options = {}) => {
		if (!(page instanceof Element)) return null;
		for (const selector of PDF_TEXT_LAYER_SELECTORS) {
			try {
				const layer = page.matches?.(selector) ? page : page.querySelector(selector);
				if (layer instanceof Element) return layer;
			} catch {}
		}
		if (options.allowPageFallback === true && getPdfLayerReadableText(page)) return page;
		return null;
	};

	const getPdfLayerReadableText = (element) => {
		if (!(element instanceof Element)) return "";
		if (element.matches?.(ONHAND_ANNOTATION_DOM_SELECTOR)) return "";
		const clone = element.cloneNode(true);
		if (!(clone instanceof Element)) return normalizeText(element.textContent || "");
		for (const node of Array.from(clone.querySelectorAll(`${READABLE_TEXT_EXCLUDED_SELECTOR}, ${ONHAND_ANNOTATION_DOM_SELECTOR}, ${PDF_VIEWER_UI_TEXT_EXCLUDED_SELECTOR}`))) {
			node.remove();
		}
		return normalizeText(clone.textContent || "");
	};

	// The browser's built-in PDF viewer, Onhand's viewer and the Scholar reader
	// are PDF surfaces through and through. A page with words of its own around
	// an embedded PDF is a web page.
	const isWebPageAroundPdf = () => {
		if (document.contentType === "application/pdf") return false;
		if (hasOnhandPdfViewerDocumentSignal() || isGoogleScholarPdfReader() || hasGoogleScholarReaderFrameEmbed()) return false;
		return getPdfLayerReadableText(document.body).length > 0;
	};

	const getAnnotationSurfaceInfo = () => {
		const hasPdfEmbed = hasPdfEmbedElement();
		const pdfDocumentUrl = getPdfDocumentUrl();
		const likelyPdfDocument = hasLikelyPdfDocumentSignal();
		const pdfPages = collectPdfPageElements({ includeGeneric: likelyPdfDocument });
		const hasPdfTextLayer = pdfPages.some((page) => getPdfTextLayer(page, { allowPageFallback: likelyPdfDocument }));
		if (!hasPdfTextLayer && !hasPdfEmbed && !likelyPdfDocument) {
			return {
				surface: "html",
				viewer: "html",
				url: location.href,
				title: document.title,
			};
		}
		const viewer = isGoogleScholarPdfReader() || hasGoogleScholarReaderFrameEmbed() ? "google-scholar" : hasPdfTextLayer ? "pdfjs" : "unknown-pdf";
		return {
			surface: "pdf",
			viewer,
			url: getPdfViewerUrl(),
				title: getSourceTabTitle() || document.title,
				pageCount: pdfPages.length || undefined,
				pdfUrl: pdfDocumentUrl,
				viewerUrl: getPdfViewerUrl(),
				hasTextLayer: hasPdfTextLayer,
				unsupportedReason: hasPdfTextLayer ? undefined : "PDF surface has no readable text layer",
				likelyPdfDocument,
			};
		};

	const buildUnsupportedPdfSurfaceResult = (surface = getAnnotationSurfaceInfo()) => ({
		surface: "pdf",
		viewer: surface.viewer || "unknown-pdf",
		url: getPdfViewerUrl(),
		title: getSourceTabTitle() || document.title,
		pdfUrl: surface.pdfUrl,
		viewerUrl: surface.viewerUrl || getPdfViewerUrl(),
		scrollX: window.scrollX,
		scrollY: window.scrollY,
		viewport: {
			width: window.innerWidth,
			height: window.innerHeight,
		},
		pageCount: surface.pageCount,
		blockCount: 0,
		blocks: [],
		pages: [],
		unsupported: true,
		reason: surface.unsupportedReason || "PDF surface has no readable text layer",
		text: "This PDF viewer does not expose selectable page text to Onhand yet. Open the PDF in Google Scholar PDF Reader or another text-layer PDF viewer, or select text directly if the viewer supports selection.",
	});

	const collectPdfVisibleText = (options = {}) => {
		const surface = getAnnotationSurfaceInfo();
		if (surface.surface !== "pdf") return null;
		if (!surface.hasTextLayer) return buildUnsupportedPdfSurfaceResult(surface);
		const maxPages = Math.max(1, Math.min(20, Number(options.maxPages || 8) || 8));
		const maxChars = Math.max(200, Math.min(20000, Number(options.maxChars || 6000) || 6000));
		const viewportTop = 0;
		const viewportBottom = window.innerHeight;
		const pages = [];
		let usedChars = 0;
		for (const [index, page] of collectPdfPageElements({ includeGeneric: surface.likelyPdfDocument }).entries()) {
			if (!(page instanceof Element) || !isVisible(page)) continue;
			const rect = page.getBoundingClientRect();
			if (rect.bottom <= viewportTop || rect.top >= viewportBottom) continue;
			const textLayer = getPdfTextLayer(page, { allowPageFallback: surface.likelyPdfDocument });
			const text = getPdfLayerReadableText(textLayer || page);
			if (!text) continue;
			const remaining = maxChars - usedChars;
			if (remaining <= 0 || pages.length >= maxPages) break;
			const pageText = text.length > remaining ? `${text.slice(0, remaining).trimEnd()}...` : text;
			usedChars += pageText.length;
			pages.push({
				tag: "pdf-page",
				pageNumber: getPdfPageNumber(page, index),
				text: pageText,
				top: rect.top,
				bottom: rect.bottom,
				rect: rectToObject(rect),
				selector: buildSelector(page),
			});
		}
		if (!pages.length) return null;
		return {
			surface: surface.surface,
			viewer: surface.viewer,
			url: getPdfViewerUrl(),
			title: getSourceTabTitle() || document.title,
			scrollX: window.scrollX,
			scrollY: window.scrollY,
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			pageCount: surface.pageCount || pages.length,
			pdfUrl: surface.pdfUrl,
			viewerUrl: surface.viewerUrl || getPdfViewerUrl(),
			blockCount: pages.length,
			blocks: pages,
			pages,
			text: pages.map((page) => `[p. ${page.pageNumber}] ${page.text}`).join("\n\n"),
		};
	};

	const clampUnit = (value) => Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));

	const normalizePdfRect = (rect, pageRect, pageNumber) => {
		const pageWidth = Math.max(1, pageRect.width || 1);
		const pageHeight = Math.max(1, pageRect.height || 1);
		const left = clampUnit((rect.left - pageRect.left) / pageWidth);
		const top = clampUnit((rect.top - pageRect.top) / pageHeight);
		const rawRight = Number.isFinite(rect.right)
			? (rect.right - pageRect.left) / pageWidth
			: (rect.left - pageRect.left + rect.width) / pageWidth;
		const rawBottom = Number.isFinite(rect.bottom)
			? (rect.bottom - pageRect.top) / pageHeight
			: (rect.top - pageRect.top + rect.height) / pageHeight;
		const right = clampUnit(rawRight);
		const bottom = clampUnit(rawBottom);
		return {
			pageNumber,
			x: left,
			y: top,
			width: Math.max(0, right - left),
			height: Math.max(0, bottom - top),
			coordinateSpace: "page-normalized",
		};
	};

	const MIN_PDF_HIGHLIGHT_RECT_RATIO = 0.0005;
	const MAX_PDF_HIGHLIGHT_RECT_HEIGHT_RATIO = 0.35;

	const sanitizePdfNormalizedRect = (rect, fallbackPageNumber = null, options = {}) => {
		if (!rect || typeof rect !== "object") return null;
		const pageNumber = Number.parseInt(String(rect.pageNumber || fallbackPageNumber || ""), 10);
		if (!Number.isFinite(pageNumber) || pageNumber <= 0) return null;
		const x = Number(rect.x ?? rect.left);
		const y = Number(rect.y ?? rect.top);
		const width = Number(rect.width);
		const height = Number(rect.height);
		if (![x, y, width, height].every(Number.isFinite)) return null;
		if (width <= 0 || height <= 0) return null;
		const left = Math.max(0, Math.min(1, x));
		const top = Math.max(0, Math.min(1, y));
		const right = Math.max(0, Math.min(1, x + width));
		const bottom = Math.max(0, Math.min(1, y + height));
		const boundedWidth = right - left;
		const boundedHeight = bottom - top;
		if (boundedWidth <= MIN_PDF_HIGHLIGHT_RECT_RATIO || boundedHeight <= MIN_PDF_HIGHLIGHT_RECT_RATIO) return null;
		const looksLikeSingleLineRect = boundedHeight >= 0.98 && boundedWidth < 0.95;
		if (options.rejectTall !== false && boundedHeight > MAX_PDF_HIGHLIGHT_RECT_HEIGHT_RATIO && !looksLikeSingleLineRect) return null;
		return {
			pageNumber,
			x: left,
			y: top,
			width: boundedWidth,
			height: boundedHeight,
			coordinateSpace: "page-normalized",
		};
	};

	const getSanitizedPdfAnchorRectEntries = (pdfAnchor, fallbackPageNumber = null, options = {}) => {
		const rects = Array.isArray(pdfAnchor?.rects) ? pdfAnchor.rects : [];
		return rects
			.map((rect, index) => {
				const sanitized = sanitizePdfNormalizedRect(rect, fallbackPageNumber, options);
				return sanitized ? { index, rect: sanitized } : null;
			})
			.filter(Boolean);
	};

	const getPdfPageLayoutSize = (page, pageRect = null) => {
		const rect = pageRect || page?.getBoundingClientRect?.() || {};
		const width = Number(page?.clientWidth || page?.offsetWidth || rect.width || 1) || 1;
		const height = Number(page?.clientHeight || page?.offsetHeight || rect.height || 1) || 1;
		return {
			width: Math.max(1, width),
			height: Math.max(1, height),
		};
	};

	const denormalizePdfRect = (rect, page, pageRect = null) => {
		const size = getPdfPageLayoutSize(page, pageRect);
		return {
			left: rect.x * size.width,
			top: rect.y * size.height,
			width: rect.width * size.width,
			height: rect.height * size.height,
		};
	};

	const parsePdfAnchorFromElement = (annotationElement) => {
		try {
			const parsed = JSON.parse(annotationElement?.getAttribute?.("data-onhand-pdf-anchor") || "null");
			return parsed && typeof parsed === "object" ? parsed : null;
		} catch {
			return null;
		}
	};

	const getPdfAnnotationRegistry = () => {
		if (!window.__onhandPdfAnnotationRegistry) {
			window.__onhandPdfAnnotationRegistry = new Map();
		}
		return window.__onhandPdfAnnotationRegistry;
	};

	const registerPdfAnnotationRecord = (annotationId, record = {}) => {
		const rawAnnotationId = String(annotationId || "").trim();
		if (!rawAnnotationId) return null;
		const registry = getPdfAnnotationRegistry();
		const existing = registry.get(rawAnnotationId) || {};
		const nextRecord = {
			...existing,
			...record,
			annotationId: rawAnnotationId,
			kind: "pdf",
			updatedAt: Date.now(),
		};
		registry.set(rawAnnotationId, nextRecord);
		ensurePdfOverlayMutationObserver();
		return nextRecord;
	};

		const getPdfAnnotationRecord = (annotationId) => {
			const rawAnnotationId = String(annotationId || "").trim();
			if (!rawAnnotationId) return null;
			return getPdfAnnotationRegistry().get(rawAnnotationId) || null;
		};

	const findRenderedPdfPageForAnchor = (pdfAnchor) => {
		if (!pdfAnchor || typeof pdfAnchor !== "object") return null;
		const anchorPage = findPdfPageByNumber(pdfAnchor.pageNumber);
		if (anchorPage instanceof HTMLElement) return anchorPage;
		for (const { rect } of getSanitizedPdfAnchorRectEntries(pdfAnchor)) {
			const page = findPdfPageByNumber(rect?.pageNumber);
			if (page instanceof HTMLElement) return page;
		}
		const pages = collectPdfPageElements({ includeGeneric: true });
		const pageNumber = Number.parseInt(String(pdfAnchor.pageNumber || ""), 10);
		const indexedPage = Number.isFinite(pageNumber) && pageNumber > 0 ? pages[pageNumber - 1] : null;
		if (indexedPage instanceof HTMLElement) return indexedPage;
		if ((pageNumber === 1 || !Number.isFinite(pageNumber)) && pages[0] instanceof HTMLElement) return pages[0];
		return null;
	};

	const setPdfOverlayStyle = (element, property, value) => {
		element.style.setProperty(property, value, "important");
	};

	const getPdfNoteForAnnotation = (annotationId) => {
		const rawAnnotationId = String(annotationId || "").trim();
		if (!rawAnnotationId) return null;
		const note = document.querySelector(`[data-onhand-note-for="${attrEscape(rawAnnotationId)}"]`);
		return note instanceof HTMLElement ? note : null;
	};

	const setPdfNoteCollapsed = (note, collapsed) => {
		if (!(note instanceof HTMLElement)) return null;
		const isCollapsed = Boolean(collapsed);
		const body = note.querySelector('[data-onhand-note-part="body"]');
		const label = note.querySelector('[data-onhand-note-part="label"]');
		const toggle = note.querySelector("[data-onhand-note-toggle]");
		note.setAttribute("data-onhand-note-collapsed", isCollapsed ? "true" : "false");
		if (body instanceof HTMLElement) body.hidden = isCollapsed;
		if (label instanceof HTMLElement) label.hidden = isCollapsed;
		if (toggle instanceof HTMLButtonElement) {
			const toggleText = isCollapsed ? "+" : "x";
			if (toggle.textContent !== toggleText) toggle.textContent = toggleText;
			toggle.setAttribute("aria-label", isCollapsed ? "Expand note" : "Collapse note");
			toggle.setAttribute("title", isCollapsed ? "Expand note" : "Collapse note");
			toggle.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
		}
		if (isCollapsed) {
			for (const [property, value] of [
				["width", "30px"],
				["inline-size", "30px"],
				["min-width", "0"],
				["max-width", "30px"],
				["height", "30px"],
				["min-height", "30px"],
				["padding", "0"],
				["overflow", "hidden"],
				["display", "flex"],
				["align-items", "center"],
				["justify-content", "center"],
				["cursor", "pointer"],
				["border-radius", "4px"],
				["opacity", "0.48"],
			]) {
				setPdfOverlayStyle(note, property, value);
			}
			return note;
		}
		for (const property of [
			"width",
			"inline-size",
			"min-width",
			"max-width",
			"height",
			"min-height",
			"padding",
			"padding-top",
			"padding-right",
			"padding-bottom",
			"padding-left",
			"overflow",
			"display",
			"align-items",
			"justify-content",
			"cursor",
			"border-radius",
			"opacity",
		]) {
			note.style.removeProperty(property);
		}
		return note;
	};

	const expandPdfNoteForAnnotation = (annotationId) => {
		const rawAnnotationId = String(annotationId || "").trim();
		if (!rawAnnotationId) return null;
		const note = getPdfNoteForAnnotation(rawAnnotationId);
		if (!(note instanceof HTMLElement)) return null;
		setPdfNoteCollapsed(note, false);
		const annotationElement = document.querySelector(annotationSelector(rawAnnotationId));
		const page = annotationElement?.closest?.(PDF_PAGE_CLOSEST_SELECTOR);
		if (annotationElement instanceof HTMLElement && page instanceof HTMLElement) {
			positionPdfNoteElement(note, annotationElement, page);
		}
		return note;
	};

	const makePdfHighlightOverlayPassive = (element) => {
		if (!(element instanceof HTMLElement)) return;
		if (element.getAttribute("aria-hidden") !== "true") element.setAttribute("aria-hidden", "true");
		setPdfOverlayStyle(element, "pointer-events", "none");
		setPdfOverlayStyle(element, "cursor", "default");
		setPdfOverlayStyle(element, "user-select", "none");
		setPdfOverlayStyle(element, "-webkit-user-select", "none");
	};

	const attachPdfNoteInteractions = (note, annotationElement) => {
		if (!(note instanceof HTMLElement)) return;
		const annotationId = String(note.getAttribute("data-onhand-note-for") || annotationElement?.getAttribute?.("data-onhand-annotation-id") || "");
		if (!annotationId) return;
		if (annotationElement instanceof HTMLElement) makePdfHighlightOverlayPassive(annotationElement);
		for (const segment of Array.from(document.querySelectorAll(`[data-onhand-pdf-segment-for="${attrEscape(annotationId)}"]`))) {
			makePdfHighlightOverlayPassive(segment);
		}
		if (note.hasAttribute("data-onhand-note-toggle-bound")) return;
		note.setAttribute("data-onhand-note-toggle-bound", "true");
		const toggle = note.querySelector("[data-onhand-note-toggle]");
		if (toggle instanceof HTMLButtonElement) {
			toggle.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				const nextCollapsed = note.getAttribute("data-onhand-note-collapsed") !== "true";
				setPdfNoteCollapsed(note, nextCollapsed);
				if (!nextCollapsed) expandPdfNoteForAnnotation(annotationId);
			});
		}
		note.addEventListener("click", (event) => {
			if (note.getAttribute("data-onhand-note-collapsed") !== "true") return;
			event.preventDefault();
			expandPdfNoteForAnnotation(annotationId);
		});
	};

	// The line above a note: its own title when it has one, else "Onhand".
	// A title keeps its casing (pH, mRNA, x); only the plain header is set in
	// capitals.
	const NOTE_DEFAULT_LABEL = "Onhand";
	const applyNoteLabel = (labelElement, value) => {
		const text = String(value || "").replace(/\s+/g, " ").trim() || NOTE_DEFAULT_LABEL;
		labelElement.textContent = text;
		if (text === NOTE_DEFAULT_LABEL) labelElement.removeAttribute("data-onhand-note-titled");
		else labelElement.setAttribute("data-onhand-note-titled", "true");
		return text;
	};

	// A note's title line and its text, as elements. Shared by a note drawn in
	// the page and one drawn inside Onhand's own note frame.
	const buildNoteParts = async (rawNoteText, labelValue) => {
		const label = document.createElement("div");
		label.setAttribute("data-onhand-note-part", "label");
		const labelText = applyNoteLabel(label, labelValue);
		const body = document.createElement("div");
		body.setAttribute("data-onhand-note-part", "body");
		body.setAttribute("data-onhand-note-source", rawNoteText);
		if (noteMayContainMath(rawNoteText)) {
			await ensureNoteKatexLoaded();
		}
		body.innerHTML = renderNoteRichText(rawNoteText);
		body.setAttribute("data-onhand-note-renderer", noteKatexModule ? "katex" : "plain");
		return { label, body, labelText };
	};

	// A framed note keeps its title and text out of the page. The page gets an
	// empty card holding a frame from Onhand's own origin; the frame collects
	// the note from the extension under a random name and draws it, and a
	// page's scripts cannot read into a frame from another origin. A note in
	// the page's own DOM (or in a shadow root, which window.find still
	// searches) can be read by that page. Framing is for notes that may quote
	// another tab, such as ones an outside app writes through the connector.
	const NOTE_FRAME_NAME_PATTERN = /^[0-9a-f]{64}$/;
	const NOTE_FRAME_URL_PATTERN = /^((?:chrome|moz)-extension:\/\/[^/?#]+)\/note-frame\.html$/;
	const normalizeNoteFrame = (frame) => {
		if (frame == null) return null;
		const url = String(frame.url || "");
		const name = String(frame.token || "");
		if (!NOTE_FRAME_NAME_PATTERN.test(name) || !NOTE_FRAME_URL_PATTERN.test(url)) {
			throw new Error("showNote was given a note frame it cannot use");
		}
		const waitMs = Number(frame.waitMs);
		return { url, token: name, waitMs: Number.isFinite(waitMs) && waitMs >= 0 ? Math.min(waitMs, 3000) : 1200 };
	};

	const createNoteFrameElement = (frame, layout = "fit") => {
		const element = document.createElement("iframe");
		element.setAttribute("data-onhand-note-part", "body");
		element.setAttribute("data-onhand-note-frame", frame.token);
		element.setAttribute("title", "Onhand note");
		element.setAttribute("scrolling", "no");
		// Laid out at the card's full width first, so the first height the frame
		// reports is already the final one: a hidden tab sends no resize events
		// to correct it later.
		if (layout === "fit") element.style.setProperty("width", "32rem");
		element.style.setProperty("height", "0");
		const theme = annotationTheme === "system" ? (window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light") : annotationTheme;
		element.src = `${frame.url}?theme=${theme}&layout=${layout === "fill" ? "fill" : "fit"}#${frame.token}`;
		return element;
	};

	// The one thing a note frame tells the page is how big its note is.
	const applyNoteFrameSize = (frameElement, size) => {
		const width = Math.ceil(Number(size?.width));
		const height = Math.ceil(Number(size?.height));
		if (!(width > 0 && width <= 4000 && height > 0 && height <= 20000)) return false;
		const note = frameElement.closest('[data-onhand-note-kind="card"]');
		const isPdfNote = Boolean(note?.hasAttribute("data-onhand-pdf-note"));
		if (!isPdfNote) frameElement.style.setProperty("width", `${width}px`, "important");
		frameElement.style.setProperty("height", `${height}px`, "important");
		if (isPdfNote) schedulePdfOverlayPositionSync();
		return true;
	};

	const noteFrameWaiters = () => {
		if (!window.__onhandNoteFrameWaiters) window.__onhandNoteFrameWaiters = new Map();
		return window.__onhandNoteFrameWaiters;
	};

	const ensureNoteFrameSizer = (frame) => {
		if (window.__onhandNoteFrameSizerInstalled) return;
		window.__onhandNoteFrameSizerInstalled = true;
		const frameOrigin = frame.url.match(NOTE_FRAME_URL_PATTERN)[1];
		// When the column a note sits in changes width (the side panel opens),
		// ask its frame to measure again. A frame that is off screen gets no
		// resize callbacks of its own, and would keep a stale height until it
		// is scrolled into view.
		if (typeof ResizeObserver === "function") {
			window.__onhandNoteFrameWidthObserver = new ResizeObserver((entries) => {
				for (const entry of entries) {
					try {
						entry.target.contentWindow?.postMessage({ type: "onhand-note-frame-measure" }, frameOrigin);
					} catch {}
				}
			});
		}
		window.addEventListener("message", (event) => {
			const data = event.data;
			// Only Onhand's own frame is believed; the page's scripts post from
			// the page's origin.
			if (event.origin !== frameOrigin || !data || data.type !== "onhand-note-frame-size") return;
			const name = String(data.token || "");
			if (!NOTE_FRAME_NAME_PATTERN.test(name)) return;
			const frameElement = document.querySelector(`iframe[data-onhand-note-frame="${name}"]`);
			if (!(frameElement instanceof HTMLIFrameElement) || !applyNoteFrameSize(frameElement, data)) return;
			const waiter = noteFrameWaiters().get(name);
			if (waiter) waiter(true);
		});
	};

	// Resolves true once the frame has drawn its note and reported a size, or
	// false if it has not within the wait (the card then stays empty; the text
	// is never drawn in the page instead).
	const waitForNoteFrame = (frame) =>
		new Promise((resolve) => {
			const waiters = noteFrameWaiters();
			const finish = (ready) => {
				window.clearTimeout(timeoutId);
				waiters.delete(frame.token);
				resolve(ready);
			};
			const timeoutId = window.setTimeout(() => finish(false), frame.waitMs);
			waiters.set(frame.token, finish);
		});

	const watchNoteFrameWidth = (note) => {
		const frameElement = note.querySelector("iframe[data-onhand-note-frame]");
		if (frameElement) window.__onhandNoteFrameWidthObserver?.observe(frameElement);
	};

	const createPdfNoteElement = (annotationId, noteText, options = {}) => {
		const noteId = String(options.noteId || nextAnnotationId());
		const frame = options.frame || null;
		const note = document.createElement("div");
		note.setAttribute("data-onhand-note-kind", "card");
		note.setAttribute("data-onhand-pdf-note", "true");
		note.setAttribute("data-onhand-note-id", noteId);
		note.setAttribute("data-onhand-note-for", annotationId);
		applyAnnotationThemeToElement(note);

		const header = document.createElement("div");
		header.setAttribute("data-onhand-note-part", "header");

		const toggle = document.createElement("button");
		toggle.type = "button";
		toggle.setAttribute("data-onhand-note-toggle", "true");
		toggle.textContent = "x";

		if (frame) {
			// The frame draws the title and the text; the page keeps the button.
			note.setAttribute("data-onhand-note-framed", "true");
			header.append(toggle);
			note.append(header, createNoteFrameElement(frame, "fill"));
			setPdfNoteCollapsed(note, false);
			return note;
		}

		const label = document.createElement("span");
		label.setAttribute("data-onhand-note-part", "label");
		applyNoteLabel(label, options.label);

		const body = document.createElement("div");
		body.setAttribute("data-onhand-note-part", "body");
		body.setAttribute("data-onhand-note-source", noteText);
		body.innerHTML = renderNoteRichText(noteText);
		body.setAttribute("data-onhand-note-renderer", noteKatexModule ? "katex" : "plain");
		header.append(label, toggle);
		note.append(header, body);
		setPdfNoteCollapsed(note, false);
		return note;
	};

	const positionPdfHighlightElement = (annotationElement, page, pdfAnchor, options = {}) => {
		if (!(annotationElement instanceof HTMLElement) || !(page instanceof HTMLElement)) return false;
		makePdfHighlightOverlayPassive(annotationElement);
		const rectEntries = getSanitizedPdfAnchorRectEntries(pdfAnchor, getPdfPageNumber(page), options);
		const annotationId = String(annotationElement.getAttribute("data-onhand-annotation-id") || "");
		const pageNumber = getPdfPageNumber(page);
		const primaryEntry = rectEntries.find((entry) => Number(entry.rect.pageNumber) === pageNumber) || null;
		if (!primaryEntry) return false;
		positionPdfVisualRect(annotationElement, page, primaryEntry.rect);
		syncPdfHighlightSegments(annotationId, pdfAnchor, primaryEntry.index, options);
		return true;
	};

	const positionPdfVisualRect = (element, page, rect) => {
		if (!(element instanceof HTMLElement) || !(page instanceof HTMLElement) || !rect) return false;
		makePdfHighlightOverlayPassive(element);
		const positioned = denormalizePdfRect(rect, page, page.getBoundingClientRect());
		setPdfOverlayStyle(element, "left", `${positioned.left}px`);
		setPdfOverlayStyle(element, "top", `${positioned.top}px`);
		setPdfOverlayStyle(element, "width", `${Math.max(1, positioned.width)}px`);
		setPdfOverlayStyle(element, "height", `${Math.max(1, positioned.height)}px`);
		return true;
	};

	// Moves the boxes a mark already has and adds or removes only the ones that
	// differ: the page is watched for added and removed elements, so making the
	// boxes again on every sync called for the next sync, without end.
	const syncPdfHighlightSegments = (annotationId, pdfAnchor, primaryRectIndex = 0, options = {}) => {
		const rawAnnotationId = String(annotationId || "").trim();
		if (!rawAnnotationId || !pdfAnchor) return 0;
		const unused = Array.from(document.querySelectorAll(`[data-onhand-pdf-segment-for="${attrEscape(rawAnnotationId)}"]`));
		const rectEntries = getSanitizedPdfAnchorRectEntries(pdfAnchor, null, options);
		let placed = 0;
		for (const { index, rect } of rectEntries) {
			if (index === primaryRectIndex) continue;
			const page = findPdfPageByNumber(rect.pageNumber);
			if (!(page instanceof HTMLElement)) continue;
			const overlayLayer = ensurePdfOverlayLayer(page);
			if (!overlayLayer) continue;
			const existingAt = unused.findIndex((candidate) => candidate.getAttribute("data-onhand-pdf-segment-index") === String(index));
			const segment = existingAt >= 0 ? unused.splice(existingAt, 1)[0] : document.createElement("div");
			if (existingAt < 0) {
				segment.setAttribute("data-onhand-pdf-segment-kind", "highlight");
				segment.setAttribute("data-onhand-pdf-segment-for", rawAnnotationId);
				segment.setAttribute("data-onhand-pdf-segment-index", String(index));
				segment.setAttribute("data-onhand-matched-text", normalizeText(pdfAnchor.matchedText || pdfAnchor.textQuote?.exact || ""));
				applyAnnotationThemeToElement(segment);
			}
			positionPdfVisualRect(segment, page, rect);
			if (segment.parentElement !== overlayLayer) overlayLayer.appendChild(segment);
			placed += 1;
		}
		for (const segment of unused) segment.remove();
		return placed;
	};

	const toPdfPageRect = (rect, page, pageRect) => {
		const size = getPdfPageLayoutSize(page, pageRect);
		const scaleX = pageRect.width ? size.width / pageRect.width : 1;
		const scaleY = pageRect.height ? size.height / pageRect.height : 1;
		const left = (rect.left - pageRect.left) * scaleX;
		const top = (rect.top - pageRect.top) * scaleY;
		const width = rect.width * scaleX;
		const height = rect.height * scaleY;
		return {
			left,
			top,
			right: left + width,
			bottom: top + height,
			width,
			height,
		};
	};

	const pdfRectOverlapArea = (a, b) => {
		const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
		const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
		return width * height;
	};

	const getPdfTextRectsForPage = (page, pageRect) =>
		Array.from(page.querySelectorAll(".textLayer span, [data-onhand-pdf-text-layer] span"))
			.map((element) => {
				const rect = element.getBoundingClientRect();
				if (!rect || rect.width <= 0 || rect.height <= 0) return null;
				return toPdfPageRect(rect, page, pageRect);
			})
			.filter(Boolean);

	const scorePdfNoteCandidate = (candidate, textRects, anchorRect) => {
		const candidateRect = {
			left: candidate.left,
			top: candidate.top,
			right: candidate.left + candidate.width,
			bottom: candidate.top + candidate.height,
			width: candidate.width,
			height: candidate.height,
		};
		const textOverlap = textRects.reduce((sum, rect) => sum + pdfRectOverlapArea(candidateRect, rect), 0);
		const anchorOverlap = pdfRectOverlapArea(candidateRect, anchorRect);
		const anchorDistance = Math.abs(candidate.left - anchorRect.left) + Math.abs(candidate.top - anchorRect.top);
		return textOverlap * 1000 + anchorOverlap * 1200 + anchorDistance * 0.01 + candidate.order;
	};

	const choosePdfNotePosition = (page, pageRect, anchorRect, noteWidth, noteHeight) => {
		const { width: pageWidth, height: pageHeight } = getPdfPageLayoutSize(page, pageRect);
		const margin = Math.max(12, Math.min(20, pageWidth * 0.025));
		const gap = Math.max(10, Math.min(18, pageHeight * 0.018));
		const clamp = (value, min, max) => {
			if (max < min) return min;
			return Math.max(min, Math.min(max, value));
		};
		const maxLeft = Math.max(margin, pageWidth - noteWidth - margin);
		const maxTop = Math.max(margin, pageHeight - noteHeight - margin);
		const rightOfAnchor = clamp(anchorRect.right + gap, margin, maxLeft);
		const leftOfAnchor = clamp(anchorRect.left - noteWidth - gap, margin, maxLeft);
		const alignedWithAnchor = clamp(anchorRect.left, margin, maxLeft);
		const rightEdge = maxLeft;
		const leftEdge = margin;
		const aboveAnchor = anchorRect.top - noteHeight - gap;
		const belowAnchor = anchorRect.bottom + gap;
		const alignedTop = anchorRect.top;
		const candidates = [
			[rightOfAnchor, aboveAnchor],
			[rightEdge, aboveAnchor],
			[alignedWithAnchor, aboveAnchor],
			[leftOfAnchor, aboveAnchor],
			[rightOfAnchor, belowAnchor],
			[rightEdge, belowAnchor],
			[alignedWithAnchor, belowAnchor],
			[leftOfAnchor, belowAnchor],
			[rightEdge, alignedTop],
			[leftEdge, alignedTop],
			[rightEdge, margin],
			[rightEdge, maxTop],
			[leftEdge, maxTop],
		].map(([left, top], order) => ({
			left: clamp(left, margin, maxLeft),
			top: clamp(top, margin, maxTop),
			width: noteWidth,
			height: noteHeight,
			order,
		}));
		const textRects = getPdfTextRectsForPage(page, pageRect);
		return candidates.reduce((best, candidate) => {
			const score = scorePdfNoteCandidate(candidate, textRects, anchorRect);
			return !best || score < best.score ? { ...candidate, score } : best;
		}, null);
	};

	const positionPdfNoteElement = (note, annotationElement, page) => {
		if (!(note instanceof HTMLElement) || !(annotationElement instanceof HTMLElement) || !(page instanceof HTMLElement)) return false;
		const wasCollapsed = note.getAttribute("data-onhand-note-collapsed") === "true";
		const pageRect = page.getBoundingClientRect();
		const anchorRect = annotationElement.getBoundingClientRect();
		const pageSize = getPdfPageLayoutSize(page, pageRect);
		const noteWidthPx = Math.max(220, Math.min(360, pageSize.width * 0.3));
		setPdfOverlayStyle(note, "position", "absolute");
		setPdfOverlayStyle(note, "width", `${noteWidthPx}px`);
		setPdfOverlayStyle(note, "inline-size", `${noteWidthPx}px`);
		if (!wasCollapsed) {
			setPdfOverlayStyle(note, "display", "block");
			setPdfOverlayStyle(note, "height", "auto");
			setPdfOverlayStyle(note, "min-height", "76px");
			setPdfOverlayStyle(note, "padding", "12px 14px");
			setPdfOverlayStyle(note, "box-sizing", "border-box");
			setPdfOverlayStyle(note, "font", '15px/1.55 var(--onhand-font-serif, "New York", "Iowan Old Style", Charter, Georgia, serif)');
			setPdfOverlayStyle(note, "overflow", "visible");
			setPdfOverlayStyle(note, "align-items", "normal");
			setPdfOverlayStyle(note, "justify-content", "normal");
			setPdfOverlayStyle(note, "cursor", "auto");
			setPdfOverlayStyle(note, "border-radius", "0 4px 4px 0");
		}
		const measuredHeight = note.getBoundingClientRect().height || note.offsetHeight || 0;
		const noteHeightPx = wasCollapsed ? 30 : Math.max(76, Math.min(240, measuredHeight || 96));
		const positioned = choosePdfNotePosition(page, pageRect, toPdfPageRect(anchorRect, page, pageRect), noteWidthPx, noteHeightPx);
		if (positioned) {
			setPdfOverlayStyle(note, "left", `${positioned.left}px`);
			setPdfOverlayStyle(note, "top", `${positioned.top}px`);
		}
		setPdfOverlayStyle(note, "margin", "0");
		setPdfOverlayStyle(note, "pointer-events", "auto");
		setPdfOverlayStyle(note, "z-index", "21");
		if (wasCollapsed) setPdfNoteCollapsed(note, true);
		else attachPdfNoteInteractions(note, annotationElement);
		observePdfOverlaySize(note);
		return true;
	};

	const rehydratePdfAnnotationRegistry = () => {
		const registry = getPdfAnnotationRegistry();
		let highlights = 0;
		let notes = 0;
		for (const record of registry.values()) {
			const annotationId = String(record?.annotationId || "");
			const pdfAnchor = record?.pdfAnchor;
			if (!annotationId || !pdfAnchor) continue;
				const page = findRenderedPdfPageForAnchor(pdfAnchor);
				if (!(page instanceof HTMLElement)) continue;
			let annotationElement = document.querySelector(annotationSelector(annotationId));
			if (!(annotationElement instanceof HTMLElement)) {
				const restored = createPdfOverlayHighlight(page, pdfAnchor, record.matchedText || pdfAnchor.matchedText || pdfAnchor.textQuote?.exact || "", {
					annotationId,
					register: false,
					scrollIntoView: false,
				});
				annotationElement = restored?.highlight || null;
				if (annotationElement) highlights += 1;
			}
			if (!(annotationElement instanceof HTMLElement) || !(record.note?.text || record.note?.frame)) continue;
			if (findNoteForAnnotation(annotationId)) continue;
			const overlayLayer = ensurePdfOverlayLayer(page);
			if (!overlayLayer) continue;
			const note = createPdfNoteElement(annotationId, record.note.text, {
				noteId: record.note.noteId,
				label: record.note.label || "Onhand",
				frame: record.note.frame,
			});
			overlayLayer.appendChild(note);
			positionPdfNoteElement(note, annotationElement, page);
			if (record.note.frame) watchNoteFrameWidth(note);
			notes += 1;
		}
		if (notes > 0) schedulePdfOverlayPositionSync();
		return { highlights, notes };
	};

	const syncPdfOverlayPositions = () => {
		rehydratePdfAnnotationRegistry();
		let highlights = 0;
		let notes = 0;
		for (const annotationElement of Array.from(document.querySelectorAll('[data-onhand-highlight-kind="pdf"]'))) {
			if (!(annotationElement instanceof HTMLElement)) continue;
			const pdfAnchor = parsePdfAnchorFromElement(annotationElement);
			const page = findRenderedPdfPageForAnchor(pdfAnchor) || annotationElement.closest?.(PDF_PAGE_CLOSEST_SELECTOR);
			if (!(page instanceof HTMLElement)) continue;
			if (positionPdfHighlightElement(annotationElement, page, pdfAnchor)) highlights += 1;
			const annotationId = annotationElement.getAttribute("data-onhand-annotation-id") || "";
			const note = annotationId ? findNoteForAnnotation(annotationId) : null;
			if (positionPdfNoteElement(note, annotationElement, page)) notes += 1;
		}
		return { highlights, notes };
	};

	const schedulePdfOverlayPositionSync = () => {
		if (window.__onhandPdfOverlaySyncScheduled) return;
		const runSync = () => {
			window.__onhandPdfOverlaySyncScheduled = 0;
			try {
				syncPdfOverlayPositions();
			} catch {}
		};
		window.__onhandPdfOverlaySyncScheduled = typeof window.requestAnimationFrame === "function"
			? window.requestAnimationFrame(runSync)
			: window.setTimeout(runSync, 0);
	};

	// A page, whose marks are placed by its size, or a note, whose place depends
	// on its own height (a collapsed note, a font that arrives late).
	const observePdfOverlaySize = (element) => {
		if (!(element instanceof HTMLElement) || typeof window.ResizeObserver !== "function") return;
		if (!window.__onhandPdfOverlayObservedPages) {
			window.__onhandPdfOverlayObservedPages = new WeakSet();
		}
		if (window.__onhandPdfOverlayObservedPages.has(element)) return;
		if (!window.__onhandPdfOverlayResizeObserver) {
			window.__onhandPdfOverlayResizeObserver = new window.ResizeObserver(schedulePdfOverlayPositionSync);
			window.addEventListener("resize", schedulePdfOverlayPositionSync, { passive: true });
		}
		window.__onhandPdfOverlayObservedPages.add(element);
		window.__onhandPdfOverlayResizeObserver.observe(element);
	};

	const PDF_OVERLAY_TEXT_LAYER_SELECTOR = ".textLayer, .gsr-text-ctn, [data-onhand-pdf-text-layer]";
	const PDF_OVERLAY_SYNC_SELECTOR = [PDF_PAGE_CLOSEST_SELECTOR, PDF_OVERLAY_TEXT_LAYER_SELECTOR, ONHAND_ANNOTATION_DOM_SELECTOR].join(", ");

	// Only a change to the PDF's pages, to their text or to Onhand's own marks
	// (a viewer that draws a page again removes them with the rest) can ask for
	// a mark to be placed again. A site may change the rest of its page all the
	// time. The attributes watched are a page's number, which a viewer changes to
	// use its page elements for other pages, and "hidden", by which PDF.js takes
	// the text away while it draws.
	const canMovePdfOverlay = (record) => {
		if (record.target.closest?.(PDF_OVERLAY_TEXT_LAYER_SELECTOR)) return true;
		if (record.type === "attributes") return record.attributeName !== "hidden";
		return [...record.addedNodes, ...record.removedNodes].some(
			(node) => node instanceof Element && (node.matches(PDF_OVERLAY_SYNC_SELECTOR) || node.querySelector(PDF_OVERLAY_SYNC_SELECTOR)),
		);
	};

	const ensurePdfOverlayMutationObserver = () => {
		if (window.__onhandPdfOverlayMutationObserver || typeof window.MutationObserver !== "function") return;
		const root = document.body || document.documentElement;
		if (!root) return;
		window.__onhandPdfOverlayMutationObserver = new window.MutationObserver((records) => {
			if (!getPdfAnnotationRegistry().size || window.__onhandPdfOverlaySyncScheduled) return;
			if (records.some(canMovePdfOverlay)) schedulePdfOverlayPositionSync();
		});
		window.__onhandPdfOverlayMutationObserver.observe(root, {
			childList: true,
			subtree: true,
			attributeFilter: ["data-page-number", "data-pn", "data-page", "data-page-index", "hidden"],
		});
	};

	const getRangeClientRects = (range, fallbackRect) => {
		const rects = [];
		try {
			if (typeof range.getClientRects === "function") {
				for (const rect of Array.from(range.getClientRects())) {
					if (rect.width > 0 && rect.height > 0) rects.push(rect);
				}
			}
		} catch {}
		try {
			if (!rects.length && typeof range.getBoundingClientRect === "function") {
				const rect = range.getBoundingClientRect();
				if (rect.width > 0 && rect.height > 0) rects.push(rect);
			}
		} catch {}
		if (!rects.length && fallbackRect?.width > 0 && fallbackRect?.height > 0) rects.push(fallbackRect);
		return rects;
	};

	let pdfTextMeasureCanvas = null;

	const getPdfTextMeasureContext = () => {
		if (!pdfTextMeasureCanvas) pdfTextMeasureCanvas = document.createElement("canvas");
		return pdfTextMeasureCanvas.getContext?.("2d") || null;
	};

	const measurePdfText = (element, text) => {
		if (!(element instanceof HTMLElement)) return 0;
		const context = getPdfTextMeasureContext();
		if (!context) return 0;
		const style = window.getComputedStyle(element);
		context.font =
			style.font && style.font !== ""
				? style.font
				: `${style.fontStyle || "normal"} ${style.fontWeight || "400"} ${style.fontSize || "16px"} ${style.fontFamily || "sans-serif"}`;
		return context.measureText(String(text || "")).width;
	};

	const rangeIntersectsPdfTextNode = (range, node) => {
		try {
			return typeof range.intersectsNode === "function" ? range.intersectsNode(node) : true;
		} catch {
			return false;
		}
	};

	const getPdfTextSegmentClientRects = (range, page) => {
		if (!range || !(page instanceof HTMLElement)) return [];
		const textLayer = getPdfTextLayer(page, { allowPageFallback: true });
		if (!(textLayer instanceof Element)) return [];
		const rects = [];
		const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			const node = walker.currentNode;
			if (!rangeIntersectsPdfTextNode(range, node)) continue;
			const text = node.nodeValue || "";
			const startOffset = node === range.startContainer ? range.startOffset : 0;
			const endOffset = node === range.endContainer ? range.endOffset : text.length;
			if (endOffset <= startOffset) continue;
			const segmentText = text.slice(startOffset, endOffset);
			if (!normalizeText(segmentText)) continue;
			const element = node.parentElement;
			if (!(element instanceof HTMLElement)) continue;
			const spanRect = element.getBoundingClientRect();
			if (!spanRect || spanRect.width <= 0 || spanRect.height <= 0) continue;
			const fullWidth = measurePdfText(element, text);
			const segmentWidth = measurePdfText(element, segmentText);
			if (!fullWidth || !segmentWidth) continue;
			const prefixWidth = measurePdfText(element, text.slice(0, startOffset));
			const left = spanRect.left + (prefixWidth / fullWidth) * spanRect.width;
			const width = Math.min(spanRect.right, left + (segmentWidth / fullWidth) * spanRect.width) - left;
			if (width <= 0) continue;
			rects.push({
				x: left,
				y: spanRect.top,
				left,
				top: spanRect.top,
				right: left + width,
				bottom: spanRect.bottom,
				width,
				height: spanRect.height,
			});
		}
		return rects;
	};

	const getPdfRangeClientRects = (range, page, fallbackRect) => {
		const textSegmentRects = getPdfTextSegmentClientRects(range, page);
		return textSegmentRects.length ? textSegmentRects : getRangeClientRects(range, fallbackRect);
	};

	const ensurePdfOverlayLayer = (page) => {
		if (!(page instanceof HTMLElement)) return null;
		let layer = page.querySelector(":scope > [data-onhand-pdf-overlay-layer]");
		if (layer instanceof HTMLElement) {
			observePdfOverlaySize(page);
			return layer;
		}
		const style = window.getComputedStyle(page);
		if (style.position === "static") page.style.position = "relative";
		layer = document.createElement("div");
		layer.setAttribute("data-onhand-pdf-overlay-layer", "true");
		layer.style.position = "absolute";
		layer.style.inset = "0";
		layer.style.pointerEvents = "none";
		layer.style.zIndex = "20";
		page.appendChild(layer);
		observePdfOverlaySize(page);
		return layer;
	};

	const findPdfPageByNumber = (pageNumber) => {
		const targetPageNumber = Number.parseInt(String(pageNumber || ""), 10);
		if (!Number.isFinite(targetPageNumber) || targetPageNumber <= 0) return null;
		const pages = collectPdfPageElements({ includeGeneric: hasLikelyPdfDocumentSignal() });
		return pages.find((page, index) => getPdfPageNumber(page, index) === targetPageNumber) || null;
	};

	const getPdfPageForNode = (node) => {
		const element = node instanceof Element ? node : node?.parentElement || null;
		if (!(element instanceof Element)) return null;
		return element.closest?.(PDF_PAGE_CLOSEST_SELECTOR) || null;
	};

	const rectIntersectionArea = (a, b) => {
		const left = Math.max(a.left, b.left);
		const right = Math.min(a.right, b.right);
		const top = Math.max(a.top, b.top);
		const bottom = Math.min(a.bottom, b.bottom);
		return Math.max(0, right - left) * Math.max(0, bottom - top);
	};

	const findPdfPageForViewportRect = (rect, fallbackPage = null) => {
		if (!rect || rect.width <= 0 || rect.height <= 0) return fallbackPage;
		let best = null;
		let bestArea = 0;
		for (const page of collectPdfPageElements({ includeGeneric: hasLikelyPdfDocumentSignal() })) {
			const pageRect = page.getBoundingClientRect();
			const area = rectIntersectionArea(rect, pageRect);
			if (area > bestArea) {
				best = page;
				bestArea = area;
			}
		}
		return best || fallbackPage;
	};

	const buildPdfAnchorFromRange = (range, rawText, options = {}) => {
		const matchedText = normalizeText(rawText);
		if (!matchedText || !range) return null;
		const startPage = getPdfPageForNode(range.startContainer);
		const endPage = getPdfPageForNode(range.endContainer);
		const commonPage = getPdfPageForNode(range.commonAncestorContainer);
		const fallbackPage = startPage || endPage || commonPage;
		if (!(fallbackPage instanceof Element)) return null;
		const surface = options.surface || getAnnotationSurfaceInfo();
		if (surface.surface !== "pdf") return null;
		const fallbackLayer = getPdfTextLayer(fallbackPage, { allowPageFallback: surface.likelyPdfDocument });
			const fallbackRect = fallbackLayer?.getBoundingClientRect?.() || fallbackPage.getBoundingClientRect();
			const normalizedRects = getPdfRangeClientRects(range, fallbackPage, fallbackRect)
				.map((rect) => {
					const page = findPdfPageForViewportRect(rect, fallbackPage);
					if (!(page instanceof Element)) return null;
					const pageNumber = getPdfPageNumber(page);
					return sanitizePdfNormalizedRect(normalizePdfRect(rect, page.getBoundingClientRect(), pageNumber), pageNumber, { rejectTall: false });
				})
				.filter(Boolean);
		if (!normalizedRects.length) return null;
		const primaryPageNumber = Number(normalizedRects[0].pageNumber || getPdfPageNumber(fallbackPage));
		const primaryPage = findPdfPageByNumber(primaryPageNumber) || fallbackPage;
		const textLayerText = getPdfLayerReadableText(getPdfTextLayer(primaryPage, { allowPageFallback: surface.likelyPdfDocument }) || primaryPage);
		const lowerLayerText = lowerText(textLayerText);
		const lowerMatchedText = lowerText(matchedText);
		const index = lowerMatchedText ? lowerLayerText.indexOf(lowerMatchedText) : -1;
		const prefix = index > 0 ? textLayerText.slice(Math.max(0, index - 80), index).trim() : undefined;
		const suffix = index >= 0 ? textLayerText.slice(index + matchedText.length, index + matchedText.length + 80).trim() : undefined;
		return {
			page: primaryPage,
				pdfAnchor: {
					surface: "pdf",
					viewer: surface.viewer || "unknown-pdf",
					document: buildPdfDocumentInfo(surface),
					pageNumber: primaryPageNumber,
				matchedText,
				textQuote: {
					exact: matchedText,
					...(prefix ? { prefix } : {}),
					...(suffix ? { suffix } : {}),
				},
				rects: normalizedRects,
			},
		};
	};

	const buildPdfAnnotationResult = (annotationElement, page, pdfAnchor, rawQuery, options = {}) => {
		const { approximate, fallback, ...extra } = options || {};
		return {
			annotationId: String(annotationElement.getAttribute("data-onhand-annotation-id") || ""),
			kind: "pdf",
			surface: "pdf",
			viewer: pdfAnchor.viewer,
			matchedText: pdfAnchor.matchedText || normalizeText(rawQuery),
			container: summarizeElement(page, { pageNumber: pdfAnchor.pageNumber }),
			rect: rectToObject(annotationElement.getBoundingClientRect()),
			scrollY: window.scrollY,
			approximate: Boolean(approximate),
			fallback: fallback || undefined,
			...extra,
			pdfAnchor,
		};
	};

	const createPdfOverlayHighlight = (page, pdfAnchor, rawQuery, options = {}) => {
		if (!(page instanceof HTMLElement)) return null;
		const pageNumber = getPdfPageNumber(page);
		const rectEntries = getSanitizedPdfAnchorRectEntries(pdfAnchor, Number(pdfAnchor?.pageNumber || pageNumber) || pageNumber);
		const rects = rectEntries.map((entry) => entry.rect);
		if (!rectEntries.some((entry) => Number(entry.rect.pageNumber) === pageNumber)) return null;
		const overlayLayer = ensurePdfOverlayLayer(page);
		if (!overlayLayer) return null;
		const annotationId = String(options.annotationId || nextAnnotationId());
		const matchedText = normalizeText(pdfAnchor?.matchedText || pdfAnchor?.textQuote?.exact || rawQuery);
		const anchor = {
			surface: "pdf",
			viewer: pdfAnchor?.viewer || options.viewer || "unknown-pdf",
				document: {
					...buildPdfDocumentInfo(options.surface || {}),
					...(pdfAnchor?.document || {}),
				},
			pageNumber: Number(pdfAnchor?.pageNumber || pageNumber) || pageNumber,
			matchedText,
			textQuote: {
				...(pdfAnchor?.textQuote || {}),
				exact: pdfAnchor?.textQuote?.exact || matchedText,
			},
			rects,
			occurrence: pdfAnchor?.occurrence,
		};
		const highlight = document.createElement("div");
		highlight.setAttribute("data-onhand-highlight-kind", "pdf");
		highlight.setAttribute("data-onhand-annotation-id", annotationId);
		highlight.setAttribute("data-onhand-matched-text", matchedText);
		highlight.setAttribute("data-onhand-pdf-anchor", JSON.stringify(anchor));
		applyAnnotationThemeToElement(highlight);
		if (!positionPdfHighlightElement(highlight, page, anchor)) return null;
		overlayLayer.appendChild(highlight);
		if (options.register !== false) {
			registerPdfAnnotationRecord(annotationId, {
				matchedText,
				pdfAnchor: anchor,
			});
		}
		return { highlight, pdfAnchor: anchor };
	};

	const getPdfAnchorComparableText = (pdfAnchor, fallback = "") =>
		compactHighlightSearchText(pdfAnchor?.matchedText || pdfAnchor?.textQuote?.exact || fallback || "");

	const getPdfAnchorPageNumber = (pdfAnchor) => {
		const directPage = Number(pdfAnchor?.pageNumber || "");
		if (Number.isFinite(directPage) && directPage > 0) return directPage;
		const rect = Array.isArray(pdfAnchor?.rects)
			? pdfAnchor.rects.find((candidate) => Number(candidate?.pageNumber) > 0)
			: null;
		const rectPage = Number(rect?.pageNumber || "");
		return Number.isFinite(rectPage) && rectPage > 0 ? rectPage : null;
	};

	const getPdfAnchorDocumentUrl = (pdfAnchor) => String(pdfAnchor?.document?.pdfUrl || pdfAnchor?.document?.url || "").trim();

	const pdfAnnotationMatchesReplayTarget = (annotationElement, rawQuery, options = {}, occurrence = 1) => {
		if (!(annotationElement instanceof Element)) return false;
		const targetAnchor = options.pdfAnchor || null;
		const existingAnchor = parsePdfAnchorFromElement(annotationElement);
		const targetPage = getPdfAnchorPageNumber(targetAnchor);
		const existingPage = getPdfAnchorPageNumber(existingAnchor) || getPdfPageNumber(annotationElement.closest?.(PDF_PAGE_CLOSEST_SELECTOR));
		if (targetPage && existingPage && targetPage !== existingPage) return false;
		const targetUrl = getPdfAnchorDocumentUrl(targetAnchor);
		const existingUrl = getPdfAnchorDocumentUrl(existingAnchor);
		if (targetUrl && existingUrl && targetUrl !== existingUrl) return false;
		const targetText = compactHighlightSearchText(rawQuery) || getPdfAnchorComparableText(targetAnchor);
		const existingText = getPdfAnchorComparableText(existingAnchor, annotationElement.getAttribute("data-onhand-matched-text") || "");
		// Reuse only when the existing mark covers the whole requested quote.
		if (!targetText || !existingText || !existingText.includes(targetText)) return false;
		const targetOccurrence = Number(targetAnchor?.occurrence || options.occurrence || occurrence || 1);
		const existingOccurrence = Number(existingAnchor?.occurrence || 1);
		if (
			Number.isFinite(targetOccurrence) &&
			Number.isFinite(existingOccurrence) &&
			targetOccurrence > 0 &&
			existingOccurrence > 0 &&
			targetOccurrence !== existingOccurrence
		) {
			return false;
		}
		return Boolean(targetText || existingText);
	};

	const findExistingPdfAnnotation = (rawQuery, options = {}, occurrence = 1) => {
		for (const annotationElement of Array.from(document.querySelectorAll('[data-onhand-highlight-kind="pdf"]'))) {
			if (pdfAnnotationMatchesReplayTarget(annotationElement, rawQuery, options, occurrence)) return annotationElement;
		}
		return null;
	};

	const removePdfOverlayAnnotation = (annotationElement) => {
		if (!(annotationElement instanceof Element)) return false;
		const annotationId = String(annotationElement.getAttribute("data-onhand-annotation-id") || "");
		if (annotationId) {
			removeNotesForAnnotation(annotationId);
			for (const segment of Array.from(document.querySelectorAll(`[data-onhand-pdf-segment-for="${attrEscape(annotationId)}"]`))) {
				segment.remove();
			}
			getPdfAnnotationRegistry().delete(annotationId);
		}
		annotationElement.remove();
		for (const layer of Array.from(document.querySelectorAll("[data-onhand-pdf-overlay-layer]"))) {
			if (!layer.querySelector('[data-onhand-highlight-kind="pdf"], [data-onhand-pdf-segment-kind="highlight"], [data-onhand-note-kind="card"]')) {
				layer.remove();
			}
		}
		return true;
	};

	const removeDuplicatePdfAnnotations = (keeper, rawQuery, options = {}, occurrence = 1) => {
		let removed = 0;
		for (const annotationElement of Array.from(document.querySelectorAll('[data-onhand-highlight-kind="pdf"]'))) {
			if (annotationElement === keeper) continue;
			if (!pdfAnnotationMatchesReplayTarget(annotationElement, rawQuery, options, occurrence)) continue;
			if (getPdfAnchorComparableText(parsePdfAnchorFromElement(annotationElement), annotationElement.getAttribute("data-onhand-matched-text") || "") !==
				getPdfAnchorComparableText(parsePdfAnchorFromElement(keeper), keeper.getAttribute("data-onhand-matched-text") || "")) continue;
			if (removePdfOverlayAnnotation(annotationElement)) removed += 1;
		}
		return removed;
	};

	const restorePdfAnchorHighlight = async (pdfAnchor, rawQuery, options = {}) => {
		if (!pdfAnchor || typeof pdfAnchor !== "object") return null;
		const query = compactHighlightSearchText(rawQuery);
		// An old short anchor cannot supply geometry for a newly expanded quote.
		if (query && !getPdfAnchorComparableText(pdfAnchor).includes(query)) return null;
		const occurrence = Math.max(1, Math.min(20, Number(options.occurrence || pdfAnchor.occurrence || 1) || 1));
		if (options.reuseExisting === true) {
			const existing = findExistingPdfAnnotation(rawQuery, { ...options, pdfAnchor }, occurrence);
			if (existing instanceof HTMLElement) {
				const existingAnchor = parsePdfAnchorFromElement(existing) || pdfAnchor;
				const existingPage = findRenderedPdfPageForAnchor(existingAnchor) || existing.closest?.(PDF_PAGE_CLOSEST_SELECTOR);
				if (!(existingPage instanceof HTMLElement)) return null;
				const duplicateCount = removeDuplicatePdfAnnotations(existing, rawQuery, { ...options, pdfAnchor }, occurrence);
				positionPdfHighlightElement(existing, existingPage, existingAnchor);
				if (options.scrollIntoView !== false) {
					existing.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
					await ensureElementInViewport(existing, "center");
				} else {
					await waitForLayout();
				}
				return buildPdfAnnotationResult(existing, existingPage, existingAnchor, rawQuery, {
					fallback: "pdf-anchor",
					reusedExisting: true,
					...(duplicateCount ? { duplicateCount } : {}),
				});
			}
		}
		const page = findRenderedPdfPageForAnchor(pdfAnchor);
		if (!page) return null;
		ensureAnnotationStyles();
		const restored = createPdfOverlayHighlight(page, pdfAnchor, rawQuery, options);
		if (!restored) return null;
		if (options.scrollIntoView !== false) {
			restored.highlight.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
			await ensureElementInViewport(restored.highlight, "center");
		} else {
			await waitForLayout();
		}
		return buildPdfAnnotationResult(restored.highlight, page, restored.pdfAnchor, rawQuery, {
			fallback: "pdf-anchor",
		});
	};

	const findExistingPdfAnnotationByText = (rawQuery, occurrence = 1) => {
		const query = compactHighlightSearchText(rawQuery);
		if (!query) return null;
		let matchIndex = 0;
		for (const annotationElement of Array.from(document.querySelectorAll('[data-onhand-highlight-kind="pdf"]'))) {
			if (!(annotationElement instanceof Element)) continue;
			const text = getPdfAnchorComparableText(parsePdfAnchorFromElement(annotationElement), annotationElement.getAttribute("data-onhand-matched-text") || "");
			if (text !== query) continue;
			matchIndex += 1;
			if (matchIndex === occurrence) return annotationElement;
		}
		return null;
	};

	const findPdfTextRange = (textLayer, rawQuery, occurrence = 1) => {
		const textNodes = collectHighlightTextNodes(textLayer, { excludePdfViewerUi: true });
		if (!textNodes.length) return null;
		const mappedText = buildNormalizedTextMap(textNodes, { pdfNodeBoundaries: true });
		const normalizedQuery = lowerText(rawQuery);
		const searchQuery = normalizeHighlightSearchText(rawQuery);
		const compactQuery = compactHighlightSearchText(rawQuery);
		const useCompactQuery = compactQuery.length >= (isMathLikeHighlightQuery(rawQuery) ? 3 : 12);
		const modes = [
			{ text: mappedText.lowerText, positions: mappedText.positions, query: normalizedQuery, fallback: null },
			{ text: mappedText.searchText, positions: mappedText.searchPositions, query: searchQuery, fallback: "normalized-text" },
			...(useCompactQuery
				? [
						{
							text: mappedText.compactText,
							positions: mappedText.compactPositions,
							query: compactQuery,
							fallback: isMathLikeHighlightQuery(rawQuery) ? "compact-math-text" : "compact-text",
						},
					]
				: []),
			...(shouldUseWideCompactQuery(wideCompactHighlightSearchText(rawQuery))
				? [
						{
							text: mappedText.wideCompactText,
							positions: mappedText.wideCompactPositions,
							query: wideCompactHighlightSearchText(rawQuery),
							fallback: "compact-text",
						},
					]
				: []),
		];
		for (const mode of modes) {
			if (!mode.query || !mode.text.includes(mode.query)) continue;
			let searchFrom = 0;
			let matchIndex = 0;
			while (searchFrom <= mode.text.length) {
				const foundAt = mode.text.indexOf(mode.query, searchFrom);
				if (foundAt === -1) break;
				matchIndex += 1;
				if (matchIndex === occurrence) {
					const start = mode.positions[foundAt];
					const end = mode.positions[foundAt + mode.query.length - 1];
					if (!start || !end) break;
					const range = document.createRange();
					range.setStart(start.node, start.offset);
					range.setEnd(end.node, getRangeEndOffset(end));
					return {
						range,
						matchedText: normalizeText(range.toString()) || normalizeText(rawQuery),
						fallback: mode.fallback || undefined,
					};
				}
				searchFrom = foundAt + Math.max(mode.query.length, 1);
			}
		}
		return null;
	};

	const collectPdfSearchPages = (options = {}) => {
		const viewportCenter = window.innerHeight / 2;
		return collectPdfPageElements({ includeGeneric: options.includeGeneric === true })
			.map((page, index) => {
				const rect = page.getBoundingClientRect();
				const visible = rect.bottom > 0 && rect.top < window.innerHeight;
				const center = rect.top + rect.height / 2;
				return {
					page,
					index,
					visible,
					distance: Math.abs(center - viewportCenter),
				};
			})
			.sort((a, b) => {
				if (a.visible !== b.visible) return a.visible ? -1 : 1;
				if (a.visible && b.visible && a.distance !== b.distance) return a.distance - b.distance;
				return a.index - b.index;
			});
	};

	const highlightPdfText = async (query, options = {}) => {
		const rawQuery = String(query ?? "").trim();
		if (!rawQuery) throw new Error("highlightPdfText requires a non-empty query");
		const occurrence = Math.max(1, Math.min(20, Number(options.occurrence || 1) || 1));
		const scrollIntoView = options.scrollIntoView !== false;
		ensureAnnotationStyles();
		if (options.clearExisting === true) clearAnnotations();
		else syncPdfOverlayPositions();
		const restoredFromAnchor = await restorePdfAnchorHighlight(options.pdfAnchor, rawQuery, options);
		if (restoredFromAnchor) return restoredFromAnchor;
		if (options.reuseExisting) {
			const existing = findExistingPdfAnnotationByText(rawQuery, occurrence);
			if (existing) {
				const page = existing.closest?.(PDF_PAGE_CLOSEST_SELECTOR) || existing;
				const pdfAnchor = JSON.parse(existing.getAttribute("data-onhand-pdf-anchor") || "{}");
				return buildPdfAnnotationResult(existing, page, pdfAnchor, rawQuery, { reusedExisting: true });
			}
		}
		const surface = options.surface || getAnnotationSurfaceInfo();
		for (const { page, index } of collectPdfSearchPages({ includeGeneric: surface.likelyPdfDocument })) {
			const textLayer = getPdfTextLayer(page, { allowPageFallback: surface.likelyPdfDocument });
			if (!textLayer) continue;
			const match = findPdfTextRange(textLayer, rawQuery, occurrence);
			if (!match) continue;
			const pageNumber = getPdfPageNumber(page, index);
			const pageRect = page.getBoundingClientRect();
			const fallbackRect = textLayer.getBoundingClientRect();
			const rects = getPdfRangeClientRects(match.range, page, fallbackRect)
				.map((rect) => sanitizePdfNormalizedRect(normalizePdfRect(rect, pageRect, pageNumber), pageNumber, { rejectTall: false }))
				.filter(Boolean);
			if (!rects.length) continue;
			const overlayLayer = ensurePdfOverlayLayer(page);
			if (!overlayLayer) continue;
			const annotationId = nextAnnotationId();
			const highlight = document.createElement("div");
			highlight.setAttribute("data-onhand-highlight-kind", "pdf");
			highlight.setAttribute("data-onhand-annotation-id", annotationId);
			highlight.setAttribute("data-onhand-matched-text", match.matchedText);
			const pdfAnchor = {
				surface: "pdf",
				viewer: surface.viewer || "unknown-pdf",
				document: {
					...buildPdfDocumentInfo(surface),
				},
				pageNumber,
				matchedText: match.matchedText,
				textQuote: {
					exact: match.matchedText,
				},
				rects,
				occurrence,
				};
				highlight.setAttribute("data-onhand-pdf-anchor", JSON.stringify(pdfAnchor));
				applyAnnotationThemeToElement(highlight);
				if (!positionPdfHighlightElement(highlight, page, pdfAnchor, { rejectTall: false })) continue;
				overlayLayer.appendChild(highlight);
			registerPdfAnnotationRecord(annotationId, {
				matchedText: match.matchedText,
				pdfAnchor,
			});
			if (scrollIntoView) {
				highlight.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
				await ensureElementInViewport(highlight, "center");
			} else {
				await waitForLayout();
			}
			return buildPdfAnnotationResult(highlight, page, pdfAnchor, rawQuery, {
				approximate: Boolean(match.fallback),
				fallback: match.fallback,
			});
		}
		throw new Error(`No visible PDF text matched: ${query}`);
	};

	const annotationSelector = (annotationId) => `[data-onhand-annotation-id="${attrEscape(annotationId)}"]`;

	const findAnnotationElement = (annotationId) => {
		const element = document.querySelector(annotationSelector(annotationId));
		if (!(element instanceof Element)) {
			throw new Error(`No annotation found with id: ${annotationId}`);
		}
		return element;
	};

	const findAnnotationContainer = (annotationElement) => {
		if (!(annotationElement instanceof Element)) {
			throw new Error("Annotation element not found");
		}
		if (annotationElement.getAttribute("data-onhand-highlight-kind") === "block") {
			return annotationElement;
		}
		if (annotationElement.getAttribute("data-onhand-highlight-kind") === "pdf") {
			return annotationElement.closest(PDF_PAGE_CLOSEST_SELECTOR) || annotationElement;
		}
		return annotationElement.closest(ANNOTATION_CONTAINER_SELECTOR) || annotationElement.parentElement || annotationElement;
	};

	const NOTE_NARROW_CONTEXT_WIDTH = 300;
	const NOTE_READABLE_CONTEXT_WIDTH = 380;

	const getElementWidth = (element) => {
		if (!(element instanceof Element)) return 0;
		const rect = element.getBoundingClientRect();
		return Math.max(0, rect.width || element.clientWidth || 0);
	};

	const widenNarrowNotePlacement = (placement) => {
		const target = placement?.target;
		if (!(target instanceof Element)) return placement;
		const targetWidth = getElementWidth(target);
		if (!targetWidth || targetWidth >= NOTE_NARROW_CONTEXT_WIDTH) return placement;
		for (let current = target.parentElement; current && current !== document.body; current = current.parentElement) {
			if (!(current instanceof Element)) continue;
			if (current.matches?.("html, body, table, tr, tbody, thead, tfoot")) continue;
			const width = getElementWidth(current);
			if (width >= NOTE_READABLE_CONTEXT_WIDTH) {
				return { target: current, position: "afterend" };
			}
		}
		return placement;
	};

	const findNoteInsertionPlacement = (container) => {
		if (!(container instanceof Element)) return { target: container, position: "afterend" };
		const tag = container.tagName;
		if (tag === "CODE") {
			const pre = container.closest("pre");
			if (pre) return widenNarrowNotePlacement({ target: pre, position: "afterend" });
			const blockAncestor = container.parentElement?.closest(ANNOTATION_CONTAINER_SELECTOR);
			if (blockAncestor) return findNoteInsertionPlacement(blockAncestor);
		}
		if (tag === "CAPTION") {
			const table = container.closest("table");
			if (table) return widenNarrowNotePlacement({ target: table, position: "afterend" });
		}
		if (tag === "LI" || tag === "TD" || tag === "TH") {
			return widenNarrowNotePlacement({ target: container, position: "beforeend" });
		}
		const parent = container.parentElement;
		if (!(parent instanceof Element)) return widenNarrowNotePlacement({ target: container, position: "afterend" });
		const isHeading = /^H[1-6]$/.test(tag);
		const hasPermalinkSibling = Array.from(parent.children).some((child) =>
			child !== container && child.matches?.("a.anchor, .anchor")
		);
		// GitHub renders markdown headings as a wrapper with a sibling permalink anchor.
		// Insert notes after the wrapper so captions do not split the heading/link row.
		if (isHeading && parent.classList.contains("markdown-heading") && hasPermalinkSibling) {
			return widenNarrowNotePlacement({ target: parent, position: "afterend" });
		}
		return widenNarrowNotePlacement({ target: container, position: "afterend" });
	};

	// Text left in the container below the note before the end of the container
	// counts as far away: about a dozen lines of an essay.
	const NOTE_FAR_TEXT_LENGTH = 1000;
	// How far past its own line a note may go to reach the end of a paragraph.
	const NOTE_PARAGRAPH_TEXT_LENGTH = 600;

	// A page can keep a long text in one block: an essay in a single table cell,
	// its paragraphs only line breaks or plain divs. The end of that block can be
	// many screens below the highlight, so the note goes after the highlight's own
	// paragraph, or after its line when no paragraph ends nearby. Returns null when
	// the end of the container is near, or has no such place before it.
	const findNotePlacementWithinLongContainer = (container, annotationElement) => {
		if (annotationElement === container || !container.contains(annotationElement)) return null;
		if (container.matches("pre, code")) return null;
		const displayOf = (element) => getComputedStyle(element).display || "inline";
		const isBlock = (element) => !/^(inline|contents)$/.test(displayOf(element));
		const canHoldNote = (element) => /^(block|flow-root|list-item|table-cell|inline|inline-block)$/.test(displayOf(element));
		let textLength = 0;
		let lineEnd = null;
		let paragraphEnd = null;
		let previousBreak = null;
		const paragraphEndsAt = (target, position) => {
			if (!paragraphEnd && canHoldNote(target.parentElement)) paragraphEnd = { target, position, textLength };
		};
		// The text after these lengths cannot change the choice.
		const isDecided = () => textLength > (paragraphEnd || lineEnd || { textLength: Infinity }).textLength + NOTE_PARAGRAPH_TEXT_LENGTH + NOTE_FAR_TEXT_LENGTH;
		const visit = (node) => {
			if (node.nodeType === Node.TEXT_NODE) {
				const length = normalizeText(node.data).length;
				if (length) previousBreak = null;
				textLength += length;
				return;
			}
			if (!(node instanceof Element)) return;
			if (node.tagName === "BR") {
				if (node.parentElement.closest("a, button, label")) return;
				if (previousBreak) paragraphEndsAt(previousBreak, "afterend");
				previousBreak = node;
				if (!lineEnd && canHoldNote(node.parentElement)) lineEnd = { target: node, position: "afterend", textLength };
				return;
			}
			const style = getComputedStyle(node);
			// Not in the flow of the text, or not shown: no place for a note.
			if (style.display === "none" || /^(absolute|fixed)$/.test(style.position) || /^(left|right)$/.test(style.cssFloat)) return;
			if (node.matches("[data-onhand-note-kind]")) return;
			if (node.matches(MATH_CONTAINER_SELECTOR) || /^inline-/.test(style.display)) {
				previousBreak = null;
				textLength += getElementText(node).length;
				return;
			}
			if (isBlock(node)) paragraphEndsAt(node, "beforebegin");
			for (let child = node.firstChild; child && !isDecided(); child = child.nextSibling) visit(child);
		};
		for (let current = annotationElement; current !== container && !isDecided(); current = current.parentElement) {
			for (let next = current.nextSibling; next && !isDecided(); next = next.nextSibling) visit(next);
			const parent = current.parentElement;
			if (parent !== container && isBlock(parent)) paragraphEndsAt(parent, "afterend");
		}
		const nearest = paragraphEnd && (!lineEnd || paragraphEnd.textLength - lineEnd.textLength <= NOTE_PARAGRAPH_TEXT_LENGTH) ? paragraphEnd : lineEnd;
		if (!nearest || textLength - nearest.textLength <= NOTE_FAR_TEXT_LENGTH) return null;
		return { target: nearest.target, position: nearest.position };
	};

	const findNotePlacementForAnnotation = (container, annotationElement) => {
		const placement = findNoteInsertionPlacement(container);
		// A note moved out of a narrow column, or off a code block or a caption,
		// already has the place it needs.
		if (placement.target !== container) return placement;
		return findNotePlacementWithinLongContainer(container, annotationElement) || placement;
	};

	// A note never goes inside text a reader can edit (a caption the page's
	// editor left editable can be marked: see isStrayEditableRoot). It follows
	// the outermost editable element instead, or the table for an editable cell.
	const keepNoteOutOfEditableText = (placement) => {
		const target = placement?.target;
		if (!(target instanceof Element)) return placement;
		let root = null;
		for (let current = placement.position === "beforeend" ? target : target.parentElement; current instanceof Element; current = current.parentElement) {
			if (current.hasAttribute("contenteditable") && isEditableValue(current)) root = current;
		}
		if (!root) return placement;
		const table = root.matches("td, th, tr, tbody, thead, tfoot, caption") ? root.closest("table") : null;
		return { target: table || root, position: "afterend" };
	};

	const insertNoteAtPlacement = (note, placement) => {
		const target = placement?.target;
		if (!(target instanceof Element)) throw new Error("Could not determine where to place the note");
		if (placement.position === "beforeend") {
			target.append(note);
			return;
		}
		target.insertAdjacentElement(placement.position, note);
	};

	const isFootnoteReferenceMarker = (element) => {
		// Superscript footnote/citation markers ("[1]", "[note 3]") are rendered inside the
		// prose text stream but are stripped from readable extractions, so copied sentences
		// that span them would never exact-match unless we skip the marker text.
		if (!(element instanceof Element)) return false;
		const sup = element.closest("sup");
		if (!sup) return false;
		if (String(sup.getAttribute("role") || "").toLowerCase() === "doc-noteref") return true;
		if (!sup.querySelector('a[href*="#"]')) return false;
		return normalizeText(sup.textContent || "").length <= 40;
	};

	const collectHighlightTextNodes = (root, options = {}) => {
		const accepted = [];
		// One inline parent can hold thousands of these nodes (the <code> of a listing), and its box is
		// measured over all its lines. The page does not change during the walk, so each is asked once.
		const visibleParents = new Map();
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
			acceptNode(node) {
				if (!(node instanceof Text)) return NodeFilter.FILTER_REJECT;
				const value = String(node.nodeValue || "");
				if (!value.trim()) return NodeFilter.FILTER_REJECT;
				const parent = node.parentElement;
				if (!parent) return NodeFilter.FILTER_REJECT;
					const tag = parent.tagName.toLowerCase();
					if (["script", "style", "noscript", "textarea", "input"].includes(tag)) return NodeFilter.FILTER_REJECT;
					const annotationAncestor = parent.closest(ONHAND_ANNOTATION_DOM_SELECTOR);
					if (annotationAncestor) {
						// Inline/block highlights wrap ORIGINAL page text, which must stay
						// matchable — otherwise a partial highlight from an earlier attempt or
						// turn permanently blocks exact matches for any span overlapping it.
						// Onhand-injected content (note cards, PDF overlays) stays excluded.
						const highlightKind = annotationAncestor.getAttribute("data-onhand-highlight-kind");
						if (highlightKind !== "inline" && highlightKind !== "block") return NodeFilter.FILTER_REJECT;
					}
					if (options.excludePdfViewerUi === true && parent.closest(PDF_VIEWER_UI_TEXT_EXCLUDED_SELECTOR)) return NodeFilter.FILTER_REJECT;
					if (options.includeEditable !== true && parent.closest('[contenteditable="true"], [contenteditable=true]')) return NodeFilter.FILTER_REJECT;
					if (isInsideExcludedAnnotationAncestor(parent)) return NodeFilter.FILTER_REJECT;
				if (parent.closest(EXCLUDED_HIGHLIGHT_TEXT_ANCESTOR_SELECTOR)) return NodeFilter.FILTER_REJECT;
				if (isFootnoteReferenceMarker(parent)) return NodeFilter.FILTER_REJECT;
				if (!visibleParents.has(parent)) visibleParents.set(parent, isVisible(parent));
				if (!visibleParents.get(parent)) return NodeFilter.FILTER_REJECT;
				return NodeFilter.FILTER_ACCEPT;
			},
		});

		let currentNode;
		while ((currentNode = walker.nextNode())) {
			if (currentNode instanceof Text) accepted.push(currentNode);
		}
		return accepted;
	};

	const APPROXIMATE_HIGHLIGHT_STOP_WORDS = new Set([
		"a",
		"an",
		"and",
		"are",
		"as",
		"at",
		"be",
		"by",
		"for",
		"from",
		"how",
		"in",
		"is",
		"it",
		"of",
		"on",
		"or",
		"that",
		"the",
		"their",
		"this",
		"to",
		"was",
		"we",
		"what",
		"when",
		"where",
		"which",
		"with",
	]);

	const HIGHLIGHT_CHARACTER_ALIASES = new Map(
		Object.entries({
			"√": "sqrt",
			"−": "-",
			"‐": "-",
			"‑": "-",
			"‒": "-",
			"–": "-",
			"—": "-",
			"―": "-",
			"“": '"',
			"”": '"',
			"„": '"',
			"‟": '"',
			"«": '"',
			"»": '"',
			"「": '"',
			"」": '"',
			"『": '"',
			"』": '"',
			"‹": "'",
			"›": "'",
			"‘": "'",
			"’": "'",
			"‚": "'",
			"‛": "'",
			"×": "x",
			"∗": "*",
		}),
	);
	const HIGHLIGHT_SEARCH_IGNORED_CHARACTERS = new Set(["`"]);

	const normalizeHighlightSearchFragment = (character) => {
		if (HIGHLIGHT_SEARCH_IGNORED_CHARACTERS.has(character)) return "";
		// ASCII needs none of the work below, and it is most of most pages.
		if (character.length === 1 && character.charCodeAt(0) < 128) return character;
		const aliased = HIGHLIGHT_CHARACTER_ALIASES.get(character);
		if (aliased) return aliased;
		return String(character || "")
			.normalize("NFKD")
			.replace(/[\u0300-\u036f]/g, "")
			.replace(/[\u200b-\u200f\u2060-\u206f]/g, "");
	};

	const buildSearchProjection = (text, positions = []) => {
		let searchText = "";
		const searchPositions = [];
		let pendingSpace;

		const appendSearchCharacter = (character, position) => {
			if (!character) return;
			if (/\s/.test(character)) {
				if (searchText && pendingSpace === undefined) pendingSpace = position || null;
				return;
			}
			if (pendingSpace !== undefined) {
				searchText += " ";
				searchPositions.push(pendingSpace);
				pendingSpace = undefined;
			}
			// One position per UTF-16 unit, so an emoji or other astral character
			// doesn't shift every position after it by one.
			const lowered = character.toLowerCase();
			searchText += lowered;
			for (let unit = 0; unit < lowered.length; unit += 1) searchPositions.push(position);
		};

		const source = String(text || "");
		for (let index = 0; index < source.length; ) {
			const character = String.fromCodePoint(source.codePointAt(index));
			const position = positions[index] || null;
			const normalized = normalizeHighlightSearchFragment(character);
			for (const normalizedCharacter of normalized) {
				appendSearchCharacter(normalizedCharacter, position);
			}
			index += character.length;
		}

		let compactText = "";
		const compactPositions = [];
		for (let index = 0; index < searchText.length; index += 1) {
			if (!/[a-z0-9]/.test(searchText[index])) continue;
			compactText += searchText[index];
			compactPositions.push(searchPositions[index]);
		}

		return { searchText, searchPositions, compactText, compactPositions };
	};

	// The compact projection keeps ASCII letters and digits only. On text in
	// another script it is empty, so the punctuation- and spacing-tolerant match
	// it exists for never ran there: a Russian, Arabic or Japanese quote had to
	// match to the character. The wide projection keeps letters, their marks
	// and digits in every script. It is a second projection, not a change to
	// the first, because saved highlight anchors store the ASCII one.
	const WIDE_WORD_CHARACTER = /[\p{L}\p{M}\p{N}]/u;
	// Arabic tatweel and vowel marks are optional typography.
	const WIDE_COMPACT_IGNORED_CHARACTER = /[ـً-ٰٟ]/;
	const NON_ASCII_LETTER = /[^\P{L}\p{ASCII}]/u;
	// Scripts written without spaces between words.
	const UNSPACED_SCRIPT_CHARACTER = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

	const buildWideCompactProjection = (searchText, searchPositions = []) => {
		let text = "";
		const positions = [];
		const source = String(searchText || "");
		for (let index = 0; index < source.length; ) {
			const character = String.fromCodePoint(source.codePointAt(index));
			if (WIDE_WORD_CHARACTER.test(character) && !WIDE_COMPACT_IGNORED_CHARACTER.test(character)) {
				text += character;
				for (let unit = 0; unit < character.length; unit += 1) positions.push(searchPositions[index + unit] || searchPositions[index] || null);
			}
			index += character.length;
		}
		return { text, positions };
	};

	const wideCompactHighlightSearchText = (value) => buildWideCompactProjection(normalizeHighlightSearchText(value)).text;

	// The wide projection is only worth scanning for a quote the ASCII one
	// can't carry: one with letters outside ASCII and enough of them to be
	// distinctive (fewer in scripts that pack a word into one or two characters).
	const shouldUseWideCompactQuery = (wideCompactQuery) =>
		NON_ASCII_LETTER.test(wideCompactQuery) && wideCompactQuery.length >= (UNSPACED_SCRIPT_CHARACTER.test(wideCompactQuery) ? 6 : 12);

	const getRangeEndOffset = (position) => position?.endOffset ?? (position?.offset ?? 0) + 1;

	const normalizeHighlightSearchText = (value) => buildSearchProjection(String(value || "").replace(/\s+/g, " ").trim()).searchText;

	const compactHighlightSearchText = (value) => buildSearchProjection(String(value || "").replace(/\s+/g, " ").trim()).compactText;

	const stripTexMarkupForSearch = (value) => {
		let text = String(value || "");
		if (!text.trim()) return "";
		for (let index = 0; index < 6; index += 1) {
			const replaced = text.replace(
				/\\(?:bf|mathbf|boldsymbol|mathit|mathrm|mathcal|mathbb|mathsf|mathtt|rm|cal|it|text|operatorname)\s*\{([^{}]*)\}/g,
				"$1",
			);
			if (replaced === text) break;
			text = replaced;
		}
		return text
			.replace(/\$\$/g, " ")
			.replace(/\$/g, " ")
			.replace(/\\(?:left|right|big|Big|bigg|Bigg|displaystyle|textstyle|scriptstyle|scriptscriptstyle)\b/g, " ")
			.replace(/\\(?:quad|qquad)\b/g, " ")
			.replace(/\\[,;!:]/g, " ")
			.replace(/\\(?:vert|mid)\b/g, "|")
			.replace(/\\(?:to|rightarrow)\b/g, "->")
			.replace(/\\(?:times|cdot)\b/g, "*")
			.replace(/\\infty\b/g, "infty")
			.replace(/\\[a-zA-Z]+\b/g, " ")
			.replace(/[{}]/g, " ");
	};

	const normalizeMathSourceSearchText = (value) => normalizeHighlightSearchText(stripTexMarkupForSearch(value));

	const compactMathSourceSearchText = (value) => compactHighlightSearchText(stripTexMarkupForSearch(value));

	// A sentence that only contains some notation ("keys of dimension d_k, and
	// values of dimension d_v") is prose: its mark belongs on the sentence's
	// paragraph, not on one formula inside it (which marked KaTeX's hidden copy).
	const isProseDominantHighlightQuery = (value) => {
		const text = String(value || "");
		if ((text.match(/\p{L}{3,}/gu) || []).length >= 6) return true;
		// Scripts without spaces have no words to count; a dozen of their
		// characters is a sentence's worth.
		return (text.match(/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}]/gu) || []).length >= 12;
	};

	const isMathLikeHighlightQuery = (value) => {
		const text = String(value || "").trim();
		if (!text) return false;
		if (/[=()[\]{}_^√∑∏∫+*\/\\]|[₀-₉⁰¹²³⁴⁵⁶⁷⁸⁹ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ]/u.test(text)) return true;
		if (/[−‐‑‒–—―]/u.test(text) && /(?:\d\s*[−‐‑‒–—―]\s*\d|[A-Za-z]\s*[−‐‑‒–—―]\s*\d|\d\s*[−‐‑‒–—―]\s*[A-Za-z])/u.test(text)) return true;
		const compact = text.replace(/\s+/g, "");
		return /^[A-Z][A-Za-z0-9]{1,10}$/.test(compact);
	};

	// Raw TeX that a page still means to typeset is gone within seconds of the
	// page's load, or of the text being added. What is left after that is text to
	// read: a shell's "$$", the "\(" of a regular expression, a page about LaTeX.
	const MATH_AFTER_LOAD_MS = 6000;
	const MATH_WAIT_MS = 4500;
	// The elements whose raw TeX was still there after a wait, with their text
	// then: not waited for again until that text changes.
	const waitedInVainForMath = window.__onhandWaitedInVainForMath || (window.__onhandWaitedInVainForMath = new WeakMap());

	const INLINE_MARK_SELECTOR = '[data-onhand-highlight-kind="inline"]';

	// The text straight in an element, whether or not a mark now holds part of it.
	const ownText = (element) =>
		Array.from(element.childNodes, (node) => {
			if (node.nodeType === Node.TEXT_NODE) return node.data;
			return node instanceof Element && node.matches(INLINE_MARK_SELECTOR) ? ownText(node) : "";
		}).join("");

	// Only text a reader can see counts: inline <script>/<style> source is full
	// of "\(", "\[", and "$$" (regex literals, jQuery), and matching it made
	// script-heavy pages with no math wait ~4.5s for a typesetter on every
	// highlight (boxofficemojo.com). Math kept in <script type="math/tex"> is
	// covered by pageHasRenderedMath instead. MathJax and KaTeX leave code alone.
	// Gives each element with raw TeX in its text, and that text.
	const rawTexByElement = () => {
		const root = document.body;
		const elements = new Map();
		if (!root) return elements;
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
			acceptNode(node) {
				if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
				return /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA|PRE|CODE)$/.test(node.nodeName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
			},
		});
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			if (!/(?:\$\$|\\\(|\\\[|\\begin\{)/.test(node.nodeValue || "")) continue;
			const element = node.parentElement.closest(`:not(${INLINE_MARK_SELECTOR})`);
			if (!elements.has(element)) elements.set(element, ownText(element));
		}
		return elements;
	};

	const pageHasRenderedMath = () => Boolean(document.querySelector(`${MATH_CONTAINER_SELECTOR}, script[type^="math/tex"]`));

	// Highlights run in the extension's own world, where the page's MathJax
	// object cannot be seen. An engine also shows in the document, by its script
	// or by its fonts (KaTeX_Main, MathJax_Main, MJXTEX).
	const pageLoadsMathEngine = () => {
		if (window.MathJax || document.querySelector('script[src*="mathjax" i], script[src*="katex" i]')) return true;
		let found = false;
		document.fonts?.forEach((face) => {
			found ||= /katex|mathjax|mjx/i.test(face.family);
		});
		return found;
	};

	// The raw TeX on the page, and the time (performance.now) until which it is
	// worth waiting for; 0 when it is not, or when there is none.
	const rawTexToWaitFor = (now) => {
		const load = performance.getEntriesByType?.("navigation")[0];
		// 0 until the page has loaded.
		const loadedAt = load?.loadEventEnd || 0;
		const settledAt = loadedAt && loadedAt + MATH_AFTER_LOAD_MS;
		// An app that put another article in without a load shows another address
		// than the one it was loaded with.
		const path = (url) => String(url).replace(/[?#].*$/s, "");
		const mayComeLater = !loadedAt || path(load.name) !== path(location.href) || pageLoadsMathEngine();
		if (!mayComeLater && now >= settledAt) return { rawTex: new Map(), deadline: 0 };
		const rawTex = rawTexByElement();
		const notYetWaitedFor = Array.from(rawTex).some(([element, text]) => waitedInVainForMath.get(element) !== text);
		const deadline = Math.min(now + MATH_WAIT_MS, mayComeLater && notYetWaitedFor ? Infinity : settledAt);
		return { rawTex, deadline: rawTex.size && deadline > now ? deadline : 0 };
	};

	const waitForMathTypesetting = async (rawQuery) => {
		const startedAt = performance.now();
		// No typesetting engine in sight. Pages that already expose rendered math
		// (MathML, MathJax/KaTeX output) have nothing pending; only unrendered raw
		// TeX justifies waiting for an engine to appear. Background tabs throttle
		// timers to ~1s, so needless waiting here can burn the whole tool budget.
		if (!window.MathJax && pageHasRenderedMath()) return;
		const { rawTex, deadline } = rawTexToWaitFor(startedAt);
		if (!window.MathJax && !deadline) return;
		// Wait for MathJax's queue only for math-like queries. Prose highlights on math
		// pages should not get stuck behind a long MathJax startup promise.
		const queryLooksMathLike = isMathLikeHighlightQuery(rawQuery);

		const wait = (timeoutMs) => new Promise((resolve) => window.setTimeout(resolve, timeoutMs));
		const waitForMathJaxQueue = async () => {
			const mathJax = window.MathJax;
			if (!mathJax) return false;
			let queued = false;
			await Promise.race([
				new Promise((resolve) => {
					const done = () => resolve(true);
					try {
						if (mathJax.startup?.promise?.then) {
							queued = true;
							mathJax.startup.promise.then(done, done);
						} else if (mathJax.Hub?.Queue) {
							queued = true;
							mathJax.Hub.Queue(done);
						} else if (mathJax.typesetPromise) {
							queued = true;
							mathJax.typesetPromise().then(done, done);
						} else {
							done();
						}
					} catch {
						done();
					}
				}),
				wait(2500).then(() => false),
			]);
			return queued;
		};

		while (!window.MathJax && performance.now() < Math.min(startedAt + 2500, deadline) && rawTexByElement().size) {
			await wait(100);
		}
		if (queryLooksMathLike) await waitForMathJaxQueue();
		// Time-capped rather than iteration-capped: throttled background-tab timers
		// stretch each wait to ~1s, so counting attempts could block for ~20s.
		const renderWaitUntil = Math.min(performance.now() + 2000, deadline);
		while (performance.now() < renderWaitUntil) {
			if (pageHasRenderedMath()) break;
			if (!rawTexByElement().size) break;
			await wait(100);
		}
		// Text that changed meanwhile has not had a wait of its own.
		for (const [element, text] of rawTexByElement()) {
			if (rawTex.get(element) === text) waitedInVainForMath.set(element, text);
		}
		await waitForLayout();
	};

	// The words of normalized (search) text, each with where it starts and
	// ends there. A word is a run of letters, marks and digits in any script;
	// this once split on everything outside a-z and 0-9, which left Cyrillic,
	// Arabic, Hindi or Chinese text with no words at all, so fuzzy matching
	// (which compares words) never ran on it. Scripts written without spaces
	// have no word breaks to split on: a run of them is cut into overlapping
	// two-character pieces, which a quote and the page share the way they
	// share words elsewhere.
	const scanSearchTokens = (searchText) => {
		const source = String(searchText || "");
		const tokens = [];
		for (const match of source.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
			const word = match[0];
			if (!UNSPACED_SCRIPT_CHARACTER.test(word)) {
				tokens.push({ token: word, start: match.index, end: match.index + word.length });
				continue;
			}
			let offset = match.index;
			let spacedStart = -1;
			let run = [];
			const flushSpaced = () => {
				if (spacedStart >= 0) tokens.push({ token: source.slice(spacedStart, offset), start: spacedStart, end: offset });
				spacedStart = -1;
			};
			const flushRun = () => {
				if (run.length === 1) tokens.push({ token: run[0].character, start: run[0].offset, end: run[0].offset + run[0].character.length });
				for (let index = 0; index + 1 < run.length; index += 1) {
					const next = run[index + 1];
					tokens.push({ token: run[index].character + next.character, start: run[index].offset, end: next.offset + next.character.length });
				}
				run = [];
			};
			for (const character of word) {
				if (UNSPACED_SCRIPT_CHARACTER.test(character)) {
					flushSpaced();
					run.push({ character, offset });
				} else {
					flushRun();
					if (spacedStart < 0) spacedStart = offset;
				}
				offset += character.length;
			}
			flushRun();
			flushSpaced();
		}
		return tokens;
	};

	const tokenizeNormalizedText = (value) =>
		scanSearchTokens(normalizeHighlightSearchText(value))
			.map((entry) => entry.token)
			.filter((part) => part.length >= 2);

	// A two-character piece of an unspaced script counts like a word of three
	// letters or more.
	const tokenizeApproximateQuery = (value) =>
		tokenizeNormalizedText(value).filter(
			(part) => (part.length >= 3 || UNSPACED_SCRIPT_CHARACTER.test(part)) && !APPROXIMATE_HIGHLIGHT_STOP_WORDS.has(part),
		);

	const countTokenOverlap = (tokens, otherTokenSet) => {
		let overlap = 0;
		for (const token of tokens) {
			if (otherTokenSet.has(token)) overlap += 1;
		}
		return overlap;
	};

	// Which elements can hold a quote word for word, from one walk over the
	// page's text, so that the exact passes read those and not every container
	// on the page. The exact passes compare letters and digits at the very
	// least, and the text they read is the page's text nodes with whole nodes
	// left out (hidden text, footnote markers, scripts, notes). So wherever one
	// of them can match, the quote's letters read on from text node to text
	// node, with whole nodes skipped in between, and that is all this looks
	// for: which nodes are left out would take a style and a box for each. An
	// element too many costs one more look; there is never one too few.
	// "asciiOnly": for a quote whose exact passes compare only its ASCII part.
	const createQuoteFinder = (asciiOnly) => {
		const lettersOf = (value) => {
			if (!/[^\x00-\x7f]/.test(value)) return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
			// A capital "Σ" becomes "ς" or "σ" by its place in the word, which a
			// text node on its own does not show.
			return asciiOnly ? compactHighlightSearchText(value) : wideCompactHighlightSearchText(value).replace(/ς/g, "σ");
		};
		let pageLetters = null;
		const readPageLetters = () => {
			pageLetters = [];
			const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const letters = lettersOf(String(node.nodeValue || ""));
				if (letters) pageLetters.push({ node, letters });
			}
			return pageLetters;
		};
		// The elements that can hold any of these texts, or null for a text
		// without letters, which can be anywhere.
		return (texts) => {
			const holders = new Set();
			const addHolders = (first, last) => {
				let element = first.parentElement;
				while (element && !element.contains(last)) element = element.parentElement;
				for (; element && !holders.has(element); element = element.parentElement) holders.add(element);
			};
			for (const text of texts) {
				const wanted = lettersOf(text);
				if (!wanted) return null;
				const nodes = pageLetters || readPageLetters();
				// How many of the wanted letters can have been read so far, each
				// with the last node such a reading began in: every element that
				// holds an earlier beginning and the end holds that one too.
				const begun = new Map();
				nodes.forEach(({ node, letters }, index) => {
					if (letters.includes(wanted)) addHolders(node, node);
					const readOn = [];
					for (const [length, first] of begun) {
						if (letters[0] !== wanted[length]) continue;
						const total = length + letters.length;
						if (total < wanted.length ? wanted.startsWith(letters, length) : letters.startsWith(wanted.slice(length))) readOn.push([total, first]);
					}
					for (const [total, first] of readOn) {
						if (total >= wanted.length) addHolders(nodes[first].node, node);
						else begun.set(total, Math.max(first, begun.get(total) ?? 0));
					}
					for (let at = letters.indexOf(wanted[0], Math.max(0, letters.length - wanted.length + 1)); at !== -1; at = letters.indexOf(wanted[0], at + 1)) {
						if (wanted.startsWith(letters.slice(at))) begun.set(letters.length - at, index);
					}
				});
			}
			return holders;
		};
	};

	// "holders" (from the finder above): only these elements are of interest.
	const collectHighlightContainers = (queryLower, rawQuery, holders = null) => {
		const root = document.body || document.documentElement;
		const candidates = [];
		const querySearch = normalizeHighlightSearchText(rawQuery);
		const queryCompact = compactHighlightSearchText(rawQuery);
		const useCompact = queryCompact.length >= (isMathLikeHighlightQuery(rawQuery) ? 3 : 12);
		const queryTokens = tokenizeApproximateQuery(rawQuery);
		const minimumOverlap = Math.min(2, queryTokens.length);
		for (const container of root.querySelectorAll(`${ANNOTATION_CONTAINER_SELECTOR}, ${MATH_CONTAINER_SELECTOR}`)) {
			if (!(container instanceof Element)) continue;
			if (holders && !holders.has(container)) continue;
			if (!isVisible(container)) continue;
			if (isInsideExcludedAnnotationAncestor(container)) continue;
			if (container.closest('[data-onhand-highlight-kind]')) continue;
			const text = lowerText(getElementText(container));
			if (!text) continue;
			const searchText = normalizeHighlightSearchText(text);
			const compactText = compactHighlightSearchText(text);
			if (!text.includes(queryLower) && !searchText.includes(querySearch) && !(useCompact && compactText.includes(queryCompact))) {
				if (!queryTokens.length) continue;
				const containerTokens = new Set(tokenizeApproximateQuery(text));
				const overlap = countTokenOverlap(queryTokens, containerTokens);
				if (overlap < minimumOverlap) continue;
			}
			candidates.push(container);
		}
		return candidates;
	};

	// Words outside the prose containers above. Many sites set their text in
	// bare <div>s and <span>s (web apps, course sites, forms, feeds) or in
	// definition lists and labels, and a quote from there matched no container:
	// every highlight on such a page failed, however exact the quote. These are
	// the nearest block-like ancestors of that loose text, found by tag name
	// (no style lookups), for a pass that runs only once the containers above
	// held no exact match.
	const LOOSE_TEXT_BLOCK_TAGS = new Set([
		"ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BODY", "CAPTION", "DD", "DETAILS", "DIALOG", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION",
		"FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LABEL", "LEGEND", "LI", "MAIN", "NAV", "OL", "P", "PRE",
		"SECTION", "SUMMARY", "TABLE", "TBODY", "TD", "TFOOT", "TH", "THEAD", "TR", "UL",
	]);
	// Controls, code the page runs and text the reader is editing aren't prose.
	const LOOSE_TEXT_SKIPPED_ANCESTOR_SELECTOR =
		'script, style, noscript, template, head, textarea, input, select, option, button, [role="button"], svg, canvas, [contenteditable="true"], [contenteditable=""]';

	const nearestLooseTextBlock = (node) => {
		let element = node instanceof Element ? node : node?.parentElement;
		while (element && !LOOSE_TEXT_BLOCK_TAGS.has(element.tagName)) element = element.parentElement;
		return element || null;
	};

	// The page's text by nearest block-like ancestor, in document order: only
	// the text outside the prose containers, or (for hidden-text detection)
	// all of it.
	const collectLooseTextGroups = ({ includeProseContainers = false } = {}) => {
		const root = document.body || document.documentElement;
		const groups = new Map();
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		let node;
		while ((node = walker.nextNode())) {
			const value = String(node.nodeValue || "");
			if (!value.trim()) continue;
			const parent = node.parentElement;
			if (!parent || (!includeProseContainers && parent.closest(ANNOTATION_CONTAINER_SELECTOR))) continue;
			if (parent.closest(LOOSE_TEXT_SKIPPED_ANCESTOR_SELECTOR) || parent.closest(ONHAND_ANNOTATION_DOM_SELECTOR)) continue;
			const block = nearestLooseTextBlock(parent) || root;
			groups.set(block, `${groups.get(block) || ""}${value} `);
		}
		return groups;
	};

	const collectLooseTextBlocks = (queries, rawQuery, holders = null) => {
		const groups = collectLooseTextGroups();
		const queryTokens = tokenizeApproximateQuery(rawQuery);
		const minimumOverlap = Math.min(2, queryTokens.length);
		const blocks = [];
		for (const [block, text] of groups) {
			if (holders && !holders.has(block)) continue;
			// The joined text is only a cheap filter (spacing-blind where it
			// can be); the exact passes run on the block's real text map.
			const holdsQuery =
				(queries.compactQuery.length >= 4 && compactHighlightSearchText(text).includes(queries.compactQuery)) ||
				(queries.wideCompactQuery.length >= 2 && wideCompactHighlightSearchText(text).includes(queries.wideCompactQuery)) ||
				normalizeHighlightSearchText(text).includes(queries.searchQuery);
			if (!holdsQuery && (!queryTokens.length || countTokenOverlap(queryTokens, new Set(tokenizeApproximateQuery(text))) < minimumOverlap)) continue;
			if (!isVisible(block) || isInsideExcludedAnnotationAncestor(block)) continue;
			blocks.push(block);
		}
		return blocks;
	};

	// Text that is in the page but not showing (a collapsed section, an
	// inactive tab panel): the element holding the quote, or null.
	const findHiddenHighlightText = (queries, holders = null) => {
		const groups = collectLooseTextGroups({ includeProseContainers: true });
		for (const [block, text] of groups) {
			if (holders && !holders.has(block)) continue;
			const holdsQuery =
				(queries.useCompactQuery && compactHighlightSearchText(text).includes(queries.compactQuery)) ||
				(queries.useWideCompactQuery && wideCompactHighlightSearchText(text).includes(queries.wideCompactQuery)) ||
				(queries.searchQuery.length >= 12 && normalizeHighlightSearchText(text).includes(queries.searchQuery));
			if (holdsQuery && !isVisible(block)) return block;
		}
		return null;
	};

	// Containers for context-anchored recovery: the highlighted text itself has
	// drifted, so select containers by the anchor's surrounding context instead
	// of the query.
	const collectAnchorContextContainers = (compactPrefix, compactSuffix, findHolders) => {
		const root = document.body || document.documentElement;
		const candidates = [];
		const holders = [findHolders([compactPrefix]), findHolders([compactSuffix])];
		if (holders.some((elements) => !elements.size)) return candidates;
		for (const container of root.querySelectorAll(`${ANNOTATION_CONTAINER_SELECTOR}, ${MATH_CONTAINER_SELECTOR}`)) {
			if (holders.some((elements) => !elements.has(container))) continue;
			if (!isVisible(container)) continue;
			if (isInsideExcludedAnnotationAncestor(container)) continue;
			if (container.closest('[data-onhand-highlight-kind]')) continue;
			const compactText = compactHighlightSearchText(getElementText(container));
			if (!compactText.includes(compactPrefix) || !compactText.includes(compactSuffix)) continue;
			candidates.push(container);
		}
		return candidates;
	};

	// pdf.js text layers render one absolutely positioned span per text item
	// with no whitespace between spans, so a naive node walk glues wrapped
	// lines and adjacent words together while extraction (what the model
	// copies from) separates them. Geometry tells a word boundary (new line or
	// visible horizontal gap) apart from a kerning split inside one word.
	const pdfTextNodeBoundaryNeedsSpace = (previousNode, nextNode) => {
		if (!previousNode) return false;
		const previousElement = previousNode.parentElement;
		const nextElement = nextNode.parentElement;
		if (!previousElement || !nextElement || previousElement === nextElement) return false;
		const previousRect = previousElement.getBoundingClientRect();
		const nextRect = nextElement.getBoundingClientRect();
		const lineHeight = Math.max(previousRect.height, nextRect.height);
		if (!lineHeight) return true;
		if (Math.abs(nextRect.top - previousRect.top) > lineHeight / 2) return true;
		return nextRect.left - previousRect.right > lineHeight * 0.12;
	};

	// HTML text-quote anchors: each inline highlight records its matched text
	// plus ~80 chars of surrounding context so a later restore can disambiguate
	// repeated text and recover the span when the page text has drifted.
	// Mirrors the PDF anchor machinery in pdf-viewer.ts (same context length,
	// same compact-space scoring, same "context" recovery fallback name) so both
	// surfaces re-find annotations the same way.
	const HTML_ANCHOR_CONTEXT_LENGTH = 80;
	// A 1-2 char boundary coincidence is meaningless; require a real run of
	// agreeing context before trusting it over the stored occurrence.
	const HTML_ANCHOR_MIN_CONTEXT_SCORE = 6;
	// Context-anchored recovery of drifted text needs enough context on both
	// sides to make the recovered span trustworthy.
	const HTML_ANCHOR_MIN_RECOVERY_CONTEXT = 6;

	const collectAnchorMatchIndices = (haystack, needle) => {
		const indices = [];
		if (!needle) return indices;
		let from = 0;
		for (;;) {
			const index = haystack.indexOf(needle, from);
			if (index === -1) break;
			indices.push(index);
			from = index + Math.max(needle.length, 1);
		}
		return indices;
	};

	const anchorCommonSuffixLength = (a, b) => {
		let i = a.length - 1;
		let j = b.length - 1;
		let count = 0;
		while (i >= 0 && j >= 0 && a[i] === b[j]) {
			i -= 1;
			j -= 1;
			count += 1;
		}
		return count;
	};

	const anchorCommonPrefixLength = (a, b) => {
		let i = 0;
		while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
		return i;
	};

	// How well the text around a candidate match position agrees with the
	// anchor's stored prefix/suffix. Compared in compact (alphanumeric) space so
	// punctuation and whitespace drift never sinks the score. Higher = better.
	const scoreAnchorContextAt = (haystack, startIndex, matchLength, compactPrefix, compactSuffix) => {
		let score = 0;
		if (compactPrefix) {
			const before = compactHighlightSearchText(haystack.slice(Math.max(0, startIndex - HTML_ANCHOR_CONTEXT_LENGTH), startIndex));
			score += anchorCommonSuffixLength(before, compactPrefix);
		}
		if (compactSuffix) {
			const after = compactHighlightSearchText(haystack.slice(startIndex + matchLength, startIndex + matchLength + HTML_ANCHOR_CONTEXT_LENGTH));
			score += anchorCommonPrefixLength(after, compactSuffix);
		}
		return score;
	};

	const extractHighlightAnchorContext = (text, startIndex, matchLength) => {
		const prefix = text.slice(Math.max(0, startIndex - HTML_ANCHOR_CONTEXT_LENGTH), startIndex).trim();
		const suffix = text.slice(startIndex + matchLength, startIndex + matchLength + HTML_ANCHOR_CONTEXT_LENGTH).trim();
		if (!prefix && !suffix) return null;
		const context = {};
		if (prefix) context.prefix = prefix;
		if (suffix) context.suffix = suffix;
		return context;
	};

	const parseHtmlHighlightAnchor = (anchor) => {
		if (!anchor || typeof anchor !== "object") return null;
		if (anchor.surface && anchor.surface !== "html") return null;
		const quote = anchor.textQuote && typeof anchor.textQuote === "object" ? anchor.textQuote : anchor;
		const exact = normalizeText(String(quote.exact || ""));
		const prefix = normalizeText(String(quote.prefix || ""));
		const suffix = normalizeText(String(quote.suffix || ""));
		if (!prefix && !suffix) return null;
		return {
			exact,
			prefix,
			suffix,
			compactPrefix: compactHighlightSearchText(prefix),
			compactSuffix: compactHighlightSearchText(suffix),
			occurrence: Math.max(1, Number(anchor.occurrence || 1) || 1),
		};
	};

	const readHighlightAnchorAttribute = (element) => {
		try {
			const parsed = JSON.parse(element.getAttribute("data-onhand-anchor") || "null");
			return parsed && typeof parsed === "object" ? parsed : null;
		} catch {
			return null;
		}
	};

	const applyHighlightAnchorAttributes = (element, matchedText, options = {}) => {
		if (!options.anchorContext) return;
		const exact = normalizeText(matchedText).slice(0, 500);
		if (!exact) return;
		const textQuote = { exact };
		if (options.anchorContext.prefix) textQuote.prefix = String(options.anchorContext.prefix).slice(0, 200);
		if (options.anchorContext.suffix) textQuote.suffix = String(options.anchorContext.suffix).slice(0, 200);
		element.setAttribute("data-onhand-matched-text", exact);
		element.setAttribute(
			"data-onhand-anchor",
			JSON.stringify({
				surface: "html",
				textQuote,
				occurrence: Math.max(1, Number(options.anchorOccurrence || 1) || 1),
			}),
		);
	};

	// The ordered exact-match projections highlightText scans. Shared between
	// the legacy Nth-occurrence scan and the anchored (context-scored) pass so
	// both see identical match surfaces.
	const buildExactHighlightModes = (mappedText, queries) => [
		{
			text: mappedText.lowerText,
			positions: mappedText.positions,
			query: queries.normalizedQuery,
			fallback: null,
		},
		{
			text: mappedText.searchText,
			positions: mappedText.searchPositions,
			query: queries.searchQuery,
			fallback: "normalized-text",
		},
		...(queries.citationStrippedQuery && queries.citationStrippedQuery !== queries.searchQuery
			? [
					{
						text: mappedText.searchText,
						positions: mappedText.searchPositions,
						query: queries.citationStrippedQuery,
						fallback: "citation-stripped-text",
					},
				]
			: []),
		...(queries.useCompactQuery
			? [
					{
						text: mappedText.compactText,
						positions: mappedText.compactPositions,
						query: queries.compactQuery,
						fallback: queries.compactFallback,
					},
				]
			: []),
		...(queries.useCompactQuery && queries.citationStrippedCompactQuery && queries.citationStrippedCompactQuery !== queries.compactQuery
			? [
					{
						text: mappedText.compactText,
						positions: mappedText.compactPositions,
						query: queries.citationStrippedCompactQuery,
						fallback: "citation-stripped-compact-text",
					},
				]
			: []),
		// The same two punctuation-tolerant passes for a quote in a script the
		// ASCII projection drops.
		...(queries.useWideCompactQuery
			? [
					{
						text: mappedText.wideCompactText,
						positions: mappedText.wideCompactPositions,
						query: queries.wideCompactQuery,
						fallback: queries.compactFallback,
					},
				]
			: []),
		...(queries.useWideCompactQuery && queries.citationStrippedWideCompactQuery && queries.citationStrippedWideCompactQuery !== queries.wideCompactQuery
			? [
					{
						text: mappedText.wideCompactText,
						positions: mappedText.wideCompactPositions,
						query: queries.citationStrippedWideCompactQuery,
						fallback: "citation-stripped-compact-text",
					},
				]
			: []),
	];

	const buildNormalizedTextMap = (textNodes, options = {}) => {
		const positions = [];
		let text = "";
		let pendingSpace = null;
		let hasContent = false;
		let previousNode = null;
		// A <br> renders as a line break, so text on either side never reads as
		// one word. Without this, br-separated pages (an essay whose paragraphs
		// are <br><br>) glued "[1]Actually", and sentence snapping ran through
		// the paragraph break into the previous paragraph.
		let breakWalker = null;
		const lineBreakBetween = (fromNode, toNode) => {
			const doc = toNode?.ownerDocument;
			if (!fromNode || !doc) return false;
			breakWalker ||= doc.createTreeWalker(doc.documentElement, 1 | 4);
			breakWalker.currentNode = fromNode;
			for (let steps = 0; steps < 12; steps += 1) {
				const next = breakWalker.nextNode();
				if (!next || next === toNode) return false;
				if (next.nodeName === "BR") return true;
				// So does the whitespace between two inline elements
				// ("<b>one</b> <i>two</i>"): that text node holds nothing else, so
				// it is not among the nodes being mapped, and without this the
				// words on either side glued ("onetwo") and matched only loosely.
				if (next.nodeType === 3 && next.nodeValue && !next.nodeValue.trim()) return true;
			}
			return false;
		};

		for (const node of textNodes) {
			const value = String(node.nodeValue || "");
			if (hasContent && !pendingSpace && previousNode && !/^\s/.test(value) && lineBreakBetween(previousNode, node)) {
				pendingSpace = { node, offset: 0, endOffset: 0 };
			}
			if (options.pdfNodeBoundaries && hasContent && !pendingSpace && pdfTextNodeBoundaryNeedsSpace(previousNode, node)) {
				pendingSpace = { node, offset: 0, endOffset: 0 };
			}
			// Loose text is mapped a block at a time, and that block can hold
			// other blocks ("<div>Intro<p>First</p><p>Second</p></div>"): text in
			// different ones reads as separate words, not "IntroFirstSecond".
			if (options.blockBoundaries && hasContent && !pendingSpace && previousNode && nearestLooseTextBlock(previousNode) !== nearestLooseTextBlock(node)) {
				pendingSpace = { node, offset: 0, endOffset: 0 };
			}
			// Whitespace-only nodes between cells are dropped, so adjacent cells
			// would glue ("years15 mcg"); read a cell boundary as a space.
			if (
				options.tableCellBoundaries &&
				hasContent &&
				!pendingSpace &&
				previousNode?.parentElement?.closest("td, th") !== node.parentElement?.closest("td, th")
			) {
				pendingSpace = { node, offset: 0, endOffset: 0 };
			}
			previousNode = node;
			for (let offset = 0; offset < value.length; ) {
				const character = String.fromCodePoint(value.codePointAt(offset));
				const position = { node, offset, endOffset: offset + character.length };
				if (/\s/.test(character)) {
					if (hasContent && !pendingSpace) {
						pendingSpace = position;
					}
					offset += character.length;
					continue;
				}

				if (pendingSpace) {
					text += " ";
					positions.push(pendingSpace);
					pendingSpace = null;
				}

				text += character;
				for (let unit = 0; unit < character.length; unit += 1) {
					positions.push(position);
				}
				hasContent = true;
				offset += character.length;
			}
		}

		const searchProjection = buildSearchProjection(text, positions);
		// Built on first use: only a quote with letters outside ASCII reads it.
		let wideCompact = null;
		const getWideCompact = () => (wideCompact ||= buildWideCompactProjection(searchProjection.searchText, searchProjection.searchPositions));
		return {
			text,
			lowerText: text.toLowerCase(),
			positions,
			searchText: searchProjection.searchText,
			searchPositions: searchProjection.searchPositions,
			compactText: searchProjection.compactText,
			compactPositions: searchProjection.compactPositions,
			get wideCompactText() {
				return getWideCompact().text;
			},
			get wideCompactPositions() {
				return getWideCompact().positions;
			},
		};
	};

	const buildSegmentRanges = (mappedText) => {
		const ranges = [];
		const text = String(mappedText?.text || "");
		let start = 0;
		for (let index = 0; index < text.length; index += 1) {
			const character = text[index];
			if (![".", "!", "?", ";", ":", "。", "！", "？", "；", "：", "؟", "۔", "।"].includes(character)) continue;
			const end = index + 1;
			if (end > start) ranges.push([start, end]);
			start = end;
			while (start < text.length && /\s/.test(text[start])) start += 1;
		}
		if (start < text.length) ranges.push([start, text.length]);
		return ranges.filter(([segmentStart, segmentEnd]) => segmentEnd - segmentStart >= 12);
	};

	const buildSearchTokenRanges = (mappedText) => {
		const positionToTextIndex = new Map();
		(mappedText.positions || []).forEach((position, index) => {
			if (position && !positionToTextIndex.has(position)) positionToTextIndex.set(position, index);
		});
		const tokens = [];
		for (const { token, start, end } of scanSearchTokens(mappedText.searchText)) {
			if (token.length < 2) continue;
			const startPosition = mappedText.searchPositions?.[start];
			const endPosition = mappedText.searchPositions?.[end - 1];
			const startIndex = positionToTextIndex.get(startPosition);
			const endIndex = positionToTextIndex.get(endPosition);
			if (!Number.isFinite(startIndex) || !Number.isFinite(endIndex)) continue;
			tokens.push({
				token,
				startIndex,
				// Past the whole last character, which is two units when astral.
				endIndex: endIndex + Math.max(1, (endPosition?.endOffset ?? 0) - (endPosition?.offset ?? 0)),
			});
		}
		return tokens;
	};

	// A fuzzy match must read like the quote, not just share its words. On
	// Wikipedia's Fourier page, "The Fourier transform of an integrable
	// function f(x) is defined by" (a paraphrase) marked "defined. But for a
	// square-integrable function the Fourier transform" in another section:
	// every word present, backwards, across a sentence break. A match passes
	// when most of the quote reads in order in it, or most of it reads in
	// order in the quote (a quote glued across two blocks still matches its
	// first part). Replayed on 97 earlier fuzzy matches, this dropped 21: 18
	// in the wrong place (an amendment's text matched to a summary of it, a
	// Shanghai Tower table row to "Shanghai World Financial Center"), 3 near
	// the right place that now fail and get retried.
	const orderedSharedTokenCount = (leftTokens, rightTokens) => {
		let previous = new Array(rightTokens.length + 1).fill(0);
		for (const token of leftTokens) {
			const current = [0];
			for (let index = 0; index < rightTokens.length; index += 1) {
				current.push(token === rightTokens[index] ? previous[index] + 1 : Math.max(previous[index + 1], current[index]));
			}
			previous = current;
		}
		return previous[rightTokens.length];
	};
	// A sentence end followed by the start of another: Latin-style punctuation
	// before a capital (or a letter of a script without case), or the full
	// stops of Chinese and Japanese, Arabic, Urdu and Hindi before more text.
	const SENTENCE_BREAK_PATTERN = /[.!?]["'”’»)\]]*\s+["'“‘«(]?[\p{Lu}\p{Lo}]|[。！？؟۔।]["'”’」』）)\]]*\s*[\p{L}\p{N}"'“‘「『（(]/u;
	const approximateCandidateReadsLikeQuery = (queryTokens, query, candidateText) => {
		if (SENTENCE_BREAK_PATTERN.test(candidateText) && !SENTENCE_BREAK_PATTERN.test(String(query || ""))) return false;
		if (queryTokens.length < 4) return true;
		const candidateTokens = tokenizeApproximateQuery(candidateText);
		if (!candidateTokens.length) return false;
		const shared = orderedSharedTokenCount(queryTokens, candidateTokens);
		return shared / queryTokens.length >= 0.6 || (shared >= 3 && shared / candidateTokens.length >= 0.6);
	};

	const findBestTokenWindowHighlightRange = (mappedText, query) => {
		const queryTokens = tokenizeApproximateQuery(query);
		if (queryTokens.length < 2) return null;
		const queryTokenSet = new Set(queryTokens);
		const primaryToken = queryTokens[0] || null;
		const pageTokens = buildSearchTokenRanges(mappedText).filter((entry) => entry.token.length >= 2);
		if (!pageTokens.length) return null;

		// A sentence in an unspaced script is one two-character piece per
		// character, far more pieces than a spaced sentence has words, so its
		// window is wider. Windows there start only on a piece of the quote: a
		// window that starts on another piece always scores below the one that
		// starts at its first match, and skipping it keeps long pages fast.
		const unspacedQuery = queryTokens.some((token) => UNSPACED_SCRIPT_CHARACTER.test(token));
		const maxWindowTokens = unspacedQuery ? Math.min(240, queryTokens.length + 10) : Math.min(32, Math.max(8, queryTokens.length + 10));
		let best = null;
		for (let startTokenIndex = 0; startTokenIndex < pageTokens.length; startTokenIndex += 1) {
			if (unspacedQuery && !queryTokenSet.has(pageTokens[startTokenIndex].token)) continue;
			const matched = new Set();
			for (let endTokenIndex = startTokenIndex; endTokenIndex < pageTokens.length && endTokenIndex < startTokenIndex + maxWindowTokens; endTokenIndex += 1) {
				const token = pageTokens[endTokenIndex].token;
				if (queryTokenSet.has(token)) matched.add(token);
				if (!matched.size) continue;
				const windowTokenCount = endTokenIndex - startTokenIndex + 1;
				const overlap = matched.size;
				const coverage = overlap / queryTokens.length;
				const density = overlap / Math.max(windowTokenCount, 1);
				const hasPrimary = Boolean(primaryToken && matched.has(primaryToken));
				if (overlap < Math.min(3, queryTokens.length) && coverage < 0.7) continue;
				if (!hasPrimary && coverage < 0.75) continue;
				const startIndex = pageTokens[startTokenIndex].startIndex;
				const endIndex = pageTokens[endTokenIndex].endIndex;
				const text = mappedText.text.slice(startIndex, endIndex).trim();
				if (text.length < (unspacedQuery ? 4 : 12)) continue;
				const score = overlap * 150 + coverage * 80 + density * 45 + (hasPrimary ? 25 : 0) - text.length * 0.015;
				if ((!best || score > best.score) && approximateCandidateReadsLikeQuery(queryTokens, query, text)) {
					best = { startIndex, endIndex, overlap, coverage, score, text };
				}
			}
		}
		return best;
	};

	const findBestApproximateHighlightRange = (mappedText, query) => {
		const queryTokens = tokenizeApproximateQuery(query);
		if (queryTokens.length < 2) return null;
		let best = findBestTokenWindowHighlightRange(mappedText, query);
		const primaryToken = queryTokens[0] || null;

		for (const [startIndex, endIndex] of buildSegmentRanges(mappedText)) {
			const segmentText = mappedText.text.slice(startIndex, endIndex).trim();
			if (!segmentText) continue;
			const segmentTokens = tokenizeApproximateQuery(segmentText);
			if (!segmentTokens.length) continue;
			const segmentTokenSet = new Set(segmentTokens);
			if (primaryToken && !segmentTokenSet.has(primaryToken)) continue;
			const overlap = countTokenOverlap(queryTokens, segmentTokenSet);
			if (overlap === 0) continue;
			const coverage = overlap / queryTokens.length;
			const density = overlap / Math.max(segmentTokens.length, 1);
			const score = overlap * 120 + coverage * 40 + density * 15 - segmentText.length * 0.02;
			if ((!best || score > best.score) && approximateCandidateReadsLikeQuery(queryTokens, query, segmentText)) {
				best = { startIndex, endIndex, overlap, coverage, score, text: segmentText };
			}
		}

		if (!best) return null;
		const minimumOverlap = Math.min(3, queryTokens.length);
		if (best.overlap < minimumOverlap && best.coverage < 0.6) return null;
		return best;
	};

	// The elements that can hold a fuzzy match, by the least such a match needs
	// above: three of the quote's words or most of them, and its first word or
	// three quarters of them. "findHolders" says where each word can be.
	const findNearQuoteHolders = (query, findHolders) => {
		const queryTokens = tokenizeApproximateQuery(query);
		if (queryTokens.length < 2) return new Set();
		const holdersByToken = new Map(queryTokens.map((token) => [token, null]));
		for (const token of holdersByToken.keys()) holdersByToken.set(token, findHolders([token]));
		const canHold = (element, token) => holdersByToken.get(token)?.has(element) ?? true;
		return {
			has(element) {
				const overlap = queryTokens.filter((token) => canHold(element, token)).length;
				const coverage = overlap / queryTokens.length;
				return (overlap >= Math.min(3, queryTokens.length) || coverage >= 0.6) && (canHold(element, queryTokens[0]) || coverage >= 0.75);
			},
		};
	};

	// An engine draws a formula only when it finds it whole in one text node. A
	// mark that begins or ends inside raw TeX would split it, and the reader would
	// never see that formula drawn. So the mark takes the whole formula in.
	const RAW_FORMULA = /\\\([^]*?\\\)|\\\[[^]*?\\\]|\\begin\{(\w+\*?)\}[^]*?\\end\{\1\}|\$\$[^]*?\$\$/g;
	const takeInRawFormulas = (range) => {
		// A shell's "$$" can stand on both sides of a few words or of a sentence.
		const isFormula = (tex) => {
			const inner = tex.replace(/^\$\$|\$\$$/g, "");
			if (!isMathLikeHighlightQuery(inner) && /\p{L}{2}/u.test(inner)) return false;
			// The words of a command or in an index ("P_{total}") are no sentence.
			return !isProseDominantHighlightQuery(inner.replace(/\\[a-z]+\*?(?:\{[^{}]*\})?|[_^]\{[^{}]*\}/gi, " "));
		};
		const formulaAround = (node, offset) => {
			if (node.nodeType !== Node.TEXT_NODE || node.parentElement?.closest("pre, code")) return null;
			for (const { 0: tex, index } of node.data.matchAll(RAW_FORMULA)) {
				if (offset <= index) return null;
				if (offset < index + tex.length) return isFormula(tex) ? { start: index, end: index + tex.length } : null;
			}
			return null;
		};
		// A mark that took a formula in can hold where another quote begins or ends:
		// that quote's mark goes around it, for one cut in two would be there twice.
		const markAround = (node, otherEnd) => {
			let outermost = null;
			for (let mark = node.parentElement; mark; mark = mark.parentElement) {
				if (mark.hasAttribute("data-onhand-quote") && !mark.contains(otherEnd)) outermost = mark;
			}
			return outermost;
		};
		const { startContainer, startOffset, endContainer, endOffset } = range;
		const first = formulaAround(startContainer, startOffset);
		const last = formulaAround(endContainer, endOffset);
		const markBefore = markAround(startContainer, endContainer);
		const markAfter = markAround(endContainer, startContainer);
		if (!first && !last && !markBefore && !markAfter) return null;
		const whole = range.cloneRange();
		if (markBefore) whole.setStartBefore(markBefore);
		else if (first) whole.setStart(startContainer, first.start);
		if (markAfter) whole.setEndAfter(markAfter);
		else if (last) whole.setEnd(endContainer, last.end);
		return whole;
	};

	// A mark that took a formula in is still the mark of its quote: two quotes from
	// one formula are two marks, and each is saved and found again by its own words.
	const getMarkText = (mark) => mark.getAttribute("data-onhand-quote") || getElementText(mark);

	const wrapRangeInHighlight = (range, annotationId) => {
		const highlight = document.createElement("span");
		highlight.setAttribute("data-onhand-highlight-kind", "inline");
		highlight.setAttribute("data-onhand-annotation-id", annotationId);
		applyAnnotationThemeToElement(highlight);
		try {
			range.surroundContents(highlight);
		} catch {
			const fragment = range.extractContents();
			highlight.appendChild(fragment);
			range.insertNode(highlight);
		}
		return highlight;
	};

	const getListItemAncestorsForNode = (node) => {
		const element = node instanceof Element ? node : node?.parentElement;
		const ancestors = [];
		for (let current = element; current && current !== document.body; current = current.parentElement) {
			if (current instanceof HTMLLIElement) ancestors.push(current);
		}
		return ancestors;
	};

	const getSharedListItemForRange = (range) => {
		const startItems = getListItemAncestorsForNode(range.startContainer);
		const endItems = getListItemAncestorsForNode(range.endContainer);
		for (const item of startItems) {
			if (endItems.includes(item)) return item;
		}
		return null;
	};

	const rangeIncludesListStructure = (range) => {
		try {
			return Boolean(range.cloneContents()?.querySelector?.("ol, ul, li"));
		} catch {
			return false;
		}
	};

	// A range that crosses block boundaries (e.g. a forum comment's header row
	// plus its body) must not get an inline span wrap: the span's inline box
	// fragments around the block children and its empty painted fragments show
	// up as thin highlight slivers flanking the content.
	const rangeIncludesBlockStructure = (range) => {
		try {
			return Boolean(
				range
					.cloneContents()
					// No <br> here: a range spanning a soft line break inside one
					// paragraph is still inline content and wraps cleanly; promoting
					// it would wash the whole container over a two-line phrase.
					?.querySelector?.("div, p, table, tbody, tr, td, th, section, article, blockquote, pre, h1, h2, h3, h4, h5, h6"),
			);
		} catch {
			return false;
		}
	};

	const findBlockRangeHighlightElement = (range) => {
		if (!rangeIncludesBlockStructure(range)) return null;
		const common =
			range.commonAncestorContainer instanceof Element
				? range.commonAncestorContainer
				: range.commonAncestorContainer?.parentElement;
		let container = common;
		while (container && container !== document.body) {
			const display = window.getComputedStyle(container).display;
			if (display !== "inline" && display !== "inline-block" && display !== "contents") break;
			container = container.parentElement;
		}
		if (!(container instanceof Element) || container === document.body || !isVisible(container)) return null;
		// A shared container much larger than the match means the range straddles
		// unrelated siblings; keep the old behavior rather than washing a huge
		// region gold.
		const containerTextLength = getElementText(container).length;
		const rangeTextLength = String(range.toString() || "").length;
		if (containerTextLength > Math.max(1600, rangeTextLength * 4)) return null;
		return container;
	};

		const findStructuredRangeHighlightElement = (range) => {
			if (!rangeIncludesListStructure(range)) return null;
			const sharedListItem = getSharedListItemForRange(range);
			if (sharedListItem && isVisible(sharedListItem)) return sharedListItem;
			const common =
			range.commonAncestorContainer instanceof Element
				? range.commonAncestorContainer
				: range.commonAncestorContainer?.parentElement;
			const listContainer = common?.closest?.("li, ol, ul") || common?.querySelector?.("li, ol, ul") || null;
			return listContainer instanceof Element && isVisible(listContainer) ? listContainer : null;
		};

		const findMathHighlightTargetForElement = (element) => {
			if (!(element instanceof Element)) return null;
			let mathElement = element.matches?.(MATH_CONTAINER_SELECTOR) ? element : element.closest?.(MATH_CONTAINER_SELECTOR);
			// KaTeX, MathJax and Wikipedia keep a visually hidden MathML copy for
			// screen readers inside their visible container; a mark on that copy
			// shows nothing.
			const renderedContainer = mathElement?.closest?.(".katex, mjx-container, .MathJax, .mwe-math-element");
			if (renderedContainer instanceof Element) mathElement = renderedContainer;
			if (!(mathElement instanceof Element) || !isVisible(mathElement)) return null;
			const displayTarget = mathElement.closest?.(DISPLAY_MATH_HIGHLIGHT_TARGET_SELECTOR);
			const target = displayTarget instanceof Element ? displayTarget : mathElement;
			if (target.closest?.("[data-onhand-highlight-kind]")) return null;
			return isVisible(target) ? target : mathElement;
		};

		const findMathHighlightElementForRange = (range, rawQuery) => {
			const common =
				range.commonAncestorContainer instanceof Element
					? range.commonAncestorContainer
					: range.commonAncestorContainer?.parentElement;
			const candidates = [];
			const consider = (element) => {
				const target = findMathHighlightTargetForElement(element);
				if (!target || candidates.includes(target)) return;
				try {
					if (range.intersectsNode(target)) candidates.push(target);
				} catch {
					candidates.push(target);
				}
			};
			const startElement = range.startContainer instanceof Element ? range.startContainer : range.startContainer?.parentElement;
			const endElement = range.endContainer instanceof Element ? range.endContainer : range.endContainer?.parentElement;
			consider(startElement);
			consider(endElement);
			if (common instanceof Element) {
				if (common.matches?.(MATH_CONTAINER_SELECTOR)) consider(common);
				for (const element of Array.from(common.querySelectorAll?.(MATH_CONTAINER_SELECTOR) || [])) {
					try {
						if (range.intersectsNode(element)) consider(element);
					} catch {
						consider(element);
					}
				}
			}
			if (!candidates.length) return null;
			if (!isMathLikeHighlightQuery(rawQuery) || isProseDominantHighlightQuery(rawQuery)) {
				const sharedListItem = getSharedListItemForRange(range);
				if (sharedListItem && isVisible(sharedListItem)) return sharedListItem;
				const container = common?.closest?.(ANNOTATION_CONTAINER_SELECTOR);
				if (container instanceof Element && isVisible(container)) return container;
				if (isProseDominantHighlightQuery(rawQuery)) return null;
			}
			return candidates
				.map((element) => ({ element, rect: element.getBoundingClientRect() }))
				.sort((left, right) => {
					const leftArea = Math.max(0, left.rect.width) * Math.max(0, left.rect.height);
					const rightArea = Math.max(0, right.rect.width) * Math.max(0, right.rect.height);
					return rightArea - leftArea;
				})[0]?.element || candidates[0];
		};

		const findNoteForAnnotation = (annotationId) => {
			const note = document.querySelector(`[data-onhand-note-for="${attrEscape(annotationId)}"]`);
			return note instanceof Element ? note : null;
		};

	const buildAnnotationResult = (annotationElement, rawQuery, options = {}) => {
		const annotationId = String(annotationElement.getAttribute("data-onhand-annotation-id") || "");
		const kind = String(annotationElement.getAttribute("data-onhand-highlight-kind") || "inline");
		return {
			annotationId,
			kind,
			matchedText: getMarkText(annotationElement).slice(0, 500) || normalizeText(rawQuery),
			container: summarizeElement(findAnnotationContainer(annotationElement)),
			rect: rectToObject(annotationElement.getBoundingClientRect()),
			scrollY: window.scrollY,
			approximate: Boolean(options.approximate),
			fallback: options.fallback || undefined,
			reusedExisting: Boolean(options.reusedExisting),
			anchor: readHighlightAnchorAttribute(annotationElement) || undefined,
		};
	};

	const findExistingAnnotationByText = (rawQuery, occurrence = 1) => {
		const normalizedQuery = lowerText(rawQuery);
		const searchQuery = normalizeHighlightSearchText(rawQuery);
		const compactQuery = compactHighlightSearchText(rawQuery);
		const useCompactQuery = compactQuery.length >= (isMathLikeHighlightQuery(rawQuery) ? 3 : 12);
		if (!normalizedQuery && !searchQuery && !compactQuery) return null;
		let matchIndex = 0;
		for (const annotationElement of Array.from(document.querySelectorAll("[data-onhand-highlight-kind]"))) {
			if (!isVisible(annotationElement)) continue;
			const text = getMarkText(annotationElement);
			if (!text) continue;
			const lower = lowerText(text);
			const searchText = normalizeHighlightSearchText(text);
			const compactText = compactHighlightSearchText(text);
			let fallback = "existing-annotation";
			let matched = lower.includes(normalizedQuery);
			if (!matched && searchQuery && searchText.includes(searchQuery)) {
				matched = true;
				fallback = "existing-normalized-text";
			}
			if (!matched && useCompactQuery && compactText.includes(compactQuery)) {
				matched = true;
				fallback = isMathLikeHighlightQuery(rawQuery) ? "existing-compact-math-text" : "existing-compact-text";
			}
			if (!matched) continue;
			matchIndex += 1;
			if (matchIndex === occurrence) return { annotationElement, fallback };
		}
		return null;
	};

	const ensureElementInViewport = async (element, block = "center") => {
		if (!(element instanceof Element)) return;
		const findScrollContainer = () => {
			for (let current = element.parentElement; current && current !== document.body; current = current.parentElement) {
				const style = getComputedStyle(current);
				const canScrollY = /(auto|scroll|overlay)/.test(style.overflowY) && current.scrollHeight > current.clientHeight + 1;
				const canScrollX = /(auto|scroll|overlay)/.test(style.overflowX) && current.scrollWidth > current.clientWidth + 1;
				if (canScrollY || canScrollX) return current;
			}
			return document.scrollingElement || document.documentElement || document.body;
		};
		await waitForLayout();
		const margin = 24;
		const html = document.documentElement;
		const body = document.body;
		const previousHtmlScrollBehavior = html?.style?.scrollBehavior || "";
		const previousBodyScrollBehavior = body?.style?.scrollBehavior || "";
		if (html?.style) html.style.scrollBehavior = "auto";
		if (body?.style) body.style.scrollBehavior = "auto";
		try {
			// Wall-clock deadline, not just an attempt cap: on a page that never
			// converges (unrendered tab with zero viewport, oscillating scroll
			// containers), six throttled waits alone can exceed the whole 6s
			// annotation command budget. The scroll correction has been applied by
			// then; further settling is cosmetic.
			const deadline = Date.now() + 1500;
			for (let attempt = 0; attempt < 6; attempt += 1) {
				const rect = element.getBoundingClientRect();
				if (rect.top >= margin && rect.bottom <= window.innerHeight - margin && rect.left >= 0 && rect.right <= window.innerWidth) return;

				let desiredTop = Math.round((window.innerHeight - rect.height) / 2);
				if (block === "start") desiredTop = margin;
				if (block === "end") desiredTop = window.innerHeight - rect.height - margin;
				desiredTop = Math.max(margin, Math.min(desiredTop, window.innerHeight - margin));

				let deltaX = 0;
				if (rect.left < margin) deltaX = rect.left - margin;
				if (rect.right > window.innerWidth - margin) deltaX = rect.right - window.innerWidth + margin;
				const deltaY = rect.top - desiredTop;
				const scroller = findScrollContainer();
				if (scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body) {
					window.scrollBy(deltaX, deltaY);
				} else {
					scroller.scrollTop += deltaY;
					scroller.scrollLeft += deltaX;
				}
				if (Date.now() >= deadline) return;
				await waitForLayout(500);
			}
		} finally {
			if (html?.style) html.style.scrollBehavior = previousHtmlScrollBehavior;
			if (body?.style) body.style.scrollBehavior = previousBodyScrollBehavior;
		}
	};

	const removeNotesForAnnotation = (annotationId) => {
		let removed = 0;
		for (const note of Array.from(document.querySelectorAll(`[data-onhand-note-for="${attrEscape(annotationId)}"]`))) {
			note.remove();
			removed += 1;
		}
		return removed;
	};

	const removeAnnotations = (annotationIds) => {
		const ids = Array.from(
			new Set(
				(Array.isArray(annotationIds) ? annotationIds : [annotationIds])
					.map((id) => String(id || "").trim())
					.filter(Boolean),
			),
		);
		let removedCount = 0;
		for (const annotationId of ids) {
			let removedThis = false;
			for (const element of Array.from(document.querySelectorAll(annotationSelector(annotationId)))) {
				const kind = element.getAttribute("data-onhand-highlight-kind");
				if (kind === "pdf") {
					removedThis = removePdfOverlayAnnotation(element) || removedThis;
					continue;
				}
				if (kind === "block") {
					element.removeAttribute("data-onhand-highlight-kind");
					element.removeAttribute("data-onhand-annotation-id");
					element.removeAttribute("data-onhand-theme");
					removedThis = true;
					continue;
				}
				if (kind === "inline") {
					const parent = element.parentNode;
					if (!parent) continue;
					while (element.firstChild) parent.insertBefore(element.firstChild, element);
					parent.removeChild(element);
					parent.normalize?.();
					removedThis = true;
				}
			}
			if (removeNotesForAnnotation(annotationId) > 0) removedThis = true;
			getPdfAnnotationRegistry().delete(annotationId);
			if (removedThis) removedCount += 1;
		}
		if (!removedCount) throw new Error(`No annotation found with id: ${ids.join(", ") || "(blank)"}`);
		return { removedCount, requestedCount: ids.length };
	};

	const clearAnnotations = () => {
		getPdfAnnotationRegistry().clear();
		let clearedNotes = 0;
		for (const note of Array.from(document.querySelectorAll('[data-onhand-note-kind="card"]'))) {
			note.remove();
			clearedNotes += 1;
		}

		let clearedInline = 0;
		for (const highlight of Array.from(document.querySelectorAll('span[data-onhand-highlight-kind="inline"]'))) {
			const parent = highlight.parentNode;
			if (!parent) continue;
			while (highlight.firstChild) {
				parent.insertBefore(highlight.firstChild, highlight);
			}
			parent.removeChild(highlight);
			parent.normalize?.();
			clearedInline += 1;
		}

		let clearedBlock = 0;
		for (const element of Array.from(document.querySelectorAll('[data-onhand-highlight-kind="block"]'))) {
			element.removeAttribute("data-onhand-highlight-kind");
			element.removeAttribute("data-onhand-annotation-id");
			element.removeAttribute("data-onhand-theme");
			clearedBlock += 1;
		}

			let clearedPdf = 0;
			for (const element of Array.from(document.querySelectorAll('[data-onhand-highlight-kind="pdf"]'))) {
				element.remove();
				clearedPdf += 1;
			}
			let clearedPdfSegments = 0;
			for (const element of Array.from(document.querySelectorAll('[data-onhand-pdf-segment-kind="highlight"]'))) {
				element.remove();
				clearedPdfSegments += 1;
			}
			for (const layer of Array.from(document.querySelectorAll("[data-onhand-pdf-overlay-layer]"))) {
				if (!layer.querySelector('[data-onhand-highlight-kind="pdf"], [data-onhand-pdf-segment-kind="highlight"], [data-onhand-note-kind="card"]')) {
					layer.remove();
				}
			}

			return {
			clearedNotes,
				clearedInline,
				clearedBlock,
				clearedPdf,
				clearedPdfSegments,
				clearedTotal: clearedNotes + clearedInline + clearedBlock + clearedPdf + clearedPdfSegments,
			};
		};

	const highlightBlockElement = async (element, rawQuery, options = {}) => {
		if (!(element instanceof Element)) return null;
		const annotationId = nextAnnotationId();
		element.setAttribute("data-onhand-highlight-kind", "block");
		element.setAttribute("data-onhand-annotation-id", annotationId);
		applyAnnotationThemeToElement(element);
		if (options.scrollIntoView !== false) {
			element.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
		}
		await waitForLayout();
		return {
			annotationId,
			kind: "block",
			matchedText: getElementText(element).slice(0, 500) || normalizeText(rawQuery),
			container: summarizeElement(findAnnotationContainer(element)),
			rect: rectToObject(element.getBoundingClientRect()),
			scrollY: window.scrollY,
			approximate: Boolean(options.approximate),
			fallback: options.fallback || undefined,
		};
	};

		const highlightRange = async (range, rawQuery, options = {}) => {
			const mathElement = findMathHighlightElementForRange(range, rawQuery);
			if (mathElement) {
				return await highlightBlockElement(mathElement, rawQuery, {
					scrollIntoView: options.scrollIntoView,
					approximate: options.approximate,
					fallback: options.fallback || "math-range",
				});
			}
			const structuredElement = findStructuredRangeHighlightElement(range);
			if (structuredElement) {
				return await highlightBlockElement(structuredElement, rawQuery, {
					scrollIntoView: options.scrollIntoView,
					approximate: options.approximate,
				fallback: options.fallback,
			});
		}
		const blockRangeElement = findBlockRangeHighlightElement(range);
		if (blockRangeElement) {
			// A second block-crossing match in the same container must reuse the
			// existing annotation: re-promoting would overwrite the container's
			// annotation id and orphan any note attached to the first one.
			const existingBlockAnnotationId =
				blockRangeElement.getAttribute("data-onhand-highlight-kind") === "block"
					? blockRangeElement.getAttribute("data-onhand-annotation-id")
					: null;
			if (existingBlockAnnotationId) {
				if (options.scrollIntoView !== false) {
					blockRangeElement.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
				}
				await waitForLayout();
				return {
					annotationId: existingBlockAnnotationId,
					kind: "block",
					matchedText: getElementText(blockRangeElement).slice(0, 500) || normalizeText(rawQuery),
					container: summarizeElement(findAnnotationContainer(blockRangeElement)),
					rect: rectToObject(blockRangeElement.getBoundingClientRect()),
					scrollY: window.scrollY,
					approximate: Boolean(options.approximate),
					reusedExisting: true,
					fallback: options.fallback || "block-range",
				};
			}
			return await highlightBlockElement(blockRangeElement, rawQuery, {
				scrollIntoView: options.scrollIntoView,
				approximate: options.approximate,
				fallback: options.fallback || "block-range",
			});
		}
		const annotationId = nextAnnotationId();
		const whole = takeInRawFormulas(range);
		const quoted = document.createElement("span");
		if (whole) quoted.appendChild(range.cloneContents());
		const highlight = wrapRangeInHighlight(whole || range, annotationId);
		if (whole) highlight.setAttribute("data-onhand-quote", getElementText(quoted));
		const matchedText = getMarkText(highlight).slice(0, 500) || normalizeText(options.fallbackText || rawQuery);
		applyHighlightAnchorAttributes(highlight, matchedText, options);
		if (options.scrollIntoView !== false) {
			highlight.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
		}
		await waitForLayout();
		return {
			annotationId,
			kind: "inline",
			matchedText,
			container: summarizeElement(findAnnotationContainer(highlight)),
			rect: rectToObject(highlight.getBoundingClientRect()),
			scrollY: window.scrollY,
			approximate: Boolean(options.approximate),
			fallback: options.fallback || undefined,
			anchor: readHighlightAnchorAttribute(highlight) || undefined,
		};
	};

	const getMathElementComparableText = (element) => {
		if (!(element instanceof Element)) return "";
		const parts = [
			getElementText(element),
			element.getAttribute("aria-label"),
			element.getAttribute("data-latex"),
			element.getAttribute("data-tex"),
			element.getAttribute("alttext"),
		];
		for (const annotation of element.querySelectorAll("annotation, annotation-xml")) {
			parts.push(annotation.textContent || "");
		}
		return parts.filter(Boolean).join(" ");
	};

	const isMathTexScript = (element) => {
		if (!(element instanceof Element)) return false;
		if (element.tagName.toLowerCase() !== "script") return false;
		return /^math\/tex\b/i.test(String(element.getAttribute("type") || ""));
	};

	const findPreviousMathTexScript = (element) => {
		let current = element instanceof Element ? element : null;
		for (let index = 0; current && index < 12; index += 1) {
			current = current.previousElementSibling;
			if (!current) break;
			if (isMathTexScript(current)) return current;
			const nested = current.querySelector?.('script[type^="math/tex"]');
			if (nested instanceof Element && isMathTexScript(nested)) return nested;
		}
		return null;
	};

	const findRenderedMathTargetForScript = (script) => {
		if (!isMathTexScript(script)) return null;
		const scriptId = script.getAttribute("id") || "";
		if (scriptId) {
			const frame = document.getElementById(`${scriptId}-Frame`);
			if (frame instanceof Element && isVisible(frame)) {
				return frame.closest(".MathJax_Display, mjx-container, .katex, .math") || frame;
			}
		}
		let current = script.nextElementSibling;
		for (let index = 0; current && index < 8; index += 1) {
			if (current.matches?.(MATH_CONTAINER_SELECTOR) && isVisible(current)) return current;
			const nested = current.querySelector?.(MATH_CONTAINER_SELECTOR);
			if (nested instanceof Element && isVisible(nested)) return nested;
			current = current.nextElementSibling;
		}
		const parent = script.parentElement;
		return parent instanceof Element && isVisible(parent) ? parent : null;
	};

	const mathSourceTextsForElement = (element) => {
		if (!(element instanceof Element)) return [];
		const parts = [getMathElementComparableText(element)];
		const id = element.getAttribute("id") || element.closest?.("[id]")?.getAttribute?.("id") || "";
		const scriptId = id.endsWith("-Frame") ? id.slice(0, -"-Frame".length) : "";
		const script = scriptId ? document.getElementById(scriptId) : null;
		if (isMathTexScript(script)) parts.push(script.textContent || "");
		const previousScript = findPreviousMathTexScript(element.closest?.(".MathJax_Display, mjx-container, .katex, .math") || element);
		if (previousScript) parts.push(previousScript.textContent || "");
		return parts.filter((part, index, list) => part && list.indexOf(part) === index);
	};

	const getMathSourceTextForImage = (image) => {
		// Some pages render math as SVG/PNG images that carry their TeX or plain-math
		// source in the alt text while exposing no highlightable text nodes.
		if (!(image instanceof HTMLImageElement)) return "";
		const alt = normalizeText(image.getAttribute("alt") || "");
		if (!alt) return "";
		return /\\[a-zA-Z]+|[=≤≥≠∈∑∏∫√^_{}|]|\([^)]*\)/.test(alt) ? alt : "";
	};

	const findMathImageHighlightTarget = (image) => {
		// Prefer the dedicated math wrapper (often holding hidden MathML plus the visible
		// image) over the bare <img>, but stop at prose containers or shared wrappers.
		let target = image;
		for (let current = image.parentElement, depth = 0; current instanceof Element && depth < 4; current = current.parentElement, depth += 1) {
			if (current.matches(ANNOTATION_CONTAINER_SELECTOR)) break;
			if (getElementText(current)) break;
			if (current.querySelectorAll("img").length > 1) break;
			target = current;
		}
		return target;
	};

	const mathSourceMatchesQuery = (sourceText, rawQuery) => {
		const querySearch = normalizeMathSourceSearchText(rawQuery);
		const queryCompact = compactMathSourceSearchText(rawQuery);
		if (!queryCompact || queryCompact.length < 3) return false;
		const sourceSearch = normalizeMathSourceSearchText(sourceText);
		const sourceCompact = compactMathSourceSearchText(sourceText);
		return Boolean(
			(sourceSearch && querySearch && sourceSearch.includes(querySearch)) ||
				(sourceCompact && sourceCompact.includes(queryCompact)),
		);
	};

	const findBestMathSourceFallback = (rawQuery) => {
		if (!isMathLikeHighlightQuery(rawQuery)) return null;
		let best = null;
		const consider = (target, sourceText, score) => {
			if (!(target instanceof Element) || !isVisible(target)) return;
			if (isInsideExcludedAnnotationAncestor(target)) return;
			if (target.closest('[data-onhand-highlight-kind]')) return;
			if (!mathSourceMatchesQuery(sourceText, rawQuery)) return;
			const rect = target.getBoundingClientRect();
			const centeredScore = score - Math.abs(rect.top - window.innerHeight / 2) * 0.01;
			if (!best || centeredScore > best.score) best = { element: target, score: centeredScore };
		};

		for (const script of Array.from(document.querySelectorAll('script[type^="math/tex"]'))) {
			if (!isMathTexScript(script)) continue;
			const target = findRenderedMathTargetForScript(script);
			consider(target, script.textContent || "", 1200);
		}
		for (const image of Array.from(document.querySelectorAll("img[alt]"))) {
			const sourceText = getMathSourceTextForImage(image);
			if (!sourceText) continue;
			consider(findMathImageHighlightTarget(image), sourceText, 1100);
		}
		for (const element of Array.from(document.querySelectorAll(MATH_CONTAINER_SELECTOR))) {
			for (const sourceText of mathSourceTextsForElement(element)) {
				consider(element, sourceText, 1000);
			}
		}
		return best?.element || null;
	};

	const findBestMathBlockFallback = (rawQuery) => {
		if (!isMathLikeHighlightQuery(rawQuery)) return null;
		const root = document.body || document.documentElement;
		const querySearch = normalizeHighlightSearchText(rawQuery);
		const queryCompact = compactHighlightSearchText(rawQuery);
		const queryTokens = tokenizeApproximateQuery(rawQuery);
		let best = null;
		for (const element of root.querySelectorAll(MATH_CONTAINER_SELECTOR)) {
			if (!isVisible(element)) continue;
			if (isInsideExcludedAnnotationAncestor(element)) continue;
			if (element.closest('[data-onhand-highlight-kind]')) continue;
			const text = getMathElementComparableText(element);
			if (!text.trim()) continue;
			const searchText = normalizeHighlightSearchText(text);
			const compactText = compactHighlightSearchText(text);
			const tokenSet = new Set(tokenizeApproximateQuery(text));
			const overlap = countTokenOverlap(queryTokens, tokenSet);
			let score = overlap * 100;
			if (querySearch && searchText.includes(querySearch)) score += 500;
			if (queryCompact && compactText.includes(queryCompact)) score += 400;
			if (score <= 0) continue;
			const target = findMathHighlightTargetForElement(element);
			if (!target) continue;
			const rect = target.getBoundingClientRect();
			score -= Math.abs(rect.top - window.innerHeight / 2) * 0.01;
			if (!best || score > best.score) {
				best = { element: target, score };
			}
		}
		return best?.element || null;
	};

	// Text marked editable that nobody is editing. A published article can
	// carry contenteditable="true" on its figures and their captions, or on
	// table cells, left there by the editor it was written in (starlust.org,
	// 2026-11-30: every photo in the article body is an editable <figure> with
	// an editable <figcaption>; the sentence a chat app quoted was in one of
	// those captions and was reported as not on the page). Onhand never puts
	// its own elements inside text a reader can edit, so such a passage is
	// marked by its whole block, which only sets attributes on that block.
	// What tells it from a place where someone writes: the outermost editable
	// element is a figure, caption, cell, paragraph, list item or heading of
	// its own (editors are built on <div>s), it is short, it holds no form
	// fields, it is not inside a form or a text box by role, and the reader's
	// cursor is not in it.
	const STRAY_EDITABLE_BLOCK_TAGS = new Set(["FIGCAPTION", "CAPTION", "TD", "TH", "P", "LI", "DD", "DT", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);
	const STRAY_EDITABLE_MAX_CHARS = 1200;
	const isEditableValue = (element) => ["", "true", "plaintext-only"].includes(String(element.getAttribute("contenteditable") ?? "false").toLowerCase());
	const isStrayEditableRoot = (root) => {
		if (!(root instanceof HTMLElement) || !(root.tagName === "FIGURE" || STRAY_EDITABLE_BLOCK_TAGS.has(root.tagName))) return false;
		if (document.designMode === "on" || root.parentElement?.closest("[contenteditable]")) return false;
		if (root.querySelector("input, textarea, select")) return false;
		if (root.closest('form, [role="textbox"], [role="searchbox"], [role="combobox"], [aria-multiline="true"]')) return false;
		if (root.contains(document.activeElement)) return false;
		return (root.textContent || "").length <= STRAY_EDITABLE_MAX_CHARS;
	};

	// The block of stray editable text that holds the quote word for word, or null.
	const findStrayEditableBlockHolding = (queries) => {
		for (const root of document.querySelectorAll("[contenteditable]")) {
			if (!isEditableValue(root) || !isStrayEditableRoot(root) || !isVisible(root) || isInsideExcludedAnnotationAncestor(root)) continue;
			const textNodes = collectHighlightTextNodes(root, { includeEditable: true });
			if (!textNodes.length) continue;
			const mappedText = buildNormalizedTextMap(textNodes, { blockBoundaries: true });
			for (const mode of buildExactHighlightModes(mappedText, queries)) {
				const foundAt = mode.query ? mode.text.indexOf(mode.query) : -1;
				if (foundAt === -1) continue;
				// The caption, cell or paragraph the quote starts in; the root
				// itself when the text sits straight in it.
				let block = mode.positions[foundAt]?.node?.parentElement || root;
				while (block !== root && !STRAY_EDITABLE_BLOCK_TAGS.has(block.tagName)) block = block.parentElement || root;
				if (!root.contains(block)) block = root;
				return { host: block, fallback: mode.fallback };
			}
		}
		return null;
	};

	const highlightText = async (query, options = {}) => {
		const rawQuery = String(query ?? "").trim();
		const normalizedQuery = lowerText(rawQuery);
		if (!normalizedQuery) throw new Error("highlightText requires a non-empty query");
		const searchQuery = normalizeHighlightSearchText(rawQuery);
		const compactQuery = compactHighlightSearchText(rawQuery);
		const useCompactQuery = compactQuery.length >= (isMathLikeHighlightQuery(rawQuery) ? 3 : 12);
		const compactFallback = isMathLikeHighlightQuery(rawQuery) ? "compact-math-text" : "compact-text";
		// Readable extractions keep bracketed footnote markers ("[15]", "[note 2]")
		// while the page text map skips them, so tolerate copied text that includes
		// the markers by also matching a marker-stripped variant of the query.
		const citationStrippedRaw = rawQuery.replace(/\[\s*(?:\d{1,3}|[a-z]|note\s+\d{1,3}|citation needed|edit)\s*\]/gi, " ");
		const citationStrippedQuery = citationStrippedRaw === rawQuery ? "" : normalizeHighlightSearchText(citationStrippedRaw);
		const citationStrippedCompactQuery = citationStrippedRaw === rawQuery ? "" : compactHighlightSearchText(citationStrippedRaw);
		const wideCompactQuery = wideCompactHighlightSearchText(rawQuery);
		const useWideCompactQuery = shouldUseWideCompactQuery(wideCompactQuery);
		const citationStrippedWideCompactQuery = citationStrippedRaw === rawQuery ? "" : wideCompactHighlightSearchText(citationStrippedRaw);

		const occurrence = Math.max(1, Math.min(20, Number(options.occurrence || 1) || 1));
		const clearExisting = options.clearExisting === true;
		const scrollIntoView = options.scrollIntoView !== false;
		let exactOnly = Boolean(options.exactOnly || options.allowApproximate === false);
		const htmlAnchor = parseHtmlHighlightAnchor(options.anchor);
		const highlightQueries = {
			normalizedQuery,
			searchQuery,
			compactQuery,
			useCompactQuery,
			compactFallback,
			citationStrippedQuery,
			citationStrippedCompactQuery,
			wideCompactQuery,
			useWideCompactQuery,
			citationStrippedWideCompactQuery,
		};
		ensureAnnotationStyles();
			await waitForMathTypesetting(rawQuery);
			if (options.pdfAnchor?.surface === "pdf") {
				if (clearExisting) clearAnnotations();
				const restoredFromAnchor = await restorePdfAnchorHighlight(options.pdfAnchor, rawQuery, {
					...options,
					scrollIntoView,
				});
				if (restoredFromAnchor) return restoredFromAnchor;
			}
			const annotationSurface = getAnnotationSurfaceInfo();
			if (annotationSurface.surface === "pdf" && annotationSurface.hasTextLayer) {
				return await highlightPdfText(rawQuery, {
					...options,
				occurrence,
				clearExisting,
				scrollIntoView,
					surface: annotationSurface,
				});
			}
			// A web page that shows a PDF in an embed or frame (a course page, a
			// publisher's "PDF" page) still has words of its own, and those can be
			// marked. Only its exact words: a quote from the PDF must not land on
			// page text that merely resembles it. A page with no words of its own
			// (the browser's built-in viewer) has nothing here to mark.
			const webPageAroundPdf = annotationSurface.surface === "pdf" && isWebPageAroundPdf();
			if (annotationSurface.surface === "pdf" && !webPageAroundPdf) {
				throw new Error(
					`Unsupported PDF annotation surface: ${annotationSurface.unsupportedReason || "this PDF viewer does not expose selectable page text to Onhand yet"}`,
				);
			}
			if (webPageAroundPdf) exactOnly = true;
			if (options.reuseExisting) {
			const existing = findExistingAnnotationByText(rawQuery, occurrence);
			if (existing?.annotationElement) {
				if (scrollIntoView) {
					existing.annotationElement.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
					await ensureElementInViewport(existing.annotationElement, "center");
				} else {
					await waitForLayout();
				}
				return buildAnnotationResult(existing.annotationElement, rawQuery, {
					approximate: existing.fallback !== "existing-annotation",
					fallback: existing.fallback,
					reusedExisting: true,
				});
			}
		}
		if (clearExisting) clearAnnotations();

		const findQuoteHolders = createQuoteFinder(useCompactQuery);
		const quoteHolders = findQuoteHolders(citationStrippedQuery ? [rawQuery, citationStrippedRaw] : [rawQuery]);
		const quoteIsNowhere = quoteHolders?.size === 0;
		const exactContainers = collectHighlightContainers(normalizedQuery, rawQuery, quoteHolders);

		// Anchored pass: with a stored text-quote anchor, score every exact
		// occurrence against its prefix/suffix context and take the best-agreeing
		// one — this is what lets restore survive repeated text and page edits.
		// Falls through to the legacy Nth-occurrence scan when the context is
		// absent or matches nowhere convincingly.
		if (htmlAnchor && (htmlAnchor.compactPrefix || htmlAnchor.compactSuffix)) {
			const anchoredCandidates = [];
			for (const container of exactContainers) {
				const textNodes = collectHighlightTextNodes(container);
				if (!textNodes.length) continue;
				const mappedText = buildNormalizedTextMap(textNodes);
				for (const mode of buildExactHighlightModes(mappedText, highlightQueries)) {
					if (!mode.query || !mode.text.includes(mode.query)) continue;
					let containerBest = null;
					for (const foundAt of collectAnchorMatchIndices(mode.text, mode.query)) {
						const score = scoreAnchorContextAt(mode.text, foundAt, mode.query.length, htmlAnchor.compactPrefix, htmlAnchor.compactSuffix);
						if (score < HTML_ANCHOR_MIN_CONTEXT_SCORE) continue;
						if (!containerBest || score > containerBest.score) containerBest = { mode, foundAt, score };
					}
					if (containerBest) {
						// Nested containers surface the same DOM position twice;
						// dedupe so occurrence tie-breaking below stays honest.
						const start = containerBest.mode.positions[containerBest.foundAt];
						const duplicate = anchoredCandidates.some((candidate) => {
							const existing = candidate.mode.positions[candidate.foundAt];
							return existing && start && existing.node === start.node && existing.offset === start.offset;
						});
						if (!duplicate) anchoredCandidates.push(containerBest);
						break;
					}
				}
			}
			if (anchoredCandidates.length) {
				const bestScore = Math.max(...anchoredCandidates.map((candidate) => candidate.score));
				// Repeated rows can share identical surroundings; among the tied
				// best, honor the stored occurrence so the right copy still wins.
				const tied = anchoredCandidates.filter((candidate) => candidate.score === bestScore);
				const chosen = tied[Math.min(htmlAnchor.occurrence, tied.length) - 1];
				const start = chosen.mode.positions[chosen.foundAt];
				const end = chosen.mode.positions[chosen.foundAt + chosen.mode.query.length - 1];
				if (start && end) {
					const range = document.createRange();
					range.setStart(start.node, start.offset);
					range.setEnd(end.node, getRangeEndOffset(end));
					return await highlightRange(range, rawQuery, {
						scrollIntoView,
						approximate: Boolean(chosen.mode.fallback),
						fallback: chosen.mode.fallback,
						anchorContext: extractHighlightAnchorContext(chosen.mode.text, chosen.foundAt, chosen.mode.query.length),
						anchorOccurrence: occurrence,
					});
				}
			}
		}

		let matchIndex = 0;
		for (const container of exactContainers) {
			const textNodes = collectHighlightTextNodes(container);
			if (!textNodes.length) continue;
			const mappedText = buildNormalizedTextMap(textNodes);
			for (const mode of buildExactHighlightModes(mappedText, highlightQueries)) {
				if (!mode.query || !mode.text.includes(mode.query)) continue;
				let searchFrom = 0;
				while (searchFrom <= mode.text.length) {
					const foundAt = mode.text.indexOf(mode.query, searchFrom);
					if (foundAt === -1) break;
					matchIndex += 1;
					if (matchIndex === occurrence) {
						const start = mode.positions[foundAt];
						const end = mode.positions[foundAt + mode.query.length - 1];
						if (!start || !end) break;

						const mathContainer = isMathLikeHighlightQuery(rawQuery) && !isProseDominantHighlightQuery(rawQuery)
							? findMathHighlightTargetForElement(start.node?.parentElement?.closest?.(MATH_CONTAINER_SELECTOR))
							: null;
						if (mathContainer) {
							return await highlightBlockElement(mathContainer, rawQuery, {
								scrollIntoView,
								approximate: Boolean(mode.fallback),
								fallback: mode.fallback || "math-container",
							});
						}

						const range = document.createRange();
						range.setStart(start.node, start.offset);
						range.setEnd(end.node, getRangeEndOffset(end));
						return await highlightRange(range, rawQuery, {
							scrollIntoView,
							approximate: Boolean(mode.fallback),
							fallback: mode.fallback,
							anchorContext: extractHighlightAnchorContext(mode.text, foundAt, mode.query.length),
							anchorOccurrence: occurrence,
						});
					}
					searchFrom = foundAt + Math.max(mode.query.length, 1);
				}
			}
		}

		// A request copied from a table row ("Adults 19–70 years 15 mcg (600 IU)",
		// or the "| label | value |" form readable extraction renders) spans
		// several cells, so no td/th container matches it and retries used to
		// land on the label cell alone, without the figures. Match whole rows with
		// cell boundaries read as spaces; highlightRange promotes the cross-cell
		// range to the row.
		if (matchIndex === 0 && occurrence === 1) {
			const rowQueryText = rawQuery.replace(/^\s*\|/, "").replace(/\|\s*$/, "").replace(/\s*\|\s*/g, " ").trim();
			const rowQueries =
				rowQueryText && rowQueryText !== rawQuery
					? {
							normalizedQuery: lowerText(rowQueryText),
							searchQuery: normalizeHighlightSearchText(rowQueryText),
							compactQuery: compactHighlightSearchText(rowQueryText),
							useCompactQuery: compactHighlightSearchText(rowQueryText).length >= 12,
							compactFallback: "compact-text",
							wideCompactQuery: wideCompactHighlightSearchText(rowQueryText),
							useWideCompactQuery: shouldUseWideCompactQuery(wideCompactHighlightSearchText(rowQueryText)),
						}
					: highlightQueries;
			// Cheap necessary condition before walking a row's text nodes, so a miss
			// stays fast on pages with large tables.
			const rowQueryTokens = tokenizeApproximateQuery(rowQueryText || rawQuery);
			for (const row of document.querySelectorAll("tr")) {
				if (quoteHolders && !quoteHolders.has(row)) continue;
				const rowTokens = new Set(tokenizeApproximateQuery(Array.from(row.cells || [], (cell) => cell.textContent || "").join(" ")));
				if (rowQueryTokens.some((token) => !rowTokens.has(token))) continue;
				if (!isVisible(row) || row.querySelector("tr") || row.querySelectorAll("td, th").length < 2) continue;
				if (isInsideExcludedAnnotationAncestor(row) || row.closest("[data-onhand-highlight-kind]")) continue;
				const textNodes = collectHighlightTextNodes(row);
				if (!textNodes.length) continue;
				const mappedText = buildNormalizedTextMap(textNodes, { tableCellBoundaries: true });
				for (const mode of buildExactHighlightModes(mappedText, rowQueries)) {
					const foundAt = mode.query ? mode.text.indexOf(mode.query) : -1;
					if (foundAt === -1) continue;
					const start = mode.positions[foundAt];
					const end = mode.positions[foundAt + mode.query.length - 1];
					if (!start || !end) continue;
					const range = document.createRange();
					range.setStart(start.node, start.offset);
					range.setEnd(end.node, getRangeEndOffset(end));
					return await highlightRange(range, rawQuery, {
						scrollIntoView,
						approximate: Boolean(mode.fallback),
						fallback: mode.fallback || "table-row",
						anchorContext: extractHighlightAnchorContext(mode.text, foundAt, mode.query.length),
						anchorOccurrence: occurrence,
					});
				}
			}
			// A whole-row quote copied from extraction ("| 3 | Shanghai Tower | 632 |
			// ... | notes | [18] |") rarely matches the row text exactly: notes
			// cells carry inline references and extraction truncates long cells.
			// Exact containment failed, and the approximate matcher then landed on
			// a different row sharing one word. Match cell by cell instead: the row
			// holding most of the quoted cells, and clearly more than any other.
			const normalizeCell = (value) =>
				normalizeHighlightSearchText(String(value || "").replace(/\[(?:\d{1,3}|[a-z])\]/gi, " ").replace(/…$/, ""))
					.replace(/\s+/g, " ")
					.trim();
			const queryCells = rawQuery.includes("|") ? rawQuery.split("|").map(normalizeCell).filter((cell) => cell.length >= 1) : [];
			if (queryCells.length >= 3) {
				let best = null;
				let runnerUpHits = 0;
				for (const row of document.querySelectorAll("tr")) {
					if (row.querySelector("tr") || (row.cells?.length || 0) < 2) continue;
					const cells = Array.from(row.cells || [], (cell) => normalizeCell(cell.textContent));
					const hits = queryCells.filter((queryCell) => cells.some((cell) => cell === queryCell || (queryCell.length >= 16 && cell.startsWith(queryCell)))).length;
					if (!best || hits > best.hits) {
						runnerUpHits = best?.hits || 0;
						best = { row, hits };
					} else if (hits > runnerUpHits) {
						runnerUpHits = hits;
					}
				}
				if (
					best &&
					best.hits >= Math.max(3, Math.ceil(queryCells.length * 0.6)) &&
					best.hits > runnerUpHits &&
					isVisible(best.row) &&
					!isInsideExcludedAnnotationAncestor(best.row) &&
					!best.row.closest("[data-onhand-highlight-kind]")
				) {
					return await highlightBlockElement(best.row, rawQuery, {
						scrollIntoView,
						approximate: true,
						fallback: "table-row-cells",
					});
				}
			}
		}

		// No prose container held the quote exactly. Look through the page's
		// loose text (words set in bare <div>s and <span>s, definition lists,
		// labels) before any fuzzy match gets to settle for a paragraph that
		// merely shares some of the quote's words.
		if (matchIndex === 0 && occurrence === 1 && !quoteIsNowhere) {
			for (const block of collectLooseTextBlocks(highlightQueries, rawQuery, quoteHolders)) {
				const textNodes = collectHighlightTextNodes(block);
				if (!textNodes.length) continue;
				const mappedText = buildNormalizedTextMap(textNodes, { blockBoundaries: true });
				for (const mode of buildExactHighlightModes(mappedText, highlightQueries)) {
					const foundAt = mode.query ? mode.text.indexOf(mode.query) : -1;
					if (foundAt === -1) continue;
					const start = mode.positions[foundAt];
					const end = mode.positions[foundAt + mode.query.length - 1];
					if (!start || !end) continue;
					const range = document.createRange();
					range.setStart(start.node, start.offset);
					range.setEnd(end.node, getRangeEndOffset(end));
					return await highlightRange(range, rawQuery, {
						scrollIntoView,
						approximate: Boolean(mode.fallback),
						fallback: mode.fallback,
						anchorContext: extractHighlightAnchorContext(mode.text, foundAt, mode.query.length),
						anchorOccurrence: occurrence,
					});
				}
			}
		}

		// The quote may be in text marked editable that nobody is editing (a
		// caption the page's editor left that way). It is marked by its block.
		if (matchIndex === 0 && occurrence === 1) {
			const stray = findStrayEditableBlockHolding(highlightQueries);
			if (stray) {
				const existingId = stray.host.getAttribute("data-onhand-highlight-kind") === "block" ? stray.host.getAttribute("data-onhand-annotation-id") : null;
				if (existingId) {
					// A second quote from the same block shares its mark: making
					// another would take the first one's id, and its note with it.
					if (scrollIntoView) stray.host.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
					await waitForLayout();
					return {
						annotationId: existingId,
						kind: "block",
						matchedText: getElementText(stray.host).slice(0, 500) || normalizeText(rawQuery),
						container: summarizeElement(findAnnotationContainer(stray.host)),
						rect: rectToObject(stray.host.getBoundingClientRect()),
						scrollY: window.scrollY,
						approximate: Boolean(stray.fallback),
						reusedExisting: true,
						fallback: stray.fallback || "editable-block",
					};
				}
				return await highlightBlockElement(stray.host, rawQuery, {
					scrollIntoView,
					approximate: Boolean(stray.fallback),
					fallback: stray.fallback || "editable-block",
				});
			}
		}

		const mathSourceFallback = occurrence === 1 ? findBestMathSourceFallback(rawQuery) : null;
		if (mathSourceFallback) {
			return await highlightBlockElement(mathSourceFallback, rawQuery, {
				scrollIntoView,
				approximate: false,
				fallback: "math-source",
			});
		}

		// Nothing on the page is the quote word for word: take the closest passage.
		let bestApproximateMatch = null;
		if (!exactOnly && occurrence === 1) {
			const nearHolders = findNearQuoteHolders(rawQuery, findQuoteHolders);
			const consider = (container, mapOptions) => {
				const textNodes = collectHighlightTextNodes(container);
				if (!textNodes.length) return;
				const mappedText = buildNormalizedTextMap(textNodes, mapOptions);
				const approximate = findBestApproximateHighlightRange(mappedText, rawQuery);
				if (approximate && (!bestApproximateMatch || approximate.score > bestApproximateMatch.score)) {
					bestApproximateMatch = { ...approximate, mappedText, container };
				}
			};
			for (const container of collectHighlightContainers(normalizedQuery, rawQuery, nearHolders)) consider(container);
			if (matchIndex === 0) {
				for (const block of collectLooseTextBlocks(highlightQueries, rawQuery, nearHolders)) consider(block, { blockBoundaries: true });
			}
		}
		if (bestApproximateMatch) {
			const start = bestApproximateMatch.mappedText.positions[bestApproximateMatch.startIndex];
			const end = bestApproximateMatch.mappedText.positions[bestApproximateMatch.endIndex - 1];
			if (start && end) {
				// A prose sentence that merely mentions symbols is not a formula: on
				// Wikipedia, "where x and ξ are n-dimensional vectors..." landed here
				// and marked the hidden MathML of the equation above it.
				const mathContainer = isMathLikeHighlightQuery(rawQuery) && !isProseDominantHighlightQuery(rawQuery)
					? findMathHighlightTargetForElement(start.node?.parentElement?.closest?.(MATH_CONTAINER_SELECTOR))
					: null;
				if (mathContainer) {
					return await highlightBlockElement(mathContainer, rawQuery, {
						scrollIntoView,
						approximate: true,
						fallback: "math-container",
					});
				}
				const range = document.createRange();
				range.setStart(start.node, start.offset);
				range.setEnd(end.node, getRangeEndOffset(end));
				return await highlightRange(range, rawQuery, {
					scrollIntoView,
					approximate: true,
					fallbackText: bestApproximateMatch.text,
					anchorContext: extractHighlightAnchorContext(
						bestApproximateMatch.mappedText.text,
						bestApproximateMatch.startIndex,
						bestApproximateMatch.endIndex - bestApproximateMatch.startIndex,
					),
					anchorOccurrence: occurrence,
				});
			}
		}

		const mathFallback = !exactOnly && occurrence === 1 ? findBestMathBlockFallback(rawQuery) : null;
		if (mathFallback) {
			return await highlightBlockElement(mathFallback, rawQuery, {
				scrollIntoView,
				approximate: true,
				fallback: "math-container",
			});
		}

		// Context-anchored recovery: the saved text drifted, but the anchor's
		// surrounding context is stable. Highlight the span sitting between the
		// stored prefix and suffix — across every prefix occurrence, the gap
		// closest to the original match length, when plausible. Runs even under
		// exactOnly: it is a high-precision re-anchor, not a fuzzy match.
		if (
			htmlAnchor &&
			htmlAnchor.compactPrefix.length >= HTML_ANCHOR_MIN_RECOVERY_CONTEXT &&
			htmlAnchor.compactSuffix.length >= HTML_ANCHOR_MIN_RECOVERY_CONTEXT
		) {
			const referenceLength = Math.max(compactQuery.length, compactHighlightSearchText(htmlAnchor.exact).length);
			const maxSpan = Math.max(referenceLength * 2, referenceLength + 24, 16);
			let bestRecovery = null;
			for (const container of collectAnchorContextContainers(htmlAnchor.compactPrefix, htmlAnchor.compactSuffix, useCompactQuery ? findQuoteHolders : createQuoteFinder(true))) {
				const textNodes = collectHighlightTextNodes(container);
				if (!textNodes.length) continue;
				const mappedText = buildNormalizedTextMap(textNodes);
				for (const prefixIndex of collectAnchorMatchIndices(mappedText.compactText, htmlAnchor.compactPrefix)) {
					const spanStart = prefixIndex + htmlAnchor.compactPrefix.length;
					const suffixIndex = mappedText.compactText.indexOf(htmlAnchor.compactSuffix, spanStart);
					if (suffixIndex <= spanStart || suffixIndex - spanStart > maxSpan) continue;
					const spanLength = suffixIndex - spanStart;
					if (!bestRecovery || Math.abs(spanLength - referenceLength) < Math.abs(bestRecovery.spanLength - referenceLength)) {
						bestRecovery = { mappedText, spanStart, suffixIndex, spanLength };
					}
				}
			}
			if (bestRecovery) {
				const start = bestRecovery.mappedText.compactPositions[bestRecovery.spanStart];
				const end = bestRecovery.mappedText.compactPositions[bestRecovery.suffixIndex - 1];
				if (start && end) {
					const range = document.createRange();
					range.setStart(start.node, start.offset);
					range.setEnd(end.node, getRangeEndOffset(end));
					return await highlightRange(range, rawQuery, {
						scrollIntoView,
						approximate: true,
						fallback: "context",
						fallbackText: htmlAnchor.exact || rawQuery,
						anchorContext: { prefix: htmlAnchor.prefix, suffix: htmlAnchor.suffix },
						anchorOccurrence: htmlAnchor.occurrence,
					});
				}
			}
		}

		// An answer option quoted with its letter or number ("b. 2,0 atmosferas",
		// "(c) ...", "2) ..."): pages often keep the letter in a box of its own
		// beside the answer's text (Moodle's quiz answers), or draw it without
		// any text at all, and a quote cannot run across the two. Before giving
		// up, look for the quote without it.
		if (!options.droppedEnumerator) {
			const withoutEnumerator = rawQuery.replace(/^\s*(?:[-*•]\s+)?(?:\([\p{L}\p{N}]{1,2}\)|[\p{L}\p{N}]{1,2}[.)])\s+/u, "");
			if (withoutEnumerator !== rawQuery && (withoutEnumerator.match(/[\p{L}\p{N}]/gu) || []).length >= 3) {
				try {
					return await highlightText(withoutEnumerator, { ...options, droppedEnumerator: true });
				} catch {
					// Not there either: the miss below is reported for the quote as given.
				}
			}
		}

		// The words may be in the page but not showing (a collapsed section, an
		// inactive tab panel). Say so: asking again for the same passage can't
		// work, and each retry costs the reader a model round.
		const hiddenBlock = occurrence === 1 && !quoteIsNowhere ? findHiddenHighlightText(highlightQueries, quoteHolders) : null;
		if (hiddenBlock) {
			// A closed <details> is the page's own "show more": open it and look again.
			const closedDetails = [];
			for (let details = hiddenBlock.closest("details:not([open])"); details; details = details.parentElement?.closest("details:not([open])")) {
				closedDetails.push(details);
			}
			if (closedDetails.length && !options.openedDetails) {
				for (const details of closedDetails) details.open = true;
				await waitForLayout();
				return await highlightText(query, { ...options, openedDetails: true });
			}
			// No quote in this message: unlike "No visible text matched: …",
			// nothing downstream strips page text from it.
			throw new Error("That text is on the page but hidden (in a collapsed or inactive section), so it cannot be highlighted.");
		}
		if (webPageAroundPdf) {
			// The quote may be from the PDF, which can't be marked inside the page.
			const embeddedPdfUrl = getEmbeddedPdfUrl();
			throw new Error(
				`No visible text matched: ${query}\nThis page shows a PDF in an embedded viewer that Onhand cannot mark in place. If the quote is from that PDF, open it with browser_open_pdf_in_onhand_viewer${embeddedPdfUrl ? ` (pdfUrl: ${embeddedPdfUrl})` : ""} and highlight it there.`,
			);
		}
		throw new Error(`No visible text matched: ${query}`);
	};

	// Search results pages: readable and visible text keep each result's title
	// and snippet but not its link, so a research turn guessed article URLs from
	// the titles and breadcrumbs and opened 404s until it ran out of model calls
	// (2026-10-25). List the organic results with their real destination URLs.
	const unwrapSearchResultHref = (href) => {
		try {
			const url = new URL(href, location.href);
			if (/(^|\.)google\.[a-z.]+$/i.test(url.hostname) && url.pathname === "/url") return url.searchParams.get("q") || url.searchParams.get("url") || "";
			if (/(^|\.)bing\.com$/i.test(url.hostname) && url.pathname === "/ck/a") {
				const encoded = url.searchParams.get("u") || "";
				if (!encoded.startsWith("a1")) return "";
				const base64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
				return atob(base64 + "===".slice((base64.length + 3) % 4));
			}
			if (/(^|\.)duckduckgo\.com$/i.test(url.hostname) && url.pathname === "/l/") return url.searchParams.get("uddg") || "";
			return url.href;
		} catch {
			return "";
		}
	};

	const getSearchResultLinks = (options = {}) => {
		const limit = Math.max(1, Math.min(20, Number(options.limit || 10) || 10));
		const host = location.hostname;
		const isSearchEngineHost = (hostname) => /(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com)$/i.test(hostname);
		const titleAnchors = /(^|\.)bing\.com$/i.test(host)
			? Array.from(document.querySelectorAll("li.b_algo h2 a[href]"))
			: /(^|\.)duckduckgo\.com$/i.test(host)
				? Array.from(document.querySelectorAll('a[data-testid="result-title-a"][href], a.result__a[href]'))
				: Array.from(document.querySelectorAll("a[href] h3"), (heading) => heading.closest("a[href]"));
		const results = [];
		const seen = new Set();
		for (const anchor of titleAnchors) {
			if (!anchor || results.length >= limit) continue;
			if (anchor.closest("[hidden], [aria-hidden='true']")) continue;
			let destination;
			try {
				destination = new URL(unwrapSearchResultHref(anchor.getAttribute("href") || ""));
			} catch {
				continue;
			}
			// Some Google pages carry no destination at all, only an opaque
			// "/goto?url=<token>" link plus a shortened breadcrumb. Opening that
			// link lands on the article, so list it as Google's link.
			const googleRedirect = /(^|\.)google\.[a-z.]+$/i.test(destination.hostname) && destination.pathname === "/goto" && destination.searchParams.has("url");
			if (!/^https?:$/.test(destination.protocol) || (isSearchEngineHost(destination.hostname) && !googleRedirect) || seen.has(destination.href)) continue;
			seen.add(destination.href);
			const title = normalizeText(anchor.querySelector("h3, h2")?.textContent || anchor.textContent).slice(0, 200);
			const container = anchor.closest("li.b_algo, article, div.g, div.MjjYud, div.result") || anchor.parentElement?.parentElement || anchor.parentElement;
			// Only the domain, never the "https://site › path" breadcrumb: shown
			// that, the model opened the bare domain instead of Google's link.
			// Some cites hold "140+ comments · 1 year ago" instead.
			const site = googleRedirect
				? normalizeText(container?.querySelector("cite")?.textContent || "").split(" › ")[0].replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/.*$/, "")
				: "";
			// The block's text minus the title and the "site › path" breadcrumb,
			// which engines render in <cite> (DuckDuckGo: .result__url). Google
			// prints the site name twice ("AviraAvira Jan 21, 2026 — ...").
			const block = container?.cloneNode(true);
			block?.querySelectorAll?.("h3, h2, cite, .result__url, script, style, svg").forEach((node) => node.remove());
			const snippet = normalizeText(block?.textContent || "")
				.replace(title, "")
				.trim()
				.replace(/^([A-Za-z].{1,59}?)\1(?=\S)/, "$1 · ")
				.slice(0, 280);
			const siteLabel = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(site) ? site.toLowerCase() : "";
			results.push({ title, url: destination.href, ...(googleRedirect ? { redirect: true, ...(siteLabel ? { site: siteLabel } : {}) } : {}), ...(snippet ? { snippet } : {}) });
		}
		return { url: location.href, results };
	};

	const getVisibleText = (options = {}) => {
		const pdfVisibleText = collectPdfVisibleText(options);
		if (pdfVisibleText) return pdfVisibleText;

		const maxBlocks = Math.max(1, Math.min(80, Number(options.maxBlocks || 25) || 25));
		const maxChars = Math.max(200, Math.min(20000, Number(options.maxChars || 6000) || 6000));
		const blocks = [];
		const seen = new Set();
		const viewportTop = 0;
		const viewportBottom = window.innerHeight;
		let totalChars = 0;

		for (const element of document.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, code, figcaption, caption, summary, td, th, [data-testid="tweetText"]')) {
			if (!isVisible(element)) continue;
			const rect = element.getBoundingClientRect();
			if (rect.bottom <= viewportTop || rect.top >= viewportBottom) continue;
			const text = getElementText(element);
			if (!text) continue;
			const selector = buildSelector(element);
			if (!selector || seen.has(selector)) continue;
			seen.add(selector);
			const block = {
				tag: element.tagName.toLowerCase(),
				selector,
				text: text.slice(0, 500),
				top: rect.top,
				bottom: rect.bottom,
				isHeading: /^h[1-6]$/.test(element.tagName.toLowerCase()),
			};
			blocks.push(block);
			totalChars += block.text.length;
			if (blocks.length >= maxBlocks || totalChars >= maxChars) break;
		}

		// A page whose words sit outside those tags (a web app, a course site, a
		// form) showed up here as empty, so the model started every answer
		// without the text on screen. Add the loose text in view, block by block.
		if (blocks.length < maxBlocks && totalChars < maxChars) {
			let added = false;
			for (const [element, rawText] of collectLooseTextGroups()) {
				if (blocks.length >= maxBlocks || totalChars >= maxChars) break;
				const text = normalizeText(rawText);
				if (text.length < 12 || !isVisible(element)) continue;
				const rect = element.getBoundingClientRect();
				if (rect.bottom <= viewportTop || rect.top >= viewportBottom) continue;
				const selector = buildSelector(element);
				if (!selector || seen.has(selector)) continue;
				seen.add(selector);
				const block = { tag: element.tagName.toLowerCase(), selector, text: text.slice(0, 500), top: rect.top, bottom: rect.bottom, isHeading: false };
				blocks.push(block);
				totalChars += block.text.length;
				added = true;
			}
			// Back into reading order, top of the viewport first.
			if (added) blocks.sort((left, right) => left.top - right.top);
		}

		const visibleText = [];
		let usedChars = 0;
		for (const block of blocks) {
			if (usedChars >= maxChars) break;
			const remaining = maxChars - usedChars;
			const text = block.text.length > remaining ? `${block.text.slice(0, remaining)}…` : block.text;
			visibleText.push(text);
			usedChars += text.length;
		}

		const controls = getVisibleControls().labelled;
		return {
			url: location.href,
			title: document.title,
			scrollX: window.scrollX,
			scrollY: window.scrollY,
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			blockCount: blocks.length,
			blocks,
			text: visibleText.join("\n\n"),
			...(controls.length ? { controls } : {}),
			// Read before the page had finished loading (see readArrivalInPage).
			...(performance.timing?.responseStart > 0 && !performance.timing.domContentLoadedEventStart ? { unfinished: true } : {}),
		};
	};

	const getSelectionInfo = () => {
		const selection = window.getSelection();
		const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
		const base = {
			url: location.href,
			title: document.title,
			scrollX: window.scrollX,
			scrollY: window.scrollY,
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			activeElement: activeElement ? summarizeElement(activeElement) : null,
		};

		if (!selection || selection.rangeCount === 0) {
			return {
				...base,
				hasSelection: false,
				isCollapsed: true,
				text: "",
				rangeCount: 0,
				rect: null,
				container: null,
			};
		}

		const range = selection.getRangeAt(0);
		const text = String(selection.toString() || "").replace(/\s+/g, " ").trim();
		let rect = null;
		try {
			rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
		} catch {
			rect = null;
		}
		const startElement = range.startContainer instanceof Element
			? range.startContainer
			: range.startContainer?.parentElement || null;
		const endElement = range.endContainer instanceof Element
			? range.endContainer
			: range.endContainer?.parentElement || null;
		const containerElement = range.commonAncestorContainer instanceof Element
			? range.commonAncestorContainer
			: range.commonAncestorContainer?.parentElement || startElement || endElement || null;

		const pdfSelection = buildPdfAnchorFromRange(range, text);
		return {
			...base,
			hasSelection: Boolean(text),
			isCollapsed: selection.isCollapsed,
			text,
			rangeCount: selection.rangeCount,
			rect: rect && (rect.width || rect.height) ? rectToObject(rect) : null,
			container: pdfSelection?.page ? summarizeElement(pdfSelection.page, { pageNumber: pdfSelection.pdfAnchor.pageNumber }) : containerElement ? summarizeElement(containerElement) : null,
			start: startElement ? summarizeElement(startElement) : null,
			end: endElement ? summarizeElement(endElement) : null,
			anchorOffset: selection.anchorOffset,
			focusOffset: selection.focusOffset,
			...(pdfSelection
				? {
					surface: "pdf",
					viewer: pdfSelection.pdfAnchor.viewer,
					pageNumber: pdfSelection.pdfAnchor.pageNumber,
					pdfAnchor: pdfSelection.pdfAnchor,
				}
				: {}),
		};
	};

	const getViewportHeadings = (options = {}) => {
		const maxHeadings = Math.max(1, Math.min(20, Number(options.maxHeadings || 8) || 8));
		const viewportHeight = window.innerHeight;
		const activationThreshold = Math.max(80, Math.round(viewportHeight * 0.35));
		const headings = [];
		const elements = new Map();

		for (const element of document.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
			if (!isVisible(element)) continue;
			const text = getElementText(element);
			if (!text) continue;
			const rect = element.getBoundingClientRect();
			const heading = {
				level: Number(element.tagName.slice(1)) || undefined,
				tag: element.tagName.toLowerCase(),
				selector: "",
				text: text.slice(0, 300),
				top: rect.top,
				bottom: rect.bottom,
				isVisible: rect.bottom > 0 && rect.top < viewportHeight,
			};
			headings.push(heading);
			elements.set(heading, element);
		}

		let currentHeading = null;
		for (const heading of headings) {
			if (heading.top <= activationThreshold) {
				currentHeading = heading;
			} else {
				break;
			}
		}

		const visibleHeadings = headings.filter((heading) => heading.isVisible).slice(0, maxHeadings);
		const upcomingHeadings = headings.filter((heading) => heading.top > 0).slice(0, maxHeadings);
		const uniqueNearby = [];
		const seen = new Set();
		for (const heading of [currentHeading, ...visibleHeadings, ...upcomingHeadings]) {
				if (!heading) continue;
				heading.selector ||= buildSelector(elements.get(heading));
				if (seen.has(heading.selector)) continue;
				seen.add(heading.selector);
				if (uniqueNearby.length < maxHeadings) uniqueNearby.push(heading);
		}

		return {
			url: location.href,
			title: document.title,
			scrollX: window.scrollX,
			scrollY: window.scrollY,
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			currentHeading,
			visibleHeadings,
			upcomingHeadings,
			headings: uniqueNearby,
		};
	};

	const getScrollState = () => {
		const doc = document.documentElement;
		const body = document.body;
		const scrollHeight = Math.max(doc?.scrollHeight || 0, body?.scrollHeight || 0);
		const maxScrollY = Math.max(0, scrollHeight - window.innerHeight);
		const scrollY = window.scrollY;
		const scrollX = window.scrollX;
		const progressY = maxScrollY > 0 ? scrollY / maxScrollY : 0;

		return {
			url: location.href,
			title: document.title,
			scrollX,
			scrollY,
			maxScrollY,
			scrollHeight,
			progressY,
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			atTop: scrollY <= 2,
			atBottom: scrollY >= maxScrollY - 2,
		};
	};

	// The highlight the model asked for, moving the page only if the reader's
	// place allows it (see decidePageMove).
	const highlightTextForReader = async (query, options = {}) => {
		const pageMove = decidePageMove(options);
		const result = await highlightText(query, { ...options, scrollIntoView: pageMove.move });
		if (!result || typeof result !== "object") return result;
		recordPageMove(pageMove, result.annotationId);
		return { ...result, ...pageMoveResult(pageMove) };
	};

	const findAnnotationElementOrNull = (annotationId) => {
		const element = document.querySelector(annotationSelector(annotationId));
		return element instanceof Element ? element : null;
	};

	// Whether this document still holds what an earlier answer used.
	//
	// A session remembers the highlights it made and the text it read, by the
	// page's address. A page can change under its address: an exercise page
	// swaps each question in place, an app redraws its view. What the session
	// remembers is then no longer there, and a model told otherwise quotes
	// text that is gone and jumps to highlights that are gone, question after
	// question through a long session.
	//
	// Each item is a highlight's id, pieces of a passage, or both. The answer
	// says whether the highlight is here and how many of the pieces are. Only
	// letters and digits are compared, without their case: a saved read and
	// the page differ in spaces, brackets and punctuation (a heading read as
	// "History edit" is "History[edit]" in the page). Text in scripts and
	// styles is not the page's text (apps keep their other views' words there),
	// and Onhand's own notes are not either. Text that is in the document but
	// not showing still counts as here: only what is gone is reported gone.
	//
	// Asked with an answer's "pageMove", it also says whether a mark placed now
	// for that answer could move this page (decidePageMove). A search that
	// would scroll the page to find a quote asks first: where a mark may not
	// move the page, looking for one may not either.
	const STILL_SHOWN_ITEM_LIMIT = 60;
	const STILL_SHOWN_PIECE_LIMIT = 8;
	const checkStillShown = (items = [], checkOptions = {}) => {
		const compactForPresence = (value) => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, "");
		let pageText = null;
		const readPageText = () => {
			if (pageText !== null) return pageText;
			const parts = [];
			const root = document.body || document.documentElement;
			if (root) {
				const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					const parent = node.parentElement;
					if (!parent) continue;
					const tag = parent.tagName.toLowerCase();
					if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") continue;
					if (parent.closest("[data-onhand-note-kind], [data-onhand-note-part]")) continue;
					parts.push(node.nodeValue || "");
				}
			}
			pageText = compactForPresence(parts.join(""));
			return pageText;
		};
		const pageMove = checkOptions?.pageMove?.turn ? decidePageMove({ pageMove: checkOptions.pageMove }) : null;
		return {
			url: location.href,
			items: (Array.isArray(items) ? items : []).slice(0, STILL_SHOWN_ITEM_LIMIT).map((item) => {
				const annotationId = String(item?.annotationId || "").trim();
				const pieces = (Array.isArray(item?.pieces) ? item.pieces : []).map(compactForPresence).filter(Boolean).slice(0, STILL_SHOWN_PIECE_LIMIT);
				return {
					key: String(item?.key ?? ""),
					marked: Boolean(annotationId && findAnnotationElementOrNull(annotationId)),
					found: pieces.filter((piece) => readPageText().includes(piece)).length,
					pieces: pieces.length,
				};
			}),
			...(pageMove ? { pageMove: pageMoveResult(pageMove) } : {}),
		};
	};

	const PDF_PAGE_NAVIGATION_CONTROL_SELECTORS = [
		".gsr-tb-pn-input",
		'input[aria-label*="page" i]',
		'input[title*="page" i]',
		'input[name*="page" i]',
		'input[id*="page" i]',
		'[role="spinbutton"][aria-label*="page" i]',
		'[contenteditable="true"][aria-label*="page" i]',
	].join(", ");

	const waitForPdfPageRendered = async (pageNumber, timeoutMs = 900) => {
		const startedAt = Date.now();
		let page = findPdfPageByNumber(pageNumber);
		while (!(page instanceof HTMLElement) && Date.now() - startedAt < timeoutMs) {
			await waitForLayout(75);
			page = findPdfPageByNumber(pageNumber);
		}
		return page instanceof HTMLElement ? page : null;
	};

	const setPdfPageControlValue = (control, pageNumber) => {
		if (!(control instanceof HTMLElement)) return false;
		const value = String(pageNumber);
		try {
			control.focus?.({ preventScroll: true });
		} catch {
			try {
				control.focus?.();
			} catch {}
		}
		if ("value" in control) {
			control.value = value;
		} else if (control.isContentEditable) {
			control.textContent = value;
		} else {
			control.setAttribute("aria-valuenow", value);
			control.textContent = value;
		}
		for (const eventName of ["input", "change"]) {
			try {
				control.dispatchEvent(new Event(eventName, { bubbles: true, cancelable: true }));
			} catch {}
		}
		for (const eventName of ["keydown", "keyup"]) {
			try {
				control.dispatchEvent(new KeyboardEvent(eventName, { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
			} catch {}
		}
		return true;
	};

	const requestPdfViewerPageRender = async (pageNumber) => {
		const targetPageNumber = Number.parseInt(String(pageNumber || ""), 10);
		if (!Number.isFinite(targetPageNumber) || targetPageNumber <= 0) return { requested: false, page: null };
		let requested = false;
		let method = null;
		for (const control of Array.from(document.querySelectorAll(PDF_PAGE_NAVIGATION_CONTROL_SELECTORS))) {
			if (!(control instanceof HTMLElement)) continue;
			if (!isVisible(control)) continue;
			if (setPdfPageControlValue(control, targetPageNumber)) {
				requested = true;
				method = "page-control";
				break;
			}
		}
		if (!requested) {
			try {
				const hashText = String(location.hash || "").replace(/^#/, "");
				const params = new URLSearchParams(hashText);
				if (params.get("page") !== String(targetPageNumber)) {
					params.set("page", String(targetPageNumber));
					location.hash = params.toString();
					requested = true;
					method = "hash";
				}
			} catch {}
		}
		if (!requested) return { requested: false, method: null, page: null };
		return {
			requested,
			method,
			page: await waitForPdfPageRendered(targetPageNumber),
		};
	};

	const scrollToPdfAnnotationRecord = async (record, options = {}) => {
		const annotationId = String(record?.annotationId || "").trim();
		const pageNumber = Number(record?.pdfAnchor?.pageNumber || 0);
		if (!annotationId || !pageNumber) return null;
		let page = findRenderedPdfPageForAnchor(record.pdfAnchor);
		if (page instanceof HTMLElement) {
			syncPdfOverlayPositions();
			const annotationElement = findAnnotationElementOrNull(annotationId);
			if (annotationElement) return { annotationElement };
		}

		const block = ["start", "center", "end", "nearest"].includes(String(options.block))
			? String(options.block)
			: "center";
		const renderRequest = await requestPdfViewerPageRender(pageNumber);
		if (renderRequest.page instanceof HTMLElement) {
			syncPdfOverlayPositions();
			const annotationElement = findAnnotationElementOrNull(annotationId);
			if (annotationElement) return { annotationElement, requestedPageRender: renderRequest.method };
		}
		const pages = collectPdfPageElements({ includeGeneric: hasLikelyPdfDocumentSignal() })
			.map((candidate, index) => ({
				page: candidate,
				pageNumber: getPdfPageNumber(candidate, index),
			}))
			.filter((entry) => entry.page instanceof HTMLElement && Number.isFinite(entry.pageNumber));
		if (!pages.length) {
			return {
				annotationId,
				targetKind: "pdf-page-missing",
				pageNumber,
				container: null,
				anchorRect: null,
				noteRect: null,
				targetRect: null,
				viewport: {
					width: window.innerWidth,
					height: window.innerHeight,
				},
				scrollY: window.scrollY,
				virtualized: true,
				requestedPageRender: renderRequest.requested ? renderRequest.method : null,
				message: `PDF page ${pageNumber} is not currently rendered.`,
			};
		}
		const nearest = pages.reduce((best, entry) => {
			if (!best) return entry;
			return Math.abs(entry.pageNumber - pageNumber) < Math.abs(best.pageNumber - pageNumber) ? entry : best;
		}, null);
		nearest.page.scrollIntoView({ behavior: "auto", block, inline: "nearest" });
		await ensureElementInViewport(nearest.page, block);
		syncPdfOverlayPositions();
		const annotationElement = findAnnotationElementOrNull(annotationId);
		if (annotationElement) return { annotationElement };
		return {
			annotationId,
			targetKind: "pdf-page-estimate",
			pageNumber,
			nearestPageNumber: nearest.pageNumber,
				container: summarizeElement(nearest.page, { pageNumber: nearest.pageNumber }),
				anchorRect: null,
				noteRect: null,
				targetRect: rectToObject(nearest.page.getBoundingClientRect()),
				viewport: {
					width: window.innerWidth,
					height: window.innerHeight,
				},
				scrollY: window.scrollY,
				virtualized: true,
				requestedPageRender: renderRequest.requested ? renderRequest.method : null,
				message: `PDF page ${pageNumber} is not currently rendered; jumped near page ${nearest.pageNumber}.`,
			};
		};

	const scrollToAnnotation = async (annotationId, options = {}) => {
		const rawAnnotationId = String(annotationId ?? "").trim();
		if (!rawAnnotationId) throw new Error("scrollToAnnotation requires a non-empty annotationId");
		syncPdfOverlayPositions();
		const pageMove = decidePageMove(options, rawAnnotationId);
		let annotationElement = findAnnotationElementOrNull(rawAnnotationId);
		let pdfScrollResult = null;
		if (!annotationElement) {
			const record = getPdfAnnotationRecord(rawAnnotationId);
			// A mark on a PDF page that is not drawn right now can only be shown
			// by going there. With the page held, it is left where it is.
			if (record && !pageMove.move) {
				return {
					annotationId: rawAnnotationId,
					targetKind: "annotation",
					container: null,
					anchorRect: null,
					noteRect: null,
					targetRect: null,
					viewport: { width: window.innerWidth, height: window.innerHeight },
					scrollY: window.scrollY,
					virtualized: true,
					...pageMoveResult(pageMove),
				};
			}
			pdfScrollResult = record ? await scrollToPdfAnnotationRecord(record, options) : null;
			if (pdfScrollResult?.annotationElement) {
				annotationElement = pdfScrollResult.annotationElement;
			} else if (pdfScrollResult) {
				return pdfScrollResult;
			}
		}
		if (!annotationElement) {
			throw new Error(`No annotation found with id: ${rawAnnotationId}`);
		}
		const container = findAnnotationContainer(annotationElement);
		const note = findNoteForAnnotation(rawAnnotationId);
		const block = ["start", "center", "end", "nearest"].includes(String(options.block))
			? String(options.block)
			: "center";
		const preferredTarget = options.target === "note" ? "note" : "annotation";
		// Only a PDF highlight's note is an overlay that needs placing. A web
		// page can wrap its content in something the PDF page selector also
		// matches (a plain ".page" wrapper, "[data-page]"); placing a web note
		// card as an overlay there lifted it out of the page's flow and onto
		// the text above its highlight.
		if (preferredTarget === "note" && note && annotationElement.getAttribute("data-onhand-highlight-kind") === "pdf") {
			setPdfNoteCollapsed(note, false);
			const page = annotationElement.closest?.(PDF_PAGE_CLOSEST_SELECTOR);
			if (page instanceof HTMLElement) positionPdfNoteElement(note, annotationElement, page);
		}
		// The middle or the top of a container taller than the window can be
		// screens away from the highlight in it.
		const annotationTarget = container.getBoundingClientRect().height > window.innerHeight ? annotationElement : container;
		const target = preferredTarget === "note" && note ? note : annotationTarget;
		if (pageMove.move) {
			target.scrollIntoView({ behavior: "auto", block, inline: "nearest" });
			await ensureElementInViewport(target, block);
			recordPageMove(pageMove, rawAnnotationId);
		} else {
			await waitForLayout();
		}
		const flashTarget = preferredTarget === "note" && note ? note : annotationElement;
		try {
			flashTarget.animate(
				[
					{ outline: "2px solid var(--onhand-gold, #ea9d34)", outlineOffset: "2px" },
					{ outline: "2px solid transparent", outlineOffset: "2px" },
				],
				{ duration: 700, easing: "ease-out" },
			);
		} catch {
			const previousOutline = flashTarget.style.outline;
			const previousOutlineOffset = flashTarget.style.outlineOffset;
			flashTarget.style.outline = "2px solid #ea9d34";
			flashTarget.style.outlineOffset = "2px";
			window.setTimeout(() => {
				flashTarget.style.outline = previousOutline;
				flashTarget.style.outlineOffset = previousOutlineOffset;
			}, 700);
		}
		return {
			annotationId: rawAnnotationId,
			targetKind: target === note ? "note" : "annotation",
			container: summarizeElement(container),
			anchorRect: rectToObject(annotationElement.getBoundingClientRect()),
			noteRect: note ? rectToObject(note.getBoundingClientRect()) : null,
			targetRect: rectToObject(target.getBoundingClientRect()),
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			scrollY: window.scrollY,
			...(pdfScrollResult?.requestedPageRender ? { requestedPageRender: pdfScrollResult.requestedPageRender } : {}),
			...pageMoveResult(pageMove),
		};
	};

	const showPdfNote = async (annotationElement, annotationId, noteText, options = {}) => {
		const page = annotationElement.closest?.(PDF_PAGE_CLOSEST_SELECTOR);
		if (!(page instanceof HTMLElement)) throw new Error(`PDF annotation page not found for id: ${annotationId}`);
		const overlayLayer = ensurePdfOverlayLayer(page);
		if (!overlayLayer) throw new Error(`PDF overlay layer not found for id: ${annotationId}`);
		const replacedCount = removeNotesForAnnotation(annotationId);
		const frame = options.frame || null;
		const labelText = frame ? "" : String(options.label || "").replace(/\s+/g, " ").trim() || NOTE_DEFAULT_LABEL;
		if (!frame && noteMayContainMath(noteText)) {
			await ensureNoteKatexLoaded();
		}
		const note = createPdfNoteElement(annotationId, noteText, { label: labelText, frame });
		const noteId = String(note.getAttribute("data-onhand-note-id") || "");

		const frameReady = frame ? waitForNoteFrame(frame) : null;
		overlayLayer.appendChild(note);
		positionPdfNoteElement(note, annotationElement, page);
		const pdfAnchor = parsePdfAnchorFromElement(annotationElement);
		registerPdfAnnotationRecord(annotationId, {
			matchedText: normalizeText(annotationElement.getAttribute("data-onhand-matched-text") || pdfAnchor?.matchedText || pdfAnchor?.textQuote?.exact || ""),
			pdfAnchor,
			note: {
				noteId,
				label: labelText,
				text: noteText,
				...(frame ? { frame } : {}),
			},
		});
		const frameLoaded = frame ? await frameReady : null;
		// The frame has now reported its height; place the card with it.
		if (frameLoaded) positionPdfNoteElement(note, annotationElement, page);
		if (frame) watchNoteFrameWidth(note);

		const pageMove = decidePageMove(options, annotationId);
		const scrolled = pageMove.move ? await scrollToAnnotation(annotationId, { block: options.block, target: "note" }) : null;
		if (scrolled) recordPageMove(pageMove, annotationId);
		else await waitForLayout();
		return {
			...pageMoveResult(pageMove),
			noteId,
			annotationId,
			text: noteText.slice(0, 500),
			label: labelText,
			container: summarizeElement(page, { pageNumber: getPdfPageNumber(page) }),
			insertionTarget: summarizeElement(overlayLayer),
			insertionPosition: "pdf-overlay",
			anchorRect: rectToObject(annotationElement.getBoundingClientRect()),
			rect: rectToObject(note.getBoundingClientRect()),
			scrollY: window.scrollY,
			replacedCount,
			pdfAnchor,
			scrolled,
			...(frame ? { framed: true, frameLoaded } : {}),
		};
	};

	const showNote = async (annotationId, noteText, options = {}) => {
		const rawAnnotationId = String(annotationId ?? "").trim();
		const frame = normalizeNoteFrame(options.frame);
		// A framed note's title and text never come to the page: the frame
		// collects them from the extension.
		const rawNoteText = frame ? "" : String(noteText ?? "").trim();
		if (!rawAnnotationId) throw new Error("showNote requires a non-empty annotationId");
		if (!frame && !rawNoteText) throw new Error("showNote requires non-empty note text");

		ensureAnnotationStyles();
		syncPdfOverlayPositions();
		if (frame) ensureNoteFrameSizer(frame);
		const annotationElement = findAnnotationElement(rawAnnotationId);
		if (annotationElement.getAttribute("data-onhand-highlight-kind") === "pdf") {
			return await showPdfNote(annotationElement, rawAnnotationId, rawNoteText, { ...options, frame });
		}
		const container = findAnnotationContainer(annotationElement);
		const insertionPlacement = keepNoteOutOfEditableText(findNotePlacementForAnnotation(container, annotationElement));
		const replacedCount = removeNotesForAnnotation(rawAnnotationId);
		const noteId = nextAnnotationId();
		const note = document.createElement("div");
		note.setAttribute("data-onhand-note-kind", "card");
		note.setAttribute("data-onhand-note-id", noteId);
		note.setAttribute("data-onhand-note-for", rawAnnotationId);
		applyAnnotationThemeToElement(note);

		let labelText = "";
		let frameLoaded = null;
		if (frame) {
			note.setAttribute("data-onhand-note-framed", "true");
			const frameElement = createNoteFrameElement(frame);
			// A sleeping tab that is loaded again in the background has no
			// viewport until it is shown, so its columns are 0 wide. The frame
			// has a width of its own while it is waited for, in px because a
			// page may take its rem from the viewport too.
			if (!window.innerWidth) frameElement.style.setProperty("min-width", "512px", "important");
			note.append(frameElement);
			const frameReady = waitForNoteFrame(frame);
			insertNoteAtPlacement(note, insertionPlacement);
			note.style.boxSizing = "border-box";
			// Asks for the page to be laid out. A hidden tab does not do that
			// by itself, and the frame cannot measure its note before then.
			void note.offsetWidth;
			frameLoaded = await frameReady;
			frameElement.style.removeProperty("min-width");
			watchNoteFrameWidth(note);
		} else {
			const parts = await buildNoteParts(rawNoteText, options.label);
			labelText = parts.labelText;
			note.append(parts.label, parts.body);
			insertNoteAtPlacement(note, insertionPlacement);
			note.style.boxSizing = "border-box";
		}
		const pageMove = decidePageMove(options, rawAnnotationId);
		const scrolled = pageMove.move ? await scrollToAnnotation(rawAnnotationId, { block: options.block, target: "note" }) : null;
		if (scrolled) recordPageMove(pageMove, rawAnnotationId);
		else await waitForLayout();
		return {
			...pageMoveResult(pageMove),
			noteId,
			annotationId: rawAnnotationId,
			text: rawNoteText.slice(0, 500),
			label: labelText,
			container: summarizeElement(container),
			insertionTarget: summarizeElement(insertionPlacement.target),
			insertionPosition: insertionPlacement.position,
			anchorRect: rectToObject(annotationElement.getBoundingClientRect()),
			rect: rectToObject(note.getBoundingClientRect()),
			scrollY: window.scrollY,
			replacedCount,
			scrolled,
			...(frame ? { framed: true, frameLoaded } : {}),
		};
	};

	// Draws a note's title and text as the whole content of Onhand's own note
	// frame (note-frame.html). Called by that page, never in a web page.
	const drawNoteInFrame = async (noteText, options = {}) => {
		ensureAnnotationStyles();
		const content = document.createElement("div");
		content.setAttribute("data-onhand-note-kind", "card");
		content.setAttribute("data-onhand-note-frame-content", options.layout === "fill" ? "fill" : "fit");
		applyAnnotationThemeToElement(content);
		const parts = await buildNoteParts(String(noteText ?? "").trim(), options.label);
		content.append(parts.label, parts.body);
		document.body.replaceChildren(content);
		return content;
	};

	const capturePrimaryScrollContainer = () => {
		const candidates = [];
		const viewportHeight = Math.max(1, Number(window.innerHeight || 0));
		const viewportWidth = Math.max(1, Number(window.innerWidth || 0));
		const addCandidate = (element, source, isWindow = false) => {
			const scrollTop = isWindow ? Number(window.scrollY || window.pageYOffset || 0) : Number(element?.scrollTop || 0);
			const scrollLeft = isWindow ? Number(window.scrollX || window.pageXOffset || 0) : Number(element?.scrollLeft || 0);
			const scrollHeight = isWindow
				? Math.max(Number(document.documentElement?.scrollHeight || 0), Number(document.body?.scrollHeight || 0))
				: Number(element?.scrollHeight || 0);
			const scrollWidth = isWindow
				? Math.max(Number(document.documentElement?.scrollWidth || 0), Number(document.body?.scrollWidth || 0))
				: Number(element?.scrollWidth || 0);
			const clientHeight = isWindow ? viewportHeight : Number(element?.clientHeight || 0);
			const clientWidth = isWindow ? viewportWidth : Number(element?.clientWidth || 0);
			const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
			const maxScrollLeft = Math.max(0, scrollWidth - clientWidth);
			if (maxScrollTop < 120 && maxScrollLeft < 120) return;
			if (!isWindow) {
				let rect = null;
				try { rect = element.getBoundingClientRect(); } catch {}
				const visible = rect && rect.bottom > 0 && rect.top < viewportHeight && rect.width > 80 && rect.height > 80;
				if (!visible || clientHeight < 120 || clientWidth < 120) return;
				let canScroll = false;
				try {
					const style = getComputedStyle(element);
					canScroll = /(auto|scroll|overlay)/.test(String(style.overflowY || "") + " " + String(style.overflowX || ""));
				} catch {}
				if (!canScroll && scrollTop <= 0 && scrollLeft <= 0) return;
			}
			const activeBonus = scrollTop > 0 || scrollLeft > 0 ? 10000 : 0;
			candidates.push({
				source,
				scrollTop,
				scrollLeft,
				scrollHeight,
				scrollWidth,
				clientHeight,
				clientWidth,
				maxScrollTop,
				maxScrollLeft,
				scrollRatio: maxScrollTop > 0 ? scrollTop / maxScrollTop : null,
				score: activeBonus + maxScrollTop + clientHeight * 0.5,
			});
		};
		addCandidate(null, "window", true);
		const seen = new Set();
		for (const element of [document.scrollingElement, document.documentElement, document.body, ...Array.from(document.querySelectorAll("*")).slice(0, 8000)]) {
			if (!element || seen.has(element)) continue;
			seen.add(element);
			addCandidate(element, element === document.scrollingElement ? "document-scrolling-element" : "scrollable-element");
		}
		candidates.sort((left, right) => Number(right.score || 0) - Number(left.score || 0));
		const best = candidates.find((candidate) => Number(candidate.scrollTop || 0) > 0 || Number(candidate.scrollLeft || 0) > 0) || candidates[0] || null;
		if (!best || (Number(best.scrollTop || 0) <= 0 && Number(best.scrollLeft || 0) <= 0)) return null;
		return best;
	};

	const captureState = async () => {
		syncPdfOverlayPositions();
		await waitForLayout();
		const annotations = Array.from(document.querySelectorAll('[data-onhand-highlight-kind]'))
			.map((annotationElement) => {
				if (!(annotationElement instanceof Element)) return null;
				const annotationId = String(annotationElement.getAttribute("data-onhand-annotation-id") || "");
				const kind = String(annotationElement.getAttribute("data-onhand-highlight-kind") || "unknown");
				const container = findAnnotationContainer(annotationElement);
				const note = annotationId ? findNoteForAnnotation(annotationId) : null;
				const label = note?.querySelector?.('[data-onhand-note-part="label"]');
				const body = note?.querySelector?.('[data-onhand-note-part="body"]');
				// A framed note's words are not in this page; whoever asked fills
				// them in from the extension's side by the frame's name.
				const frameToken = body?.getAttribute?.("data-onhand-note-frame") || null;
				let pdfAnchor = null;
				try {
					pdfAnchor = JSON.parse(annotationElement.getAttribute("data-onhand-pdf-anchor") || "null");
				} catch {
					pdfAnchor = null;
				}
				return {
					annotationId,
					kind,
					matchedText: normalizeText(annotationElement.getAttribute("data-onhand-matched-text") || getElementText(annotationElement)).slice(0, 500),
					container: summarizeElement(container),
					rect: rectToObject(annotationElement.getBoundingClientRect()),
					pdfAnchor,
					anchor: readHighlightAnchorAttribute(annotationElement),
					note: note
						? {
							noteId: note.getAttribute("data-onhand-note-id") || null,
							label: normalizeText(label?.textContent || "") || null,
							text: frameToken ? "" : normalizeText(body?.getAttribute?.("data-onhand-note-source") || body?.textContent || note.textContent || "").slice(0, 1000),
							rect: rectToObject(note.getBoundingClientRect()),
							...(frameToken ? { frameToken } : {}),
						}
						: null,
				};
			})
			.filter(Boolean);
		const capturedAnnotationIds = new Set(annotations.map((annotation) => annotation.annotationId).filter(Boolean));
		for (const record of getPdfAnnotationRegistry().values()) {
			if (!record?.annotationId || capturedAnnotationIds.has(record.annotationId) || !record.pdfAnchor) continue;
			annotations.push({
				annotationId: record.annotationId,
				kind: "pdf",
				matchedText: normalizeText(record.matchedText || record.pdfAnchor.matchedText || record.pdfAnchor.textQuote?.exact || "").slice(0, 500),
				container: {
					tag: "pdf-page",
					pageNumber: record.pdfAnchor.pageNumber,
					text: `PDF page ${record.pdfAnchor.pageNumber || ""}`.trim(),
				},
				rect: null,
				pdfAnchor: record.pdfAnchor,
				note: record.note
					? {
						noteId: record.note.noteId || null,
						label: record.note.label || null,
						text: normalizeText(record.note.text || "").slice(0, 1000),
						rect: null,
						...(record.note.frame ? { frameToken: record.note.frame.token } : {}),
					}
					: null,
				virtualized: true,
			});
		}

		return {
			url: location.href,
			title: document.title,
			capturedAt: Date.now(),
			scrollX: window.scrollX,
			scrollY: window.scrollY,
			scrollContainer: capturePrimaryScrollContainer(),
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
			},
			annotationCount: annotations.length,
			annotations,
		};
	};

	const syncAnnotationTheme = () => {
		const result = syncAnnotationThemeAttributes();
		if (result.updated > 0) {
			ensureAnnotationStyles();
		}
		return result;
	};

	const pickElements = async (message) => {
		if (!message) throw new Error("pickElements requires a message");
		return await new Promise((resolve) => {
			const selections = [];
			const selectedElements = new Set();

			const overlay = document.createElement("div");
			overlay.style.cssText =
				"position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483647;pointer-events:none";

			const highlight = document.createElement("div");
			highlight.style.cssText =
				"position:absolute;border:2px solid #3b82f6;background:rgba(59,130,246,0.1);transition:all 0.1s";
			overlay.appendChild(highlight);

			const banner = document.createElement("div");
			banner.style.cssText =
				"position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#1f2937;color:white;padding:12px 24px;border-radius:8px;font:14px sans-serif;box-shadow:0 4px 12px rgba(0,0,0,0.3);pointer-events:auto;z-index:2147483647;max-width:80vw;text-align:center";

			const describeSelected = (element) => ({
				...summarizeElement(element),
				html: String(element.outerHTML || "").slice(0, 500),
				parents: Array.from({ length: 5 })
					.reduce((acc, _value, index) => {
						const current = index === 0 ? element.parentElement : acc[index - 1]?.parentElement;
						if (!current || current === document.body) return acc;
						acc.push(current);
						return acc;
					}, [])
					.map((parent) => buildSelector(parent))
					.filter(Boolean)
					.join(" > "),
			});

			const updateBanner = () => {
				banner.textContent = `${message} (${selections.length} selected, Cmd/Ctrl+click to add, Enter to finish, Esc to cancel)`;
			};
			updateBanner();
			document.body.append(banner, overlay);

			const cleanup = () => {
				document.removeEventListener("mousemove", onMove, true);
				document.removeEventListener("click", onClick, true);
				document.removeEventListener("keydown", onKey, true);
				overlay.remove();
				banner.remove();
				selectedElements.forEach((el) => {
					el.style.outline = "";
				});
			};

			const onMove = (event) => {
				const element = document.elementFromPoint(event.clientX, event.clientY);
				if (!element || overlay.contains(element) || banner.contains(element)) return;
				const rect = element.getBoundingClientRect();
				highlight.style.cssText = `position:absolute;border:2px solid #3b82f6;background:rgba(59,130,246,0.1);top:${rect.top}px;left:${rect.left}px;width:${rect.width}px;height:${rect.height}px`;
			};

			const onClick = (event) => {
				if (banner.contains(event.target)) return;
				event.preventDefault();
				event.stopPropagation();
				const element = document.elementFromPoint(event.clientX, event.clientY);
				if (!element || overlay.contains(element) || banner.contains(element)) return;

				if (event.metaKey || event.ctrlKey) {
					if (!selectedElements.has(element)) {
						selectedElements.add(element);
						element.style.outline = "3px solid #10b981";
						selections.push(describeSelected(element));
						updateBanner();
					}
				} else {
					cleanup();
					resolve(selections.length > 0 ? selections : describeSelected(element));
				}
			};

			const onKey = (event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					cleanup();
					resolve(null);
				} else if (event.key === "Enter" && selections.length > 0) {
					event.preventDefault();
					cleanup();
					resolve(selections);
				}
			};

			document.addEventListener("mousemove", onMove, true);
			document.addEventListener("click", onClick, true);
			document.addEventListener("keydown", onKey, true);
		});
	};

	return {
		findElementsByText,
		findCitations,
		clickByText,
		typeByLabel,
		getAnnotationSurfaceInfo,
		highlightText: highlightTextForReader,
		getVisibleText,
		getPageLook,
		getChangeSince,
		getSearchResultLinks,
		getSelectionInfo,
		getViewportHeadings,
		getScrollState,
		scrollToAnnotation,
		showNote,
		drawNoteInFrame,
		captureState,
		checkStillShown,
		clearAnnotations,
		removeAnnotations,
		syncAnnotationTheme,
		pickElements,
	};
};

async function evaluateInTab(tabId, expression, options = {}) {
	const timeoutMs = clampNumber(options.timeoutMs, SCRIPT_EXECUTION_TIMEOUT_MS, { min: SCRIPT_EXECUTION_TIMEOUT_MS, max: 120000 });
	if (!options.skipScripting) {
		try {
			return await evaluateExpressionViaScripting(executeScriptInTabMainWorld, tabId, expression, timeoutMs);
		} catch (scriptError) {
			if (isRestrictedScriptingError(scriptError)) {
				throw scriptError;
			}
			// Firefox has no debugger. What ran in the page and failed there is the
			// answer; only a page that refused the expression as text needs another
			// route. One of Onhand's own page functions has its prebuilt file.
			// Firefox refuses text in the extension's own world as well, on every
			// page (seen in 158), so for any other expression that try is a last
			// one, and what the page answered is the error to report.
			if (!chrome.debugger) {
				if (!isEvaluationRefusedByPage(scriptError)) throw scriptError;
				if (options.pageFunction) return await runPageFunctionInExtensionWorld(tabId, options.pageFunction, timeoutMs);
				try {
					return await evaluateExpressionViaScripting(executeScriptInTab, tabId, expression, timeoutMs);
				} catch (extensionWorldError) {
					throw isEvaluationRefusedByPage(extensionWorldError) ? scriptError : extensionWorldError;
				}
			}
			try {
				return await withOperationTimeout(
					withDebugger(tabId, async ({ send }) => {
						const response = await send("Runtime.evaluate", {
							expression,
							awaitPromise: true,
							returnByValue: true,
							userGesture: true,
						});
						if (response.exceptionDetails) {
							throw new Error(
								response.exceptionDetails.exception?.description ||
									response.exceptionDetails.text ||
									scriptError?.message ||
									"Runtime.evaluate failed",
							);
						}
						return normalizeRemoteObject(response.result);
					}),
					timeoutMs,
					"Debugger evaluation timed out",
				);
			} catch (debuggerError) {
				if (!isDebuggerUnavailableError(debuggerError)) throw debuggerError;
				// Chrome has a debugger and would not attach it. The page refused
				// the expression as text, and Chrome refuses text in the
				// extension's own world too, on every page. One of Onhand's own
				// page functions can still be loaded from its prebuilt file,
				// which neither policy stops; it then runs in the extension's
				// world, where the page's document is the same and its scripts'
				// own variables are out of sight. Anything else (the reader's
				// own expression) has no route left, and what the page answered
				// says more than the debugger's refusal.
				if (options.pageFunction && isEvaluationRefusedByPage(scriptError)) {
					return await runPageFunctionInExtensionWorld(tabId, options.pageFunction, timeoutMs);
				}
				throw scriptError;
			}
		}
	}
	return await withOperationTimeout(
		withDebugger(tabId, async ({ send }) => {
			const response = await send("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
				userGesture: true,
			});
			if (response.exceptionDetails) {
				throw new Error(
					response.exceptionDetails.exception?.description ||
						response.exceptionDetails.text ||
						"Runtime.evaluate failed",
				);
			}
			return normalizeRemoteObject(response.result);
		}),
		timeoutMs,
		"Debugger evaluation timed out",
	);
}

// Runs one of Onhand's own page functions from its prebuilt file, in the
// extension's world of the tab: { name, argument }. Same result and errors as
// the evaluated expression. The function is called through a wrapper and not
// handed to chrome.scripting itself, because Chrome drops an error an injected
// function throws: a click that found nothing would come back as done.
const PAGE_FUNCTIONS_FILE = "page-functions-content.js";

async function runPageFunctionInExtensionWorld(tabId, pageFunction, timeoutMs) {
	const payload = await withOperationTimeout(
		(async () => {
			await chrome.scripting.executeScript({ ...(await injectionTiming(tabId)), target: { tabId }, files: [PAGE_FUNCTIONS_FILE] });
			return await executeScriptInTab(
				tabId,
				async (name, argument) => {
					try {
						const run = globalThis.__onhandPageFunctions?.[name];
						if (typeof run !== "function") return { ok: false, error: `Onhand page function is not loaded: ${name}` };
						const value = await run(argument);
						if (value == null || ["string", "number", "boolean"].includes(typeof value)) return { ok: true, value };
						try {
							return { ok: true, value: JSON.parse(JSON.stringify(value)) };
						} catch {
							return { ok: true, value: String(value) };
						}
					} catch (error) {
						return { ok: false, error: error?.message || String(error) };
					}
				},
				[pageFunction.name, pageFunction.argument],
			);
		})(),
		timeoutMs,
		"Script evaluation timed out",
	);
	if (!payload?.ok) throw new Error(payload?.error || "Script evaluation failed");
	return normalizeExecuteScriptValue(payload.value);
}

// The expression that calls one of Onhand's own page functions, with its name
// for a browser that will not take it as text. scripts/
// build-page-toolkit-content.mjs lists the functions the prebuilt file holds.
function pageFunctionCall(func, argument) {
	const text = JSON.stringify(argument);
	return { expression: `(${func.toString()})(${text})`, options: { pageFunction: { name: func.name, argument: JSON.parse(text) } } };
}

// The PDFs a page links to, for the search across them.
async function collectPdfLinksInPage({ limit = 100 } = {}) {
	return Array.from(document.querySelectorAll("a[href]"), (anchor) => ({
		title: String(anchor.textContent || anchor.getAttribute("aria-label") || anchor.getAttribute("title") || "").replace(/\s+/g, " ").trim(),
		url: anchor.href || "",
	}))
		.filter((link) => /^https?:\/\//i.test(link.url) && /\.pdf(?:[?#]|$)/i.test(link.url))
		.slice(0, limit);
}

async function getPageToolkitOptions(tab = null) {
	const options = {
		fontUrls: getExtensionFontUrls(),
		katexUrl: chrome.runtime.getURL("vendor/katex.mjs"),
		theme: await getOnhandThemePreference(),
	};
	if (typeof tab?.url === "string" && tab.url) options.sourceTabUrl = tab.url;
	if (typeof tab?.title === "string" && tab.title) options.sourceTabTitle = tab.title;
	return options;
}

// A framed note's title and text wait here, under a random name, for Onhand's
// own note frame (note-frame.html) to collect. The page the note sits on is
// given only that name, and a page cannot ask the extension for anything, so
// its scripts never see the words. Session storage outlives a sleeping
// service worker: a frame the page moves is loaded again and collects its
// note again.
const NOTE_FRAME_STORAGE_PREFIX = "onhandNoteFrame:";
const NOTE_FRAME_NAME_PATTERN = /^[0-9a-f]{64}$/;
const NOTE_FRAME_MAX_TEXT_CHARS = 8000;
const NOTE_FRAME_MAX_LABEL_CHARS = 200;
const NOTE_FRAME_KEEP = 300;
const NOTE_FRAME_WAIT_MS = 1200;
let noteFramesSincePrune = 0;

async function createNoteFrame(tabId, noteText, label) {
	const name = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
	const { fontUrls, katexUrl } = await getPageToolkitOptions();
	await chrome.storage.session.set({
		[`${NOTE_FRAME_STORAGE_PREFIX}${name}`]: {
			text: String(noteText || "").trim().slice(0, NOTE_FRAME_MAX_TEXT_CHARS),
			label: String(label || "").replace(/\s+/g, " ").trim().slice(0, NOTE_FRAME_MAX_LABEL_CHARS),
			tabId,
			createdAt: Date.now(),
			fontUrls,
			katexUrl,
		},
	});
	// Also right after the worker wakes, when the count starts again at zero.
	if (noteFramesSincePrune === 0) pruneNoteFrames().catch(() => {});
	noteFramesSincePrune = (noteFramesSincePrune + 1) % 20;
	return { url: chrome.runtime.getURL("note-frame.html"), token: name, waitMs: NOTE_FRAME_WAIT_MS };
}

async function readNoteFrames(names) {
	const keys = names.filter((name) => NOTE_FRAME_NAME_PATTERN.test(String(name || ""))).map((name) => `${NOTE_FRAME_STORAGE_PREFIX}${name}`);
	if (!keys.length) return new Map();
	const stored = await chrome.storage.session.get(keys);
	return new Map(Object.entries(stored).map(([key, record]) => [key.slice(NOTE_FRAME_STORAGE_PREFIX.length), record]));
}

// Drops the notes of a closed tab, and the oldest ones past the number kept.
async function pruneNoteFrames(closedTabId = null) {
	const stored = await chrome.storage.session.get(null);
	const records = Object.entries(stored)
		.filter(([key]) => key.startsWith(NOTE_FRAME_STORAGE_PREFIX))
		.sort((left, right) => Number(right[1]?.createdAt || 0) - Number(left[1]?.createdAt || 0));
	const open = records.filter(([, record]) => closedTabId == null || record?.tabId !== closedTabId);
	const drop = [...records.filter((entry) => !open.includes(entry)), ...open.slice(NOTE_FRAME_KEEP)].map(([key]) => key);
	if (drop.length) await chrome.storage.session.remove(drop);
}

// Framed notes come from chat apps, which Onhand for Firefox does not have, so
// a tab closed while its background sleeps leaves none behind.
tidyOnTabEvent(chrome.tabs.onRemoved, (tabId) => {
	pruneNoteFrames(tabId).catch(() => {});
	forgetGoogleDocsTab(tabId);
});

// A page's own account of its notes has no words for a framed one; put them
// back for callers on the extension's side.
async function fillFramedNoteText(page) {
	const framed = (Array.isArray(page?.annotations) ? page.annotations : []).map((annotation) => annotation?.note).filter((note) => note?.frameToken);
	if (!framed.length) return page;
	const records = await readNoteFrames(framed.map((note) => note.frameToken));
	for (const note of framed) {
		const record = records.get(note.frameToken);
		if (!record) continue;
		note.text = String(record.text || "").replace(/\s+/g, " ").trim().slice(0, 1000);
		note.label = record.label || null;
	}
	return page;
}

// What a reader would do with their hands. Chrome runs these through the
// debugger, whose evaluation counts as the reader's own gesture: without one a
// page's button may not open a window, start a download or play sound. They
// keep that route where the debugger can be used, and run from the prebuilt
// toolkit file where it cannot.
const PAGE_TOOLKIT_METHODS_RUN_WITH_A_GESTURE = new Set(["clickByText", "typeByLabel"]);

function pageToolkitMethodLoadsFromFile(methodName) {
	return IS_FIREFOX || !PAGE_TOOLKIT_METHODS_RUN_WITH_A_GESTURE.has(methodName);
}

async function executePageToolkitMethodViaScripting(tabId, methodName, args = [], toolkitOptions = {}, fromFile = pageToolkitMethodLoadsFromFile(methodName)) {
	// The toolkit is loaded into the page from its prebuilt file, not
	// evaluated from its source. In Chrome evaluating never worked: an
	// extension's own world refuses script given as text, on every page, so
	// each call failed here and another route had to rescue it. For highlights
	// and notes that was the all-frames route below; for reads it was the
	// debugger, which Chrome refuses where developer tools are turned off by
	// whoever manages the device (a school Chromebook), and there reading what
	// is on screen, the headings in view, the scroll position, the reader's
	// selection and a search for a button all failed. In Firefox evaluating
	// works but is slow enough on long pages to hit the script timeout.
	const useToolkitFile = fromFile && (await injectPageToolkitFactoryFile(tabId));
	const payload = await executeScriptInTab(
		tabId,
		async (toolkitSource, targetMethodName, targetArgs, targetToolkitOptions, preferToolkitFile) => {
			try {
				const toolkitFactory =
					preferToolkitFile && typeof globalThis.__onhandPageToolkitFactory === "function"
						? globalThis.__onhandPageToolkitFactory
						: (0, eval)(`(${toolkitSource})`);
				const toolkit = toolkitFactory(targetToolkitOptions);
				return {
					ok: true,
					value: await toolkit[targetMethodName](...(Array.isArray(targetArgs) ? targetArgs : [])),
				};
			} catch (error) {
				return {
					ok: false,
					error: error?.message || String(error),
					childFrames: window.length,
					usesMathJax: Boolean(document.querySelector('script[src*="mathjax" i], mjx-container, .MathJax')),
				};
			}
		},
		[createPageToolkit.toString(), methodName, args, toolkitOptions, useToolkitFile],
	);
	if (!payload?.ok) {
		throw Object.assign(new Error(payload?.error || `Page toolkit method failed: ${methodName}`), {
			missed: isHighlightMiss(payload, methodName, args) ? [{ ...payload, frameId: 0 }] : [],
		});
	}
	return payload.value;
}

async function injectPageToolkitFactoryFile(tabId) {
	try {
		await chrome.scripting.executeScript({ ...(await injectionTiming(tabId)), target: { tabId }, files: ["page-toolkit-content.js"] });
		return true;
	} catch {
		return false;
	}
}

function pageToolkitExecutionTimeoutMs(methodName) {
	return ["highlightText", "showNote", "scrollToAnnotation"].includes(methodName) ? PAGE_TOOLKIT_ANNOTATION_TIMEOUT_MS : SCRIPT_EXECUTION_TIMEOUT_MS;
}

async function getAllFramesForTab(tabId) {
	if (!chrome.webNavigation?.getAllFrames) return [];
	return await new Promise((resolve, reject) => {
		try {
			chrome.webNavigation.getAllFrames({ tabId }, (frames) => {
				const error = chrome.runtime.lastError;
				if (error) {
					reject(new Error(error.message || "Could not inspect tab frames"));
					return;
				}
				resolve(Array.isArray(frames) ? frames : []);
			});
		} catch (error) {
			reject(error);
		}
	});
}

async function getOnhandPdfViewerFrameIds(tabId) {
	const frames = await getAllFramesForTab(tabId);
	return frames
		.filter((frame) => typeof frame?.frameId === "number" && isOwnExtensionPdfViewerUrl(frame.url))
		.map((frame) => frame.frameId);
}

async function executeScriptInFrame(tabId, frameId, func, args = []) {
	const results = await chrome.scripting.executeScript({
		...(await injectionTiming(tabId)),
		target: { tabId, frameIds: [frameId] },
		world: "ISOLATED",
		func,
		args,
	});
	if (!Array.isArray(results) || results.length === 0) {
		throw new Error(`No script result returned for frame ${frameId}`);
	}
	return results[0].result;
}

function isInjectableFrameUrl(value) {
	try {
		const parsed = new URL(String(value || ""));
		if (["http:", "https:", "file:", "data:"].includes(parsed.protocol) || parsed.href === "about:srcdoc") return true;
		// Own-extension frames (the Onhand PDF viewer) are injectable; other
		// extensions' frames — notably the browser's native PDF viewer — are
		// not, and trying to inject into them aborts the whole allFrames call.
		if (/^(?:chrome|moz)-extension:$/.test(parsed.protocol)) return parsed.origin === new URL(chrome.runtime.getURL("")).origin;
		return false;
	} catch {
		return false;
	}
}

async function getInjectableFrameIds(tabId) {
	const frames = await getAllFramesForTab(tabId);
	return frames.filter((frame) => typeof frame?.frameId === "number" && isInjectableFrameUrl(frame.url)).map((frame) => frame.frameId);
}

// How long a frame that does not answer is waited for: by a command that looks
// for text, and by those about marks, whose own limits are short.
const FRAME_WAIT_MS = 8000;
const MARKS_FRAME_WAIT_MS = 1500;
// When no frame is busy, all have answered that will once none has for this long.
const FRAME_QUIET_MS = 50;
// No mark is in a frame that has not loaded: such a frame need not load to say so.
const MARKS_FRAMES = { timing: { injectImmediately: true }, waitMs: MARKS_FRAME_WAIT_MS };
// The questions that are out, by token: what to do when a frame answers.
const frameQuestions = new Map();
// By frame id (never used twice): since when a frame has not answered. By the tab
// id below zero: since when a frame that is not listed yet is waited for. By
// "busy" and the tab id: since when some frame, listed or not, runs nothing at all.
const silentFrames = new Map();
// By tab: who the last question was not answered by.
const framesLeftOut = new Map();

function noteFrameAnswer(message, sender) {
	if (message.loaded) silentFrames.delete(sender.frameId);
	frameQuestions.get(message.token)?.(sender.frameId);
}

// The frames of a tab that can run a script now. The browser gives no answer for
// any of them while one has none: a frame that loads once it is scrolled to, an
// advert whose server never answers or never finishes, one that is busy. So each
// frame says by message that it is there, and the work then goes to those: work
// that had run in some of the frames could not be sent again. A listed frame that
// is silent may only be busy, and hold the text. It gets its time once, until it
// has answered. Every wait counts from the start of the command.
async function answeringFrameIds(tabId, { timing, waitMs = FRAME_WAIT_MS } = {}) {
	timing ??= await injectionTiming(tabId);
	const startedAt = Date.now();
	const token = crypto.randomUUID();
	const answered = new Set();
	const asked = new Set();
	const settled = new Set();
	const busyKey = `busy ${tabId}`;
	let answeredAt = startedAt;
	let refused = false;
	let busy = true;
	let lookAt = 0;
	const answer = (frameId) => {
		answered.add(frameId);
		answeredAt = Date.now();
	};
	const ask = async (target) => {
		const func = (token, early) => void chrome.runtime.sendMessage({ type: "frame:answers", token, loaded: !early || document.readyState !== "loading" })?.catch?.(() => {});
		return (await chrome.scripting.executeScript({ ...timing, target: { tabId, ...target }, args: [token, timing.injectImmediately === true], func })).map((entry) => entry.frameId);
	};
	const all = ask({ allFrames: true });
	frameQuestions.set(token, answer);
	try {
		while (true) {
			try {
				const frameIds = await Promise.race([refused ? null : all, delay(Math.max(FRAME_QUIET_MS / 2, (Date.now() - startedAt) / 20))].filter(Boolean));
				if (frameIds) {
					framesLeftOut.delete(tabId);
					return frameIds;
				}
			} catch (error) {
				// A frame of another extension (the browser's PDF viewer on every PDF
				// tab) makes Chrome refuse the call for all of them.
				if (!isRestrictedScriptingError(error)) throw error;
				refused = true;
			}
			if (busy && Date.now() >= lookAt) {
				// A frame with no page in it answers this at once, and a busy one when it is
				// free. Asked again, because a page that goes away meanwhile never answers.
				lookAt = Date.now() + 500;
				chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: () => {} }).catch(() => {}).then(() => {
					busy = false;
					answeredAt = Date.now();
					silentFrames.delete(busyKey);
				});
			}
			const listed = await getInjectableFrameIds(tabId);
			const loading = waitMs === FRAME_WAIT_MS && (await chrome.tabs.get(tabId)).status === "loading";
			if (!refused && Date.now() - answeredAt < FRAME_QUIET_MS) continue;
			const silent = (listed.length ? listed : [0]).filter((frameId) => !answered.has(frameId) && !settled.has(frameId));
			if (!refused && loading) silent.push(-tabId);
			if (busy) silent.push(busyKey);
			for (const frameId of silent) {
				const isNew = !silentFrames.has(frameId);
				if (isNew && frameId) silentFrames.set(frameId, startedAt);
				if (!(frameId >= 0) || asked.has(frameId) || !(isNew || refused)) continue;
				asked.add(frameId);
				// A frame that shows an error page is listed, and never answers.
				ask({ frameIds: [frameId] }).catch(() => []).then((frameIds) => {
					frameIds.forEach(answer);
					if (!frameIds.length) silentFrames.delete(frameId);
					settled.add(frameId);
				});
			}
			// The work in many frames takes seconds too, and a command has 15 of them.
			const enoughMs = waitMs === FRAME_WAIT_MS ? Math.max(waitMs / 2, waitMs - 10 * listed.length) : waitMs;
			if (silent.every((frameId) => Date.now() - (silentFrames.get(frameId) ?? startedAt) >= enoughMs)) {
				framesLeftOut.set(tabId, silent.filter((frameId) => frameId !== -tabId));
				return [...answered];
			}
		}
	} finally {
		frameQuestions.delete(token);
		all.catch(() => {});
	}
}

// For a read that a frame was left out of: the model is told that text may be missing.
function leftOutNote(tabId) {
	return framesLeftOut.get(tabId)?.length ? { unfinished: true } : {};
}

async function runInFrames(tabId, frameIds, injection, timing) {
	timing ??= await injectionTiming(tabId);
	const run = (ids) => chrome.scripting.executeScript({ ...timing, target: { tabId, ...(ids === "all" ? { allFrames: true } : { frameIds: ids }) }, ...injection });
	if (!frameIds.length) return [];
	try {
		return await run(frameIds);
	} catch (error) {
		// One of them has gone, or moved to where Onhand may not run, since it
		// answered: then none has run it.
		if (frameIds.length === 1 || !(isRestrictedScriptingError(error) || /No frame with id|Invalid frame ID/i.test(error?.message || ""))) throw error;
		return (await Promise.all(frameIds.map((frameId) => run([frameId]).catch(() => [])))).flat();
	}
}

async function executeScriptInFramesWithFallback(tabId, world, func, args, frameIds, timing) {
	return await runInFrames(tabId, frameIds || (await answeringFrameIds(tabId)), { world, func, args }, timing);
}

async function executeScriptInAllFrames(tabId, func, args = [], frameIds, timing) {
	return await executeScriptInFramesWithFallback(tabId, "ISOLATED", func, args, frameIds, timing);
}

async function executeScriptInAllFramesMainWorld(tabId, func, args = []) {
	return await executeScriptInFramesWithFallback(tabId, "MAIN", func, args);
}

async function evaluateInOnhandPdfViewerFrameViaScripting(tabId, expression, missingMessage) {
	const frameIds = await getOnhandPdfViewerFrameIds(tabId);
	if (!frameIds.length) throw new Error(missingMessage);
	let lastError = null;
	for (const frameId of frameIds) {
		try {
			const payload = await executeScriptInFrame(
				tabId,
				frameId,
				async (source) => {
					try {
						const value = await (0, eval)(source);
						return {
							ok: true,
							value: (() => {
								if (value == null) return value;
								if (["string", "number", "boolean"].includes(typeof value)) return value;
								try {
									return JSON.parse(JSON.stringify(value));
								} catch {
									return String(value);
								}
							})(),
						};
					} catch (error) {
						return {
							ok: false,
							error: error?.message || String(error),
						};
					}
				},
				[expression],
			);
			if (!payload?.ok) throw new Error(payload?.error || missingMessage);
			return normalizeExecuteScriptValue(payload.value);
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError || new Error(missingMessage);
}

async function callOnhandPdfViewerFrameViaBridge(tabId, commandPayload, missingMessage, sourceUrl = "") {
	const tab = await chrome.tabs.get(tabId);
	const pdfUrl = sourceUrl ? String(sourceUrl).trim() : await resolveInlineOnhandPdfViewerSourceUrl(tabId, tab);
	const token = await ensureInlinePdfViewerBridgeToken(pdfUrl);
	const viewerUrlPrefix = chrome.runtime.getURL("pdf-viewer.html");
	const frameResults = await executeScriptInAllFrames(
		tabId,
		async (bridgeToken, targetPdfUrl, targetCommandPayload, timeoutMs, expectedViewerUrlPrefix) => {
			const frame = document.querySelector("#onhand-inline-pdf-viewer-frame, iframe[data-onhand-inline-pdf-frame]");
			if (!frame?.contentWindow) {
				return {
					ok: false,
					error: "No inline Onhand PDF viewer frame found",
				};
			}
			const frameSrc = String(frame.getAttribute("src") || frame.src || "");
			if (!frameSrc.startsWith(expectedViewerUrlPrefix)) {
				return {
					ok: false,
					error: "Inline Onhand PDF viewer frame has an unexpected source",
				};
			}

			const requestId = `onhand-pdf-viewer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
			return await new Promise((resolve) => {
				const channel = new MessageChannel();
				let finished = false;
				const finish = (value) => {
					if (finished) return;
					finished = true;
					clearTimeout(timeoutId);
					try {
						channel.port1.close();
					} catch {}
					resolve(value);
				};
				const timeoutId = setTimeout(() => {
					finish({
						ok: false,
						error: "Timed out waiting for inline Onhand PDF viewer bridge",
					});
				}, timeoutMs);
				channel.port1.onmessage = (event) => {
					const data = event?.data || {};
					if (data.requestId !== requestId) return;
					finish(data);
				};
				try {
					channel.port1.start?.();
					frame.contentWindow.postMessage(
						{
							...(targetCommandPayload && typeof targetCommandPayload === "object" ? targetCommandPayload : {}),
							type: "onhand-pdf-viewer-bridge-command",
							requestId,
							token: bridgeToken,
							sourceUrl: targetPdfUrl,
						},
						"*",
						[channel.port2],
					);
				} catch (error) {
					finish({
						ok: false,
						error: error?.message || String(error),
					});
				}
			});
		},
		[token, pdfUrl, commandPayload, PDF_READER_FRAME_EXECUTION_TIMEOUT_MS, viewerUrlPrefix],
	);
	const payload = frameResults.find((result) => result?.result?.ok)?.result;
	if (!payload && frameResults.length) {
		const errors = frameResults
			.map((result) => result?.result?.error)
			.filter(Boolean);
		if (errors.length) throw new Error(errors[errors.length - 1]);
	}
	if (!payload?.ok) throw new Error(payload?.error || missingMessage);
	return normalizeExecuteScriptValue(payload.value);
}

async function callOnhandPdfViewerFrameViaRuntimePort(tabId, commandPayload, missingMessage, sourceUrl = "") {
	const tab = await chrome.tabs.get(tabId);
	const pdfUrl = sourceUrl ? String(sourceUrl).trim() : await resolveInlineOnhandPdfViewerSourceUrl(tabId, tab);
	const record = onhandPdfViewerPortRecords.get(onhandPdfViewerPortKey(tabId, pdfUrl));
	if (!record?.port) throw new Error(missingMessage || "No Onhand PDF viewer runtime port found");
	const requestId = `onhand-pdf-viewer-port-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	return await new Promise((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			try {
				record.port.onMessage.removeListener(onMessage);
			} catch {}
		};
		const finish = (fn, value) => {
			cleanup();
			fn(value);
		};
		const timeoutId = setTimeout(() => {
			finish(reject, new Error("Timed out waiting for Onhand PDF viewer runtime bridge"));
		}, PDF_READER_FRAME_EXECUTION_TIMEOUT_MS);
		const onMessage = (message) => {
			if (message?.type !== "onhand-pdf-viewer-evaluate-result" || message.requestId !== requestId) return;
			if (!message.ok) {
				const error = new Error(message.error || missingMessage || "Onhand PDF viewer runtime bridge failed");
				// The viewer ran the command and this is its answer, not a failed delivery.
				error.onhandPdfViewerAnswered = true;
				finish(reject, error);
				return;
			}
			finish(resolve, normalizeExecuteScriptValue(message.value));
		};
		try {
			record.port.onMessage.addListener(onMessage);
			record.port.postMessage({
				...(commandPayload && typeof commandPayload === "object" ? commandPayload : {}),
				type: "onhand-pdf-viewer-evaluate",
				requestId,
			});
		} catch (error) {
			finish(reject, error);
		}
	});
}

function collectDebuggerFrameTree(frameTree, frames = []) {
	if (!frameTree?.frame) return frames;
	frames.push(frameTree.frame);
	for (const child of frameTree.childFrames || []) {
		collectDebuggerFrameTree(child, frames);
	}
	return frames;
}

function frameOrContextLooksLikeGoogleScholarReader(frame, context) {
	const values = [
		frame?.url,
		frame?.urlFragment,
		context?.origin,
		context?.name,
		context?.auxData?.name,
	]
		.filter(Boolean)
		.map(String);
	return values.some((value) => value.startsWith(GOOGLE_SCHOLAR_READER_FRAME_PREFIX));
}

function frameOrContextLooksLikeOwnExtension(frame, context) {
	const ownExtensionRoot = chrome.runtime.getURL("");
	const values = [
		frame?.url,
		frame?.urlFragment,
		context?.origin,
		context?.name,
		context?.auxData?.name,
	]
		.filter(Boolean)
		.map(String);
	return values.some((value) => value.startsWith(ownExtensionRoot));
}

function frameOrContextLooksLikeOnhandPdfViewer(frame, context) {
	const values = [
		frame?.url,
		frame?.urlFragment,
		context?.origin,
		context?.name,
		context?.auxData?.name,
	]
		.filter(Boolean)
		.map(String);
	return values.some((value) => isOnhandPdfViewerLikeUrl(value));
}

function isUnsupportedPdfSurfacePayload(payload) {
	return payload && typeof payload === "object" && payload.surface === "pdf" && payload.unsupported === true;
}

function shouldRetryGoogleScholarReaderFrame(methodName, payload) {
	if (isUnsupportedPdfSurfacePayload(payload)) return true;
	if (methodName === "getSelectionInfo" && payload && typeof payload === "object" && payload.hasSelection === false) return true;
	if (methodName === "captureState" && payload && typeof payload === "object" && Number(payload.annotationCount || 0) === 0) return true;
	if (methodName === "clearAnnotations") return true;
	return false;
}

function annotateGoogleScholarReaderFrameFallbackFailure(payload, error) {
	if (!payload || typeof payload !== "object") return payload;
	return {
		...payload,
		readerFrameFallback: {
			attempted: true,
			ok: false,
			error: error?.message || String(error || "Google Scholar PDF Reader frame fallback failed"),
		},
	};
}

function annotateGoogleScholarReaderFrameFallbackFailureIfRelevant(methodName, payload, error) {
	if (!error || !payload || typeof payload !== "object") return payload;
	if (!shouldRetryGoogleScholarReaderFrame(methodName, payload)) return payload;
	return annotateGoogleScholarReaderFrameFallbackFailure(payload, error);
}

// The viewer frame executor joins the failure messages of its delivery
// attempts. Treat the result as "frame not present" only when every part
// is a missing-frame/transport miss; anything else is a real error from
// the viewer surface and should be surfaced instead of the generic
// main-world unsupported-PDF error (see docs/onhand-pdf-qa-2026-06-09.md).
function isMissingOnhandPdfViewerFrameError(error) {
	const message = error?.message || String(error || "");
	if (!message.trim()) return false;
	return message.split("; ").every((part) => /No Onhand PDF viewer (runtime port|frame)|frame context found/i.test(part));
}

function annotateOnhandPdfViewerFrameFallbackFailure(payload, error) {
	if (!payload || typeof payload !== "object") return payload;
	return {
		...payload,
		onhandPdfViewerFrameFallback: {
			attempted: true,
			ok: false,
			error: error?.message || String(error || "Onhand PDF viewer frame fallback failed"),
		},
	};
}

function isLikelyPdfTabUrl(value) {
	try {
		const url = new URL(String(value || ""));
		if (/\.pdf$/i.test(url.pathname)) return true;
		if (/(?:^|\/)pdfs?(?:\/|$)/i.test(url.pathname)) return true;
		for (const [name, raw] of url.searchParams.entries()) {
			const key = String(name || "").toLowerCase();
			const parameterValue = String(raw || "").toLowerCase();
			if ((key === "format" || key === "type" || key === "output" || key === "view") && parameterValue === "pdf") return true;
			if (/\.pdf(?:[?#]|$)/i.test(parameterValue)) return true;
		}
		return false;
	} catch {
		const text = String(value || "");
		return /\.pdf(?:[?#]|$)/i.test(text) || /(?:^|\/)pdfs?(?:\/|$)/i.test(text) || /(?:[?&#](?:format|type|output|view)=pdf)(?:&|$)/i.test(text);
	}
}

function shouldTryGoogleScholarReaderFrameForTab(tab, payload = null) {
	if (isUnsupportedPdfSurfacePayload(payload) && payload.viewer === "google-scholar") return true;
	return isLikelyPdfTabUrl(tab?.url);
}

function shouldTryOnhandPdfViewerFrameForTab(tab, payload = null) {
	if (isOwnExtensionPdfViewerUrl(tab?.url)) return payload == null || isUnsupportedPdfSurfacePayload(payload);
	if (isUnsupportedPdfSurfacePayload(payload)) return true;
	return isLikelyPdfTabUrl(tab?.url);
}

// The longest a tab's frames get to report their contexts.
const FRAME_CONTEXTS_TIMEOUT_MS = 150;

async function withDebuggerFrameContexts(tabId, findMatchingContexts, fn) {
	return await withDebugger(tabId, async ({ send, target }) => {
		const contexts = [];
		const framesWithContext = new Set();
		let frames = [];
		let earlierEventsArrived = false;
		let finishWaiting;
		const everyFrameReported = new Promise((resolve) => {
			finishWaiting = resolve;
		});
		const onEvent = (source, method, params) => {
			if (source.tabId !== target.tabId) return;
			if (method === "Runtime.executionContextCreated" && params?.context) {
				contexts.push(params.context);
				framesWithContext.add(params.context.auxData?.frameId);
			} else if (method === "Page.lifecycleEvent") {
				earlierEventsArrived = true;
			}
			if (earlierEventsArrived && frames.every((frame) => framesWithContext.has(frame.id))) finishWaiting();
		};
		debuggerApi.onEvent.addListener(onEvent);
		try {
			await send("Page.enable");
			await send("Runtime.enable");
			const frameTree = await send("Page.getFrameTree");
			frames = collectDebuggerFrameTree(frameTree?.frameTree);
			// The contexts come as events, which an answer can overtake. Events
			// keep their order, and a loaded page answers this command with some
			// of its own: once one of those is here, so is every context the tab
			// had when its frames were listed. The fixed wait this replaces was
			// most of the three seconds before the first question about a PDF.
			send("Page.setLifecycleEventsEnabled", { enabled: true }).catch(() => {});
			await Promise.race([everyFrameReported, delay(FRAME_CONTEXTS_TIMEOUT_MS)]);
			const frameById = new Map(frames.map((frame) => [frame.id, frame]));
			const candidates = contexts.filter((context) => {
				const frame = frameById.get(context?.auxData?.frameId);
				return findMatchingContexts(frame, context);
			});
			return await fn({ send, candidates });
		} finally {
			debuggerApi.onEvent.removeListener(onEvent);
		}
	});
}

async function evaluateDebuggerExpression(send, expression, contextId, missingMessage) {
	const params = {
		expression,
		awaitPromise: true,
		returnByValue: true,
		userGesture: true,
	};
	if (typeof contextId === "number") params.contextId = contextId;
	const response = await send("Runtime.evaluate", params);
	if (response.exceptionDetails) {
		throw new Error(
			response.exceptionDetails.exception?.description ||
				response.exceptionDetails.text ||
				missingMessage,
		);
	}
	return normalizeRemoteObject(response.result);
}

async function evaluateInMatchingDebuggerFrame(tabId, findMatchingContexts, expression, missingMessage) {
	return await withDebugger(tabId, async ({ send }) => {
		await send("Page.enable");
		await send("Runtime.enable");
		const frameTree = await send("Page.getFrameTree");
		const frames = collectDebuggerFrameTree(frameTree?.frameTree);
		const candidates = frames.filter((frame) => findMatchingContexts(frame, null));
		if (!candidates.length) throw new Error(missingMessage);

		let lastError = null;
		for (const frame of candidates) {
			try {
				const world = await send("Page.createIsolatedWorld", {
					frameId: frame.id,
					worldName: "onhand-frame-eval",
					grantUniversalAccess: true,
				});
				if (!world?.executionContextId) throw new Error(missingMessage);
				return await evaluateDebuggerExpression(send, expression, world.executionContextId, missingMessage);
			} catch (error) {
				lastError = error;
			}
		}
		throw lastError || new Error(missingMessage);
	});
}

async function evaluateInMatchingFrame(tabId, findMatchingContexts, expression, missingMessage) {
	try {
		return await evaluateInMatchingDebuggerFrame(tabId, findMatchingContexts, expression, missingMessage);
	} catch (frameError) {
		return await withDebuggerFrameContexts(tabId, findMatchingContexts, async ({ send, candidates }) => {
			if (!candidates.length) throw frameError || new Error(missingMessage);
			let lastError = null;
			for (const context of candidates) {
				try {
					return await evaluateDebuggerExpression(send, expression, context.id, missingMessage);
				} catch (error) {
					lastError = error;
				}
			}
			throw lastError || frameError || new Error(missingMessage);
		});
	}
}

function isOnhandPdfViewerAnswer(error) {
	return error?.onhandPdfViewerAnswered === true && !/Unsupported Onhand PDF viewer toolkit method/i.test(String(error?.message || ""));
}

async function executePageToolkitMethodViaOnhandPdfViewerFrame(tabId, methodName, args = [], toolkitOptions = {}) {
	const missingMessage = `No Onhand PDF viewer frame context found for ${methodName}`;
	const commandPayload = {
		command: "page-toolkit-method",
		methodName,
		args,
		toolkitOptions,
	};
	try {
		return await callOnhandPdfViewerFrameViaRuntimePort(tabId, commandPayload, missingMessage);
	} catch (runtimePortError) {
		// The viewer ran the method and said why it failed (a quote it does not
		// hold, a page that is not there). The other routes reach the same
		// viewer: each ran the method again for the same answer, and on a tab
		// the debugger may not attach to, the last one added Chrome's refusal to
		// the message. Only a method the viewer lacks goes on to the generic toolkit.
		if (isOnhandPdfViewerAnswer(runtimePortError)) throw runtimePortError;
		try {
			return await callOnhandPdfViewerFrameViaBridge(tabId, commandPayload, missingMessage);
		} catch (bridgeFrameError) {
			try {
				const serializedArgs = args.map((arg) => JSON.stringify(arg === undefined ? null : arg)).join(", ");
				const serializedOptions = JSON.stringify(toolkitOptions);
				const expression = `(async () => { const toolkit = (${createPageToolkit.toString()})(${serializedOptions}); return await toolkit[${JSON.stringify(methodName)}](${serializedArgs}); })()`;
				return await evaluateInOnhandPdfViewerFrameViaScripting(tabId, expression, missingMessage);
			} catch (scriptingFrameError) {
				try {
					const serializedArgs = args.map((arg) => JSON.stringify(arg === undefined ? null : arg)).join(", ");
					const serializedOptions = JSON.stringify(toolkitOptions);
					const expression = `(async () => { const toolkit = (${createPageToolkit.toString()})(${serializedOptions}); return await toolkit[${JSON.stringify(methodName)}](${serializedArgs}); })()`;
					return await evaluateInMatchingFrame(tabId, frameOrContextLooksLikeOnhandPdfViewer, expression, missingMessage);
				} catch (debuggerFrameError) {
					const messages = [runtimePortError, bridgeFrameError, scriptingFrameError, debuggerFrameError]
						.map((error) => error?.message || String(error || ""))
						.filter(Boolean)
						.filter((message, index, all) => all.indexOf(message) === index);
					// When the viewer itself reported a real error, drop the
					// transport misses from the other delivery attempts so the
					// surfaced message stays readable.
					const meaningful = messages.filter((message) => !/No Onhand PDF viewer (runtime port|frame)|frame context found/i.test(message));
					throw new Error((meaningful.length ? meaningful : messages).join("; "));
				}
			}
		}
	}
}

async function transferPdfSelectionToOnhandViewer(tabId, selection, pdfUrl = "") {
	const handoffSelection = normalizePdfSelectionForViewerHandoff(selection, pdfUrl);
	if (!handoffSelection) return null;
	const text = handoffSelection.text;
	try {
		const annotation = await executePageToolkitMethodViaOnhandPdfViewerFrame(tabId, "highlightText", [
			text,
			{
				pdfAnchor: handoffSelection.pdfAnchor,
				scrollIntoView: true,
				reuseExisting: true,
				readerSelection: true,
			},
		]);
		return {
			ok: true,
			source: handoffSelection.source,
			text,
			pageNumber: handoffSelection.pageNumber || handoffSelection.pdfAnchor?.pageNumber || null,
			pdfAnchor: annotation?.pdfAnchor || handoffSelection.pdfAnchor,
			annotation,
		};
	} catch (error) {
		return {
			ok: false,
			source: handoffSelection.source,
			text,
			pageNumber: handoffSelection.pageNumber || handoffSelection.pdfAnchor?.pageNumber || null,
			pdfAnchor: handoffSelection.pdfAnchor,
			error: error?.message || String(error),
		};
	}
}

async function executePageToolkitMethodViaGoogleScholarReaderFrame(tabId, methodName, args = [], toolkitOptions = {}) {
	const serializedArgs = args.map((arg) => JSON.stringify(arg === undefined ? null : arg)).join(", ");
	const serializedOptions = JSON.stringify(toolkitOptions);
	const expression = `(async () => { const toolkit = (${createPageToolkit.toString()})(${serializedOptions}); return await toolkit[${JSON.stringify(methodName)}](${serializedArgs}); })()`;
	return await evaluateInMatchingFrame(
		tabId,
		frameOrContextLooksLikeGoogleScholarReader,
		expression,
		`Google Scholar PDF Reader frame evaluation failed: ${methodName}`,
	);
}

const GENERIC_WEB_FRAME_PAGE_TOOLKIT_METHODS = new Set([
	"highlightText",
	"showNote",
	"scrollToAnnotation",
	"removeAnnotations",
]);

function shouldTryGenericWebFramePageToolkit(methodName) {
	return GENERIC_WEB_FRAME_PAGE_TOOLKIT_METHODS.has(methodName);
}

function shouldAggregateGenericWebFramePageToolkit(methodName) {
	return methodName === "clearAnnotations" || methodName === "captureState";
}

function normalizePageToolkitPayloadText(payload) {
	const parts = [
		payload?.matchedText,
		payload?.text,
		payload?.reason,
		payload?.container?.text,
		payload?.container?.selector,
		payload?.container?.tag,
	]
		.filter(Boolean)
		.map(String);
	return parts.join(" ").replace(/\s+/g, " ").trim();
}

function pageToolkitPayloadLooksLikeReaderSearchUi(payload, query = "") {
	const text = normalizePageToolkitPayloadText(payload).toLowerCase();
	if (!text) return false;
	const queryText = String(query || "").replace(/\s+/g, " ").trim().toLowerCase();
	const searchChromeSignals = [
		/\bsearch across book\b/,
		/\bchapters containing search results?\b/,
		/\bcontent\s*\(\d+\)\s*figures\s*\(\d+\)\s*workbook\s*\(\d+\)/,
		/\bfigures\s*\(\d+\)\s*workbook\s*\(\d+\)/,
		/\b\d+\s+results?\b/,
	];
	const signalCount = searchChromeSignals.reduce((total, pattern) => total + (pattern.test(text) ? 1 : 0), 0);
	const hasResultCount = /(?:^|[^0-9])\d{1,6}\s*results?\b/.test(text);
	const hasEllipsizedSnippets = /(?:\.\.\.|…)/.test(text);
	const hasRepeatedPageNumbers = (text.match(/\b\d{2,5}\b/g) || []).length >= 2;
	const looksLikeSingleSearchSnippet = hasEllipsizedSnippets && /(?:^|[^0-9])(?:page\s*)?\d{2,5}(?:\s|$)/i.test(text) && text.length <= 900;
	const selectorText = String(payload?.container?.selector || "").toLowerCase();
	if (signalCount >= 2) return true;
	if (hasResultCount && /\b(content|figures|workbook|search|chapter|page)\b/.test(text)) return true;
	if (hasResultCount && hasEllipsizedSnippets && hasRepeatedPageNumbers) return true;
	if (hasResultCount && /\bul\b|\bli(?:[.#:]|$)/.test(selectorText) && text.length > Math.max(160, queryText.length * 2)) return true;
	if (looksLikeSingleSearchSnippet && /\bul\b|\bli(?:[.#:]|$)|button/.test(selectorText)) return true;
	if (queryText && hasResultCount && text.includes(queryText) && text.length > Math.max(180, queryText.length * 3)) return true;
	return false;
}

function pageToolkitFramePayloadLooksLikeReaderSearchUi(framePayload, query = "") {
	return pageToolkitPayloadLooksLikeReaderSearchUi(framePayload?.value, query);
}

function shouldPreferTextbookFramePageToolkit(tab, methodName, payload, args = []) {
	return methodName === "highlightText" && isLikelyOnlineTextbookReaderTab(tab) && pageToolkitPayloadLooksLikeReaderSearchUi(payload, args?.[0]);
}

function frameOrContextLooksLikeGenericWebFrame(frame, context) {
	if (context?.auxData && context.auxData.isDefault === false) return false;
	const values = [
		frame?.url,
		frame?.urlFragment,
		context?.origin,
		context?.name,
		context?.auxData?.name,
	]
		.filter(Boolean)
		.map(String);
	return values.some((value) => /^(https?|file):/i.test(value));
}

function annotatePageToolkitFrameValue(value, framePayload, method) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const frameId = framePayload?.frameId;
	const frameUrl = framePayload?.frameUrl || framePayload?.url || "";
	const frameTitle = framePayload?.frameTitle || framePayload?.title || "";
	return {
		...value,
		pageToolkitFrameFallback: {
			attempted: true,
			ok: true,
			method,
			...(typeof frameId === "number" ? { frameId } : {}),
			...(frameUrl ? { frameUrl } : {}),
			...(frameTitle ? { frameTitle } : {}),
		},
	};
}

function mergeClearAnnotationResults(primary, secondary) {
	const first = primary && typeof primary === "object" ? primary : {};
	const second = secondary && typeof secondary === "object" ? secondary : {};
	const numericKeys = ["clearedNotes", "clearedInline", "clearedBlock", "clearedPdf", "clearedPdfSegments"];
	const merged = { ...first };
	for (const key of numericKeys) {
		merged[key] = Number(first[key] || 0) + Number(second[key] || 0);
	}
	merged.clearedTotal = numericKeys.reduce((total, key) => total + Number(merged[key] || 0), 0);
	if (second.pageToolkitFrameFallback) {
		merged.pageToolkitFrameFallback = second.pageToolkitFrameFallback;
	}
	return merged;
}

// One answer for a tab's frames from checkStillShown run in each of them: a
// highlight is here if any frame has it, and a passage sits in one document,
// so the frame that holds most of its pieces speaks for it. "failedFrames"
// counts frames that were asked and gave no answer.
function mergeStillShownFrameValues(payloads, failedFrames = 0) {
	const merged = new Map();
	for (const payload of payloads) {
		for (const item of Array.isArray(payload?.value?.items) ? payload.value.items : []) {
			const key = String(item?.key ?? "");
			const known = merged.get(key) || { key, marked: false, found: 0, pieces: 0 };
			merged.set(key, {
				key,
				marked: known.marked || item?.marked === true,
				found: Math.max(known.found, Number(item?.found) || 0),
				pieces: Math.max(known.pieces, Number(item?.pieces) || 0),
			});
		}
	}
	return { items: [...merged.values()], frameCount: payloads.length, failedFrames };
}

// Shorter than the time the answer is waited for (EARLIER_PAGE_CHECK_TIMEOUT_MS
// in the runtime), so a check that is given up on is not still holding the tab.
const STILL_SHOWN_COMMAND_TIMEOUT_MS = 2000;

// checkStillShown in every web frame of a tab. "complete" says that each of
// them answered: only then can a passage that none of them holds be called
// gone. The frames are asked by script first; when no frame answers that way
// and the browser has a debugger (Chromium), they are asked through it.
async function checkStillShownInFrames(tabId, items, toolkitOptions) {
	const webFrames = (await getAllFramesForTab(tabId)).filter((frame) => /^(?:https?|file):/i.test(String(frame?.url || ""))).length;
	let merged = null;
	try {
		merged = await withOperationTimeout(
			executePageToolkitMethodViaScriptingFrames(tabId, "checkStillShown", [items], toolkitOptions),
			SCRIPT_EXECUTION_TIMEOUT_MS,
			"Page toolkit frame scripting timed out: checkStillShown",
		);
	} catch {}
	if (!(Number(merged?.frameCount) > 0) && chrome.debugger) {
		merged = await withOperationTimeout(
			executePageToolkitMethodViaGenericWebFrames(tabId, "checkStillShown", [items], toolkitOptions),
			SCRIPT_EXECUTION_TIMEOUT_MS,
			"Page toolkit debugger-frame timed out: checkStillShown",
		);
	}
	const answered = Number(merged?.frameCount) || 0;
	return {
		items: Array.isArray(merged?.items) ? merged.items : [],
		complete: webFrames > 0 && answered >= webFrames && !(Number(merged?.failedFrames) > 0) && !framesLeftOut.has(tabId),
	};
}

function aggregateClearAnnotationFrameValues(payloads, method = "chrome-scripting-all-frames") {
	const numericKeys = ["clearedNotes", "clearedInline", "clearedBlock", "clearedPdf", "clearedPdfSegments"];
	const totals = Object.fromEntries(numericKeys.map((key) => [key, 0]));
	for (const payload of payloads) {
		const value = payload?.value;
		if (!value || typeof value !== "object") continue;
		for (const key of numericKeys) totals[key] += Number(value[key] || 0);
	}
	return {
		...totals,
		clearedTotal: numericKeys.reduce((total, key) => total + Number(totals[key] || 0), 0),
		pageToolkitFrameFallback: {
			attempted: true,
			ok: true,
			method,
			frameCount: payloads.length,
		},
	};
}

function pickBestPageToolkitFramePayload(payloads, methodName, args = []) {
	const successful = payloads.filter((payload) => payload?.ok);
	if (!successful.length) return null;
	if (methodName === "captureState") {
		return successful
			.slice()
			.sort((left, right) => Number(right.value?.annotationCount || 0) - Number(left.value?.annotationCount || 0))[0];
	}
	if (methodName === "highlightText") {
		const query = args?.[0];
		const nonSearchUiPayload = successful.find((payload) => !pageToolkitFramePayloadLooksLikeReaderSearchUi(payload, query));
		if (nonSearchUiPayload) return nonSearchUiPayload;
	}
	if (methodName === "getVisibleText") {
		// On embedded-content shells the top frame usually succeeds first with
		// chrome-thin text; the body frame's longer text is the useful payload.
		return successful
			.slice()
			.sort((left, right) => normalizePageToolkitPayloadText(right.value).length - normalizePageToolkitPayloadText(left.value).length)[0];
	}
	return successful[0];
}

// Installs the generated page-toolkit factory file into every accessible
// frame's isolated world. Frames whose CSP bans unsafe-eval (Claude artifact
// frames, sandboxed embeds) reject the string-eval injection path, but
// chrome.scripting `files` injection is not subject to page CSP.
async function ensurePageToolkitFactoryFileInFrames(tabId, frameIds, timing) {
	await runInFrames(tabId, frameIds, { files: ["page-toolkit-content.js"] }, timing);
}

async function executePageToolkitMethodViaScriptingFrames(tabId, methodName, args = [], toolkitOptions = {}, onlyFrameIds = null) {
	// From here on a frame may hold a mark, placed here or by the debugger after
	// this. The page keeps that for the state: the browser may stop the background.
	if (methodName === "highlightText") await executeScriptInTab(tabId, () => void (window.__onhandMarkInFrame = true)).catch(() => {});
	const frameInfos = await getAllFramesForTab(tabId).catch(() => []);
	const frameUrlById = new Map(frameInfos.map((frame) => [frame.frameId, frame.url || ""]));
	// Dominance must be part of frame SELECTION for visible text: filtering
	// only the picked payload afterwards would discard a dominant body frame
	// whenever a non-dominant embed happens to have longer text.
	const visibleTextFrameAreas = methodName === "getVisibleText" ? await getFrameViewportAreasForTab(tabId) : null;
	const { timing } = ["captureState", "clearAnnotations"].includes(methodName) ? MARKS_FRAMES : {};
	const frameIds = onlyFrameIds || (await answeringFrameIds(tabId, { timing, waitMs: timing || methodName === "checkStillShown" ? MARKS_FRAME_WAIT_MS : FRAME_WAIT_MS }));
	if (methodName === "clearAnnotations" && !onlyFrameIds) {
		// A frame that is still busy loses its marks as soon as it is free.
		for (const frameId of (framesLeftOut.get(tabId) || []).filter((frameId) => frameId >= 0)) {
			executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions, [frameId]).catch(() => {});
		}
	}
	if (frameIds !== "all") await ensurePageToolkitFactoryFileInFrames(tabId, frameIds, timing).catch(() => {});
	const results = await executeScriptInAllFrames(
		tabId,
		async (toolkitSource, targetMethodName, targetArgs, targetToolkitOptions) => {
			try {
				const toolkitFactory =
					typeof globalThis.__onhandPageToolkitFactory === "function" ? globalThis.__onhandPageToolkitFactory : (0, eval)(`(${toolkitSource})`);
				const toolkit = toolkitFactory(targetToolkitOptions);
				return {
					ok: true,
					value: await toolkit[targetMethodName](...(Array.isArray(targetArgs) ? targetArgs : [])),
					url: location.href,
					title: document.title,
				};
			} catch (error) {
				return {
					ok: false,
					error: error?.message || String(error),
					childFrames: window.length,
					usesMathJax: Boolean(document.querySelector('script[src*="mathjax" i], mjx-container, .MathJax')),
					url: location.href,
					title: document.title,
				};
			}
		},
		[createPageToolkit.toString(), methodName, args, toolkitOptions],
		frameIds,
		timing,
	);
	const payloads = (Array.isArray(results) ? results : [])
		.map((entry) => {
			const result = entry?.result || {};
			return {
				...result,
				frameId: entry?.frameId,
				documentId: entry?.documentId,
				frameUrl: frameUrlById.get(entry?.frameId) || result.url || "",
				frameTitle: result.title || "",
			};
		})
		.filter((payload) => payload && typeof payload === "object")
		.filter(
			(payload) =>
				!visibleTextFrameAreas || payload.frameId === 0 || frameAreaIsDominant(visibleTextFrameAreas, payload.frameId),
		);
	// A busy frame that is not listed has no id to send Clear's order to, so it goes to
	// all. The others run it now, before a later command can place a mark in them.
	if (methodName === "clearAnnotations" && !onlyFrameIds && framesLeftOut.get(tabId)?.includes(`busy ${tabId}`)) executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions, "all").catch(() => {});
	if (methodName === "clearAnnotations") return aggregateClearAnnotationFrameValues(payloads.filter((payload) => payload.ok));
	if (methodName === "checkStillShown") return mergeStillShownFrameValues(payloads.filter((payload) => payload.ok), payloads.filter((payload) => !payload.ok).length);
	const bestPayload = pickBestPageToolkitFramePayload(payloads, methodName, args);
	if (bestPayload) {
		return annotatePageToolkitFrameValue(bestPayload.value, bestPayload, "chrome-scripting-all-frames");
	}
	const errors = payloads
		.map((payload) => payload.error)
		.filter(Boolean)
		.filter((message, index, all) => all.indexOf(message) === index);
	throw Object.assign(new Error(errors.slice(0, 3).join("; ") || `No page toolkit frame could run ${methodName}`), {
		missed: payloads.filter((payload) => isHighlightMiss(payload, methodName, args)),
	});
}

// The page went through its text for a quote and does not hold it. A quote that
// is there but hidden, or a page around a PDF, gives another message. How far
// MathJax is with a page can only be seen from the page's own scripts, where the
// last of the routes looks.
function isHighlightMiss(answer, methodName, args) {
	return methodName === "highlightText" && args[1]?.searchOnce === true && answer?.error === `No visible text matched: ${args[0]}` && !answer.usesMathJax;
}

// Whether the frames that missed a quote are all the frames the tab has now. One
// that failed, gave no answer or came in the meantime may still hold it. The
// browser's list leaves out frames at a blob: address, so the number of frames
// the pages themselves have must agree too.
async function everyFrameMissed(tabId, missed = []) {
	if (!missed.length || missed.length !== missed.reduce((count, miss) => count + miss.childFrames, 1)) return false;
	const frames = await getAllFramesForTab(tabId).catch(() => []);
	return frames.length > 0 && frames.every((frame) => missed.some((miss) => miss.frameId === frame.frameId && (!miss.documentId || miss.documentId === frame.documentId)));
}

async function executePageToolkitMethodViaGenericWebFrame(tabId, methodName, args = [], toolkitOptions = {}) {
	const serializedArgs = args.map((arg) => JSON.stringify(arg === undefined ? null : arg)).join(", ");
	const serializedOptions = JSON.stringify(toolkitOptions);
	const expression = `(async () => { const toolkit = (${createPageToolkit.toString()})(${serializedOptions}); return await toolkit[${JSON.stringify(methodName)}](${serializedArgs}); })()`;
	const value = await evaluateInMatchingFrame(
		tabId,
		frameOrContextLooksLikeGenericWebFrame,
		expression,
		`No readable web frame could run page toolkit method: ${methodName}`,
	);
	return annotatePageToolkitFrameValue(value, { frameUrl: value?.url || "", frameTitle: value?.title || "" }, "debugger-frame");
}

// Whether any web frame of a tab holds one of Onhand's marks, asked with one line
// of script per frame instead of the whole toolkit. Counts what captureState
// counts. `complete` is true when every web frame answered; only then does "none"
// mean none, since a frame that could not be asked may still hold marks.
async function lookForMarksInTabFrames(tabId) {
	const webFrames = (await getAllFramesForTab(tabId)).filter((frame) => frameOrContextLooksLikeGenericWebFrame(frame, null));
	// A silent frame need not be waited for on a page where Onhand has not tried to
	// mark a passage in a frame: most silent frames are adverts.
	const none = await executeScriptInTab(tabId, () => !window.__onhandMarkInFrame).catch(() => false);
	const results = await executeScriptInAllFrames(tabId, () => ({
		marks: document.querySelectorAll("[data-onhand-highlight-kind]").length + Number(window.__onhandPdfAnnotationRegistry?.size || 0),
	}), [], await answeringFrameIds(tabId, { ...MARKS_FRAMES, waitMs: none ? 500 : 5000 }), MARKS_FRAMES.timing);
	const marksByFrame = new Map(
		results.filter((entry) => typeof entry?.result?.marks === "number").map((entry) => [entry.frameId, entry.result.marks]),
	);
	return {
		found: [...marksByFrame.values()].some((marks) => marks > 0),
		complete: framesLeftOut.get(tabId)?.length ? none : webFrames.length > 0 && webFrames.every((frame) => marksByFrame.has(frame.frameId)),
	};
}

async function executePageToolkitMethodViaGenericWebFrames(tabId, methodName, args = [], toolkitOptions = {}) {
	const serializedArgs = args.map((arg) => JSON.stringify(arg === undefined ? null : arg)).join(", ");
	const serializedOptions = JSON.stringify(toolkitOptions);
	const expression = `(async () => { const toolkit = (${createPageToolkit.toString()})(${serializedOptions}); return await toolkit[${JSON.stringify(methodName)}](${serializedArgs}); })()`;
	return await withDebugger(tabId, async ({ send }) => {
		await send("Page.enable");
		await send("Runtime.enable");
		const frameTree = await send("Page.getFrameTree");
		const frames = collectDebuggerFrameTree(frameTree?.frameTree).filter((frame) => frameOrContextLooksLikeGenericWebFrame(frame, null));
		if (!frames.length) throw new Error(`No readable web frames found for ${methodName}`);
		const payloads = [];
		const errors = [];
		for (const frame of frames) {
			try {
				const world = await send("Page.createIsolatedWorld", {
					frameId: frame.id,
					worldName: "onhand-frame-aggregate",
					grantUniversalAccess: true,
				});
				if (!world?.executionContextId) throw new Error(`Could not create web frame execution context for ${methodName}`);
				const value = await evaluateDebuggerExpression(
					send,
					expression,
					world.executionContextId,
					`Could not run page toolkit method in web frame: ${methodName}`,
				);
				payloads.push({
					ok: true,
					value,
					frameId: frame.id,
					frameUrl: value?.url || frame.url || "",
					frameTitle: value?.title || frame.name || "",
				});
			} catch (error) {
				errors.push(error);
			}
		}
		if (methodName === "clearAnnotations") return aggregateClearAnnotationFrameValues(payloads, "debugger-frame");
		if (methodName === "checkStillShown" && payloads.length) return mergeStillShownFrameValues(payloads, errors.length);
		const bestPayload = pickBestPageToolkitFramePayload(payloads, methodName, args);
		if (bestPayload) return annotatePageToolkitFrameValue(bestPayload.value, bestPayload, "debugger-frame");
		throw errors[0] || new Error(`No readable web frame could run page toolkit method: ${methodName}`);
	});
}

// A click used to answer only that it landed, so every step through an
// exercise took a second call to see what the page showed next, and a click
// the page ignored looked like any other (ONH-86). The page is looked at
// before the click and again until it settles; a few words such as "Loading"
// are watched for longer, and a page that shows it is waiting for longer
// still. Whatever goes wrong here, the click has landed: the answer then just
// leaves out what followed.
const AFTER_CLICK_LOOK_WAITS_MS = [120, 160, 220, 300, 400];
const AFTER_CLICK_BUSY_WAITS_MS = [500, 700, 900];
const AFTER_CLICK_LOAD_TIMEOUT_MS = 5000;
const AFTER_CLICK_TOTAL_TIMEOUT_MS = 8000;

async function pageChangeAfter(tabId, before, tabIdsBefore) {
	let last = null;
	for (const [index, waitMs] of [...AFTER_CLICK_LOOK_WAITS_MS, ...AFTER_CLICK_BUSY_WAITS_MS].entries()) {
		if (index >= AFTER_CLICK_LOOK_WAITS_MS.length && !last?.busy) break;
		await delay(waitMs);
		const opened = (await chrome.tabs.query({})).find((candidate) => candidate.openerTabId === tabId && !tabIdsBefore.has(candidate.id));
		if (opened) {
			const loaded = await waitForTabComplete(opened.id, AFTER_CLICK_LOAD_TIMEOUT_MS).catch(() => opened);
			return { kind: "new_tab", openedTab: simplifyTab(loaded) };
		}
		const current = await chrome.tabs.get(tabId);
		if (current.status === "loading" || current.pendingUrl) await waitForTabComplete(tabId, AFTER_CLICK_LOAD_TIMEOUT_MS).catch(() => {});
		const now = await runPageToolkitMethod(tabId, "getChangeSince", before).catch(() => null);
		if (!now) continue;
		const settled = last?.look === now.look && (now.kind === "text" || now.kind === "address") && !now.passing;
		last = now;
		if (settled) break;
	}
	if (!last) return null;
	const { look, ...change } = last;
	return change;
}

async function withPageChange(tab, act) {
	let before = null;
	const tabIdsBefore = new Set((await chrome.tabs.query({}).catch(() => [])).map((candidate) => candidate.id));
	const result = await withTabCommand(tab.id, async () => {
		before = await withOperationTimeout(runPageToolkitMethod(tab.id, "getPageLook"), 2000, "The look before the click took too long").catch(() => null);
		return await act();
	});
	const change = before
		? await withOperationTimeout(pageChangeAfter(tab.id, before, tabIdsBefore), AFTER_CLICK_TOTAL_TIMEOUT_MS, "The look after the click took too long").catch(() => null)
		: null;
	return change ? { ...result, change } : result;
}

const PDF_TOOL_ON_WEB_PAGE_MESSAGE =
	"That tab is a web page, not a PDF in Onhand's viewer, so the PDF tools have nothing to read there. Read it with the page tools. If it links to a PDF file, open that link with browser_open_pdf_in_onhand_viewer (pdfUrl) and use the tab id it returns.";

// PDF reading tools live in the Onhand viewer. On a PDF tab still showing the
// browser's own viewer they failed ("toolkit.searchPdf is not a function", or
// "No inline Onhand PDF viewer frame found"); in a Learning run the agent then
// gave up on the course PDFs and wandered to outside sites. Mount the viewer in
// that tab (well under a second for a background tab) and run the method once more.
async function runPdfViewerToolkitMethod(tab, methodName, ...args) {
	try {
		return await runPageToolkitMethod(tab.id, methodName, ...args);
	} catch (error) {
		const message = String(error?.message || "");
		const noSuchPageTool = message.includes(`${methodName} is not a function`);
		const missingViewer = noSuchPageTool || /No (inline )?Onhand PDF viewer (runtime port|frame)/i.test(message);
		// A PDF tool aimed at an ordinary page (a course site's file page, say)
		// answered "TypeError: toolkit.searchPdf is not a function".
		if (noSuchPageTool && !isLikelyPdfResourceUrl(tab.url)) throw new Error(PDF_TOOL_ON_WEB_PAGE_MESSAGE);
		if (!missingViewer || !isLikelyPdfResourceUrl(tab.url)) throw error;
		log("Mounting the Onhand PDF viewer for a PDF tool", methodName, tab.id);
		await openPdfInOnhandViewer({ tabId: tab.id, active: false, newTab: false, disableSelectionHandoff: true });
		return await runPageToolkitMethod(tab.id, methodName, ...args);
	}
}

// The debugger reports a page function's own error with the call stack of the
// script Onhand put into the page ("Error: No visible text matched: …" and
// then "at highlightText (<anonymous>:5289:9)" lines). The model was given all
// of it as the reason a highlight missed. Only the message says anything.
function withoutInjectedScriptStack(error) {
	const text = String(error?.message || error || "");
	const stackStart = text.search(/\n\s*at\s/);
	if (stackStart < 0) return error;
	const message = text.slice(0, stackStart).replace(/^Error:\s*/, "").trim();
	if (!message) return error;
	// The same error where it is one, so what else it carries stays on it.
	if (error instanceof Error) {
		try {
			error.message = message;
			return error;
		} catch {}
	}
	return new Error(message);
}

async function runPageToolkitMethod(tabId, methodName, ...args) {
	const tab = await chrome.tabs.get(tabId);
	if (isChromeWebStoreUrl(tab?.url)) {
		if (UNSUPPORTED_TAB_READ_METHODS.includes(methodName)) return unsupportedTabToolkitPayload(methodName, tab);
		throw createUnreadableTabError(tab);
	}
	if (!canRunPageToolkitOnTab(tab)) {
		throw new Error(`Onhand page tools only run on web or local-file tabs, not ${describeTabForError(tab)}`);
	}
	const toolkitOptions = await getPageToolkitOptions(tab);
	const pageToolkitTimeoutMs = pageToolkitExecutionTimeoutMs(methodName);
	const pageToolkitFrameTimeoutMs = Math.max(pageToolkitTimeoutMs, PDF_READER_FRAME_EXECUTION_TIMEOUT_MS);
	try {
		const payload = await withOperationTimeout(
			executePageToolkitMethodViaScripting(tabId, methodName, args, toolkitOptions),
			pageToolkitTimeoutMs,
			`Page toolkit scripting timed out: ${methodName}`,
		);
		if (shouldPreferTextbookFramePageToolkit(tab, methodName, payload, args)) {
			let scriptingFramePayload = null;
			try {
				scriptingFramePayload = await withOperationTimeout(
					executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitTimeoutMs,
					`Page toolkit textbook-frame scripting timed out: ${methodName}`,
				);
				if (!pageToolkitPayloadLooksLikeReaderSearchUi(scriptingFramePayload, args?.[0])) return scriptingFramePayload;
			} catch (frameError) {
				log("Page toolkit textbook frame scripting fallback failed", methodName, tab?.url, frameError?.message || String(frameError));
			}
			try {
				const debuggerFramePayload = await withOperationTimeout(
					executePageToolkitMethodViaGenericWebFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Page toolkit textbook-frame debugger timed out: ${methodName}`,
				);
				if (!pageToolkitPayloadLooksLikeReaderSearchUi(debuggerFramePayload, args?.[0])) return debuggerFramePayload;
			} catch (frameError) {
				log("Page toolkit textbook debugger-frame fallback failed", methodName, tab?.url, frameError?.message || String(frameError));
			}
			if (scriptingFramePayload) return scriptingFramePayload;
		}
		if (shouldTryOnhandPdfViewerFrameForTab(tab, payload)) {
			try {
				return await withOperationTimeout(
					executePageToolkitMethodViaOnhandPdfViewerFrame(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Onhand PDF viewer frame toolkit timed out: ${methodName}`,
				);
			} catch (frameError) {
				if (!isMissingOnhandPdfViewerFrameError(frameError) && payload && typeof payload === "object") {
					return annotateOnhandPdfViewerFrameFallbackFailure(payload, frameError);
				}
			}
		}
		if (shouldTryGoogleScholarReaderFrameForTab(tab, payload) && shouldRetryGoogleScholarReaderFrame(methodName, payload)) {
			try {
				return await withOperationTimeout(
					executePageToolkitMethodViaGoogleScholarReaderFrame(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Google Scholar PDF Reader frame toolkit timed out: ${methodName}`,
				);
			} catch (frameError) {
				if (payload && typeof payload === "object") {
					return annotateGoogleScholarReaderFrameFallbackFailure(payload, frameError);
				}
			}
		}
		if (methodName === "clearAnnotations") {
			let clearedPayload = payload;
			let scriptingFrameError = null;
			try {
				const framePayload = await withOperationTimeout(
					executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Page toolkit frame clear timed out: ${methodName}`,
				);
				const frameCount = Number(framePayload?.pageToolkitFrameFallback?.frameCount || 0);
				if (frameCount > 0 || Number(framePayload?.clearedTotal || 0) > 0) {
					// The page's frames answered. The debugger is not attached
					// to go over the same frames again (it is not when the
					// main frame's own call fails either, below).
					return mergeClearAnnotationResults(clearedPayload, framePayload);
				}
			} catch (error) {
				scriptingFrameError = error;
			}
			try {
				const debuggerFramePayload = await withOperationTimeout(
					executePageToolkitMethodViaGenericWebFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Page toolkit debugger-frame clear timed out: ${methodName}`,
				);
				return mergeClearAnnotationResults(clearedPayload, debuggerFramePayload);
			} catch (debuggerFrameError) {
				if (clearedPayload !== payload) return clearedPayload;
				if (payload && typeof payload === "object") {
					return {
						...payload,
						pageToolkitFrameFallback: {
							attempted: true,
							ok: false,
							error: debuggerFrameError?.message || scriptingFrameError?.message || String(debuggerFrameError || scriptingFrameError || "Page toolkit frame clear failed"),
						},
					};
				}
			}
		}
		if (
			methodName === "getVisibleText" &&
			normalizePageToolkitPayloadText(payload).length < EMBEDDED_CONTENT_SHELL_TOP_TEXT_MAX_CHARS &&
			(await tabHasCrossOriginContentSubframe(tabId, tab?.url))
		) {
			// Embedded-content shell: the visible text lives in a cross-origin
			// body frame, not the chrome-thin top document. Only a DOMINANT
			// frame may replace the top text — an ad/widget embed on a short
			// page must not become "the page". The scripting executor is
			// eval-based and fails in frames whose CSP bans unsafe-eval, so
			// fall through to the debugger executor.
			const frameAreas = await getFrameViewportAreasForTab(tabId);
			const frameInfos = await getAllFramesForTab(tabId).catch(() => []);
			const framePayloadIsDominant = (framePayload) => {
				const fallbackInfo = framePayload?.pageToolkitFrameFallback || {};
				let frameId = typeof fallbackInfo.frameId === "number" ? fallbackInfo.frameId : null;
				if (frameId === null && fallbackInfo.frameUrl) {
					const match = frameInfos.find((frame) => frame.url === fallbackInfo.frameUrl);
					frameId = match ? match.frameId : null;
				}
				if (frameId === null) return false;
				return frameAreaIsDominant(frameAreas, frameId);
			};
			try {
				const framePayload = await withOperationTimeout(
					executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitTimeoutMs,
					`Page toolkit frame visible-text timed out: ${methodName}`,
				);
				if (
					normalizePageToolkitPayloadText(framePayload).length > normalizePageToolkitPayloadText(payload).length + 200 &&
					framePayloadIsDominant(framePayload)
				) {
					return framePayload;
				}
			} catch {}
			try {
				const debuggerFramePayload = await withOperationTimeout(
					executePageToolkitMethodViaGenericWebFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Page toolkit debugger-frame visible-text timed out: ${methodName}`,
				);
				if (
					normalizePageToolkitPayloadText(debuggerFramePayload).length > normalizePageToolkitPayloadText(payload).length + 200 &&
					framePayloadIsDominant(debuggerFramePayload)
				) {
					return debuggerFramePayload;
				}
			} catch {}
		}
		if (methodName === "captureState" && Number(payload?.annotationCount || 0) === 0) {
			// The open panel takes this snapshot every few seconds, mostly of
			// pages with no marks at all. Building the toolkit in every frame,
			// and then attaching the debugger to do it again, is only worth it
			// when a frame has marks or could not say.
			let marks = null;
			try {
				marks = await withOperationTimeout(
					lookForMarksInTabFrames(tabId),
					pageToolkitFrameTimeoutMs,
					"Looking for marks in the page's frames timed out",
				);
				if (marks.complete && !marks.found) return payload;
			} catch {}
			const framesFrom = Date.now();
			try {
				const framePayload = await withOperationTimeout(
					executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions),
					// Several hundred frames need the longer time, once there are marks to count.
					marks?.found ? pageToolkitFrameTimeoutMs : pageToolkitTimeoutMs,
					`Page toolkit frame capture timed out: ${methodName}`,
				);
				if (Number(framePayload?.annotationCount || 0) > Number(payload?.annotationCount || 0)) return framePayload;
			} catch {}
			try {
				const debuggerFramePayload = await withOperationTimeout(
					executePageToolkitMethodViaGenericWebFrames(tabId, methodName, args, toolkitOptions),
					// What the step before took beyond its short time is taken off this one.
					Math.min(pageToolkitFrameTimeoutMs, pageToolkitTimeoutMs + pageToolkitFrameTimeoutMs - (Date.now() - framesFrom)),
					`Page toolkit debugger-frame capture timed out: ${methodName}`,
				);
				if (Number(debuggerFramePayload?.annotationCount || 0) > Number(payload?.annotationCount || 0)) return debuggerFramePayload;
			} catch {}
		}
		return payload;
	} catch (scriptError) {
		if (isUnreadableTabError(tab, scriptError)) {
			if (UNSUPPORTED_TAB_READ_METHODS.includes(methodName)) {
				return unsupportedTabToolkitPayload(methodName, tab, scriptError);
			}
			throw createUnreadableTabError(tab, scriptError);
		}
		// A restricted-scripting error on a PDF tab usually means the main
		// frame is the browser's native PDF viewer (a different extension);
		// Onhand's inline viewer frame is still reachable, so only give up
		// when there is no Onhand or reader frame left to try.
		if (
			isRestrictedScriptingError(scriptError) &&
			!isOwnExtensionPdfViewerUrl(tab?.url) &&
			!shouldTryOnhandPdfViewerFrameForTab(tab) &&
			!shouldTryGoogleScholarReaderFrameForTab(tab)
		) {
			throw scriptError;
		}
		const mainFrameScriptingRestricted = isRestrictedScriptingError(scriptError);
		if (mainFrameScriptingRestricted) {
			log("Page toolkit main-frame scripting was restricted; trying PDF viewer frame", methodName, tab?.url, scriptError?.message || String(scriptError));
		}
		const askOnhandPdfViewerFrame = () =>
			withOperationTimeout(
				executePageToolkitMethodViaOnhandPdfViewerFrame(tabId, methodName, args, toolkitOptions),
				pageToolkitFrameTimeoutMs,
				`Onhand PDF viewer frame toolkit timed out: ${methodName}`,
			);
		// A connected viewer is asked first. Looking for the Scholar reader's
		// frame attaches the debugger twice and waits for frames to report, and
		// doing that before every command took most of the time of a run of
		// marks. A viewer that gives no answer (its port just closed) leaves
		// the tab to the Scholar reader, as when none is connected.
		let onhandFrameFallbackError = null;
		if (shouldTryOnhandPdfViewerFrameForTab(tab) && isOnhandPdfViewerConnected(tab)) {
			try {
				return await askOnhandPdfViewerFrame();
			} catch (frameError) {
				onhandFrameFallbackError = frameError;
			}
		}
		let readerFrameFallbackError = null;
		if (shouldTryGoogleScholarReaderFrameForTab(tab) && !isOnhandPdfViewerAnswer(onhandFrameFallbackError)) {
			try {
				return await withOperationTimeout(
					executePageToolkitMethodViaGoogleScholarReaderFrame(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Google Scholar PDF Reader frame toolkit timed out: ${methodName}`,
				);
			} catch (frameError) {
				readerFrameFallbackError = frameError;
			}
		}
		if (!onhandFrameFallbackError && shouldTryOnhandPdfViewerFrameForTab(tab)) {
			try {
				return await askOnhandPdfViewerFrame();
			} catch (frameError) {
				onhandFrameFallbackError = frameError;
			}
		}
		// Onhand's viewer is on this tab and searched the PDF: its miss stands.
		// No other frame holds the PDF's text, and trying each of them after
		// every missed quote cost the turn about a third of a second per try.
		if (
			methodName === "highlightText" &&
			onhandFrameFallbackError &&
			/No (?:visible|readable) text matched/i.test(String(onhandFrameFallbackError?.message || onhandFrameFallbackError))
		) {
			throw onhandFrameFallbackError;
		}
		if (mainFrameScriptingRestricted) {
			// Do not convert Chrome's scripting access denial (for example
			// missing host permission or a protected page) into a whole-tab
			// debugger evaluation. PDF-looking URLs are only a signal to try
			// explicit reader/viewer frames; if those frames are absent or fail,
			// preserve the original browser-enforced access boundary.
			if (onhandFrameFallbackError && !isMissingOnhandPdfViewerFrameError(onhandFrameFallbackError)) {
				throw onhandFrameFallbackError;
			}
			throw scriptError;
		}
		if (shouldTryGenericWebFramePageToolkit(methodName)) {
			// The routes below search the same text again: a quote that is
			// nowhere in the tab was looked for five times. Once every frame
			// has said that it does not hold it, that is the answer.
			if (await everyFrameMissed(tabId, scriptError?.missed)) throw scriptError;
			try {
				return await withOperationTimeout(
					executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitTimeoutMs,
					`Page toolkit web-frame scripting timed out: ${methodName}`,
				);
			} catch (scriptingFrameError) {
				if (await everyFrameMissed(tabId, scriptingFrameError?.missed)) throw scriptError;
				try {
					return await withOperationTimeout(
						executePageToolkitMethodViaGenericWebFrame(tabId, methodName, args, toolkitOptions),
						pageToolkitTimeoutMs,
						`Page toolkit web-frame debugger timed out: ${methodName}`,
					);
				} catch (debuggerFrameError) {
					log(
						"Page toolkit generic frame fallback failed",
						methodName,
						tab?.url,
						scriptingFrameError?.message || String(scriptingFrameError),
						debuggerFrameError?.message || String(debuggerFrameError),
					);
				}
			}
		}
		if (shouldAggregateGenericWebFramePageToolkit(methodName)) {
			let scriptingFramePayload = null;
			let scriptingFrameError = null;
			try {
				scriptingFramePayload = await withOperationTimeout(
					executePageToolkitMethodViaScriptingFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitTimeoutMs,
					`Page toolkit web-frame scripting timed out: ${methodName}`,
				);
			} catch (error) {
				scriptingFrameError = error;
			}
			if (methodName === "clearAnnotations") {
				const frameCount = Number(scriptingFramePayload?.pageToolkitFrameFallback?.frameCount || 0);
				if (frameCount > 0 || Number(scriptingFramePayload?.clearedTotal || 0) > 0) {
					return scriptingFramePayload;
				}
			} else if (methodName === "captureState") {
				const frameCount = Number(scriptingFramePayload?.pageToolkitFrameFallback?.frameCount || 0);
				if (frameCount > 0 && Number(scriptingFramePayload?.annotationCount || 0) > 0) {
					return scriptingFramePayload;
				}
			}
			try {
				return await withOperationTimeout(
					executePageToolkitMethodViaGenericWebFrames(tabId, methodName, args, toolkitOptions),
					pageToolkitFrameTimeoutMs,
					`Page toolkit web-frame debugger timed out: ${methodName}`,
				);
			} catch (debuggerFrameError) {
				log(
					"Page toolkit aggregate frame fallback failed",
					methodName,
					tab?.url,
					scriptingFrameError?.message || String(scriptingFrameError),
					debuggerFrameError?.message || String(debuggerFrameError),
				);
			}
		}
		const serializedArgs = args.map((arg) => JSON.stringify(arg === undefined ? null : arg)).join(", ");
		const serializedOptions = JSON.stringify(toolkitOptions);
		let payload;
		try {
			payload = await withOperationTimeout(
				evaluateInTab(
					tabId,
					`(async () => { const toolkit = (${createPageToolkit.toString()})(${serializedOptions}); return await toolkit[${JSON.stringify(methodName)}](${serializedArgs}); })()`,
					{ skipScripting: true, timeoutMs: pageToolkitTimeoutMs },
				),
				pageToolkitTimeoutMs,
				`Page toolkit debugger fallback timed out: ${methodName}`,
			);
		} catch (debuggerFallbackError) {
			// The viewer frame is the authoritative PDF surface when present;
			// its error explains the failure better than the main world's
			// generic unsupported-PDF error.
			if (onhandFrameFallbackError && !isMissingOnhandPdfViewerFrameError(onhandFrameFallbackError)) {
				throw onhandFrameFallbackError;
			}
			// Without a debugger (Firefox), or with one Chrome would not
			// attach, the fallback can't run. A click or typing that was
			// waiting for the debugger's gesture runs from the prebuilt file
			// instead. For everything else the scripting error is the one
			// that explains the failure ("No visible text matched", not
			// "Cannot attach to this target.").
			if (!chrome.debugger || isDebuggerUnavailableError(debuggerFallbackError)) {
				if (!pageToolkitMethodLoadsFromFile(methodName)) {
					const fromFile = true;
					return await withOperationTimeout(
						executePageToolkitMethodViaScripting(tabId, methodName, args, toolkitOptions, fromFile),
						pageToolkitTimeoutMs,
						`Page toolkit scripting timed out: ${methodName}`,
					);
				}
				throw scriptError;
			}
			throw withoutInjectedScriptStack(debuggerFallbackError);
		}
		return annotateGoogleScholarReaderFrameFallbackFailureIfRelevant(methodName, payload, readerFrameFallbackError);
	}
}

// A navigation that is cancelled rather than finished (a same-URL navigation
// a PDF tab can pick up just after loading) returns the tab to "complete"
// without an onUpdated "complete" event, so waiting on the event alone sat out
// the whole timeout: 15 s for a background PDF opened straight into the
// Onhand viewer. The tab's status is polled as well.
const TAB_COMPLETE_POLL_MS = 200;

// Firefox resolves tabs.update before the navigation it started shows on the
// tab: for a moment the tab still reads "complete" at the address it is
// leaving. Waiting for "complete" then returned at once. A same-tab
// navigation reported the old page as loaded, and a PDF moved into Onhand's
// viewer reported done most of a second before the viewer could answer, so a
// read sent straight after came back empty. Two options say what the tab was
// just told to do:
//   navigatingFrom: the address it had. The tab is loaded once the navigation
//     has shown on it (its status left "complete", or its address changed)
//     and finished. One that shows neither in the grace time was not going
//     anywhere (a download, a refused address).
//   showing(tab): the tab also has to show what it was sent to.
const TAB_NAVIGATION_START_GRACE_MS = 3000;

// The navigatingFrom option for a tab that was just sent to url. Only
// Firefox needs it, and a move within the same document never loads.
// With commits (watchMainFrameCommits), it also waits out the moment in which
// Firefox has given up on an address and does not show its error page yet.
function tabNavigationWait(tab, url, commits = null) {
	const from = String(tab?.url || "");
	if (!IS_FIREFOX || !from || stripUrlHash(from) === stripUrlHash(String(url || ""))) return {};
	return { navigatingFrom: from, ...(commits ? { showing: ({ id }) => !commits.errorPageDue(id) } : {}) };
}

async function waitForTabComplete(tabId, timeoutMs = 15000, options = {}) {
	const navigatingFrom = typeof options.navigatingFrom === "string" ? options.navigatingFrom : null;
	const showing = typeof options.showing === "function" ? options.showing : null;
	const startedAt = Date.now();
	let navigationShown = navigatingFrom === null;
	const loaded = (candidate) => {
		if (candidate.status !== "complete" || candidate.pendingUrl) {
			navigationShown = true;
			return false;
		}
		if (showing && !showing(candidate)) return false;
		if (candidate.url !== navigatingFrom) navigationShown = true;
		return navigationShown || Date.now() - startedAt >= TAB_NAVIGATION_START_GRACE_MS;
	};
	const tab = await chrome.tabs.get(tabId);
	if (loaded(tab)) return tab;

	return await new Promise((resolve, reject) => {
		let timeoutId;
		let pollId;
		const onUpdated = async (updatedTabId, changeInfo, updatedTab) => {
			if (updatedTabId !== tabId) return;
			if (changeInfo.status !== "complete") return;
			// A load finished: the navigation has shown, whatever the address.
			navigationShown = true;
			if (showing && !showing(updatedTab)) return;
			cleanup();
			resolve(updatedTab);
		};

		const cleanup = () => {
			chrome.tabs.onUpdated.removeListener(onUpdated);
			if (timeoutId) clearTimeout(timeoutId);
			if (pollId) clearInterval(pollId);
		};

		chrome.tabs.onUpdated.addListener(onUpdated);
		pollId = setInterval(async () => {
			try {
				const current = await chrome.tabs.get(tabId);
				if (!loaded(current)) return;
				cleanup();
				resolve(current);
			} catch (error) {
				cleanup();
				reject(error);
			}
		}, TAB_COMPLETE_POLL_MS);
		timeoutId = setTimeout(async () => {
			cleanup();
			try {
				resolve(await chrome.tabs.get(tabId));
			} catch (error) {
				reject(error);
			}
		}, timeoutMs);
	});
}

// Some addresses hand the browser a file to save instead of a page to show: a
// Canvas "Download" link, a file host's attachment link. A tab sent to one
// stays where it was (a tab opened for one closes itself), the file lands in
// the reader's Downloads, and nothing in any tab is the PDF. Onhand reported
// the page the tab was still on as the destination, or laid its PDF viewer
// over the course page the link came from, where it could not load the file.

// Addresses that say they download, so no tab has to be sent there to find out
// (which would only put a copy of the file in the reader's Downloads).
function isDownloadLinkUrl(value) {
	try {
		const url = new URL(String(value || ""));
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		if (/\/download\/?$/i.test(url.pathname)) return true;
		for (const [key, raw] of url.searchParams) {
			const name = key.toLowerCase();
			const flag = String(raw).toLowerCase();
			if (/^(?:download|download_frd|forcedownload|force_download|dl)$/.test(name) && /^(?:1|true|yes)$/.test(flag)) return true;
			if (name === "export" && flag === "download") return true;
			if (name === "response-content-disposition" && flag.startsWith("attachment")) return true;
		}
	} catch {}
	return false;
}

// How Firefox reports a navigation that was dropped, not refused: an empty
// reply (204), or another navigation in its place.
const FIREFOX_NAVIGATION_DROPPED = "Error code 2152398850";
// The error page follows the error within a few hundredths of a second, or not
// at all (an address that another add-on blocks).
const FIREFOX_ERROR_PAGE_WAIT_MS = 1000;

// Which tabs' main frames commit a navigation while watched. In Firefox also
// which could not open their address (no such site, no answer, a refused
// certificate): the tab reads as loaded, still where it started, just before
// it commits the error page. Chrome's tab goes straight to its error page.
function watchMainFrameCommits() {
	const committed = new Set();
	const failed = new Map();
	const onCommitted = (details) => {
		if (details?.frameId === 0 && typeof details.tabId === "number") committed.add(details.tabId);
	};
	const onErrorOccurred = (details) => {
		// One after the commit is a page that was cut off while it loaded.
		if (details?.frameId === 0 && !committed.has(details.tabId) && details.error !== FIREFOX_NAVIGATION_DROPPED) failed.set(details.tabId, Date.now());
	};
	const event = chrome.webNavigation?.onCommitted;
	const errorEvent = IS_FIREFOX ? chrome.webNavigation?.onErrorOccurred : null;
	event?.addListener?.(onCommitted);
	errorEvent?.addListener?.(onErrorOccurred);
	return {
		committed: (tabId) => committed.has(tabId),
		failed: (tabId) => failed.has(tabId),
		errorPageDue: (tabId) => failed.has(tabId) && !committed.has(tabId) && Date.now() - failed.get(tabId) < FIREFOX_ERROR_PAGE_WAIT_MS,
		stop: () => {
			event?.removeListener?.(onCommitted);
			errorEvent?.removeListener?.(onErrorOccurred);
		},
	};
}

// A tab sent from one address to another that has finished loading, committed
// nothing and is still where it started was handed a file to save (or the
// address was refused). A tab still loading, or one sent to the address it
// already shows, says nothing either way.
function tabWasHandedAFile(startUrl, destinationUrl, finalTab, committed) {
	if (committed || !finalTab || finalTab.status !== "complete" || finalTab.pendingUrl) return false;
	// A mail or app link leaves the tab where it was too, and saves nothing.
	if (!isHttpLikeUrl(destinationUrl)) return false;
	const start = stripUrlHash(String(startUrl || "about:blank"));
	if (start === stripUrlHash(String(destinationUrl || ""))) return false;
	return stripUrlHash(String(finalTab.url || "about:blank")) === start;
}

// A tab opened for an address the browser saves as a file closes itself.
function isMissingTabError(error) {
	return /no tab with id|tab (?:was )?closed|invalid tab id/i.test(String(error?.message || error || ""));
}

const SAVED_ADDRESS_MESSAGE =
	"That address did not open a page: the browser saves it as a file (it is most likely in the reader's Downloads now), so there is nothing to read in a tab. If the file is a PDF, open the address with browser_open_pdf_in_onhand_viewer (pdfUrl). Otherwise tell the reader the file was downloaded.";

// The viewer answers over its own runtime port in every browser. The debugger
// is Chrome's way to a viewer page whose port has not connected; Firefox has
// none, and asking through it alone sat out the whole timeout there.
async function readOnhandPdfViewerTabStatus(tabId, pdfUrl = "") {
	try {
		return await callOnhandPdfViewerFrameViaRuntimePort(tabId, { command: "status" }, "No Onhand PDF viewer runtime port found", pdfUrl);
	} catch (portError) {
		if (!chrome.debugger) throw portError;
	}
	return await evaluateInTab(
		tabId,
		`(() => {
			const error = document.querySelector(".onhand-pdf-error")?.textContent || "";
			return {
				ready: document.body?.getAttribute("data-onhand-pdf-rendered") === "true",
				error,
				statusText: document.querySelector("#onhand-pdf-status")?.textContent || "",
				pageCountText: document.querySelector("#onhand-pdf-page-count")?.textContent || "",
				fetchingFromSite: document.body?.getAttribute("${ONHAND_PDF_VIEWER_FETCHING_FROM_SITE_ATTRIBUTE}") === "true",
			};
		})()`,
		{ skipScripting: true },
	);
}

// When a wait for the viewer ends, now that it has said how far the PDF is.
// spentMs: what the answer has already waited for PDFs that did not arrive.
function onhandPdfViewerDeadline(deadline, startedAt, timeoutMs, status, spentMs = 0) {
	// The file is still coming from a site that is slow to send it.
	if (status?.fetchingFromSite) return Math.max(deadline, startedAt + ONHAND_PDF_VIEWER_SLOW_SITE_READY_TIMEOUT_MS - spentMs);
	const download = status?.download;
	if (!download?.progress) return deadline;
	const sizeKnown = typeof download.restMs === "number";
	const usual = startedAt + timeoutMs;
	let latest = startedAt + Math.max(0, (sizeKnown ? ONHAND_PDF_DOWNLOADS_WAIT_MS : ONHAND_PDF_DOWNLOADS_OF_UNKNOWN_SIZE_WAIT_MS) - spentMs);
	// Asked about once more, a download of unknown size gets no new 30 s.
	if (!sizeKnown) latest = Math.min(latest, Date.now() - download.runningMs + ONHAND_PDF_DOWNLOADS_OF_UNKNOWN_SIZE_WAIT_MS);
	const worthIt = sizeKnown ? Date.now() + download.restMs <= Math.max(usual, latest) : latest >= usual;
	if (!worthIt) return Math.min(usual, Math.max(latest, startedAt + ONHAND_PDF_DOWNLOAD_LEAST_WAIT_MS));
	return Math.max(usual, Math.min(latest, Date.now() - download.quietMs + ONHAND_PDF_VIEWER_QUIET_DOWNLOAD_MS));
}

function unfinishedPdfDownloadMessage(status) {
	const download = status?.download;
	// How much of it the tab has, the viewer can't tell.
	if (status?.fetchingFromSite) return "The PDF has not finished downloading (its site is slow to send it).";
	if (!download) return "";
	if (!download.progress) return "The PDF has not finished downloading (nothing of it has arrived yet).";
	const stalled = download.quietMs >= ONHAND_PDF_VIEWER_QUIET_DOWNLOAD_MS / 2 ? `, and nothing more for ${Math.round(download.quietMs / 1000)} seconds` : "";
	return `The PDF has not finished downloading (${download.progress} so far${stalled}).`;
}

async function waitForOnhandPdfViewerReady(tabId, timeoutMs = 15000, pdfUrl = "", pdfWait = null) {
	const startedAt = Date.now();
	let deadline = startedAt + timeoutMs;
	let lastError = null;
	let lastStatus = null;
	while (Date.now() < deadline && !pdfWait?.signal?.aborted) {
		lastStatus = null;
		try {
			const status = await readOnhandPdfViewerTabStatus(tabId, pdfUrl);
			lastStatus = status;
			if (status?.ready) return { ok: true, ...status };
			if (status?.error) {
				throw new Error(`Onhand PDF viewer failed to load the PDF: ${status.error}`);
			}
			deadline = onhandPdfViewerDeadline(deadline, startedAt, timeoutMs, status, pdfWait?.spentMs);
		} catch (error) {
			lastError = error;
			// The viewer has given up on a web PDF, and waiting changes nothing:
			// the failure used to be reported only when the timeout ran out, by
			// which time the tab command had timed out with a message of its own.
			// A local file's viewer may still be asking the reader to choose it.
			if (/^https?:/i.test(String(pdfUrl || "")) && /failed to load the PDF/.test(String(error?.message || ""))) throw error;
		}
		await delay(150);
	}
	throw new Error(unfinishedPdfDownloadMessage(lastStatus) || lastError?.message || "Timed out waiting for Onhand PDF viewer to finish rendering.");
}

const INLINE_VIEWER_PORT_GRACE_MS = 2000;

async function waitForInlineOnhandPdfViewerReady(tabId, timeoutMs = 15000, pdfUrl = "", pdfWait = null) {
	let deadline = Date.now() + timeoutMs;
	let lastError = null;
	let lastStatus = null;
	const statusCommand = { command: "status" };
	const expression = `(() => {
		const error = document.querySelector(".onhand-pdf-error")?.textContent || "";
		return {
			ready: document.body?.getAttribute("data-onhand-pdf-rendered") === "true",
			error,
			statusText: document.querySelector("#onhand-pdf-status")?.textContent || "",
			pageCountText: document.querySelector("#onhand-pdf-page-count")?.textContent || "",
			fetchingFromSite: document.body?.getAttribute("${ONHAND_PDF_VIEWER_FETCHING_FROM_SITE_ATTRIBUTE}") === "true",
		};
	})()`;
	// Which status route answered, and what each attempt cost (diagnostics).
	const attempts = [];
	const startedAt = Date.now();
	const timed = async (method, run) => {
		const attemptStartedAt = Date.now();
		try {
			const value = await run();
			lastStatus = value;
			if (attempts.length < 24) attempts.push({ method, ms: Date.now() - attemptStartedAt, ready: Boolean(value?.ready) });
			return value;
		} catch (error) {
			if (attempts.length < 24) attempts.push({ method, ms: Date.now() - attemptStartedAt, error: String(error?.message || error).slice(0, 80) });
			throw error;
		}
	};
	const readyResult = (status, via) => ({ ok: true, ...status, via, waitedMs: Date.now() - startedAt, attempts });
	while (Date.now() < deadline && !pdfWait?.signal?.aborted) {
		lastStatus = null;
		try {
			const status = await timed("runtimePort", () => callOnhandPdfViewerFrameViaRuntimePort(tabId, statusCommand, "No Onhand PDF viewer runtime port found", pdfUrl));
			if (status?.ready) return readyResult(status, "runtimePort");
			if (status?.error) {
				throw new Error(`Onhand PDF viewer failed to load the PDF: ${status.error}`);
			}
			deadline = onhandPdfViewerDeadline(deadline, startedAt, timeoutMs, status, pdfWait?.spentMs);
			// The port answered; the viewer is still rendering. Poll it again.
			await delay(150);
			continue;
		} catch (runtimePortError) {
			lastError = runtimePortError;
			if (/failed to load the PDF/.test(String(runtimePortError?.message || ""))) throw runtimePortError;
		}
		// A freshly installed viewer connects its runtime port within a few
		// hundred ms. Tried before the viewer page loads, the frame bridge posts
		// into the frame's blank initial document and waits out its full 6 s
		// timeout: every background PDF open took ~8 s for a one-page PDF. Give
		// the port a head start before the slower fallbacks.
		if (Date.now() - startedAt < INLINE_VIEWER_PORT_GRACE_MS) {
			await delay(100);
			continue;
		}
		try {
			const status = await timed("bridge", () => callOnhandPdfViewerFrameViaBridge(tabId, statusCommand, "No Onhand PDF viewer frame context found", pdfUrl));
			if (status?.ready) return readyResult(status, "bridge");
			deadline = onhandPdfViewerDeadline(deadline, startedAt, timeoutMs, status, pdfWait?.spentMs);
			if (status?.error) {
				throw new Error(`Onhand PDF viewer failed to load the PDF: ${status.error}`);
			}
		} catch (error) {
			try {
				const status = await timed("scripting", () => evaluateInOnhandPdfViewerFrameViaScripting(tabId, expression, "No Onhand PDF viewer frame context found"));
				if (status?.ready) return readyResult(status, "scripting");
				deadline = onhandPdfViewerDeadline(deadline, startedAt, timeoutMs, status, pdfWait?.spentMs);
				if (status?.error) {
					throw new Error(`Onhand PDF viewer failed to load the PDF: ${status.error}`);
				}
			} catch (fallbackError) {
				try {
					const status = await timed("matchingFrame", () => evaluateInMatchingFrame(
						tabId,
						frameOrContextLooksLikeOnhandPdfViewer,
						expression,
						"No Onhand PDF viewer frame context found",
					));
					if (status?.ready) return readyResult(status, "matchingFrame");
					deadline = onhandPdfViewerDeadline(deadline, startedAt, timeoutMs, status, pdfWait?.spentMs);
					if (status?.error) {
						throw new Error(`Onhand PDF viewer failed to load the PDF: ${status.error}`);
					}
				} catch (debuggerError) {
					lastError = debuggerError || fallbackError || error;
				}
			}
		}
		await delay(150);
	}
	throw new Error(unfinishedPdfDownloadMessage(lastStatus) || lastError?.message || "Timed out waiting for inline Onhand PDF viewer to finish rendering.");
}

function pdfViewerReadyFailure(error) {
	return {
		ok: false,
		error: error?.message || String(error),
	};
}

async function safeWaitForInlineOnhandPdfViewerReady(tabId, timeoutMs = 15000, pdfUrl = "", pdfWait = null) {
	return await countOnhandPdfViewerWait(pdfWait, timeoutMs, () => waitForInlineOnhandPdfViewerReady(tabId, timeoutMs, pdfUrl, pdfWait));
}

async function safeWaitForOnhandPdfViewerReady(tabId, timeoutMs = 15000, pdfUrl = "", pdfWait = null) {
	return await countOnhandPdfViewerWait(pdfWait, timeoutMs, () => waitForOnhandPdfViewerReady(tabId, timeoutMs, pdfUrl, pdfWait));
}

// pdfWait.spentMs adds up over one answer (see ONHAND_PDF_DOWNLOADS_WAIT_MS).
// A PDF that opened within the usual wait costs it nothing.
async function countOnhandPdfViewerWait(pdfWait, timeoutMs, wait) {
	const startedAt = Date.now();
	const result = await wait().catch(pdfViewerReadyFailure);
	const waitedMs = Date.now() - startedAt;
	if (pdfWait && !(result.ok && waitedMs <= timeoutMs)) pdfWait.spentMs += waitedMs;
	return result;
}

function canRunPageToolkitOnTab(tab) {
	if (typeof tab?.id !== "number" || !tab.url) return false;
	if (isOwnExtensionPdfViewerUrl(tab.url)) return true;
	try {
		const protocol = new URL(tab.url).protocol;
		return protocol === "http:" || protocol === "https:" || protocol === "file:";
	} catch {
		return false;
	}
}

async function syncAnnotationThemeInOpenTabs() {
	const tabs = await chrome.tabs.query({});
	const eligibleTabs = tabs.filter(canRunPageToolkitOnTab);
	if (!eligibleTabs.length) return;
	const toolkitOptions = await getPageToolkitOptions();
	const results = await Promise.allSettled(
		eligibleTabs.map((tab) =>
			withOperationTimeout(
				executePageToolkitMethodViaScripting(tab.id, "syncAnnotationTheme", [], toolkitOptions),
				1000,
				`Annotation theme sync timed out: ${tab.id}`,
			),
		),
	);
	const skipped = results.filter((result) => result.status === "rejected").length;
	if (skipped) {
		log(`Skipped annotation theme sync for ${skipped} tab(s)`);
	}
}

function assertSafeBrowserNavigationUrl(url) {
	let parsed;
	try {
		parsed = new URL(String(url || ""));
	} catch {
		return;
	}
	if (parsed.protocol === "file:") {
		throw new Error("browser_navigate cannot open file:// URLs. Open local files manually in Chrome, then use Onhand on the active user-opened file tab.");
	}
}

// Distinguish destinations the browser refuses to show from real pages.
// Security interstitials (plain-HTTP warnings, TLS "connection is not
// private") render as unscriptable chrome-error documents; bot walls
// (Cloudflare "Just a moment...") are real pages with telltale titles. The
// agent must report these and move on — only the user may click through a
// security warning.
function classifyBlockedNavigation(tab, probeError, addressFailed = false) {
	const url = String(tab?.url || "");
	const title = String(tab?.title || "").trim();
	if (probeError) {
		const message = String(probeError?.message || probeError || "");
		if (/did not respond to scripts/i.test(message)) {
			return {
				kind: "unresponsive-page",
				detail: "The page is not responding to scripts, usually because it opened a dialog such as a print prompt. Do not retry this URL; read the same source from a plain URL (for example without print parameters) or use another source.",
			};
		}
		if (addressFailed || /chrome-error:\/\/chromewebdata|showing error page/i.test(message)) {
			// A plain-HTTP address shows the same unscriptable page for a site
			// that could not be reached as for the browser's not-secure warning,
			// so the wording covers both. It used to name only the warning, and a
			// reader whose connection had dropped was told to "Continue to site".
			const insecure = /^http:\/\//i.test(url);
			return {
				kind: insecure ? "insecure-site-warning" : "browser-interstitial",
				detail: insecure
					? "The browser is showing its own error page or not-secure warning for this plain-HTTP address instead of the page: the site could not be reached, or the browser is asking before opening a site without HTTPS. Only the user can reload the tab or click Continue to site; do not retry and do not try to bypass it. If this is the tab the user asked about, tell them it did not load and to reload it; otherwise name this blocked source in the answer and use an alternative."
					: "The browser is showing its own error or security warning page for this address instead of the page: the site could not be reached, or its certificate was refused. Only the user can reload the tab or click through a security warning; do not retry and do not try to bypass it. If this is the tab the user asked about, tell them it did not load and to reload it; otherwise name this blocked source in the answer and use an alternative.",
			};
		}
	}
	if (/^(just a moment|attention required|access denied|please verify you are (a )?human|checking your browser|verifying you are human)/i.test(title)) {
		return {
			kind: "bot-challenge",
			detail: "The destination is showing a bot-verification challenge instead of the page. Do not attempt to solve or bypass it; use a different source or tell the user to open it manually.",
		};
	}
	return null;
}

// A page showing a modal dialog (window.print(), alert) runs no injected script
// until the dialog closes, so an unbounded probe stalls the navigate tool for
// as long as the dialog stays open (observed: 260s on an NIH ?print=1 page).
async function probeTabScriptable(tabId, timeoutMs = 5000) {
	if (!tabId) return null;
	let timeoutId;
	try {
		await Promise.race([
			// injectImmediately: a merely slow page that has not reached
			// document_idle must not read as unresponsive; only a blocked renderer
			// should time out.
			chrome.scripting.executeScript({ target: { tabId }, func: () => true, injectImmediately: true }),
			new Promise((_, reject) => {
				timeoutId = setTimeout(() => reject(new Error(`The page did not respond to scripts within ${timeoutMs}ms.`)), timeoutMs);
			}),
		]);
		return null;
	} catch (error) {
		return error;
	} finally {
		clearTimeout(timeoutId);
	}
}

function navigatedPdfViewerState(opened) {
	if (opened?.viewerReady?.ok !== false) return { opened: true };
	return { opened: false, error: String(opened.viewerReady.error || "The PDF did not finish loading.").slice(0, 300) };
}

// A PDF that research opens in a new background tab is read and marked in the
// Onhand viewer next. Agents spent a model step per batch of sources handing
// each tab to the viewer (and the trajectory eval counted every such PDF as
// opened twice), so the navigation mounts the viewer itself. Reused tabs,
// visible tabs and non-PDF pages are left alone; if mounting fails the
// navigation still stands and browser_open_pdf_in_onhand_viewer can retry.
async function mountOnhandPdfViewerForBackgroundPdf(navigation, blocked, pdfWait = null) {
	const tab = navigation?.tab;
	if (blocked || navigation?.createdNewTab !== true || !tab?.id || tab.active !== false || tab.status !== "complete" || !isLikelyPdfResourceUrl(tab.url)) return null;
	try {
		const opened = await openPdfInOnhandViewer({ tabId: tab.id, active: false, newTab: false, disableSelectionHandoff: true, freshBackgroundSource: true, newlyOpenedTab: true, pdfWait });
		return navigatedPdfViewerState(opened);
	} catch (error) {
		log("Mounting the Onhand PDF viewer after a background navigation failed", tab.url, error?.message || String(error));
		return { opened: false, error: String(error?.message || error).slice(0, 300) };
	}
}

async function navigateBrowser(args = {}) {
	if (typeof args.url !== "string" || !args.url.trim()) {
		throw new Error("navigate requires a non-empty 'url'");
	}
	assertSafeBrowserNavigationUrl(args.url);
	const waitForLoad = args.waitForLoad !== false;
	const timeoutMs = clampNumber(args.timeoutMs, 15000, { min: 100, max: 120000 });

	if (args.newTab) {
		let windowId = typeof args.windowId === "number" ? args.windowId : undefined;
		if (windowId === undefined) {
			const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
			windowId = activeTab?.windowId;
		}
		const existingTab = await findExistingNavigationTab(args.url, windowId);
		if (existingTab?.id) {
			const tab =
				args.active !== false
					? await focusTab(existingTab.id)
					: waitForLoad && existingTab.status !== "complete"
						? await waitForOpenTab(existingTab, timeoutMs)
						: existingTab;
			return {
				tab,
				createdNewTab: false,
				reusedExistingTab: true,
			};
		}
		const savedAddress = { tab: null, sourceWindowId: windowId, createdNewTab: false, reusedExistingTab: false, savedAddress: true };
		const commits = watchMainFrameCommits();
		let finalTab;
		try {
			const createdTab = await chrome.tabs.create({
				url: args.url,
				active: args.active !== false,
				windowId,
			});
			// Firefox shows a new tab as a loaded empty page before it sets off.
			const newTabWait = tabNavigationWait({ url: "about:blank" }, args.url, commits);
			finalTab = await (waitForLoad ? waitForTabComplete(createdTab.id, timeoutMs, newTabWait) : chrome.tabs.get(createdTab.id)).catch((error) => {
				// A tab opened for an address the browser saves closes itself.
				if (!isMissingTabError(error)) throw error;
				return null;
			});
		} finally {
			commits.stop();
		}
		if (!finalTab) return savedAddress;
		if (waitForLoad && tabWasHandedAFile("about:blank", args.url, finalTab, commits.committed(finalTab.id))) {
			await chrome.tabs.remove(finalTab.id).catch(() => {});
			return savedAddress;
		}
		return {
			tab: finalTab,
			createdNewTab: true,
			reusedExistingTab: false,
			addressFailed: commits.failed(finalTab.id),
		};
	}

	const targetTab = await resolveTargetTab(args, { loadsTab: true });
	const commits = watchMainFrameCommits();
	let finalTab;
	try {
		const updatedTab = await chrome.tabs.update(targetTab.id, {
			url: args.url,
			active: args.active === true ? true : undefined,
		});
		finalTab = waitForLoad
			? await waitForTabComplete(updatedTab.id, timeoutMs, tabNavigationWait(targetTab, args.url, commits))
			: await chrome.tabs.get(updatedTab.id);
	} finally {
		commits.stop();
	}
	return {
		tab: finalTab,
		createdNewTab: false,
		reusedExistingTab: false,
		addressFailed: commits.failed(finalTab.id),
		// The tab is still on the page it was sent from.
		...(waitForLoad && tabWasHandedAFile(targetTab.url, args.url, finalTab, commits.committed(finalTab.id)) ? { savedAddress: true } : {}),
	};
}

// A navigation the browser turned into a saved file. A PDF is opened in
// Onhand's viewer, which asks for the file itself; anything else has nothing
// to read, and the model is told so instead of being handed the old page.
async function openSavedAddressAfterNavigation(args, navigation, knownPdf = false) {
	const isPdf = knownPdf || isLikelyPdfResourceUrl(args.url) || (await probeAddressIsPdf(args.url)) === true;
	if (!isPdf) throw new Error(SAVED_ADDRESS_MESSAGE);
	// The viewer opens beside the tab that was to be navigated, or beside the
	// active one when the address was to get a new tab.
	const windowId = typeof navigation?.sourceWindowId === "number" ? navigation.sourceWindowId : args.windowId;
	const sourceTab = navigation?.tab || (await resolveTargetTab(args.newTab ? (typeof windowId === "number" ? { windowId } : {}) : args));
	const opened = await openPdfInOnhandViewer({
		tabId: sourceTab.id,
		pdfUrl: args.url,
		savedAddress: true,
		active: args.active,
		timeoutMs: args.timeoutMs,
		waitForLoad: args.waitForLoad,
		disableSelectionHandoff: true,
		pdfWait: args.pdfWait,
	});
	return {
		tab: opened.tab,
		navigation: {
			createdNewTab: opened.opened === true,
			reusedExistingTab: opened.alreadyOpen === true,
			savedAddress: true,
			onhandPdfViewer: navigatedPdfViewerState(opened),
		},
	};
}

async function probeInlineOnhandPdfViewerStatus(tabId, pdfUrl, options = {}) {
	const statusCommand = { command: "status" };
	const attempts = [
		() => callOnhandPdfViewerFrameViaRuntimePort(tabId, statusCommand, "No Onhand PDF viewer runtime port found"),
		// portOnly: ask only a viewer that has connected, and leave the tab alone.
		...(options.portOnly === true ? [] : [() => callOnhandPdfViewerFrameViaBridge(tabId, statusCommand, "No Onhand PDF viewer frame context found")]),
	];
	for (const attempt of attempts) {
		try {
			const status = await attempt();
			if (!status || status.error) continue;
			// Accept a viewer that is still rendering this PDF: reinstalling
			// would restart the render from scratch.
			if (!status.sourceUrl || stripUrlHash(status.sourceUrl) === stripUrlHash(pdfUrl)) return status;
		} catch {}
	}
	return null;
}

function shouldDetachPdfViewerOpenFromSourceTab(args = {}) {
	// Only http(s) candidates detach: an explicit file: pdfUrl is trusted
	// solely against the file already open in the source tab, and explicit
	// tab targeting (tabId/titleContains/urlContains) means the model wants
	// that tab as the source.
	if (typeof args.tabId === "number") return false;
	if (args.newTab !== true) return false;
	if (String(args.titleContains || "").trim() || String(args.urlContains || "").trim()) return false;
	return Boolean(normalizePdfUrlCandidate(args.pdfUrl, "", { allowFile: false }));
}

function pdfTabMatchesSource(tab, pdfUrl) {
	if (!tab?.url || !pdfUrl || isGoogleDocsDocumentUrl(tab.url)) return false;
	const source = isOnhandPdfViewerLikeUrl(tab.url)
		? extractPdfSourceUrlFromViewerLikeUrl(tab.url)
		: normalizePdfUrlCandidate(tab.url, "", { allowFile: true });
	return Boolean(source && stripUrlHash(source) === stripUrlHash(pdfUrl));
}

async function findExistingPdfViewerTab(pdfUrl, windowId) {
	const scopedWindowId = typeof windowId === "number" ? windowId : (await chrome.windows.getLastFocused())?.id;
	// Never switch to an unrelated browser window when resolving a URL-only open.
	if (typeof scopedWindowId !== "number") return null;
	const tabs = await chrome.tabs.query({ windowId: scopedWindowId });
	const matches = tabs.filter((tab) => tab?.id && pdfTabMatchesSource(tab, pdfUrl));
	return matches.find((tab) => tab.active) || matches[0] || null;
}

const WEB_PAGE_AT_PDF_ADDRESS_MESSAGE =
	"This tab is a web page, not a PDF file, although its address looks like one, so it was not opened in Onhand's PDF viewer. Read it with the page tools. If it links to the PDF file itself, open that link with pdfUrl.";

// What an http(s) address returns: true for a PDF, false for a web page, and
// null when it can't be told (the request failed, or the answer was neither).
async function probeAddressIsPdf(url, timeoutMs = 3000) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, { credentials: "include", headers: { Range: "bytes=0-1023" }, signal: controller.signal });
		const type = String(response.headers.get("content-type") || "").toLowerCase();
		if (type.includes("application/pdf")) return true;
		// Every PDF starts with "%PDF-", whatever the server calls it.
		let head = "";
		const reader = response.body?.getReader?.();
		if (reader) {
			const { value } = await reader.read();
			head = new TextDecoder("latin1").decode((value || new Uint8Array()).subarray(0, 1024));
			await reader.cancel().catch(() => {});
		}
		if (head.includes("%PDF-")) return true;
		if (/text\/html|application\/xhtml/.test(type) || /<!doctype html|<html[\s>]/i.test(head)) return false;
		return null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

// An address can look like a PDF and still be a web page: publishers serve
// ".../doi/pdf/..." as a page with the PDF in a frame. Mounting the viewer on
// such a page loaded its HTML as a PDF ("Invalid PDF structure") and the
// question went unanswered. Returns null for a real PDF, and whenever that
// can't be ruled out; otherwise the PDF the page embeds, if it has one.
//
// A file page is the other kind (a course site's page about one file, with a
// "Download" link and a preview): the link named "Notes.pdf" on a course page
// leads there, not to the PDF. With no PDF in a frame, the page's one link
// that downloads a PDF is the file it is about.
async function describeWebPageAtPdfAddress(tab, pdfUrl) {
	if (typeof tab?.id !== "number" || !isHttpLikeUrl(pdfUrl) || !isHttpLikeUrl(tab.url)) return null;
	let page;
	try {
		page = await withOperationTimeout(
			executeScriptInTab(
				tab.id,
				(scholarReaderPrefix) => {
					const frames = [];
					for (const element of document.querySelectorAll("embed, object, iframe")) {
						const raw = element.getAttribute("src") || element.getAttribute("data") || "";
						let url = "";
						try {
							const parsed = new URL(raw, location.href);
							if (/^https?:$/.test(parsed.protocol)) url = parsed.href;
						} catch {}
						if (!url) continue;
						const rect = element.getBoundingClientRect();
						frames.push({
							url,
							typed: /application\/pdf/i.test(element.getAttribute("type") || ""),
							area: Math.round(Math.max(0, rect.width) * Math.max(0, rect.height)),
						});
						if (frames.length >= 24) break;
					}
					const links = [];
					for (const element of document.querySelectorAll("a[href]")) {
						if (links.length >= 40) break;
						const raw = element.getAttribute("href") || "";
						const download = element.hasAttribute("download");
						if (!download && !/download|[?&]dl=/i.test(raw)) continue;
						try {
							const parsed = new URL(raw, location.href);
							if (/^https?:$/.test(parsed.protocol) && parsed.origin === location.origin) links.push({ url: parsed.href, download });
						} catch {}
					}
					return {
						links,
						contentType: String(document.contentType || "").toLowerCase(),
						// Onhand's own viewer, or the Scholar reader, already laid over a PDF.
						reader: Boolean(
							document.getElementById("onhand-inline-pdf-viewer-root") ||
								document.querySelector(`.gsr-page, .gsr-text-ctn, iframe[src^="${scholarReaderPrefix}"]`),
						),
						frames,
					};
				},
				[`chrome-extension://${GOOGLE_SCHOLAR_READER_EXTENSION_ID}/`],
			),
			SCRIPT_EXECUTION_TIMEOUT_MS,
			"PDF address check timed out.",
		);
	} catch {
		// The browser's own PDF viewer can't always be scripted (Firefox).
		return null;
	}
	if (!page || page.reader || !/^(?:text\/html|application\/xhtml\+xml)$/.test(page.contentType)) return null;
	if ((await probeAddressIsPdf(pdfUrl)) !== false) return null;
	const candidates = (Array.isArray(page.frames) ? page.frames : [])
		.filter((frame) => stripUrlHash(frame.url) !== stripUrlHash(pdfUrl) && (frame.typed || isLikelyPdfResourceUrl(frame.url)))
		.sort((left, right) => right.area - left.area);
	if (candidates[0]?.url) return { embeddedPdfUrl: candidates[0].url };
	// Two different files to download is a list, not a page about one file.
	const fileLinks = [
		...new Set(
			(Array.isArray(page.links) ? page.links : [])
				.filter((link) => link?.download === true || isDownloadLinkUrl(link?.url))
				.map((link) => stripUrlHash(link.url))
				.filter((url) => url !== stripUrlHash(pdfUrl)),
		),
	];
	const fileLink = fileLinks.length === 1 && (await probeAddressIsPdf(fileLinks[0])) === true ? fileLinks[0] : "";
	return { embeddedPdfUrl: fileLink };
}

// A PDF tab whose site has not answered (see TAB_STILL_LOADING_MESSAGE): the
// old page is still in the tab, so the open's own steps (two tab waits, the
// selection capture, the toolkit read, the page-location check) each waited
// out a limit. The tab gets one wait, and then the plain message.
const PDF_SOURCE_TAB_LOAD_WAIT_MS = 20000;

// Whether an open with these arguments is about the address this tab is
// waiting on. A PDF named for somewhere else does not wait on this tab.
function pdfOpenConcernsPendingTab(tab, args = {}) {
	if (!tabNavigationIsPending(tab)) return false;
	const namedAddress = typeof args.pdfUrl === "string" && args.pdfUrl.trim() ? stripUrlHash(args.pdfUrl.trim()) : "";
	return !namedAddress || namedAddress === pendingTabAddress(tab) || namedAddress === stripUrlHash(String(tab.url || ""));
}

function pdfTabLoadGaveUpRecently(tab, args = {}) {
	return pdfOpenConcernsPendingTab(tab, args) && tabIsStuckPending(tab);
}

async function settlePendingPdfSourceTab(tab, args, openStartedAt) {
	if (!pdfOpenConcernsPendingTab(tab, args)) return tab;
	const currentAddress = stripUrlHash(String(tab.url || ""));
	// Onhand's viewer on the page the tab still shows keeps answering.
	if (isHttpLikeUrl(currentAddress) && (await probeInlineOnhandPdfViewerStatus(tab.id, currentAddress, { portOnly: true }).catch(() => null))) return tab;
	// A second call in the same turn does not wait the whole time again.
	const waitMs = tabIsStuckPending(tab) ? 0 : Math.max(0, PDF_SOURCE_TAB_LOAD_WAIT_MS - (Date.now() - openStartedAt));
	const settled = waitMs > 0 ? await waitForTabComplete(tab.id, waitMs) : await chrome.tabs.get(tab.id);
	if (!tabNavigationIsPending(settled)) return settled;
	markTabStuckPending(settled);
	log("PDF tab is still waiting on its site; not opening the viewer", tab.id);
	throw new Error(TAB_STILL_LOADING_MESSAGE);
}

async function openPdfInOnhandViewer(args = {}) {
	const openStartedAt = Number(args.openStartedAt) || Date.now();
	const sourceTab = await settlePendingPdfSourceTab(await resolveTargetTab(args), args, openStartedAt);
	let pdfUrl;
	try {
		pdfUrl = resolvePdfSourceUrlForViewer(args, sourceTab);
	} catch (error) {
		// Asked to open a web page's tab, with no PDF named: a page about one
		// file (its download link), or one that shows a PDF in a frame, has a
		// PDF to open, beside the page.
		const holds = args.pdfUrl || args.followedEmbeddedPdf === true ? null : await describeWebPageAtPdfAddress(sourceTab, stripUrlHash(sourceTab?.url || ""));
		if (!holds?.embeddedPdfUrl) throw error;
		log("Web page tab holds one PDF; opening it beside the page", sourceTab.id);
		return await openPdfInOnhandViewer({
			...args,
			tabId: sourceTab.id,
			pdfUrl: holds.embeddedPdfUrl,
			newTab: true,
			disableSelectionHandoff: true,
			followedEmbeddedPdf: true,
		});
	}
	if (pdfTabMatchesSource(sourceTab, pdfUrl) && !isOnhandPdfViewerLikeUrl(sourceTab.url)) {
		const webPage = await describeWebPageAtPdfAddress(sourceTab, pdfUrl);
		if (webPage) {
			if (!webPage.embeddedPdfUrl || args.followedEmbeddedPdf === true) throw new Error(WEB_PAGE_AT_PDF_ADDRESS_MESSAGE);
			log("PDF-looking address is a web page; opening the PDF it embeds", sourceTab.id);
			// Keep the page: the PDF opens beside it, in its own tab.
			return await openPdfInOnhandViewer({
				...args,
				tabId: sourceTab.id,
				pdfUrl: webPage.embeddedPdfUrl,
				newTab: true,
				disableSelectionHandoff: true,
				followedEmbeddedPdf: true,
			});
		}
	}
	if (isFileUrl(pdfUrl) && (IS_FIREFOX || !(await isAllowedFileSchemeAccess()))) {
		// Firefox extensions can't read file:// URLs at all, and Chrome lets them
		// only after the reader allows file access. Either way the viewer asks the
		// reader to choose the file instead. Don't wait for it to finish loading.
		await chrome.tabs.update(sourceTab.id, { url: buildOnhandPdfViewerUrl(pdfUrl), active: args.active === false ? undefined : true });
		const fileName = decodeURIComponent(pdfUrl.split("/").pop() || "") || "the PDF";
		// The sidebar's Open PDF button is done once the viewer asks for the file.
		if (args.localFileChoiceResult === true) return { tab: simplifyTab(sourceTab), opened: true, localFileChoice: { fileName } };
		// Report it as this step's error so the model relays it and stops calling PDF tools.
		const reason = IS_FIREFOX
			? "Firefox doesn't let extensions read files on your computer"
			: "Onhand doesn't have access to files on this computer yet";
		throw new Error(
			`${reason}, so Onhand's PDF viewer is now open and asking the reader to choose ${fileName}. Ask them to click "Choose ${fileName}" in the viewer (or drop the file there) and then ask again. Don't call other PDF tools until they do.`,
		);
	}
	if (isFileUrl(pdfUrl)) grantOnhandPdfViewerFileSource(pdfUrl);
	const diagnostics = createPdfViewerHandoffDiagnostics(args, sourceTab, pdfUrl);
	const sourceIsGoogleDocs = isGoogleDocsDocumentUrl(sourceTab.url);
	// A native PDF is already the destination. Mount the viewer there even if
	// the tool requested newTab; that option preserves a different source page.
	const shouldOpenViewerInNewTab = (args.newTab === true && !pdfTabMatchesSource(sourceTab, pdfUrl))
		|| (sourceIsGoogleDocs && args.newTab !== false);
	let initialSelectionHandoff = normalizePdfSelectionForViewerHandoff(args.pdfSelection || args.selection, pdfUrl);
	let initialSelectionHandoffFailure = null;
	// A PDF tab Onhand opened in the background this turn and the reader has
	// not switched to holds no selection or reading position: skip the
	// selection capture (~0.7 s) and page-location detectors (~1.2 s).
	const freshBackgroundSource = args.freshBackgroundSource === true && sourceTab?.active === false;
	// Neither does the page a download link was on: the PDF is not in any tab.
	const savedAddressOpen = isHttpLikeUrl(pdfUrl) && !pdfTabMatchesSource(sourceTab, pdfUrl) && (args.savedAddress === true || isDownloadLinkUrl(pdfUrl));
	const noPdfInSourceTab = freshBackgroundSource || savedAddressOpen;
	// Onhand's viewer is already on this tab and answering over its own port.
	// It is reused further down as it is, and that reuse uses neither the
	// selection nor the reading position that the next two steps collect from
	// the browser's own viewer. They cost about 0.7 s and 1.2 s, and every
	// question about a PDF that was already open paid for both (1.4 to 1.9 s
	// before the first model call, measured 2026-11-29).
	const mayReuseExistingViewer = !savedAddressOpen && args.forceReload !== true && args.newlyOpenedTab !== true && !sourceIsGoogleDocs && !isOnhandPdfViewerLikeUrl(sourceTab.url) && isHttpLikeUrl(pdfUrl);
	const connectedViewerStatus = mayReuseExistingViewer && args.forceSelectionHandoff !== true
		? await probeInlineOnhandPdfViewerStatus(sourceTab.id, pdfUrl, { portOnly: true })
		: null;
	const viewerAlreadyMounted = Boolean(connectedViewerStatus);
	if (!initialSelectionHandoff && args.disableSelectionHandoff !== true && !noPdfInSourceTab && !viewerAlreadyMounted) {
		const selectionStartedAt = Date.now();
		try {
			initialSelectionHandoff = await withOperationTimeout(
				getPdfSelectionForViewerHandoff(sourceTab, pdfUrl),
				PDF_SELECTION_HANDOFF_TIMEOUT_MS,
				"PDF selection handoff capture timed out.",
			);
			if (diagnostics) {
				diagnostics.selectionCapture = {
					ok: Boolean(initialSelectionHandoff),
					durationMs: Date.now() - selectionStartedAt,
					source: initialSelectionHandoff?.source || "",
					pageNumber: initialSelectionHandoff?.pageNumber || initialSelectionHandoff?.pdfAnchor?.pageNumber || null,
					textLength: String(initialSelectionHandoff?.text || "").length,
				};
			}
		} catch (error) {
			log("Could not capture PDF selection for viewer handoff", error?.message || String(error));
			initialSelectionHandoffFailure = {
				ok: false,
				source: "pdf-selection-handoff",
				error: error?.message || String(error),
			};
			if (diagnostics) {
				diagnostics.selectionCapture = {
					ok: false,
					durationMs: Date.now() - selectionStartedAt,
					error: error?.message || String(error),
				};
			}
		}
	}
	if (!initialSelectionHandoff && !initialSelectionHandoffFailure && args.disableSelectionHandoff !== true && isLikelyPdfResourceUrl(pdfUrl)) {
		initialSelectionHandoffFailure = {
			ok: false,
			source: "pdf-selection-handoff",
			// Nothing was selected: not a failure the model should hear about.
			reason: "no-selection",
			error: "No selected PDF text could be captured before opening the Onhand viewer.",
		};
	}
	const getSelectionHandoffResult = async (tabId) => {
		if (initialSelectionHandoff) return await transferPdfSelectionToOnhandViewer(tabId, initialSelectionHandoff, pdfUrl);
		return initialSelectionHandoffFailure;
	};
	const getReuseSelectionHandoffResult = async (tabId) => {
		if (args.forceSelectionHandoff === true) return await getSelectionHandoffResult(tabId);
		return null;
	};
	const providedSelectionPageNumber = getPdfPageNumberFromSelectionPayload(args.pdfSelection || args.selection);
	const initialPageLocation = initialSelectionHandoff?.pageNumber
		? { pageNumber: initialSelectionHandoff.pageNumber, source: `${initialSelectionHandoff.source || "pdf-selection"}:selection` }
		: providedSelectionPageNumber
			? { pageNumber: providedSelectionPageNumber, source: "provided-selection-page" }
		: noPdfInSourceTab || viewerAlreadyMounted
			? null
		: await inferInitialPdfViewerPageLocation(args, sourceTab, pdfUrl, diagnostics);
	const initialPageNumber = initialPageLocation?.pageNumber || null;
	const initialPageSource = initialPageLocation?.source || null;
	if (diagnostics) {
		diagnostics.selectedInitialPage = initialPageLocation
			? summarizePdfPageDetectionForDiagnostics(initialPageLocation)
			: null;
	}
	const buildExistingViewerReuseResult = async (existingStatus, existingPageNumber) => {
		const focusedTab = args.active === false ? sourceTab : await focusTab(sourceTab.id);
		const reuseTimeoutMs = clampNumber(args.timeoutMs, 15000, { min: 100, max: 120000 });
		const viewerReady =
			existingStatus.ready || args.waitForLoad === false
				? { ok: true, ...existingStatus }
				: await safeWaitForInlineOnhandPdfViewerReady(sourceTab.id, reuseTimeoutMs, pdfUrl, args.pdfWait);
		const selectionHandoff = await getReuseSelectionHandoffResult(focusedTab.id);
		return {
			tab: simplifyTab(focusedTab),
			sourceTab: simplifyTab(sourceTab),
			pdfUrl,
			viewerUrl: buildOnhandPdfViewerUrl(pdfUrl, existingPageNumber ? { pageNumber: existingPageNumber } : {}),
			initialPageNumber: existingPageNumber || null,
			initialPageSource: "existing-onhand-pdf-viewer",
			initialScrollRatio: null,
			selectionHandoff,
			viewerReady,
			alreadyOpen: true,
			opened: false,
			replacedCurrentTab: false,
			reusedExistingViewer: true,
			pageLocationDiagnostics: diagnostics,
		};
	};
	// Reuse a viewer that is already rendered for this PDF instead of
	// reinstalling: re-running the install rewrites the iframe src with a
	// freshly inferred page param, which reloads the viewer and yanks the
	// user away from where they were reading on every prompt. This also
	// applies when a later tool call asks for a new tab after an automatic
	// preflight already mounted the inline viewer on the current PDF tab.
	//
	// A tab the navigation command created a moment ago holds no viewer, and
	// probing a PDF tab that finished loading under half a second earlier put
	// it back into a load that did not report complete for 15 s, so the mount
	// after a background navigation waited out the tab-load timeout.
	if (mayReuseExistingViewer) {
		const existingStatus = connectedViewerStatus || (await probeInlineOnhandPdfViewerStatus(sourceTab.id, pdfUrl));
		if (existingStatus) {
			const existingPageNumber = normalizePdfPageNumber(
				existingStatus.pageNumber ?? existingStatus.currentPageNumber ?? existingStatus.page,
			);
			if (initialPageNumber && existingPageNumber !== initialPageNumber) {
				log("Reusing inline Onhand PDF viewer without reload; requested page differs", {
					pdfUrl,
					existingPageNumber: existingPageNumber || null,
					initialPageNumber,
					initialPageSource,
				});
			}
			return await buildExistingViewerReuseResult(existingStatus, existingPageNumber);
			}
		}
	let initialScrollRatio = null;
	const stageStartedAt = Date.now();
	const stageMs = {};
	const markStage = (name, startedAt) => { stageMs[name] = Date.now() - startedAt; if (diagnostics) diagnostics.stageMs = stageMs; };
	if (!initialPageNumber && sourceTab?.id && shouldInferPdfPageNumberFromTab(sourceTab, pdfUrl)) {
		try {
			const tabLocation = await inferPdfScrollRatioFromTabDom(sourceTab.id);
			initialScrollRatio = normalizePdfScrollRatio(tabLocation?.scrollRatio);
		} catch {}
		if (!initialScrollRatio) {
			try {
				const layoutLocation = await inferPdfScrollRatioFromDebuggerLayout(sourceTab.id);
				initialScrollRatio = normalizePdfScrollRatio(layoutLocation?.scrollRatio);
			} catch {}
		}
	}
	markStage("scrollRatioInference", stageStartedAt);
	const viewerOptions = initialPageNumber
		? { pageNumber: initialPageNumber }
		: initialScrollRatio
			? { scrollRatio: initialScrollRatio }
			: {};
	const viewerUrl = buildOnhandPdfViewerUrl(pdfUrl, viewerOptions);
	const waitForLoad = args.waitForLoad !== false;
	const timeoutMs = clampNumber(args.timeoutMs, 15000, { min: 100, max: 120000 });
	const sourceTabSnapshot = simplifyTab(sourceTab);
	// A tab sent to Onhand's viewer is loaded once it shows the viewer for this PDF.
	const viewerSourceUrl = extractPdfSourceUrlFromViewerLikeUrl(viewerUrl);
	const viewerTabWait = {
		showing: (tab) => isOwnExtensionPdfViewerUrl(tab?.url) && extractPdfSourceUrlFromViewerLikeUrl(tab.url) === viewerSourceUrl,
	};
	log("PDF viewer initial location", {
		sourceTab: sourceTabSnapshot,
		pdfUrl,
		initialPageNumber,
		initialPageSource,
		initialScrollRatio,
		viewerUrl,
	});
	if (diagnostics) {
		diagnostics.viewerOptions = viewerOptions;
		diagnostics.viewerUrl = viewerUrl;
		diagnostics.initialScrollRatio = initialScrollRatio;
	}

	// An address the browser saves as a file has no PDF tab to lay the viewer
	// over (see isDownloadLinkUrl). The viewer opens in a tab of its own, beside
	// the page the link was on, and asks for the file itself, signed in as the
	// reader is. Nothing lands in Downloads and the page stays as it was.
	const openSavedAddressInViewerTab = async () => {
		// A blank tab Onhand opened for this PDF is the viewer's to take.
		const ownsSourceTab = args.detachedNewTab === true;
		const existing = ownsSourceTab ? null : await findExistingPdfViewerTab(pdfUrl, sourceTab.windowId);
		let viewerTab;
		let created = false;
		if (existing && isOwnExtensionPdfViewerUrl(existing.url)) {
			// Woken, the viewer asks for the file again.
			if (tabIsAsleep(existing)) grantOnhandPdfViewerCredentialedSource(existing.id, pdfUrl);
			viewerTab = args.active === false ? existing : await focusTab(existing.id);
		} else if (ownsSourceTab) {
			grantOnhandPdfViewerCredentialedSource(sourceTab.id, pdfUrl);
			viewerTab = await chrome.tabs.update(sourceTab.id, { url: viewerUrl, active: args.active === false ? undefined : true });
			created = true;
		} else {
			viewerTab = await chrome.tabs.create({
				url: "about:blank",
				active: args.active !== false,
				windowId: typeof sourceTab.windowId === "number" ? sourceTab.windowId : undefined,
				index: typeof sourceTab.index === "number" ? sourceTab.index + 1 : undefined,
			});
			grantOnhandPdfViewerCredentialedSource(viewerTab.id, pdfUrl);
			viewerTab = await chrome.tabs.update(viewerTab.id, { url: viewerUrl });
			created = true;
		}
		const loadedTab = !waitForLoad
			? await chrome.tabs.get(viewerTab.id)
			: created
				? await waitForTabComplete(viewerTab.id, timeoutMs, viewerTabWait)
				: await waitForOpenTab(viewerTab, timeoutMs);
		const viewerReady = waitForLoad && isOwnExtensionPdfViewerUrl(loadedTab?.url) ? await safeWaitForOnhandPdfViewerReady(loadedTab.id, timeoutMs, pdfUrl, args.pdfWait) : null;
		if (created && viewerReady?.ok === false && /failed to load the pdf/i.test(String(viewerReady.error || ""))) {
			// The file is not a PDF Onhand can read: don't leave a tab that
			// holds only an error.
			await chrome.tabs.remove(loadedTab.id).catch(() => {});
			throw new Error(`${viewerReady.error} This address is a download link rather than a page, so there is no tab to read it from either.`);
		}
		// A download link names no file: once the PDF has loaded, the viewer
		// takes the file's own name for its title. Report the tab as it reads then.
		const shownTab = viewerReady?.ok ? await chrome.tabs.get(loadedTab.id).catch(() => loadedTab) : loadedTab;
		return {
			tab: simplifyTab(shownTab),
			sourceTab: sourceTabSnapshot,
			pdfUrl,
			viewerUrl,
			initialPageNumber,
			initialPageSource,
			initialScrollRatio,
			selectionHandoff: await getSelectionHandoffResult(loadedTab.id),
			viewerReady,
			alreadyOpen: !created,
			opened: created,
			replacedCurrentTab: false,
			savedAddress: true,
			pageLocationDiagnostics: diagnostics,
		};
	};
	if (savedAddressOpen) return await openSavedAddressInViewerTab();

	if (!sourceIsGoogleDocs && !isOnhandPdfViewerLikeUrl(sourceTab.url) && isHttpLikeUrl(pdfUrl)) {
		const sourceShowsAddress = sourceTab.url === pdfUrl || String(sourceTab.url || "").split("#")[0] === pdfUrl.split("#")[0];
		let targetTab;
		let targetTabWait = {};
		let finalTab;
		let stepStartedAt = Date.now();
		// A tab sent to the address finds out what the browser does with it.
		const commits = sourceShowsAddress ? null : watchMainFrameCommits();
		try {
			if (shouldOpenViewerInNewTab) {
				targetTab = await chrome.tabs.create({
					url: pdfUrl,
					active: args.active !== false,
					windowId: typeof sourceTab.windowId === "number" ? sourceTab.windowId : undefined,
				});
				targetTabWait = tabNavigationWait({ url: "about:blank" }, pdfUrl);
			} else if (sourceShowsAddress) {
				targetTab = args.active === false ? sourceTab : await focusTab(sourceTab.id);
			} else {
				targetTab = await chrome.tabs.update(sourceTab.id, {
					url: pdfUrl,
					active: args.active === false ? undefined : true,
				});
				targetTabWait = tabNavigationWait(sourceTab, pdfUrl);
			}
			finalTab = waitForLoad ? await waitForTabComplete(targetTab.id, timeoutMs, targetTabWait) : await chrome.tabs.get(targetTab.id);
		} catch (error) {
			// A tab opened for an address that is saved as a file closes itself.
			if (!commits || !targetTab || targetTab.id === sourceTab.id || !isMissingTabError(error)) throw error;
			return await openSavedAddressInViewerTab();
		} finally {
			commits?.stop();
		}
		markStage("tabLoad", stepStartedAt);
		const openedOwnTab = targetTab.id !== sourceTab.id;
		if (commits && waitForLoad && tabWasHandedAFile(openedOwnTab ? "about:blank" : sourceTab.url, pdfUrl, finalTab, commits.committed(finalTab.id))) {
			if (openedOwnTab) await chrome.tabs.remove(finalTab.id).catch(() => {});
			return await openSavedAddressInViewerTab();
		}
		// A tab opened or navigated for this address (the source tab's own
		// address was checked above): make sure a PDF arrived before laying the
		// viewer over it.
		const openedForAddress = targetTab.id !== sourceTab.id || stripUrlHash(sourceTab.url || "") !== stripUrlHash(finalTab?.url || "");
		if (waitForLoad && openedForAddress) {
			const webPage = await describeWebPageAtPdfAddress(finalTab, stripUrlHash(finalTab?.url || pdfUrl));
			if (webPage) {
				// A tab Onhand opened for this address is Onhand's to reuse or close.
				const ownsTab = shouldOpenViewerInNewTab || args.detachedNewTab === true;
				if (webPage.embeddedPdfUrl && args.followedEmbeddedPdf !== true) {
					return await openPdfInOnhandViewer({
						...args,
						tabId: finalTab.id,
						pdfUrl: webPage.embeddedPdfUrl,
						newTab: false,
						detachedNewTab: ownsTab,
						disableSelectionHandoff: true,
						followedEmbeddedPdf: true,
					});
				}
				if (ownsTab) await chrome.tabs.remove(finalTab.id).catch(() => {});
				throw new Error(WEB_PAGE_AT_PDF_ADDRESS_MESSAGE.replace("This tab is", "That address is"));
			}
		}
		stepStartedAt = Date.now();
		await ensureInlinePdfViewerBridgeToken(pdfUrl);
		grantOnhandPdfViewerCredentialedSource(finalTab.id, pdfUrl);
		let inlineViewer;
		try {
			inlineViewer = await installInlineOnhandPdfViewer(finalTab.id, pdfUrl, viewerOptions);
		} catch (error) {
			// Firefox's built-in PDF viewer can't be scripted, so Onhand's viewer
			// can't be laid over it. Open Onhand's viewer in the tab instead.
			if (!isRestrictedScriptingError(error)) throw error;
			const viewerTab = await chrome.tabs.update(finalTab.id, { url: viewerUrl });
			const loadedTab = waitForLoad ? await waitForTabComplete(viewerTab.id, timeoutMs, viewerTabWait) : await chrome.tabs.get(viewerTab.id);
			const viewerReady =
				waitForLoad && isOwnExtensionPdfViewerUrl(loadedTab?.url) ? await safeWaitForOnhandPdfViewerReady(loadedTab.id, timeoutMs, pdfUrl, args.pdfWait) : null;
			return {
				tab: simplifyTab(loadedTab),
				sourceTab: sourceTabSnapshot,
				pdfUrl,
				viewerUrl,
				initialPageNumber,
				initialPageSource,
				initialScrollRatio,
				selectionHandoff: await getSelectionHandoffResult(loadedTab.id),
				viewerReady,
				alreadyOpen: false,
				opened: true,
				replacedCurrentTab: !shouldOpenViewerInNewTab,
				pageLocationDiagnostics: diagnostics,
			};
		}
		markStage("viewerInstall", stepStartedAt);
		stepStartedAt = Date.now();
		const viewerReady = waitForLoad ? await safeWaitForInlineOnhandPdfViewerReady(finalTab.id, timeoutMs, pdfUrl, args.pdfWait) : null;
		markStage("viewerReady", stepStartedAt);
		// The link has expired and no copy of the file was found, but the
		// browser's own view of the PDF is still under the viewer, and a reload
		// would lose it. Take the viewer away rather than leave an error over
		// a PDF the reader can still read.
		if (viewerReady?.ok === false && String(viewerReady.error || "").includes(REFUSED_PDF_LINK_MESSAGE_START)) {
			await removeInlineOnhandPdfViewer(finalTab.id).catch(() => {});
		}
		stepStartedAt = Date.now();
		const selectionHandoff = await getSelectionHandoffResult(finalTab.id);
		markStage("selectionHandoffResult", stepStartedAt);
		return {
			tab: simplifyTab(await chrome.tabs.get(finalTab.id)),
			sourceTab: sourceTabSnapshot,
			pdfUrl,
			viewerUrl,
			initialPageNumber,
			initialPageSource,
			initialScrollRatio,
			selectionHandoff,
				viewerReady,
				inlineViewer,
				alreadyOpen: sourceTab.url === pdfUrl,
				opened: true,
				replacedCurrentTab: !shouldOpenViewerInNewTab && args.detachedNewTab !== true,
				pageLocationDiagnostics: diagnostics,
			};
		}

	if (args.forceReload !== true && isOnhandPdfViewerLikeUrl(sourceTab.url) && extractPdfSourceUrlFromViewerLikeUrl(sourceTab.url) === pdfUrl) {
		const focusedTab = args.active === false ? sourceTab : await focusTab(sourceTab.id);
		const viewerReady = waitForLoad && isOwnExtensionPdfViewerUrl(focusedTab.url) ? await safeWaitForOnhandPdfViewerReady(focusedTab.id, timeoutMs, pdfUrl, args.pdfWait) : null;
		const selectionHandoff = await getReuseSelectionHandoffResult(focusedTab.id);
		return {
			tab: simplifyTab(focusedTab),
			sourceTab: sourceTabSnapshot,
			pdfUrl,
			viewerUrl,
			initialPageNumber,
			initialPageSource,
			initialScrollRatio,
			selectionHandoff,
			viewerReady,
			alreadyOpen: true,
			opened: false,
			replacedCurrentTab: false,
			pageLocationDiagnostics: diagnostics,
		};
	}

	let targetTab;
	if (shouldOpenViewerInNewTab) {
		targetTab = await chrome.tabs.create({
			url: isHttpsUrl(pdfUrl) ? "about:blank" : viewerUrl,
			active: args.active !== false,
			windowId: typeof sourceTab.windowId === "number" ? sourceTab.windowId : undefined,
		});
		if (isHttpsUrl(pdfUrl)) {
			grantOnhandPdfViewerCredentialedSource(targetTab.id, pdfUrl);
			targetTab = await chrome.tabs.update(targetTab.id, { url: viewerUrl });
		}
	} else {
		grantOnhandPdfViewerCredentialedSource(sourceTab.id, pdfUrl);
		targetTab = await chrome.tabs.update(sourceTab.id, {
			url: viewerUrl,
			active: args.active === false ? undefined : true,
		});
	}

	const finalTab = waitForLoad ? await waitForTabComplete(targetTab.id, timeoutMs, viewerTabWait) : await chrome.tabs.get(targetTab.id);
	let viewerReady = null;
	if (waitForLoad && isOwnExtensionPdfViewerUrl(finalTab?.url)) {
		viewerReady = await safeWaitForOnhandPdfViewerReady(finalTab.id, timeoutMs, pdfUrl, args.pdfWait);
	}
	const selectionHandoff = await getSelectionHandoffResult(finalTab.id);
	return {
		tab: simplifyTab(finalTab),
		sourceTab: sourceTabSnapshot,
		pdfUrl,
		viewerUrl,
		initialPageNumber,
		initialPageSource,
		initialScrollRatio,
		selectionHandoff,
		viewerReady,
		alreadyOpen: false,
		opened: true,
		replacedCurrentTab: !shouldOpenViewerInNewTab,
		pageLocationDiagnostics: diagnostics,
	};
}

// The viewers each answer opened for the Google Docs it marks. Each mark used
// to export its document again and open one more tab. Kept in memory, without
// anything of the document: tab numbers and a digest of its text. An answer
// uses its own viewers only, as the document may have changed since another's.
// The last four are kept, because chat apps make their calls side by side.
const googleDocsAnswers = new Map();

// answerId comes with a chat app's call; Onhand's own answer is named in pageMove.
const googleDocsAnswerId = (args) => String(args.answerId || args.pageMove?.turn || "");

function googleDocsAnswerFor(args = {}) {
	const id = googleDocsAnswerId(args);
	if (googleDocsAnswers.has(id)) return googleDocsAnswers.get(id);
	const answer = { broughtViewerToFront: false, viewers: new Map(), markTabs: new Map() };
	if (id) googleDocsAnswers.set(id, answer);
	if (googleDocsAnswers.size > 4) googleDocsAnswers.delete(googleDocsAnswers.keys().next().value);
	return answer;
}

async function openGoogleDocsViewer(sourceTab, pdfUrl, answer, args) {
	const textDigest = googleDocsTextDigests.get(sourceTab.id);
	const opening = openPdfInOnhandViewer({
		...args,
		tabId: sourceTab.id,
		pdfUrl,
		newTab: true,
		waitForLoad: true,
		// An answer brings one viewer to the front. Another one (for a second
		// document, or because the reader closed the first or is writing in the
		// document) opens behind the tab they are on.
		active: answer.broughtViewerToFront ? false : args.active,
	}).then((handoff) => {
		if (typeof handoff?.tab?.id !== "number") throw new Error("Could not open the Google Doc in Onhand's PDF viewer.");
		return {
			tabId: handoff.tab.id,
			ready: handoff.viewerReady?.ok === true,
			arriving: /has not finished downloading/.test(String(handoff.viewerReady?.error || "")),
			textDigest,
		};
	});
	answer.broughtViewerToFront = true;
	// Kept while it opens, so that a mark that stopped waiting for a slow export
	// leaves it to the next one.
	answer.viewers.set(pdfUrl, opening);
	const viewer = await opening.catch(() => null);
	if (!viewer?.ready) {
		answer.viewers.delete(pdfUrl);
		// One that only shows an error does not count, unless the reader closed it.
		if (viewer && (await chrome.tabs.get(viewer.tabId).catch(() => null))) answer.broughtViewerToFront = false;
	}
	return await opening;
}

// The viewer this answer opened for the document, or null if it is gone.
async function openedGoogleDocsViewer(pdfUrl, answer) {
	const viewer = await answer.viewers.get(pdfUrl)?.catch(() => null);
	if (!viewer) return null;
	const tab = await chrome.tabs.get(viewer.tabId).then(wakeTabForPageCommand).catch(() => null);
	if (!pdfTabMatchesSource(tab, pdfUrl)) return null;
	return (await safeWaitForOnhandPdfViewerReady(viewer.tabId, 15000, pdfUrl)).ok ? viewer : null;
}

// browser-runtime.ts knows it by its first words (GOOGLE_DOC_EXPORT_PATTERN).
const GOOGLE_DOC_EXPORT_NOT_READY_MESSAGE =
	"Timed out waiting for Google to export this document as a PDF, which is what Onhand marks for a Google Doc. It has not failed: it is still loading in Onhand's viewer. Do not highlight in this document again this turn. Answer from its text, and tell the user that the document was still loading when you tried to mark it and that they can ask again once the viewer shows it.";

async function highlightGoogleDocsViaPdfViewer(sourceTab, args = {}) {
	const pdfUrl = buildGoogleDocsPdfExportUrl(sourceTab?.url);
	if (!pdfUrl) throw new Error("Could not build a Google Docs PDF export URL for this document.");
	const answer = googleDocsAnswerFor(args);
	// Google takes seconds to export a large document. An answer gives a mark
	// about as long, for the sake of pages that stall, so it does not count these.
	const forGoogle = (work) => args.pdfWait?.leaveOut?.(work) ?? work;
	const openViewer = async () => {
		const viewer = await forGoogle(openGoogleDocsViewer(sourceTab, pdfUrl, answer, args));
		if (viewer.arriving) throw new Error(GOOGLE_DOC_EXPORT_NOT_READY_MESSAGE);
		return viewer;
	};
	const opened = answer.viewers.has(pdfUrl) && (await forGoogle(openedGoogleDocsViewer(pdfUrl, answer)));
	let viewer = opened || (await openViewer());
	const place = (options = {}) =>
		runPageToolkitMethod(viewer.tabId, "highlightText", args.text, {
			occurrence: args.occurrence,
			// The viewer holds this answer's marks only: asked to clear, it would lose them.
			clearExisting: false,
			scrollIntoView: args.scrollIntoView,
			exactOnly: args.exactOnly,
			allowApproximate: args.allowApproximate,
			reuseExisting: args.reuseExisting,
			pdfAnchor: args.pdfAnchor,
			...pageMoveForTab(args.pageMove, { id: viewer.tabId }),
			...options,
		});
	let annotation;
	if (opened) {
		// The passage may have been written since this viewer's export. That is
		// looked up before a near match is taken or a miss is reported.
		annotation = await place({ exactOnly: true }).catch(async (error) => {
			if (!/No (?:visible|readable) text matched/i.test(String(error?.message || error))) throw error;
			const changed = withOperationTimeout(googleDocsTextChangedSince(sourceTab, opened), TAB_COMMAND_TIMEOUT_MS, "Timed out reading the document again.");
			if (await forGoogle(changed.catch(() => false))) viewer = await openViewer();
			return await place();
		});
	} else {
		annotation = await place();
	}
	if (annotation?.annotationId) answer.markTabs.set(annotation.annotationId, viewer.tabId);
	const viewerTab = await chrome.tabs.get(viewer.tabId);
	return {
		tab: simplifyTab(viewerTab),
		annotation,
	};
}

// Nothing about a document is kept longer than its tab.
function forgetGoogleDocsTab(tabId) {
	googleDocsTextDigests.delete(tabId);
	for (const { viewers } of googleDocsAnswers.values()) {
		for (const [pdfUrl, opening] of viewers) {
			opening.then((viewer) => viewer.tabId === tabId && viewers.get(pdfUrl) === opening && viewers.delete(pdfUrl), () => {});
		}
	}
}

// A note for a mark in a Google Doc goes where the mark is: to the viewer. Its
// own answer is asked first: two viewers can give marks of one moment one id.
async function googleDocsMarkTab(tab, args) {
	const id = args.annotationId.trim();
	const answers = [googleDocsAnswers.get(googleDocsAnswerId(args)), ...googleDocsAnswers.values()];
	const viewerTabId = isGoogleDocsDocumentUrl(tab?.url) && answers.find((answer) => answer?.markTabs.has(id))?.markTabs.get(id);
	return (viewerTabId && (await chrome.tabs.get(viewerTabId).catch(() => null))) || tab;
}

async function getCookiesForTab(tabId) {
	const tab = await chrome.tabs.get(tabId);
	return await withDebugger(tabId, async ({ send }) => {
		const params = tab.url ? { urls: [tab.url] } : {};
		const response = await send("Network.getCookies", params);
		return (response.cookies || []).map((cookie) => ({
			name: cookie.name,
			value: cookie.value,
			domain: cookie.domain,
			path: cookie.path,
			httpOnly: Boolean(cookie.httpOnly),
			secure: Boolean(cookie.secure),
			session: Boolean(cookie.session),
			sameSite: cookie.sameSite,
			expires: cookie.expires,
			priority: cookie.priority,
			size: cookie.size,
			sourcePort: cookie.sourcePort,
			sourceScheme: cookie.sourceScheme,
		}));
	});
}

async function getDomOuterHtml(tabId) {
	try {
		return await executeScriptInTab(tabId, () => document.documentElement?.outerHTML || "");
	} catch (scriptError) {
		if (isRestrictedScriptingError(scriptError)) {
			throw scriptError;
		}
		return await withDebugger(tabId, async ({ send }) => {
			await send("DOM.enable");
			const { root } = await send("DOM.getDocument", { depth: -1, pierce: true });
			const { outerHTML } = await send("DOM.getOuterHTML", { nodeId: root.nodeId });
			return outerHTML;
		});
	}
}

async function requireTabInFront(tabId) {
	const tab = await chrome.tabs.get(tabId);
	if (!tab.active) throw new Error("The reader is on another tab.");
	return tab;
}

// bringToFront: false is for a picture that nobody asked for. The tab and the window stay as the reader
// left them, so only a tab that is in front in its window has one.
async function captureTabScreenshot(tabId, options = {}) {
	const focusedTab = options.bringToFront === false ? await requireTabInFront(tabId) : await focusTab(tabId);
	await delay(typeof options.delayMs === "number" ? options.delayMs : SCREENSHOT_DELAY_MS);
	const format = options.format === "jpeg" ? "jpeg" : "png";
	const quality =
		format === "jpeg" && typeof options.quality === "number"
			? clampNumber(options.quality, 80, { min: 0, max: 100 })
			: undefined;
	const clip =
		options.clip && typeof options.clip === "object" && Number(options.clip.width) > 0 && Number(options.clip.height) > 0
			? {
					x: Number(options.clip.x) || 0,
					y: Number(options.clip.y) || 0,
					width: Number(options.clip.width),
					height: Number(options.clip.height),
					scale: Number(options.clip.scale) > 0 ? Number(options.clip.scale) : 1,
				}
			: undefined;

		try {
			const base64 = await withDebugger(focusedTab.id, async ({ send }) => {
				await send("Page.enable");
				const response = await send("Page.captureScreenshot", {
					format,
					quality,
					fromSurface: true,
					...(clip ? { clip } : {}),
				});
				if (!response?.data) {
					throw new Error("Page.captureScreenshot returned no image data");
				}
				return response.data;
			});
			return {
				tab: focusedTab,
				dataUrl: `data:image/${format};base64,${base64}`,
				method: "debugger",
			};
		} catch (debuggerError) {
			try {
				const dataUrl = await chrome.tabs.captureVisibleTab(focusedTab.windowId, {
					format,
					quality,
				});
				return {
					tab: focusedTab,
					dataUrl,
					method: "tabs.captureVisibleTab",
				};
			} catch (tabsError) {
				if (isChromeWebStoreUrl(focusedTab?.url)) throw createUnreadableTabError(focusedTab);
				const debuggerMessage = debuggerError?.message || String(debuggerError);
				const tabsMessage = tabsError?.message || String(tabsError);
				throw new Error(`Could not capture screenshot via debugger (${debuggerMessage}) or tabs.captureVisibleTab (${tabsMessage})`);
			}
		}
}

async function getVisibleRegionViewportFallback(focusedTab, scriptError = null) {
	try {
		const viewport = await withDebugger(focusedTab.id, async ({ send }) => {
			await send("Page.enable");
			const metrics = await send("Page.getLayoutMetrics");
			const visualViewport = metrics?.cssVisualViewport || metrics?.visualViewport || {};
			const layoutViewport = metrics?.cssLayoutViewport || metrics?.layoutViewport || {};
			const width = Number(visualViewport.clientWidth ?? layoutViewport.clientWidth ?? 0);
			const height = Number(visualViewport.clientHeight ?? layoutViewport.clientHeight ?? 0);
			if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
				throw new Error("Debugger layout metrics did not include a viewport size.");
			}
			return {
				width: Math.max(1, Math.round(width)),
				height: Math.max(1, Math.round(height)),
				devicePixelRatio: Number(visualViewport.scale || 1) || 1,
				scrollX: Math.round(Number(visualViewport.pageX ?? layoutViewport.pageX ?? 0) || 0),
				scrollY: Math.round(Number(visualViewport.pageY ?? layoutViewport.pageY ?? 0) || 0),
			};
		});
		return {
			viewport,
			selectorRegion: null,
			source: "debugger-layout",
			...(scriptError ? { scriptError: scriptError?.message || String(scriptError) } : {}),
		};
	} catch (debuggerError) {
		const windowInfo =
			typeof focusedTab.windowId === "number"
				? await chrome.windows.get(focusedTab.windowId).catch(() => null)
				: null;
		return {
			viewport: {
				width: Math.max(1, Math.round(Number(windowInfo?.width || 1280))),
				height: Math.max(1, Math.round(Number(windowInfo?.height || 720))),
				devicePixelRatio: 1,
				scrollX: 0,
				scrollY: 0,
			},
			selectorRegion: null,
			source: "window-approximation",
			...(scriptError || debuggerError
				? {
					scriptError: scriptError?.message || String(scriptError || ""),
					debuggerError: debuggerError?.message || String(debuggerError || ""),
				}
				: {}),
		};
	}
}

// Runs in the page via chrome.scripting, so it must stay self-contained.
// Resolves what a visible-region capture should frame: a CSS selector, or
// `match` — words from a figure's caption, alt text, title, or file name — so a
// named figure that is offscreen or is not the page's first <figure> can be
// captured. Problems come back as targetError instead of throwing, so the
// caller never mistakes a failed lookup for a viewport capture.
async function resolveVisibleRegionTargetInPage(selector, match, shouldScrollIntoView) {
	const rawSelector = String(selector || "").trim();
	const rawMatch = String(match || "").trim();
	const readViewport = () => ({
		width: Math.max(1, Math.round(window.innerWidth || document.documentElement?.clientWidth || 1)),
		height: Math.max(1, Math.round(window.innerHeight || document.documentElement?.clientHeight || 1)),
		devicePixelRatio: Number(window.devicePixelRatio || 1),
		scrollX: Math.round(window.scrollX || 0),
		scrollY: Math.round(window.scrollY || 0),
	});
	const compact = (value, max = 80) => {
		const text = String(value || "").replace(/\s+/g, " ").trim();
		return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
	};
	const normalize = (value) =>
		String(value || "")
			.toLowerCase()
			.normalize("NFKD")
			.replace(/[\u0300-\u036f]/g, "")
			.replace(/[^a-z0-9]+/g, " ")
			.trim();
	// Words that describe any figure rather than this one.
	const GENERIC_WORDS = new Set([
		"a", "an", "the", "of", "in", "on", "at", "to", "for", "and", "this", "that", "these", "those", "its", "it", "with",
		"diagram", "diagrams", "figure", "figures", "fig", "image", "images", "picture", "pictures", "photo", "photograph",
		"chart", "graph", "plot", "illustration", "drawing", "schematic", "map", "screenshot", "infographic", "visual",
		"top", "bottom", "above", "below", "first", "page", "article", "shown", "show", "shows",
	]);
	const tokensOf = (value) => normalize(value).split(" ").filter(Boolean);
	const fileNameText = (src) => {
		try {
			const url = new URL(String(src || ""), location.href);
			if (!/^https?:$/.test(url.protocol)) return "";
			const path = url.pathname;
			const name = decodeURIComponent(path.split("/").filter(Boolean).pop() || "");
			return name.replace(/^\d+px-/i, "").replace(/\.(png|jpe?g|gif|svg|webp|avif)(\.png)?$/i, "").replace(/[_-]+/g, " ");
		} catch {
			return "";
		}
	};

	let element = null;
	let selectorMatchCount = 0;
	let matchedLabel = "";
	if (rawMatch) {
		const scope = rawSelector ? Array.from(document.querySelectorAll(rawSelector)) : [document.body || document.documentElement];
		if (rawSelector && !scope.length) return { viewport: readViewport(), selectorRegion: null, targetError: `No element matched selector: ${rawSelector}` };
		const media = new Set();
		for (const root of scope) {
			if (root.matches?.("img, svg, canvas, video, picture, [role='img']")) media.add(root);
			for (const node of root.querySelectorAll?.("img, svg, canvas, video, picture, [role='img']") || []) media.add(node);
		}
		// The figure a media element belongs to: an explicit figure wrapper, or
		// the nearest ancestor that holds a caption and no other media.
		const frameFor = (node) => {
			const explicit = node.closest("figure, [role='figure'], .thumb, .thumbinner, .gallerybox");
			if (explicit) return explicit;
			let current = node.parentElement;
			for (let depth = 0; current && current !== document.body && depth < 4; depth += 1, current = current.parentElement) {
				if (current.querySelectorAll("img, canvas, video").length > 1) break;
				if (current.querySelector("figcaption, [class*='caption']")) return current;
			}
			return node;
		};
		const frames = new Map();
		for (const node of media) {
			if (node.parentElement?.closest?.("svg")) continue;
			const rect = node.getBoundingClientRect();
			if (rect.width < 48 || rect.height < 48) continue;
			const frame = frameFor(node);
			const caption = frame.querySelector?.("figcaption, .thumbcaption, .gallerytext, [class*='caption']")?.textContent || "";
			const parts = [
				caption,
				node.getAttribute("alt"),
				node.getAttribute("title"),
				node.getAttribute("aria-label"),
				frame.getAttribute?.("aria-label"),
				node.querySelector?.("title")?.textContent,
				fileNameText(node.currentSrc || node.getAttribute("src") || node.querySelector?.("img")?.getAttribute("src")),
			];
			const entry = frames.get(frame) || { frame, media: node, area: 0, parts: [], label: "" };
			if (rect.width * rect.height > entry.area) {
				entry.area = rect.width * rect.height;
				entry.media = node;
			}
			entry.parts.push(...parts.filter(Boolean));
			entry.label ||= compact(caption || node.getAttribute("alt") || node.getAttribute("title") || node.getAttribute("aria-label") || fileNameText(node.getAttribute("src")));
			frames.set(frame, entry);
		}
		const allTokens = tokensOf(rawMatch);
		const wanted = allTokens.filter((token) => !GENERIC_WORDS.has(token));
		const queryTokens = wanted.length ? wanted : allTokens;
		// Single letters ("Z" in "Z-scheme") and other short fragments help a
		// phrase match but cannot carry a match on their own.
		const significant = queryTokens.filter((token) => token.length >= 3 || /\d/.test(token));
		const scoringTokens = significant.length ? significant : queryTokens;
		const phrase = queryTokens.join(" ");
		let best = null;
		for (const entry of frames.values()) {
			const text = normalize(entry.parts.join(" "));
			const words = new Set(text.split(" "));
			const hits = scoringTokens.filter((token) => words.has(token)).length;
			if (!hits) continue;
			const score = hits / scoringTokens.length + (phrase && ` ${text} `.includes(` ${phrase} `) ? 0.5 : 0);
			// Most of the distinctive words must match: "Krebs cycle" sharing only
			// "cycle" with a Calvin-cycle caption is a different figure.
			if (score >= 0.6 && (!best || score > best.score)) best = { ...entry, score };
		}
		if (!best) {
			const known = Array.from(frames.values()).map((entry) => entry.label).filter(Boolean).slice(0, 8);
			return {
				viewport: readViewport(),
				selectorRegion: null,
				targetError: `No image or figure matched "${compact(rawMatch, 60)}".${known.length ? ` Figures on this page include: ${known.map((label) => `"${label}"`).join("; ")}.` : " No captionable images were found on this page."}`,
			};
		}
		element = best.frame;
		matchedLabel = best.label;
	} else if (rawSelector) {
		const matches = document.querySelectorAll(rawSelector);
		selectorMatchCount = matches.length;
		element = matches[0] || null;
		if (!element) return { viewport: readViewport(), selectorRegion: null, targetError: `No element matched selector: ${rawSelector}` };
	}

	let selectorRegion = null;
	if (element) {
		if (shouldScrollIntoView !== false) {
			// "instant", not "auto": auto follows CSS scroll-behavior, and on a
			// smooth-scrolling site the rect would be measured mid-animation.
			element.scrollIntoView?.({ behavior: "instant", block: "center", inline: "center" });
			// Lazy images only start loading once scrolled near the viewport;
			// capturing straight away would photograph a blank placeholder.
			const pending = Array.from(element.matches?.("img") ? [element] : element.querySelectorAll?.("img") || []).filter((img) => !img.complete);
			if (pending.length) {
				await Promise.race([
					Promise.all(pending.map((img) => new Promise((resolve) => {
						img.addEventListener("load", resolve, { once: true });
						img.addEventListener("error", resolve, { once: true });
					}))),
					new Promise((resolve) => setTimeout(resolve, 2000)),
				]);
			}
			await Promise.race([
				new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
				new Promise((resolve) => setTimeout(resolve, 300)),
			]);
		}
		const rect = element.getBoundingClientRect();
		const { width: viewportWidth, height: viewportHeight } = readViewport();
		const visibleLeft = Math.max(0, rect.left);
		const visibleTop = Math.max(0, rect.top);
		const visibleRight = Math.min(viewportWidth, rect.right);
		const visibleBottom = Math.min(viewportHeight, rect.bottom);
		const visibleWidth = Math.max(0, visibleRight - visibleLeft);
		const visibleHeight = Math.max(0, visibleBottom - visibleTop);
		const elementArea = Math.max(1, rect.width * rect.height);
		const visibleRatio = Math.max(0, Math.min(1, (visibleWidth * visibleHeight) / elementArea));
		selectorRegion = {
			x: Math.round(rect.left),
			y: Math.round(rect.top),
			width: Math.round(rect.width),
			height: Math.round(rect.height),
			selector: rawSelector || (rawMatch ? `match: ${compact(rawMatch, 60)}` : ""),
			visibleRatio,
			clipped: visibleRatio < 0.98 || rect.left < 0 || rect.top < 0 || rect.right > viewportWidth || rect.bottom > viewportHeight,
			smallRegion: rect.width < 120 || rect.height < 120,
			...(selectorMatchCount > 1 ? { selectorMatchCount } : {}),
			...(matchedLabel ? { matchedLabel } : {}),
		};
	}
	return { viewport: readViewport(), selectorRegion };
}

async function getVisibleRegionSnapshot(tabId, options = {}) {
	const focusedTab = await focusTab(tabId);
	let viewport;
	try {
		viewport = await executeScriptInTab(focusedTab.id, resolveVisibleRegionTargetInPage, [
			String(options.selector || ""),
			String(options.match || ""),
			options.scrollIntoView !== false,
		]);
	} catch (error) {
		viewport = await getVisibleRegionViewportFallback(focusedTab, error);
		if (viewport && (options.selector || options.match)) viewport.targetUnresolved = true;
	}
	// A selector or figure match that found nothing must not silently fall
	// back to the whole viewport: the caller asked for a specific region.
	if (viewport?.targetError) throw new Error(viewport.targetError);
	const viewportInfo = viewport?.viewport || { width: 1, height: 1, devicePixelRatio: 1, scrollX: 0, scrollY: 0 };
	const selectorRegion = viewport?.selectorRegion || null;
	const rawRegion = selectorRegion || {
		x: typeof options.x === "number" ? options.x : 0,
		y: typeof options.y === "number" ? options.y : 0,
		width: typeof options.width === "number" ? options.width : viewportInfo.width,
		height: typeof options.height === "number" ? options.height : viewportInfo.height,
	};
	const x = clampNumber(rawRegion.x, 0, { min: 0, max: Math.max(0, viewportInfo.width - 1) });
	const y = clampNumber(rawRegion.y, 0, { min: 0, max: Math.max(0, viewportInfo.height - 1) });
	const width = clampNumber(rawRegion.width, viewportInfo.width - x, { min: 1, max: Math.max(1, viewportInfo.width - x) });
	const height = clampNumber(rawRegion.height, viewportInfo.height - y, { min: 1, max: Math.max(1, viewportInfo.height - y) });
	const region = {
		x,
		y,
		width,
		height,
		...(selectorRegion?.selector ? { selector: selectorRegion.selector } : {}),
		...(selectorRegion ? { visibleRatio: selectorRegion.visibleRatio, clipped: Boolean(selectorRegion.clipped), smallRegion: Boolean(selectorRegion.smallRegion) } : {}),
		...(selectorRegion?.selectorMatchCount > 1 ? { selectorMatchCount: selectorRegion.selectorMatchCount } : {}),
		...(selectorRegion?.matchedLabel ? { matchedLabel: selectorRegion.matchedLabel } : {}),
		...(viewport?.targetUnresolved ? { targetUnresolved: true } : {}),
	};
	// Page.captureScreenshot reads clip in document coordinates and in
	// device-independent pixels (CSS pixels times the tab's zoom), while the
	// region above is viewport-relative CSS pixels. Without the scroll offset a
	// capture on a scrolled page photographs an offscreen strip (blank); without
	// the zoom factor it drifts off the target on any zoomed site.
	const zoomFactor = await chrome.tabs
		.getZoom(focusedTab.id)
		.then((value) => (Number(value) > 0 ? Number(value) : 1))
		.catch(() => 1);
	const screenshot = await captureTabScreenshot(focusedTab.id, {
		...options,
		clip: {
			x: (x + (Number(viewportInfo.scrollX) || 0)) * zoomFactor,
			y: (y + (Number(viewportInfo.scrollY) || 0)) * zoomFactor,
			width: width * zoomFactor,
			height: height * zoomFactor,
			scale: 1,
		},
	});
	return {
		tab: focusedTab,
		dataUrl: screenshot.dataUrl,
		method: screenshot.method,
		mimeType: options.format === "jpeg" ? "image/jpeg" : "image/png",
		label: String(options.label || selectorRegion?.matchedLabel || selectorRegion?.selector || "visible region").trim().slice(0, 80) || "visible region",
		region,
		viewport: viewportInfo,
		capturedAt: new Date().toISOString(),
	};
}

function normalizeGoogleDocsExportText(value) {
	return String(value || "")
		.replace(/\r\n?/g, "\n")
		.replace(/\u0000/g, "")
		.replace(/\uFEFF/g, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function isSearchResultsPageUrl(value) {
	try {
		const url = new URL(String(value || ""));
		if (/(^|\.)google\.[a-z.]+$/i.test(url.hostname)) return url.pathname === "/search" && url.searchParams.has("q");
		if (/(^|\.)bing\.com$/i.test(url.hostname)) return url.pathname === "/search" && url.searchParams.has("q");
		if (/(^|\.)duckduckgo\.com$/i.test(url.hostname)) return url.searchParams.has("q") || url.pathname.startsWith("/html");
		return false;
	} catch {
		return false;
	}
}

// Result links ride along with a search page's text: without them a research
// turn could only guess article URLs.
async function searchResultLinksForTab(tab) {
	if (!isSearchResultsPageUrl(tab?.url)) return null;
	try {
		const links = await runPageToolkitMethod(tab.id, "getSearchResultLinks", { limit: 10 });
		return Array.isArray(links?.results) && links.results.length ? links.results : null;
	} catch {
		return null;
	}
}

// A course page with its modules collapsed holds every file link, hidden, and
// the page reads return only what the reader can see. A model sent there for
// the lecture notes saw the module names, found no notes and answered from
// the homework. Links inside the closed parts of a page are reported beside
// its text (never as text: they cannot be marked), under the name of the part
// they sit in.
function collectCollapsedSectionLinksInPage(options = {}) {
	const limit = Math.max(1, Math.min(200, Number(options.limit) || 120));
	const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
	const shown = (element) => {
		const rect = element.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	};
	const chrome = 'nav, header, footer, aside, template, dialog, [role="navigation"], [role="menu"], [role="menubar"], [role="dialog"], [role="tooltip"], [role="banner"]';
	// The closed part an element sits in: a <details> that is not open, or the
	// nearest ancestor the page does not display.
	const closedPart = (element) => {
		const details = element.closest("details:not([open])");
		if (details && !element.closest("summary")) return details;
		for (let node = element; node && node !== document.body; node = node.parentElement) {
			if (node.hasAttribute("hidden") || window.getComputedStyle(node).display === "none") return node;
		}
		return null;
	};
	const labelText = (element) => normalize(element?.textContent || element?.getAttribute?.("aria-label") || "").slice(0, 80);
	// A long thread hides hundreds of comments inside the same few blocks, and a
	// filtered list thousands of rows side by side. What is found around one part
	// is kept for the next: the page cannot change while this runs.
	const searched = new Map();
	const once = (key, search) => {
		if (!searched.has(key)) searched.set(key, search());
		return searched.get(key);
	};
	const shownBefore = new Map();
	const partName = (part) => {
		if (part instanceof HTMLDetailsElement) return labelText(part.querySelector("summary"));
		const labelledBy = part.getAttribute("aria-labelledby");
		const labelled = labelledBy ? labelText(document.getElementById(labelledBy.split(/\s+/)[0])) : "";
		if (labelled) return labelled;
		if (part.id) {
			const control = once("controls", () => new Map(Array.from(document.querySelectorAll("[aria-controls]"), (element) => [element.getAttribute("aria-controls"), element]).reverse())).get(part.id);
			if (control && labelText(control)) return labelText(control);
		}
		// A heading of its own: the shown element just before it, or the one
		// heading of the block that wraps it. The page's title and the page's
		// own block do not count: a hidden menu under the title is not a section.
		const headings = 'h1, h2, h3, h4, h5, h6, [role="heading"], legend';
		let previous = part.previousElementSibling;
		while (previous && !shown(previous)) previous = shownBefore.has(previous) ? shownBefore.get(previous) : previous.previousElementSibling;
		shownBefore.set(part, previous);
		if (previous?.matches(headings) && previous.tagName !== "H1") return labelText(previous);
		let scope = part.parentElement;
		for (let depth = 0; scope && depth < 4 && !scope.matches('body, main, article, [role="main"]'); depth += 1, scope = scope.parentElement) {
			const found = once(scope, () => Array.from(scope.querySelectorAll(headings)).filter(shown));
			if (!found.length) continue;
			const only = found.length === 1 ? found[0] : null;
			return only && !only.contains(part) && Boolean(only.compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING) ? labelText(only) : "";
		}
		return "";
	};
	const here = location.href.split("#")[0];
	const parts = new Map();
	const seen = new Set();
	let total = 0;
	for (const link of document.querySelectorAll("a[href]")) {
		if (shown(link) || link.closest(chrome)) continue;
		const raw = link.getAttribute("href") || "";
		// "{{ id }}": a row template the page fills in later, not a link.
		if (!raw || raw.startsWith("#") || /^(?:javascript|mailto|tel):/i.test(raw) || /\x7b\x7b|%7B%7B/i.test(raw)) continue;
		let url = "";
		try {
			const parsed = new URL(raw, location.href);
			if (/^https?:$/.test(parsed.protocol)) url = parsed.href;
		} catch {}
		if (!url || url.length > 400 || url.split("#")[0] === here || seen.has(url)) continue;
		const text = normalize(link.textContent || link.getAttribute("title") || link.getAttribute("aria-label") || "").slice(0, 140);
		if (!text) continue;
		const part = closedPart(link);
		if (!part || part.closest(chrome)) continue;
		// A closed part with no name over it is a menu or a template, not a
		// section of the page a reader could open.
		if (!parts.has(part)) parts.set(part, { title: partName(part), links: [] });
		const entry = parts.get(part);
		if (!entry.title) continue;
		seen.add(url);
		total += 1;
		if (total > limit) continue;
		entry.links.push({ text, url });
	}
	return { sections: Array.from(parts.values()).filter((entry) => entry.links.length), total, omitted: Math.max(0, total - limit) };
}

async function collapsedSectionLinksForTab(tab) {
	if (typeof tab?.id !== "number" || !isHttpLikeUrl(tab?.url)) return null;
	try {
		const found = await withOperationTimeout(
			executeScriptInTab(tab.id, collectCollapsedSectionLinksInPage, [{ limit: 120 }]),
			SCRIPT_EXECUTION_TIMEOUT_MS,
			"Collapsed link check timed out.",
		);
		return Array.isArray(found?.sections) && found.sections.length ? found : null;
	} catch {
		return null;
	}
}

function isGoogleDocsDocumentUrl(value) {
	try {
		const url = new URL(String(value || ""));
		return url.hostname === "docs.google.com" && /^\/document\/d\/[^/]+/i.test(url.pathname);
	} catch {
		return false;
	}
}

function googleDocsDocumentIdFromUrl(value) {
	try {
		const url = new URL(String(value || ""));
		return decodeURIComponent(url.pathname.match(/^\/document\/d\/([^/]+)/i)?.[1] || "");
	} catch {
		return "";
	}
}

function buildGoogleDocsTextExportUrl(value) {
	const sourceUrl = new URL(String(value || ""));
	const documentId = googleDocsDocumentIdFromUrl(sourceUrl.href);
	if (!documentId) return "";
	const exportUrl = new URL(`/document/d/${encodeURIComponent(documentId)}/export`, sourceUrl.origin);
	exportUrl.searchParams.set("format", "txt");
	return exportUrl.href;
}

function buildGoogleDocsPdfExportUrl(value) {
	const sourceUrl = new URL(String(value || ""));
	const documentId = googleDocsDocumentIdFromUrl(sourceUrl.href);
	if (!documentId) return "";
	const exportUrl = new URL(`/document/d/${encodeURIComponent(documentId)}/export`, sourceUrl.origin);
	exportUrl.searchParams.set("format", "pdf");
	return exportUrl.href;
}

function googleDocsTextExportUnsupportedPayload(tab, reason, exportUrl = "") {
	return {
		surface: "google-docs",
		source: "google-docs-export",
		unsupported: true,
		reason,
		url: tab?.url || "",
		exportUrl,
		title: tab?.title || "",
		blockCount: 0,
		charCount: 0,
		truncated: false,
		blocks: [],
		markdown: reason,
		text: reason,
	};
}

// A document's paragraphs in order: the blocks that startBlock counts. Text
// pasted without breaks can be one paragraph longer than a read shows, so such
// a paragraph is split: after a space or a Chinese or Japanese sentence mark,
// and between any two characters if it has neither.
function googleDocsExportParagraphs(text) {
	const paragraphs = [];
	for (const line of normalizeGoogleDocsExportText(text).split("\n")) {
		let rest = line.trim();
		while (rest.length > 4000) {
			const head = rest.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, "");
			const end = head.search(/[\s。！？][^\s。！？]*$/) + 1 || head.length;
			paragraphs.push(rest.slice(0, end).trimEnd());
			rest = rest.slice(end).trimStart();
		}
		if (rest) paragraphs.push(rest);
	}
	return paragraphs;
}

function googleDocsTextExportPayloadFromText(tab, text, exportUrl, maxChars = 20000, startBlock = 0) {
	const limit = Math.max(1000, Math.min(50000, Number(maxChars || 20000) || 20000));
	const first = Math.max(0, Math.min(100000, Math.floor(Number(startBlock) || 0)));
	const paragraphs = googleDocsExportParagraphs(text);
	const blocks = [];
	let usedChars = 0;
	let lastWasCut = false;
	for (const paragraph of paragraphs.slice(first)) {
		if (usedChars >= limit || blocks.length >= 120) break;
		// The first one is given whole: reading on would skip the rest of it.
		const remaining = blocks.length ? limit - usedChars : Infinity;
		lastWasCut = paragraph.length > remaining;
		const output = lastWasCut ? `${paragraph.slice(0, Math.max(0, remaining - 1))}…` : paragraph;
		blocks.push({
			tag: "p",
			selector: "google-docs-export",
			text: output,
		});
		usedChars += output.length + 2;
	}
	const markdown = blocks.map((block) => block.text).join("\n\n");
	const emptyText = first > 0 ? "" : "Google Docs export returned no document body text.";
	return {
		surface: "google-docs",
		source: "google-docs-export",
		url: tab?.url || "",
		exportUrl,
		title: tab?.title || "",
		root: "google-docs-export",
		blockCount: blocks.length,
		charCount: markdown.length,
		truncated: lastWasCut || first + blocks.length < paragraphs.length,
		pagingSupported: true,
		startBlock: first,
		totalBlocks: paragraphs.length,
		blocks,
		markdown: markdown || emptyText,
		text: markdown || emptyText,
	};
}

function googleDocsCaptureStatePayload(tab) {
	return {
		surface: "google-docs",
		source: "google-docs-fast-capture",
		url: tab?.url || "",
		title: tab?.title || "",
		scrollX: 0,
		scrollY: 0,
		viewport: {
			width: 0,
			height: 0,
		},
		annotationCount: 0,
		annotations: [],
		blockCount: 0,
		blocks: [],
		text: "",
		capturedAt: new Date().toISOString(),
	};
}

function googleDocsVisibleTextPayloadFromExport(tab, content, options = {}) {
	const maxBlocks = Math.max(1, Math.min(80, Number(options.maxBlocks || 25) || 25));
	const maxChars = Math.max(200, Math.min(20000, Number(options.maxChars || 6000) || 6000));
	const sourceBlocks = Array.isArray(content?.blocks) ? content.blocks : [];
	const blocks = [];
	let usedChars = 0;
	for (const sourceBlock of sourceBlocks) {
		if (blocks.length >= maxBlocks || usedChars >= maxChars) break;
		const rawText = String(sourceBlock?.text || "").replace(/\s+/g, " ").trim();
		if (!rawText) continue;
		const remaining = maxChars - usedChars;
		const text = rawText.length > remaining ? `${rawText.slice(0, Math.max(0, remaining - 1))}…` : rawText;
		blocks.push({
			tag: sourceBlock?.tag || "p",
			selector: `google-docs-export:nth-of-type(${blocks.length + 1})`,
			text,
			top: 0,
			bottom: 0,
			isHeading: false,
			source: "google-docs-export",
		});
		usedChars += text.length + 2;
	}
	const text = blocks.map((block) => block.text).join("\n\n");
	return {
		surface: "google-docs",
		source: "google-docs-export-visible-text",
		unsupported: Boolean(content?.unsupported),
		reason: content?.reason || "",
		url: tab?.url || content?.url || "",
		exportUrl: content?.exportUrl || "",
		title: tab?.title || content?.title || "",
		scrollX: 0,
		scrollY: 0,
		viewport: {
			width: 0,
			height: 0,
		},
		blockCount: blocks.length,
		blocks,
		text: text || content?.text || "",
		truncated: Boolean(content?.truncated),
	};
}

function googleDocsViewportHeadingsPayloadFromExport(tab, content, options = {}) {
	const maxHeadings = Math.max(1, Math.min(20, Number(options.maxHeadings || 8) || 8));
	const titleText = String(tab?.title || content?.title || "")
		.replace(/\s+-\s+Google Docs$/i, "")
		.trim();
	const headings = titleText
		? [
				{
					level: 1,
					tag: "h1",
					selector: "google-docs-export-title",
					text: titleText,
					top: 0,
					bottom: 0,
					isVisible: true,
					inferred: true,
				},
			].slice(0, maxHeadings)
		: [];
	return {
		surface: "google-docs",
		source: "google-docs-export-headings",
		unsupported: Boolean(content?.unsupported),
		reason: content?.reason || "",
		url: tab?.url || content?.url || "",
		exportUrl: content?.exportUrl || "",
		title: tab?.title || content?.title || "",
		scrollX: 0,
		scrollY: 0,
		viewport: {
			width: 0,
			height: 0,
		},
		currentHeading: headings[0] || null,
		visibleHeadings: headings,
		upcomingHeadings: [],
		headings,
		message: content?.unsupported
			? content?.reason || "Google Docs export is unavailable."
			: "Google Docs editor heading positions are not exposed reliably; this heading context is inferred from the document title.",
	};
}

// A digest of the text each document's tab gave when it was last read.
const googleDocsTextDigests = new Map();

async function noteGoogleDocsTextDigest(tabId, text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	googleDocsTextDigests.set(tabId, Array.from(new Uint8Array(digest)).join(","));
}

async function googleDocsTextChangedSince(tab, viewer) {
	// A quote that misses is tried in other wordings right after. One look at
	// the text serves them all, unless the document was read again since.
	if (Date.now() - (viewer.textCheckedAt || 0) < 5000 && googleDocsTextDigests.get(tab.id) === viewer.textDigest) return false;
	const content = await extractGoogleDocsTextExportForTab(tab);
	if (content?.unsupported) return false;
	viewer.textCheckedAt = Date.now();
	return googleDocsTextDigests.get(tab.id) !== viewer.textDigest;
}

async function extractGoogleDocsTextExportForTab(tab, options = {}) {
	if (!isGoogleDocsDocumentUrl(tab?.url)) return null;
	const exportUrl = buildGoogleDocsTextExportUrl(tab.url);
	if (!exportUrl) return googleDocsTextExportUnsupportedPayload(tab, "Could not identify the Google Docs document id from this tab URL.");
	try {
		const response = await fetch(exportUrl, {
			credentials: "include",
			cache: "no-store",
			redirect: "follow",
		});
		if (!response?.ok) {
			return googleDocsTextExportUnsupportedPayload(tab, `Could not export this Google Doc as text (${response?.status || "unknown status"}).`, exportUrl);
		}
		const contentType = String(response.headers?.get?.("content-type") || "");
		const text = await response.text();
		await noteGoogleDocsTextDigest(tab.id, text);
		if (/text\/html/i.test(contentType) || /^\s*<!doctype html/i.test(text) || /^\s*<html[\s>]/i.test(text)) {
			return googleDocsTextExportUnsupportedPayload(tab, "Google Docs returned an HTML page instead of document text.", exportUrl);
		}
		return googleDocsTextExportPayloadFromText(tab, text, exportUrl, options.maxChars, options.startBlock);
	} catch (error) {
		return googleDocsTextExportUnsupportedPayload(tab, `Could not export this Google Doc as text: ${error?.message || String(error)}`, exportUrl);
	}
}

async function extractReadableContentInPage(options = {}) {
	const maxChars = Math.max(1000, Math.min(50000, Number(options.maxChars || 20000) || 20000));
	// Paging for long pages: skip the first startBlock blocks of the
	// document-order stream (the same stream a query-less first call returns),
	// so a reader can continue exactly where the previous excerpt stopped.
	const startBlock = Math.max(0, Math.min(100000, Math.floor(Number(options.startBlock) || 0)));
	const maxHeadingOutline = Math.max(0, Math.min(160, Number(options.maxHeadingOutline || 80) || 80));
	const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
	const queryStopWords = new Set([
		"about",
		"also",
		"and",
		"are",
		"context",
		"does",
		"each",
		"for",
		"from",
		"have",
		"page",
		"same",
		"that",
		"the",
		"this",
		"three",
		"using",
		"what",
		"which",
		"with",
	]);
	const queryTokens = Array.from(
		new Set(
			(String(startBlock > 0 ? "" : options.query || "").toLowerCase().match(/[a-z][a-z0-9._-]{2,}|[0-9]+(?:\.[0-9]+)?%?/g) || []).filter(
				(token) => !queryStopWords.has(token),
			),
		),
	).slice(0, 32);
	const normalizeExportText = (value) =>
		String(value || "")
			.replace(/\r\n?/g, "\n")
			.replace(/\u0000/g, "")
			.replace(/\uFEFF/g, "")
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
	const isGoogleDocsDocumentPage = () => {
		try {
			return location.hostname === "docs.google.com" && /^\/document\/d\/[^/]+/i.test(location.pathname);
		} catch {
			return false;
		}
	};
	const googleDocsDocumentId = () => {
		try {
			return decodeURIComponent(location.pathname.match(/^\/document\/d\/([^/]+)/i)?.[1] || "");
		} catch {
			return "";
		}
	};
	const googleDocsUnsupportedPayload = (reason, exportUrl = "") => ({
		surface: "google-docs",
		source: "google-docs-export",
		unsupported: true,
		reason,
		url: location.href,
		exportUrl,
		title: document.title,
		blockCount: 0,
		charCount: 0,
		truncated: false,
		blocks: [],
		markdown: reason,
		text: reason,
	});
	const googleDocsPayloadFromText = (text, exportUrl) => {
		const normalized = normalizeExportText(text);
		const truncatedText = normalized.length > maxChars ? `${normalized.slice(0, Math.max(0, maxChars - 1))}…` : normalized;
		const blocks = [];
		let usedChars = 0;
		for (const paragraph of truncatedText.split(/\n{2,}|\n/g).map((part) => part.trim()).filter(Boolean)) {
			if (usedChars >= maxChars || blocks.length >= 120) break;
			const remaining = maxChars - usedChars;
			const output = paragraph.length > remaining ? `${paragraph.slice(0, Math.max(0, remaining - 1))}…` : paragraph;
			blocks.push({
				tag: "p",
				selector: "google-docs-export",
				text: output,
			});
			usedChars += output.length + 2;
		}
		const markdown = blocks.map((block) => block.text).join("\n\n");
		return {
			surface: "google-docs",
			source: "google-docs-export",
			url: location.href,
			exportUrl,
			title: document.title,
			root: "google-docs-export",
			blockCount: blocks.length,
			charCount: markdown.length,
			truncated: normalized.length > maxChars,
			blocks,
			markdown: markdown || "Google Docs export returned no document body text.",
			text: markdown || "Google Docs export returned no document body text.",
		};
	};
	const fetchGoogleDocsExportContent = async () => {
		if (!isGoogleDocsDocumentPage()) return null;
		const documentId = googleDocsDocumentId();
		if (!documentId) return googleDocsUnsupportedPayload("Could not identify the Google Docs document id from this tab URL.");
		const exportUrl = new URL(`/document/d/${encodeURIComponent(documentId)}/export`, location.origin);
		exportUrl.searchParams.set("format", "txt");
		try {
			const response = await fetch(exportUrl.href, {
				credentials: "include",
				cache: "no-store",
			});
			if (!response?.ok) {
				return googleDocsUnsupportedPayload(`Could not export this Google Doc as text (${response?.status || "unknown status"}).`, exportUrl.href);
			}
			const contentType = String(response.headers?.get?.("content-type") || "");
			const text = await response.text();
			if (/text\/html/i.test(contentType) || /^\s*<!doctype html/i.test(text) || /^\s*<html[\s>]/i.test(text)) {
				return googleDocsUnsupportedPayload("Google Docs returned an HTML page instead of document text.", exportUrl.href);
			}
			return googleDocsPayloadFromText(text, exportUrl.href);
		} catch (error) {
			return googleDocsUnsupportedPayload(`Could not export this Google Doc as text: ${error?.message || String(error)}`, exportUrl.href);
		}
	};
	// When the environment computes layout, trust it: zero-rect elements are
	// hidden UI (closed dialogs, unselected tab panels) whose text can never be
	// highlighted, so extracting it breaks the copy-then-highlight contract.
	// The text fallback only applies in layout-less environments (tests).
	// A background tab Chrome reloaded after discarding it has no viewport
	// (innerWidth 0) until it is shown: its body is zero wide but tall.
	const pageLayoutAvailable = (() => {
		if (window.innerWidth === 0) return false;
		const rect = (document.body || document.documentElement)?.getBoundingClientRect?.();
		return Boolean(rect && (rect.width > 0 || rect.height > 0));
	})();
	const isVisible = (element) => {
		if (!(element instanceof Element)) return false;
		const style = window.getComputedStyle(element);
		if (style.display === "none" || style.visibility === "hidden" || (style.opacity !== "" && Number(style.opacity) === 0)) return false;
		if (element.hasAttribute("hidden") || String(element.getAttribute("aria-hidden") || "").toLowerCase() === "true") return false;
		const rect = element.getBoundingClientRect();
		if (rect.width > 0 && rect.height > 0) return true;
		return !pageLayoutAvailable && element.checkVisibility?.() !== false && normalize(element.textContent || "").length > 0;
	};
	const selectorFor = (element) => {
		if (!(element instanceof Element)) return "";
		const bits = [element.tagName.toLowerCase()];
		if (element.id) bits.push(`#${element.id}`);
		const className = String(element.className || "").trim().split(/\s+/).filter(Boolean).slice(0, 3).join(".");
		if (className) bits.push(`.${className}`);
		return bits.join("");
	};
	// A multiple-choice exercise is built from radio buttons or checkboxes,
	// very often inside a <form>, and a form is otherwise skipped as page
	// chrome (search, sign-up, comments). A form that asks the reader to choose
	// is content: without it a read of a quiz page held nothing of the question.
	// Where something is typed as well, a choice or two says little (a comment
	// form has its consent boxes and its star rating, a contact form its "by
	// email or by phone"): such a form is content only with several questions
	// to choose in, as a test with some written answers has.
	const CHOICE_RADIO_SELECTOR = 'input[type="radio"], [role="radio"]';
	const CHOICE_CHECKBOX_SELECTOR = 'input[type="checkbox"], [role="checkbox"]';
	const TEXT_ENTRY_SELECTOR =
		'textarea, input:not([type]), input[type="text"], input[type="email"], input[type="url"], input[type="password"], input[type="search"], input[type="tel"], input[type="number"]';
	const choiceForms = new WeakMap();
	const isChoiceForm = (form) => {
		if (!(form instanceof Element) || form.tagName.toLowerCase() !== "form") return false;
		if (!choiceForms.has(form)) {
			const radios = Array.from(form.querySelectorAll(CHOICE_RADIO_SELECTOR));
			let asks = radios.length >= 2 || form.querySelectorAll(CHOICE_CHECKBOX_SELECTOR).length >= 2;
			if (asks && form.querySelector(TEXT_ENTRY_SELECTOR)) {
				const questions = new Set(radios.map((radio) => radio.closest('[role="radiogroup"]') || `name:${radio.getAttribute("name") || ""}`));
				asks = questions.size >= 2;
			}
			choiceForms.set(form, asks);
		}
		return choiceForms.get(form);
	};
	const readableRootScore = (element) => {
		if (!(element instanceof Element)) return 0;
		const clone = element.cloneNode(true);
		if (clone instanceof Element) {
			for (const node of Array.from(clone.querySelectorAll("script, style, noscript, svg, nav, header, footer, aside, form, button, input, select, textarea"))) {
				if (isChoiceForm(node)) continue;
				node.remove();
			}
		}
		return normalize(clone.textContent || "").length;
	};
	const rootCandidates = [
		...Array.from(document.querySelectorAll("article, main, [role='main'], .mw-parser-output")),
		document.body,
		document.documentElement,
	].filter((element, index, list) => element instanceof Element && list.indexOf(element) === index);
	const scoredRoots = rootCandidates.map((element) => ({ element, score: readableRootScore(element) }));
	const bestOverallRoot = scoredRoots.slice().sort((left, right) => right.score - left.score)[0];
	// The body always contains any semantic container, so raw text length alone
	// always prefers the body and lets site chrome (banners, footers, injected
	// sidebars) bleed into readable content. Prefer the fullest semantic
	// container whenever it holds the majority of the readable text.
	const bestSemanticRoot = scoredRoots
		.filter(({ element }) => element !== document.body && element !== document.documentElement)
		.sort((left, right) => right.score - left.score)[0];
	const root =
		(bestSemanticRoot && bestSemanticRoot.score >= 400 && bestSemanticRoot.score >= (bestOverallRoot?.score || 0) * 0.5
			? bestSemanticRoot.element
			: bestOverallRoot?.element) ||
		document.body ||
		document.documentElement;
	const ignoredSelector = "script, style, noscript, svg, nav, header, footer, aside, form, button, input, select, textarea";
	// ASP.NET WebForms sites (e.g. ods.od.nih.gov) wrap the whole page in one
	// <form>. An ignored element that contains the readable root is page
	// scaffolding, not chrome; skipping it dropped every block on such pages.
	const isInsideIgnored = (element) => {
		let ignored = element.closest(ignoredSelector);
		while (ignored && isChoiceForm(ignored)) ignored = ignored.parentElement?.closest(ignoredSelector) || null;
		return Boolean(ignored) && !ignored.contains(root);
	};
	const blocks = [];
	const headingOutline = [];
	const headingOutlineElements = [];
	const seenHeadingOutline = new Set();
	const seen = new Set();
	let usedChars = 0;
	const pushHeadingOutline = (element) => {
		if (headingOutline.length >= maxHeadingOutline) return;
		if (!(element instanceof Element) || !isVisible(element)) return;
		if (isInsideIgnored(element)) return;
		const tag = element.tagName.toLowerCase();
		const level = Number(tag.slice(1)) || 2;
		const clean = normalize(headingOwnText(element));
		if (!clean || clean.length < 2) return;
		const key = `${tag}:${clean.toLowerCase()}`;
		if (seenHeadingOutline.has(key)) return;
		seenHeadingOutline.add(key);
		const entry = {
			tag,
			level,
			selector: selectorFor(element),
			text: `${"#".repeat(level)} ${clean.slice(0, 300)}`,
		};
		headingOutline.push(entry);
		headingOutlineElements.push({ entry, element });
	};
	const isHeadingElement = (element) => element instanceof Element && /^h[1-6]$/i.test(element.tagName);
	// <br> inside a cell separates lines; textContent would glue them.
	const cellTextWithBreaks = (cell) => {
		if (!cell.querySelector("br")) return cell.textContent || "";
		const clone = cell.cloneNode(true);
		for (const br of Array.from(clone.querySelectorAll("br"))) br.replaceWith(" ");
		return clone.textContent || "";
	};
	const TABLE_CELL_CHARS = 220;
	const tableCaption = (table) => {
		const caption = normalize(table.querySelector("caption")?.textContent || "");
		return caption ? `Table: ${caption}` : "";
	};
	// One row at a time: a table can hold thousands, and a read that is full
	// needs no more of them.
	function* tableRows(table) {
		for (const row of table.querySelectorAll("tr")) {
			if (!isVisible(row)) continue;
			const cells = Array.from(row.children).filter((cell) => /^(td|th)$/i.test(cell.tagName) && isVisible(cell));
			const texts = cells
				.map((cell) => normalize(cellTextWithBreaks(cell)))
				.filter(Boolean)
				.map((text) => (text.length > TABLE_CELL_CHARS ? `${text.slice(0, TABLE_CELL_CHARS - 1)}…` : text));
			if (texts.length) yield { text: `| ${texts.join(" | ")} |`, isHeading: cells.every((cell) => /^th$/i.test(cell.tagName)) };
		}
	}
	const tableSnippet = (table, maxRows, maxTableChars) => {
		const lines = [tableCaption(table)].filter(Boolean);
		for (const row of tableRows(table)) {
			lines.push(row.text);
			if (lines.length >= maxRows) break;
		}
		const text = lines.join("\n");
		return text.length > maxTableChars ? `${text.slice(0, Math.max(0, maxTableChars - 1))}…` : text;
	};
	// A data table as the blocks it is read in. It used to end after 18 rows
	// without a word, so a row further down was reported as not in the table.
	// Each block after the first says which rows it holds, under the table's
	// own heading. "own" is what a block adds, for matching a query: the
	// heading above every block would make them all match alike.
	const TABLE_BLOCK_LINES = 18;
	const TABLE_BLOCK_CHARS = 2400;
	const TABLE_HEADING_ROWS = 2;
	function* tableBlocks(table) {
		const heading = [];
		let lines = [tableCaption(table)].filter(Boolean);
		let chars = lines.join("").length;
		let rows = 0;
		let firstRow = 1;
		const block = (goesOn) => {
			const own = lines.join("\n");
			const text = [...(firstRow > 1 ? [`Table, rows ${firstRow}-${rows}:`, ...heading] : []), own, ...(goesOn ? ["(The table goes on.)"] : [])].join("\n");
			return { text, own };
		};
		for (const row of tableRows(table)) {
			const isHeading = row.isHeading && !rows && heading.length < TABLE_HEADING_ROWS;
			const full = lines.length + (firstRow > 1 ? heading.length : 0) >= TABLE_BLOCK_LINES || chars + row.text.length > TABLE_BLOCK_CHARS;
			if (full && rows >= firstRow) {
				yield block(true);
				lines = [];
				chars = heading.join("").length;
				firstRow = rows + 1;
			}
			lines.push(row.text);
			chars += row.text.length + 1;
			if (isHeading) heading.push(row.text);
			else rows += 1;
		}
		if (lines.length) yield block(false);
	}
	const queryScore = (value) => {
		if (!queryTokens.length) return 0;
		const text = normalize(value).toLowerCase();
		if (!text) return 0;
		let score = 0;
		for (const token of queryTokens) {
			if (text.includes(token)) score += /[0-9.%]/.test(token) ? 5 : Math.min(4, Math.max(1, token.length - 2));
			if (token.endsWith("s") && token.length > 4 && text.includes(token.slice(0, -1))) score += 1;
		}
		return score;
	};
	const queryTokenMatches = (value, token) => {
		const text = normalize(value).toLowerCase();
		if (text.includes(token)) return true;
		return token.endsWith("s") && token.length > 4 && text.includes(token.slice(0, -1));
	};
	const querySnippet = (value, maxSnippetChars = 1800) => {
		const clean = normalize(value);
		if (!queryTokens.length || clean.length <= maxSnippetChars) return clean;
		const lower = clean.toLowerCase();
		const hits = [];
		for (const token of queryTokens) {
			const variants = [token];
			if (token.endsWith("s") && token.length > 4) variants.push(token.slice(0, -1));
			for (const variant of variants) {
				let searchFrom = 0;
				let perTokenHits = 0;
				while (perTokenHits < 3) {
					const index = lower.indexOf(variant, searchFrom);
					if (index < 0) break;
					hits.push({ index, length: variant.length });
					searchFrom = index + Math.max(1, variant.length);
					perTokenHits += 1;
				}
			}
		}
		if (!hits.length) return clean.slice(0, Math.max(0, maxSnippetChars - 1)) + "…";
		hits.sort((left, right) => left.index - right.index);
		const windows = [];
		for (const hit of hits) {
			const start = Math.max(0, hit.index - 420);
			const end = Math.min(clean.length, hit.index + hit.length + 520);
			const previous = windows[windows.length - 1];
			if (previous && start <= previous.end + 80) {
				previous.end = Math.max(previous.end, end);
			} else {
				windows.push({ start, end, focus: hit.index });
			}
		}
		const snippets = [];
		let usedSnippetChars = 0;
		for (const windowRange of windows) {
			if (usedSnippetChars >= maxSnippetChars) break;
			const separatorLength = snippets.length ? 3 : 0;
			const remaining = maxSnippetChars - usedSnippetChars - separatorLength;
			if (remaining <= 0) break;
			let sliceStart = windowRange.start;
			let sliceEnd = windowRange.end;
			if (sliceEnd - sliceStart > remaining) {
				const focus = Math.max(windowRange.start, Math.min(windowRange.end, windowRange.focus || windowRange.start));
				sliceStart = Math.max(windowRange.start, focus - Math.floor(remaining / 2));
				sliceEnd = Math.min(windowRange.end, sliceStart + remaining);
				if (sliceEnd - sliceStart < remaining) sliceStart = Math.max(windowRange.start, sliceEnd - remaining);
			}
			let snippet = clean.slice(sliceStart, sliceEnd);
			if (sliceStart > 0) snippet = `… ${snippet}`;
			if (sliceEnd < clean.length) snippet = `${snippet} …`;
			if (snippet.length > remaining) snippet = `${snippet.slice(0, Math.max(0, remaining - 1))}…`;
			snippets.push(snippet);
			usedSnippetChars += snippet.length + separatorLength;
		}
		return snippets.join(" … ");
	};
	const collectHeadingSnippet = (heading, maxSnippetChars = 280) => {
		if (!(heading instanceof Element)) return "";
		const chunks = [];
		let usedSnippetChars = 0;
		const append = (value) => {
			const clean = normalize(value);
			if (!clean || clean.length < 2) return;
			if (chunks.some((existing) => existing.toLowerCase() === clean.toLowerCase())) return;
			const remaining = maxSnippetChars - usedSnippetChars;
			if (remaining <= 0) return;
			const output = clean.length > remaining ? `${clean.slice(0, Math.max(0, remaining - 1))}…` : clean;
			chunks.push(output);
			usedSnippetChars += output.length + 1;
		};
		const collectFrom = (element) => {
			if (!(element instanceof Element) || !isVisible(element)) return false;
			if (isInsideIgnored(element)) return false;
			if (isHeadingElement(element)) return true;
			const tag = element.tagName.toLowerCase();
			if (tag === "table") {
				append(tableSnippet(element, 8, maxSnippetChars));
				return false;
			}
			if (["p", "li", "blockquote", "pre", "figcaption", "caption"].includes(tag)) {
				append(element.textContent || "");
				return false;
			}
			for (const child of Array.from(element.children || [])) {
				if (collectFrom(child)) return true;
				if (usedSnippetChars >= maxSnippetChars) return false;
			}
			if (!element.children?.length) append(element.textContent || "");
			return false;
		};
		let sibling = heading.nextElementSibling;
		while (sibling && usedSnippetChars < maxSnippetChars) {
			if (collectFrom(sibling)) break;
			sibling = sibling.nextElementSibling;
		}
		if (!chunks.length && heading.parentElement) {
			sibling = heading.parentElement.nextElementSibling;
			while (sibling && usedSnippetChars < maxSnippetChars) {
				if (collectFrom(sibling)) break;
				sibling = sibling.nextElementSibling;
			}
		}
		return chunks.join(" ");
	};
	const sectionLooksFormulaHeavy = (heading) => {
		if (!(heading instanceof Element)) return false;
		let sibling = heading.nextElementSibling;
		let scanned = 0;
		let mathHits = 0;
		while (sibling && scanned < 10) {
			if (isHeadingElement(sibling)) break;
			if (sibling instanceof Element && isVisible(sibling) && !isInsideIgnored(sibling)) {
				const text = normalize(sibling.textContent || "");
				if (
					sibling.querySelector?.("mjx-container, math, .MathJax, [data-mathml]") ||
					/[∑∏√∞≈≤≥∈⊙]|\\(?:sin|cos|softmax|frac|mathbf|mathbb)\b|\b(?:sin|cos|softmax|layernorm)\s*\(/i.test(text)
				) {
					mathHits += 1;
					if (mathHits >= 2) return true;
				}
				scanned += 1;
			}
			sibling = sibling.nextElementSibling;
		}
		return false;
	};
	// textContent includes structurally hidden descendants (tooltips, templates,
	// closed dialogs) that the page never renders inside the block, so copied
	// text containing them could never be highlighted. The same goes for the
	// words of a note Onhand put inside the block.
	const hiddenBlockDescendantSelector = '[hidden], [aria-hidden="true"], [role="tooltip"], tool-tip, template, dialog, [data-onhand-note-kind]';
	// A drop-down list holds every choice as text, so a sentence with one in it
	// (a gap to fill in) read "We sometimes readreads books." A list of a few
	// choices reads as those choices, "(read / reads)"; a longer one reads as
	// the choice it shows.
	const SELECT_CHOICES_MAX = 6;
	const SELECT_CHOICES_MAX_CHARS = 120;
	const selectText = (select) => {
		const choices = [...new Set(Array.from(select.options || []).map((option) => normalize(option.textContent || "")).filter(Boolean))];
		const listed = choices.join(" / ");
		if (choices.length >= 2 && choices.length <= SELECT_CHOICES_MAX && listed.length <= SELECT_CHOICES_MAX_CHARS) return ` (${listed}) `;
		const shown = normalize(select.selectedOptions?.[0]?.textContent || "");
		return shown ? ` ${shown} ` : " ";
	};
	// A copy of an element for reading its text: without what the selector
	// names, and with each drop-down list left in it as text. Null when the
	// element's own text is right as it stands.
	const cloneForText = (element, selector) => {
		const selects = Array.from(element.querySelectorAll("select"));
		if (!selects.length && !(selector && element.querySelector(selector))) return null;
		const clone = element.cloneNode(true);
		const copies = Array.from(clone.querySelectorAll("select"));
		if (selector) for (const node of Array.from(clone.querySelectorAll(selector))) node.remove();
		copies.forEach((copy, index) => {
			if (clone.contains(copy) && selects[index]) copy.replaceWith(selectText(selects[index]));
		});
		return clone;
	};
	const withoutRemoved = (element, selector) => {
		if (!(element instanceof Element)) return "";
		const clone = cloneForText(element, selector);
		return (clone || element).textContent || "";
	};
	// Old-school pages (paulgraham.com) hold a whole essay in one <p> and
	// separate paragraphs with <br><br>. textContent drops the breaks, gluing
	// words ("July 2013One") into one unpageable block. Split such blocks at
	// double breaks; a single break reads as a space. Null when no <br>.
	const lineBreakParagraphs = (element) => {
		if (!(element instanceof Element) || !element.querySelector("br")) return null;
		const clone = cloneForText(element, hiddenBlockDescendantSelector) || element.cloneNode(true);
		for (const br of Array.from(clone.querySelectorAll("br"))) br.replaceWith("\u2029");
		return String(clone.textContent || "")
			.split(/\u2029\s*\u2029\s*/)
			.map((part) => normalize(part.replace(/\u2029/g, " ")))
			.filter(Boolean);
	};
	const visibleBlockText = (element) => {
		const parts = lineBreakParagraphs(element);
		return parts ? parts.join(" ") : withoutRemoved(element, hiddenBlockDescendantSelector);
	};
	// Layout tables (a page wrapped in nested <table>s, an essay in one cell)
	// are not data: as a table block they duplicate the whole page as one glued
	// row. Their inner paragraphs are emitted on their own; loose cell text is
	// emitted as paragraphs instead.
	const isLayoutTable = (table) =>
		Boolean(table.querySelector("table")) ||
		Array.from(table.rows || []).some((row) =>
			Array.from(row.cells || []).some((cell) => normalize(cell.textContent || "").length > 600 && cell.querySelector("p, div, br, blockquote, ul, ol")),
		);
	// A layout cell's content in document order: loose text split at <br><br>
	// (old-school pages put the essay straight into the cell), and the block
	// elements the main pass also emits (same text, so the later visit is a
	// dedupe no-op). Nested tables get their own pass.
	const layoutCellBlocks = (cell) => {
		const out = [];
		let buffer = "";
		const flush = () => {
			for (const part of buffer.split(/\u2029\s*\u2029\s*/)) {
				const text = normalize(part.replace(/\u2029/g, " "));
				if (text) out.push({ tag: "p", text });
			}
			buffer = "";
		};
		const visit = (node) => {
			for (const child of Array.from(node.childNodes || [])) {
				if (child.nodeType === 3) {
					buffer += child.nodeValue || "";
					continue;
				}
				if (!(child instanceof Element)) continue;
				const tag = child.tagName.toLowerCase();
				if (tag === "br") {
					buffer += "\u2029";
					continue;
				}
				if (/^(?:script|style|noscript|template|svg|button|input|select|textarea|img)$/.test(tag)) continue;
				if (child.matches(hiddenBlockDescendantSelector) || !isVisible(child) || isInsideIgnored(child)) continue;
				if (tag === "table") {
					flush();
					continue;
				}
				if (/^(?:p|blockquote|pre|h[1-6])$/.test(tag)) {
					flush();
					const parts = tag === "p" || tag === "blockquote" ? lineBreakParagraphs(child) : null;
					for (const text of parts || [blockTextFor(tag, child)]) out.push({ tag, text });
					continue;
				}
				if (tag === "ul" || tag === "ol") {
					flush();
					for (const item of Array.from(child.querySelectorAll("li"))) out.push({ tag: "li", text: listItemOwnText(item) });
					continue;
				}
				const blockish = /^(?:div|dl|dt|dd|center|section|article|header|footer|main|figure|figcaption|address|hr|form|fieldset)$/.test(tag);
				if (blockish) flush();
				visit(child);
				if (blockish) flush();
			}
		};
		visit(cell);
		flush();
		return out;
	};
	// A list item's textContent concatenates any nested list into one unhighlightable
	// glued string; the nested items are collected as their own blocks anyway.
	const listItemOwnText = (element) => withoutRemoved(element, `ul, ol, ${hiddenBlockDescendantSelector}`);
	// The answer options of a multiple-choice question: the label of a radio
	// button or checkbox, or an element that plays that part (role "radio" or
	// "checkbox"). They are neither paragraphs nor list items, so a read of an
	// exercise held the question without what could be answered. Empty for an
	// element that is no option, for one whose text is read anyway (inside a
	// paragraph, list item or table, or holding blocks of its own), and for one
	// with no text on the page: a read gives only what a highlight can mark.
	const CHOICE_OPTION_SELECTOR = 'label, [role="radio"], [role="checkbox"]';
	// The most text that may stand between two options of one question (a
	// letter or a number in front of each, say).
	const CHOICE_OPTION_GAP_CHARS = 24;
	const READ_AS_BLOCK_SELECTOR = "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, figcaption, caption, table";
	const choiceOptionText = (element, named = false) => {
		if (!(element instanceof Element) || element.tagName.toLowerCase() === "input") return "";
		if (named) {
			// Named as its option's text by the control itself (aria-labelledby).
		} else if (element.tagName.toLowerCase() === "label") {
			const control = element.control || (element.htmlFor ? document.getElementById(element.htmlFor) : null);
			const choice = `${CHOICE_RADIO_SELECTOR}, ${CHOICE_CHECKBOX_SELECTOR}`;
			if (!(control instanceof Element && control.matches(choice)) && !element.querySelector(choice)) return "";
		} else if (element.closest("label")) {
			return "";
		}
		if (element.parentElement?.closest(READ_AS_BLOCK_SELECTOR)) return "";
		// An option whose text an editor wrapped in one paragraph is still one
		// option (and keeps the letter that stands beside the paragraph). With
		// more blocks than that inside it, the blocks are read as they are.
		const held = Array.from(element.querySelectorAll(READ_AS_BLOCK_SELECTOR));
		if (held.length > 1 || (held.length && held[0].tagName.toLowerCase() !== "p")) return "";
		return normalize(withoutRemoved(element, `input, select, textarea, button, script, style, svg, ${hiddenBlockDescendantSelector}`));
	};
	// Docs sites append self-link anchors ("¶", "#", "§") to headings; they are
	// separate link elements, so copied heading text never matches with them glued on.
	const headingOwnText = (element) => {
		if (!(element instanceof Element)) return "";
		const links = Array.from(element.querySelectorAll('a[href^="#"]')).filter((link) => normalize(link.textContent || "").length <= 2);
		if (!links.length) return element.textContent || "";
		const clone = element.cloneNode(true);
		for (const link of Array.from(clone.querySelectorAll('a[href^="#"]'))) {
			if (normalize(link.textContent || "").length <= 2) link.remove();
		}
		return clone.textContent || "";
	};
	// Display equations live outside paragraphs (Wikipedia's .equation-box,
	// indented <dd> math, KaTeX/MathJax display blocks), so extraction used to
	// drop them: asked for Bayes' rule, the model only ever saw the lead-in
	// sentence and highlighted that. Emit them as $$...$$ blocks carrying the
	// page's own LaTeX, which the highlighter matches to the rendered equation.
	const DISPLAY_MATH_SELECTOR = ".equation-box, .mwe-math-element-block, .katex-display, mjx-container[display='true'], .MathJax_Display, math[display='block']";
	const displayMathLatex = (element) => {
		const annotation = element.querySelector("annotation[encoding='application/x-tex']") || element.querySelector("annotation");
		const text = annotation?.textContent || element.querySelector("math[alttext]")?.getAttribute("alttext") || element.getAttribute?.("alttext") || element.querySelector("img[alt]")?.getAttribute("alt") || "";
		return normalize(text);
	};
	// Code viewers draw each line as a div (GitHub's file view, CodeMirror,
	// Monaco), and GitHub marks that layer aria-hidden, so extraction used to
	// return no code at all for a file page. Read the lines in order; on
	// GitHub, the "file content" textarea holds the whole file even when the
	// visible lines are virtualized.
	const CODE_VIEWER_ROOT_SELECTOR = ".react-code-lines, .cm-content, .view-lines";
	const CODE_VIEWER_LINE_SELECTOR = ".react-code-line-contents, .cm-line, .view-line";
	const codeViewerText = (viewer) => {
		const fileContent = viewer.closest("section, [data-hpc], main, body")?.querySelector('textarea[aria-label="file content" i]');
		const lines = Array.from(viewer.querySelectorAll(CODE_VIEWER_LINE_SELECTOR)).map((line) => String(line.textContent || "").replace(/\u00a0/g, " ").replace(/\s+$/, ""));
		const fromLines = lines.join("\n");
		const fromTextarea = String(fileContent?.value || "");
		return fromTextarea.length > fromLines.length ? fromTextarea : fromLines;
	};
	const codeChunks = (code, maxChunkChars = 2400) => {
		const chunks = [];
		let current = [];
		let length = 0;
		// A line longer than a whole chunk (minified code) is read in pieces.
		const lines = String(code || "")
			.split("\n")
			.flatMap((line) => (line.length > maxChunkChars ? line.match(new RegExp(`.{1,${maxChunkChars}}`, "gsu")) : [line]));
		for (const line of lines) {
			if (length + line.length + 1 > maxChunkChars && current.length) {
				chunks.push(current.join("\n"));
				current = [];
				length = 0;
			}
			current.push(line);
			length += line.length + 1;
		}
		if (current.some((line) => line.trim())) chunks.push(current.join("\n"));
		return chunks;
	};
	const blockTextFor = (tag, element) => {
		if (tag === "li") return listItemOwnText(element);
		if (/^h[1-6]$/.test(tag)) return headingOwnText(element);
		return visibleBlockText(element);
	};
	let skipBlocks = startBlock;
	// repeats: the block is kept although the same text was read before. A
	// question's options often are ("True", "False" under each question).
	const pushBlock = (kind, text, element, repeats = false) => {
		const clean = normalize(text);
		if (!clean || clean.length < (repeats ? 1 : 2)) return;
		const key = clean.toLowerCase();
		if (seen.has(key) && !repeats) return;
		seen.add(key);
		if (skipBlocks > 0) {
			skipBlocks -= 1;
			return;
		}
		const prefix = /^h[1-6]$/.test(kind) ? `${"#".repeat(Number(kind.slice(1)) || 2)} ` : kind === "li" || kind === "option" ? "- " : kind === "blockquote" ? "> " : "";
		// Code keeps the indentation of its first line: a block can begin in the
		// middle of a function.
		const body =
			kind === "pre"
				? `\`\`\`\n${String(text || "").replace(/^(?:[^\S\n]*\n)+/, "").trimEnd()}\n\`\`\``
				: kind === "table"
					? String(text || "").trim()
					: `${prefix}${clean}`;
		if (usedChars >= maxChars) return;
		const remaining = maxChars - usedChars;
		const output = body.length > remaining ? `${body.slice(0, Math.max(0, remaining - 1))}…` : body;
		blocks.push({
			tag: kind,
			selector: selectorFor(element),
			text: output,
		});
		usedChars += output.length + 2;
	};
	// A long listing, or a text file open in the browser (one big <pre>), is
	// read in several blocks. It used to end after 3,000 characters without a
	// word. Its blocks are all kept, also one that says the same as another.
	const CODE_BLOCK_CHARS = 3000;
	const pushCode = (code, element) => {
		if (String(code || "").trim().length <= CODE_BLOCK_CHARS) {
			pushBlock("pre", code, element);
			return;
		}
		const key = normalize(code).toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		for (const chunk of codeChunks(code)) {
			if (usedChars >= maxChars) break;
			pushBlock("pre", chunk, element, true);
		}
	};

	const googleDocsContent = await fetchGoogleDocsExportContent();
	if (googleDocsContent) return googleDocsContent;

	for (const element of root.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
		pushHeadingOutline(element);
	}
	for (const { entry: heading, element } of headingOutlineElements) {
		const snippet = collectHeadingSnippet(element, sectionLooksFormulaHeavy(element) ? 900 : 280);
		if (snippet) {
			heading.snippet = snippet;
			heading.markdown = `${heading.text}\n  ${snippet}`;
		}
	}

	// The document's first h1 is often hidden chrome (sr-only dialog headings,
	// skip links); only a visible, non-chrome h1 can serve as the title block.
	const titleElement =
		Array.from(document.querySelectorAll("h1")).find((element) => isVisible(element) && !isInsideIgnored(element)) || null;
	const title = normalize(titleElement ? headingOwnText(titleElement) : document.title);
	if (title) pushBlock("h1", title, titleElement || document.documentElement);

	if (queryTokens.length) {
		const relevant = [];
		let index = 0;
		for (const element of root.querySelectorAll("h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, figcaption, caption, table")) {
			if (!(element instanceof Element) || !isVisible(element)) continue;
			if (isInsideIgnored(element) && !["pre"].includes(element.tagName.toLowerCase())) continue;
			const tag = element.tagName.toLowerCase();
			if (tag === "table" && isLayoutTable(element)) continue;
			for (const { text, own } of tag === "table" ? tableBlocks(element) : [{ text: blockTextFor(tag, element) }]) {
				const score = queryScore(own ?? text);
				if (score <= 0) continue;
				relevant.push({ tag, text, own: own ?? text, element, score, index: index++ });
			}
		}
		const relevantBudget = Math.min(maxChars, Math.max(3000, Math.floor(maxChars * 0.45)));
		const sortedRelevant = relevant.sort((left, right) => right.score - left.score || left.index - right.index);
		const chosen = new Set();
		const chosenElements = new Set();
		const choose = (item) => {
			chosen.add(item);
			chosenElements.add(item.element);
		};
		// Of a long table: the best block for each word asked about, or else
		// one, so that its other blocks do not crowd out the rest of the page.
		for (const token of queryTokens) {
			const best = sortedRelevant.find((item) => queryTokenMatches(item.own, token));
			if (best) choose(best);
		}
		for (const item of sortedRelevant) if (!chosenElements.has(item.element)) choose(item);
		const perRelevantSnippetBudget = Math.min(
			1800,
			Math.max(650, Math.floor(relevantBudget / Math.max(2, Math.min(8, queryTokens.length + 1)))),
		);
		for (const item of [...chosen].slice(0, 18)) {
			if (usedChars >= relevantBudget) break;
			const text =
				item.tag === "table"
					? item.text
					: querySnippet(item.text, Math.min(perRelevantSnippetBudget, Math.max(650, relevantBudget - usedChars)));
			pushBlock(item.tag, text, item.element);
		}
	}

	// The page's answer options, and the list items and paragraphs that are
	// nothing but one. A question's options stand next to each other: no
	// heading or paragraph between two of them, and hardly any text. A radio
	// button or checkbox that stands apart is something else (tabs drawn with
	// radio buttons, each followed by its panel; a column of switches, each
	// with its description; one consent box) and is left out as before.
	const choiceOptions = new Map();
	const choiceBlocks = new Set();
	const optionCandidates = [];
	const CHOICE_CONTROL_SELECTOR = `${CHOICE_RADIO_SELECTOR}, ${CHOICE_CHECKBOX_SELECTOR}`;
	const NOT_OPTION_TEXT_SELECTOR = `input, select, textarea, button, script, style, svg, ${hiddenBlockDescendantSelector}`;
	const optionControlText = (element) => normalize(withoutRemoved(element, NOT_OPTION_TEXT_SELECTOR));
	// Text kept for screen readers only (clipped to a pixel) is on the page but
	// cannot be seen, so a highlight on it would show nothing.
	const shownToSightedReader = (element) => {
		if (!isVisible(element)) return false;
		if (!pageLayoutAvailable) return true;
		const rect = element.getBoundingClientRect();
		return rect.width > 2 && rect.height > 2;
	};
	const inPageOrder = (elements) => elements.sort((first, second) => (first === second ? 0 : first.compareDocumentPosition(second) & 4 ? -1 : 1));
	// An option's text can stand in an element that is no label: the control
	// names it with aria-labelledby (Moodle's quiz answers are built this way).
	// A control that has a label too gives one option, its label: a switch on
	// arXiv's abstract pages has a label for screen readers and names the
	// visible text beside it as well, and the two read as a pair of options.
	const namedOptions = new Set();
	for (const control of root.querySelectorAll("[aria-labelledby]")) {
		if (!(control instanceof Element) || !control.matches(CHOICE_CONTROL_SELECTOR)) continue;
		if (control.labels?.length || control.closest("label")) continue;
		const named = document.getElementById(String(control.getAttribute("aria-labelledby") || "").trim().split(/\s+/)[0] || "");
		if (!named || named === control || !root.contains(named) || named.contains(control)) continue;
		if (named.matches(CHOICE_OPTION_SELECTOR) || named.closest("label")) continue;
		namedOptions.add(named);
	}
	const optionElements = Array.from(root.querySelectorAll(CHOICE_OPTION_SELECTOR));
	for (const element of namedOptions.size ? inPageOrder([...optionElements, ...namedOptions]) : optionElements) {
		if (!(element instanceof Element) || !shownToSightedReader(element) || isInsideIgnored(element)) continue;
		const named = namedOptions.has(element);
		const item = element.closest("li, p");
		if (item && root.contains(item)) {
			const ownText = optionControlText(element);
			const itemText = normalize(item.tagName.toLowerCase() === "li" ? listItemOwnText(item) : visibleBlockText(item));
			if (ownText && itemText === ownText && (named || element.querySelector(CHOICE_CONTROL_SELECTOR))) choiceBlocks.add(item);
			continue;
		}
		const text = choiceOptionText(element, named);
		if (text) optionCandidates.push({ element, text });
	}
	const optionsStandTogether = (first, second) => {
		const between = document.createRange();
		between.setStartAfter(first);
		between.setEndBefore(second);
		if (normalize(between.toString()).length > CHOICE_OPTION_GAP_CHARS) return false;
		return !between.cloneContents().querySelector(READ_AS_BLOCK_SELECTOR);
	};
	const togetherWithNext = optionCandidates.map((candidate, index) => index + 1 < optionCandidates.length && optionsStandTogether(candidate.element, optionCandidates[index + 1].element));
	// The paragraph inside an option that is read as that option.
	const optionParagraphs = new Set();
	optionCandidates.forEach((candidate, index) => {
		if (!(togetherWithNext[index] || (index > 0 && togetherWithNext[index - 1]))) return;
		choiceOptions.set(candidate.element, candidate.text);
		for (const paragraph of candidate.element.querySelectorAll("p")) optionParagraphs.add(paragraph);
	});

	// A group's own question, when it stands where the read does not look: the
	// legend of the group's fieldset, the element the group is labelled or
	// described by, or else the words that stand right in front of the first
	// option and would go unread ("Was this helpful?" above its yes and no, a
	// question kept in a plain box). It is read with the options. Without it
	// they follow whatever was read last, and read as answers to that. A
	// question in a paragraph or heading is read already and is not repeated;
	// a letter in front of the first option is not a question.
	const CHOICE_PROMPT_MAX_CHARS = 300;
	const CHOICE_PROMPT_MAX_CLIMB = 3;
	const choicePrompts = new Map();
	const candidateElements = new Set(optionCandidates.map((candidate) => candidate.element));
	const insideOptionCandidate = (element) => {
		for (let current = element; current && current !== root; current = current.parentElement) {
			if (candidateElements.has(current)) return true;
		}
		return false;
	};
	const promptTextOf = (element) => {
		if (!(element instanceof Element) || !root.contains(element) || !shownToSightedReader(element) || isInsideIgnored(element)) return "";
		if (element.closest(READ_AS_BLOCK_SELECTOR) || element.querySelector(READ_AS_BLOCK_SELECTOR)) return "";
		if (insideOptionCandidate(element) || element.querySelector(CHOICE_CONTROL_SELECTOR)) return "";
		const text = optionControlText(element);
		return text.length <= CHOICE_PROMPT_MAX_CHARS ? text : "";
	};
	const isLettering = (text) => (String(text).match(/[\p{L}\p{N}]/gu) || []).length <= 3;
	// The text inside "scope" that stands in front of "node", back to the last
	// thing the read takes anyway (a paragraph, a heading, another option).
	const unreadTextBefore = (node, scope) => {
		const parts = [];
		let holder = null;
		let length = 0;
		const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
		walker.currentNode = node;
		for (let text = walker.previousNode(); text; text = walker.previousNode()) {
			const parent = text.parentElement;
			if (!parent || !normalize(text.nodeValue)) continue;
			if (parent.closest(NOT_OPTION_TEXT_SELECTOR) || !shownToSightedReader(parent) || isInsideIgnored(parent)) continue;
			if (parent.closest(READ_AS_BLOCK_SELECTOR) || insideOptionCandidate(parent)) return { text: normalize(parts.join(" ")), holder, reachedRead: true };
			parts.unshift(text.nodeValue);
			holder = parent;
			length += text.nodeValue.length;
			if (length > CHOICE_PROMPT_MAX_CHARS * 2) return { text: "", holder: null, reachedRead: true };
		}
		return { text: normalize(parts.join(" ")), holder, reachedRead: false };
	};
	const choicePromptsFor = (first, last) => {
		const span = document.createRange();
		span.setStartBefore(first);
		span.setEndAfter(last);
		let box = span.commonAncestorContainer;
		if (!(box instanceof Element)) box = box.parentElement;
		if (!box || !root.contains(box)) return [];
		const found = [];
		const group = box.closest('fieldset, [role="radiogroup"], [role="group"]');
		if (group && root.contains(group)) {
			const legend = group.tagName.toLowerCase() === "fieldset" ? Array.from(group.children).find((child) => child.tagName.toLowerCase() === "legend") : null;
			const named = ["aria-labelledby", "aria-describedby"].flatMap((name) => String(group.getAttribute(name) || "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)));
			for (const element of [legend, ...named]) {
				const text = promptTextOf(element);
				if (text && !isLettering(text) && !found.some((prompt) => prompt.element === element)) found.push({ text, element });
			}
		}
		if (found.length) return inPageOrder(found.map((prompt) => prompt.element)).map((element) => found.find((prompt) => prompt.element === element));
		let node = first;
		let scope = box;
		for (let climbed = 0; climbed <= CHOICE_PROMPT_MAX_CLIMB; climbed += 1) {
			const before = unreadTextBefore(node, scope);
			if (before.text && !isLettering(before.text)) return before.text.length <= CHOICE_PROMPT_MAX_CHARS && before.holder ? [{ text: before.text, element: before.holder }] : [];
			if (before.reachedRead || scope === root || !scope.parentElement || !root.contains(scope.parentElement)) return [];
			node = scope;
			scope = scope.parentElement;
		}
		return [];
	};
	for (let index = 0; index < optionCandidates.length; index += 1) {
		if (!choiceOptions.has(optionCandidates[index].element)) continue;
		let end = index;
		while (togetherWithNext[end]) end += 1;
		const prompts = choicePromptsFor(optionCandidates[index].element, optionCandidates[end].element);
		if (prompts.length) choicePrompts.set(optionCandidates[index].element, prompts);
		index = end;
	}

	const readSelector = `${READ_AS_BLOCK_SELECTOR}, ${DISPLAY_MATH_SELECTOR}, ${CODE_VIEWER_ROOT_SELECTOR}, ${CHOICE_OPTION_SELECTOR}`;
	let readOrder = Array.from(root.querySelectorAll(readSelector));
	const namedOptionsKept = [...namedOptions].filter((element) => choiceOptions.has(element) && !element.matches(readSelector));
	if (namedOptionsKept.length) readOrder = inPageOrder([...readOrder, ...namedOptionsKept]);
	for (const element of readOrder) {
		if (usedChars >= maxChars) break;
		// Checked before isVisible: GitHub's rendered code layer is aria-hidden
		// even though it is exactly what a sighted reader sees.
		if (element instanceof Element && element.matches(CODE_VIEWER_ROOT_SELECTOR)) {
			if (element.parentElement?.closest(CODE_VIEWER_ROOT_SELECTOR)) continue;
			pushCode(codeViewerText(element), element);
			continue;
		}
		if (!(element instanceof Element) || !isVisible(element)) continue;
		if (isInsideIgnored(element) && !["pre"].includes(element.tagName.toLowerCase())) continue;
		if (choiceOptions.has(element)) {
			for (const prompt of choicePrompts.get(element) || []) pushBlock("p", prompt.text, prompt.element);
			pushBlock("option", choiceOptions.get(element), element, true);
			continue;
		}
		if (optionParagraphs.has(element)) continue;
		// A label or a role element that is no answer option is not a block.
		if (!element.matches(`${READ_AS_BLOCK_SELECTOR}, ${DISPLAY_MATH_SELECTOR}`)) continue;
		if (element.matches(DISPLAY_MATH_SELECTOR)) {
			// Math inside a paragraph, list item, or another display block is
			// already part of that block's text.
			if (element.parentElement?.closest(`${DISPLAY_MATH_SELECTOR}, p, li, blockquote, table, figcaption, caption, h1, h2, h3, h4, h5, h6`)) continue;
			const latex = displayMathLatex(element);
			if (latex) pushBlock("math", `$$${latex}$$`, element);
			continue;
		}
		const tag = element.tagName.toLowerCase();
		if (tag === "table" && isLayoutTable(element)) {
			for (const row of Array.from(element.rows || [])) {
				for (const cell of Array.from(row.cells || [])) {
					for (const block of layoutCellBlocks(cell)) {
						if (block.tag === "pre") pushCode(block.text, cell);
						else pushBlock(block.tag, block.text, cell);
					}
				}
			}
			continue;
		}
		if (tag === "table") {
			for (const block of tableBlocks(element)) {
				if (usedChars >= maxChars) break;
				pushBlock(tag, block.text, element);
			}
			continue;
		}
		if (tag === "pre") {
			pushCode(blockTextFor(tag, element), element);
			continue;
		}
		const parts = tag === "p" || tag === "blockquote" ? lineBreakParagraphs(element) : null;
		if (parts) {
			for (const part of parts) pushBlock(tag, part, element);
			continue;
		}
		pushBlock(tag, blockTextFor(tag, element), element, choiceBlocks.has(element));
	}

	if (blocks.length < 3 && startBlock === 0) {
		for (const element of root.querySelectorAll("div, section")) {
			if (usedChars >= maxChars || blocks.length >= 40) break;
			if (!(element instanceof Element) || !isVisible(element)) continue;
			if (isInsideIgnored(element)) continue;
			const text = normalize(element.textContent || "");
			if (text.length < 80 || text.length > 1200) continue;
			pushBlock("p", text, element);
		}
	}

	const markdown = blocks.map((block) => block.text).join("\n\n");
	return {
		url: location.href,
		title: document.title,
		root: selectorFor(root),
		blockCount: blocks.length,
		charCount: markdown.length,
		// The size count includes the gaps between blocks, so a part can be full
		// (and later blocks left out) while the joined text is a character or
		// two under the limit. Going by the joined text reported such a part as
		// the whole page.
		truncated: usedChars >= maxChars,
		pagingSupported: true,
		startBlock,
		queryUsed: queryTokens.length > 0,
		headingOutline,
		headingOutlineMarkdown: headingOutline.map((heading) => heading.markdown || heading.text).join("\n"),
		blocks,
		markdown,
		text: markdown,
		// Read before the page had finished loading (see readArrivalInPage).
		...(performance.timing?.responseStart > 0 && !performance.timing.domContentLoadedEventStart ? { unfinished: true } : {}),
	};
}

async function searchTextbookReaderInPage(options = {}) {
	const query = String(options.query || "").trim();
	const maxResults = Math.max(1, Math.min(20, Number(options.maxResults || 8) || 8));
	const timeoutMs = Math.max(800, Math.min(8000, Number(options.timeoutMs || 3500) || 3500));
	const readyTimeoutMs = Math.max(0, Math.min(20000, Number(options.readyTimeoutMs || 10000) || 10000));
	const openResult = Boolean(options.openResult);
	const resultIndex = Math.max(1, Math.min(50, Number(options.resultIndex || 1) || 1));
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
	const lower = (value) => normalize(value).toLowerCase();
	const queryTokens = Array.from(
		new Set(
			query
				.toLowerCase()
				.match(/[a-z][a-z0-9'-]{2,}|[0-9]+/g) || [],
		),
	).filter((token) => !new Set(["about", "across", "and", "book", "chapter", "find", "from", "into", "look", "of", "or", "page", "search", "that", "the", "this", "where", "with"]).has(token));
	const allElements = (selector, root = document) => {
		try {
			return Array.from(root.querySelectorAll(selector)).filter((element) => element instanceof Element);
		} catch {
			if (!String(selector || "").includes(",")) return [];
			const elements = [];
			const seen = new Set();
			for (const part of String(selector || "").split(",").map((item) => item.trim()).filter(Boolean)) {
				try {
					for (const element of Array.from(root.querySelectorAll(part)).filter((candidate) => candidate instanceof Element)) {
						if (seen.has(element)) continue;
						seen.add(element);
						elements.push(element);
					}
				} catch {}
			}
			return elements;
		}
	};
	const isVisible = (element) => {
		if (!(element instanceof Element)) return false;
		if (element.hasAttribute("hidden") || lower(element.getAttribute("aria-hidden")) === "true") return false;
		const style = window.getComputedStyle(element);
		if (!style || style.display === "none" || style.visibility === "hidden" || (style.opacity !== "" && Number(style.opacity) === 0)) return false;
		const rect = element.getBoundingClientRect();
		if (rect.width > 0 && rect.height > 0) return true;
		// No viewport: a background tab reloaded after a discard (see createPageToolkit).
		return window.innerWidth === 0 && element.checkVisibility?.() === true;
	};
	const fieldValue = (element) => {
		if (!element) return "";
		if ("value" in element) return String(element.value || "");
		return normalize(element.textContent || "");
	};
	const cssEscape = (value) =>
		globalThis.CSS?.escape ? globalThis.CSS.escape(String(value || "")) : String(value || "").replace(/["\\]/g, "\\$&");
	const elementLabel = (element) => {
		if (!(element instanceof Element)) return "";
		const labelledBy = String(element.getAttribute("aria-labelledby") || "")
			.split(/\s+/)
			.map((id) => normalize(document.getElementById(id)?.textContent || ""))
			.filter(Boolean)
			.join(" ");
		// Not for a link, which has no such label: this searches the whole page.
		const labelFor =
			element.id && element.localName !== "a" && document.querySelector(`label[for="${cssEscape(element.id)}"]`)
				? normalize(document.querySelector(`label[for="${cssEscape(element.id)}"]`)?.textContent || "")
				: "";
		const wrappingLabel = normalize(element.closest("label")?.textContent || "");
		return normalize(
			[
				element.getAttribute("aria-label"),
				labelledBy,
				labelFor,
				wrappingLabel,
				element.getAttribute("placeholder"),
				element.getAttribute("title"),
				element.getAttribute("name"),
				element.getAttribute("data-testid"),
				fieldValue(element),
				element.textContent,
			]
				.filter(Boolean)
				.join(" "),
		);
	};
	const selectorFor = (element) => {
		if (!(element instanceof Element)) return "";
		const tag = element.tagName.toLowerCase();
		const id = element.id ? `#${element.id}` : "";
		const classes = String(element.className || "")
			.split(/\s+/)
			.filter(Boolean)
			.slice(0, 3)
			.map((name) => `.${name}`)
			.join("");
		const label = elementLabel(element);
		return `${tag}${id}${classes}${label ? ` [${label.slice(0, 80)}]` : ""}`;
	};
	const clickElement = (element) => {
		if (!(element instanceof Element)) return false;
		element.scrollIntoView?.({ block: "center", inline: "center" });
		const rect = element.getBoundingClientRect();
		const eventOptions = {
			bubbles: true,
			cancelable: true,
			view: window,
			clientX: Math.round(rect.left + rect.width / 2),
			clientY: Math.round(rect.top + rect.height / 2),
		};
		for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
			element.dispatchEvent(new MouseEvent(type, eventOptions));
		}
		if (typeof element.click === "function") element.click();
		else element.dispatchEvent(new MouseEvent("click", eventOptions));
		return true;
	};
	const classifyAdapter = () => {
		const host = lower(location.hostname);
		const title = lower(document.title);
		const body = lower(document.body?.innerText || "").slice(0, 4000);
		if (/vitalsource|bookshelf|jigsaw/.test(`${host} ${title} ${body}`)) {
			return {
				name: "vitalsource-bookshelf",
				confidence: "high",
				reason: "Detected VitalSource/Bookshelf reader signals.",
			};
		}
		if (/pearson|cengage|mcgraw|mheducation|redshelf|brytewave|perusall|zybooks|courseware|ebook|textbook|reader/.test(`${host} ${title} ${body}`)) {
			return {
				name: "generic-textbook-reader",
				confidence: "medium",
				reason: "Detected online textbook or reader signals.",
			};
		}
		return {
			name: "generic-web-reader",
			confidence: "low",
			reason: "Using generic accessible search UI detection.",
		};
	};
	const searchIntentScore = (label, element) => {
		const text = lower(label);
		if (!text || !/search|find/.test(text)) return 0;
		let score = 20;
		if (/\b(search|find)\s+(across|all|inside|in|within|this)?\s*(the\s*)?(book|textbook|ebook|reader|course|chapter|content)\b/.test(text)) score += 40;
		if (/\b(book|textbook|ebook|reader|chapter|contents|course)\b/.test(text)) score += 20;
		if (/\bsearch\b/.test(text) && text.length <= 80) score += 10;
		if (/searchbox|search/.test(lower(element.getAttribute("role")))) score += 16;
		if (element.matches?.("input, textarea, [contenteditable='true'], [role='searchbox']")) score += 14;
		if (element.matches?.("button, [role='button'], a")) score += 8;
		if (/\bclose|clear|cancel|delete|remove\b/.test(text)) score -= 30;
		return score;
	};
	const findSearchControls = ({ hiddenToo = false } = {}) => {
		const selector = [
			"input",
			"textarea",
			"[contenteditable='true']",
			"[role='searchbox']",
			"button",
			"a",
			"[role='button']",
			"[aria-label]",
			"[placeholder]",
			"[title]",
			"[data-testid*='search' i]",
			"[class*='search' i]",
			"[id*='search' i]",
		].join(",");
		return allElements(selector)
			.filter((element) => hiddenToo || isVisible(element))
			.map((element, index) => {
				const label = elementLabel(element);
				return { element, index, label, score: searchIntentScore(label, element) };
			})
			.filter((entry) => entry.score > 0)
			.sort((left, right) => right.score - left.score || left.index - right.index);
	};
	const isSearchInput = (element) => {
		if (!(element instanceof Element) || !isVisible(element)) return false;
		if (!element.matches("input, textarea, [contenteditable='true'], [role='searchbox']")) return false;
		const type = lower(element.getAttribute("type"));
		if (type && !["search", "text", "email", "url"].includes(type)) return false;
		return searchIntentScore(elementLabel(element), element) > 0 || /search|find/.test(lower(elementLabel(element)));
	};
	const findSearchInput = () =>
		allElements("input, textarea, [contenteditable='true'], [role='searchbox']")
			.filter(isSearchInput)
			.map((element, index) => ({
				element,
				index,
				label: elementLabel(element),
				score: searchIntentScore(elementLabel(element), element),
			}))
			.sort((left, right) => right.score - left.score || left.index - right.index)[0] || null;
	const setNativeValue = (element, value) => {
		if (!(element instanceof Element)) return;
		element.focus?.();
		if (element.matches("[contenteditable='true']")) {
			element.textContent = value;
		} else if ("value" in element) {
			const prototype = Object.getPrototypeOf(element);
			const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, "value") : null;
			if (descriptor?.set) descriptor.set.call(element, value);
			else element.value = value;
		}
		element.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: value, inputType: "insertText" }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
	};
	const submitSearch = (input) => {
		if (!(input instanceof Element)) return false;
		const eventOptions = { bubbles: true, cancelable: true, key: "Enter", code: "Enter", which: 13, keyCode: 13 };
		input.dispatchEvent(new KeyboardEvent("keydown", eventOptions));
		input.dispatchEvent(new KeyboardEvent("keypress", eventOptions));
		input.dispatchEvent(new KeyboardEvent("keyup", eventOptions));
		const owner = input.closest("form, [role='search'], [role='dialog'], aside, nav, section, div") || input.form || document;
		const button = allElements("button, input[type='submit'], [role='button']", owner)
			.filter(isVisible)
			.map((element, index) => ({ element, index, label: elementLabel(element), score: searchIntentScore(elementLabel(element), element) }))
			.filter((entry) => entry.score > 0 && !/\bclose|cancel|clear\b/i.test(entry.label))
			.sort((left, right) => right.score - left.score || left.index - right.index)[0]?.element;
		if (button) return clickElement(button);
		return true;
	};
	const queryTokenPattern = (token) => {
		const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const suffix = token.length >= 6 ? "[a-z0-9'-]*" : "";
		return new RegExp(`(^|[^a-z0-9])${escaped}${suffix}(?=$|[^a-z0-9])`, "i");
	};
	const firstQueryHitIndex = (text) => {
		const candidate = lower(text);
		if (!candidate) return -1;
		if (!queryTokens.length) return candidate.indexOf(lower(query));
		let best = -1;
		for (const token of queryTokens) {
			const match = candidate.match(queryTokenPattern(token));
			if (!match || typeof match.index !== "number") continue;
			const index = match.index + Math.max(0, match[0].length - token.length);
			if (best < 0 || index < best) best = index;
		}
		return best;
	};
	const queryTokenScore = (text) => {
		const candidate = lower(text);
		if (!candidate) return 0;
		if (!queryTokens.length) return candidate.includes(lower(query)) ? 10 : 0;
		const tokenMatches = (token) => {
			return queryTokenPattern(token).test(candidate);
		};
		let score = 0;
		for (const token of queryTokens) {
			if (tokenMatches(token)) score += Math.min(12, Math.max(3, token.length));
			else if (token.endsWith("s") && token.length > 4 && tokenMatches(token.slice(0, -1))) score += 2;
		}
		return score;
	};
	const resultPageLabel = (text) => normalize(text.match(/\b(?:page|p\.?)\s*([A-Za-z]?\d+|[ivxlcdm]+)\b/i)?.[0] || "");
	const resultTitle = (text) => {
		const clean = normalize(text);
		const parts = clean.split(/\s(?:page|p\.?)\s+(?:[A-Za-z]?\d+|[ivxlcdm]+)\b/i);
		return normalize(parts[0] || clean).slice(0, 160);
	};
	const clickableForResult = (element) => {
		if (!(element instanceof Element)) return null;
		if (element.matches("a, button, [role='button'], [role='option'], [role='link']")) return element;
		const closest = element.closest("a, button, [role='button'], [role='option'], [role='link']");
		if (closest) return closest;
		return element.querySelector("a, button, [role='button'], [role='option'], [role='link']");
	};
	const collectResults = () => {
		const selector = [
			"a",
			"button",
			"li",
			"article",
			"[role='option']",
			"[role='listitem']",
			"[role='link']",
			"[data-testid*='search' i]",
			"[class*='search' i]",
			"[id*='search' i]",
		].join(",");
		const seen = new Set();
		const entries = [];
		for (const element of allElements(selector)) {
			if (!isVisible(element)) continue;
			if (element.matches("input, textarea, [contenteditable='true']")) continue;
			const text = normalize(element.textContent || elementLabel(element));
			if (text.length < 6 || text.length > 1400) continue;
			if (/^(search|find|close|cancel|clear|back|menu)$/i.test(text)) continue;
			const tokenScore = queryTokenScore(text);
			if (tokenScore <= 0) continue;
			const firstHit = firstQueryHitIndex(text);
			const leadingText = text.slice(0, 160);
			if (
				firstHit > 180 &&
				/\b(?:highlights, notes|bookmarks?|flashcards?|bookmark page|search across book|reader preferences|skip to book navigation|previous|more options|table of contents)\b/i.test(
					leadingText,
				)
			) {
				continue;
			}
			const hasSmallerQueryChild = Array.from(element.children || []).some((child) => {
				if (!(child instanceof Element) || !isVisible(child)) return false;
				const childText = normalize(child.textContent || "");
				return childText.length >= 6 && childText.length < text.length * 0.9 && firstQueryHitIndex(childText) >= 0;
			});
			if (hasSmallerQueryChild) continue;
			const searchish = /search|result|hit|chapter|page|book|reader/i.test(
				`${element.className || ""} ${element.id || ""} ${element.getAttribute("role") || ""} ${element.getAttribute("data-testid") || ""} ${elementLabel(element)}`,
			);
			let score = tokenScore;
			if (resultPageLabel(text)) score += 8;
			if (clickableForResult(element)) score += 5;
			if (searchish) score += 4;
			const key = lower(text).slice(0, 360);
			if (seen.has(key)) continue;
			seen.add(key);
			entries.push({
				element,
				score,
				text,
				title: resultTitle(text),
				pageLabel: resultPageLabel(text),
				snippet: text.slice(0, 700),
				clickable: Boolean(clickableForResult(element)),
			});
		}
		return entries.sort((left, right) => right.score - left.score || left.text.length - right.text.length).slice(0, maxResults);
	};
	const readTotalResultCount = () => {
		const text = normalize(document.body?.innerText || document.body?.textContent || "");
		const contentMatch = text.match(/\bContent\s*\(\s*(\d{1,6})\s*\)/i);
		if (contentMatch) return Number(contentMatch[1]) || null;
		const resultMatch = text.match(/\b(\d{1,6})\s+results?\b/i);
		return resultMatch ? Number(resultMatch[1]) || null : null;
	};
	const waitForResults = async () => {
		const deadline = Date.now() + timeoutMs;
		let lastResults = collectResults();
		while (Date.now() < deadline) {
			if (lastResults.length) return lastResults;
			await wait(250);
			lastResults = collectResults();
		}
		return lastResults;
	};
	const waitForSearchShell = async () => {
		const wholeWait = Date.now() + readyTimeoutMs;
		let controls = findSearchControls();
		let input = findSearchInput();
		// A reader app may draw its search box after the load, so a page without
		// one is watched for readyTimeoutMs. A plain page that has long had that
		// time gets one more second. Not on the reader sites Onhand knows: some
		// show their toolbar only on a scroll.
		const hasHadItsTime = () => {
			const load = performance.getEntriesByType?.("navigation")[0];
			return !options.knownReader && Boolean(load?.loadEventEnd) && performance.now() - load.loadEventEnd >= Math.max(10000, readyTimeoutMs)
				// An app that put another chapter in without a load has another address or a state.
				&& load.name === location.href && history.state == null
				// Little text: the book is still being fetched, or it is in a frame.
				&& (document.body?.innerText || "").length >= 600
				// A hidden box, or a place named for one.
				&& !document.querySelector("[id*='search' i], [class*='search' i], [role*='search' i]") && !findSearchControls({ hiddenToo: true }).length;
		};
		let deadline = !input && !controls.length && hasHadItsTime() ? Date.now() + 1000 : wholeWait;
		while (!input && !controls.length && Date.now() < wholeWait) {
			if (Date.now() >= deadline) {
				if (hasHadItsTime()) break;
				deadline = wholeWait;
			}
			await wait(250);
			controls = findSearchControls();
			input = findSearchInput();
		}
		return {
			controls,
			searchInput: input,
		};
	};
	const waitForResultNavigation = async (previousUrl, previousTitle) => {
		const deadline = Date.now() + Math.max(1200, Math.min(8000, timeoutMs + 1800));
		let lastUrl = location.href;
		let lastTitle = document.title;
		while (Date.now() < deadline) {
			lastUrl = location.href;
			lastTitle = document.title;
			if (lastUrl !== previousUrl || lastTitle !== previousTitle) {
				return {
					afterUrl: lastUrl,
					navigated: true,
				};
			}
			await wait(250);
		}
		return {
			afterUrl: location.href,
			navigated: location.href !== previousUrl || document.title !== previousTitle,
		};
	};
	const pageLooksLikeSearchResults = () => {
		const text = normalize(document.body?.innerText || document.body?.textContent || "").slice(0, 6000);
		if (!text) return false;
		const hasReaderSearch = /\bsearch\s+(?:across|inside|within|this)?\s*(?:the\s*)?(?:book|textbook|ebook|reader|content)\b/i.test(text);
		const hasCount = /\bContent\s*\(\s*\d{1,6}\s*\)/i.test(text) || /(?:^|[^0-9])\d{1,6}\s*results?\b/i.test(text);
		return hasReaderSearch && hasCount;
	};
	const dismissReaderSearchUi = async () => {
		if (!pageLooksLikeSearchResults()) {
			return { attempted: false, dismissed: false, reason: "Reader search results were not visible." };
		}
		const candidates = allElements("button, a, [role='button'], [aria-label], [title]")
			.filter(isVisible)
			.map((element, index) => {
				const label = elementLabel(element);
				let score = 0;
				if (/\bclose\s+(?:search|results?|panel|dialog|drawer)\b/i.test(label)) score += 80;
				if (/^close$/i.test(label)) score += 60;
				if (/\bdismiss|hide|cancel\b/i.test(label)) score += 20;
				if (/\b(search|results?|panel|dialog|drawer)\b/i.test(label)) score += 12;
				const ownerText = normalize(element.closest("[role='dialog'], aside, section, nav, div")?.textContent || "");
				if (/\bsearch\s+(?:across|inside|within|this)?\s*(?:the\s*)?(?:book|textbook|ebook|reader|content)\b/i.test(ownerText)) score += 12;
				if (/(?:^|[^0-9])\d{1,6}\s*results?\b/i.test(ownerText) || /\bContent\s*\(\s*\d{1,6}\s*\)/i.test(ownerText)) score += 12;
				if (/\b(skip|bookmark|previous|next|preferences|more options|table of contents|highlight|note)\b/i.test(label)) score -= 50;
				return { element, index, label, score };
			})
			.filter((entry) => entry.score > 0)
			.sort((left, right) => right.score - left.score || left.index - right.index);
		const chosen = candidates[0];
		if (!chosen) return { attempted: true, dismissed: false, reason: "No close control was found for the reader search panel." };
		clickElement(chosen.element);
		await wait(500);
		return {
			attempted: true,
			dismissed: !pageLooksLikeSearchResults(),
			control: {
				label: chosen.label,
				selector: selectorFor(chosen.element),
				score: chosen.score,
			},
		};
	};

	const adapter = classifyAdapter();
	if (!query) {
		return {
			ok: false,
			unsupported: true,
			reason: "No search query was provided.",
			surface: "textbook-search",
			source: "reader-search-ui",
			adapter,
			query,
			results: [],
			resultCount: 0,
			url: location.href,
			title: document.title,
		};
	}

	const beforeUrl = location.href;
	const beforeTitle = document.title;
	const shell = await waitForSearchShell();
	const controls = shell.controls;
	let searchInput = shell.searchInput;
	let usedControl = null;
	if (!searchInput && controls.length) {
		usedControl = controls[0];
		clickElement(usedControl.element);
		await wait(450);
		searchInput = findSearchInput();
	}
	if (!searchInput) {
		return {
			ok: false,
			unsupported: true,
			reason: "No accessible book-search input or control was found on this reader page.",
			surface: "textbook-search",
			source: "reader-search-ui",
			adapter,
			query,
			capabilities: {
				hasSearchControl: controls.length > 0,
				hasSearchInput: false,
				canOpenResult: false,
			},
			searchControls: controls.slice(0, 5).map((entry) => ({
				label: entry.label,
				selector: selectorFor(entry.element),
				score: entry.score,
			})),
			results: [],
			resultCount: 0,
			url: location.href,
			title: document.title,
		};
	}
	usedControl = usedControl || searchInput;
	setNativeValue(searchInput.element, query);
	await wait(120);
	submitSearch(searchInput.element);
	await wait(450);
	let resultEntries = await waitForResults();
	if (!resultEntries.length) {
		submitSearch(searchInput.element);
		await wait(450);
		resultEntries = await waitForResults();
	}
	const results = resultEntries.map((entry, index) => ({
		index: index + 1,
		title: entry.title,
		pageLabel: entry.pageLabel,
		snippet: entry.snippet,
		score: entry.score,
		clickable: entry.clickable,
	}));
	const totalResultCount = readTotalResultCount();
	let openedResult = null;
	let dismissedSearchUi = null;
	if (openResult && resultEntries[resultIndex - 1]) {
		const target = resultEntries[resultIndex - 1];
		const clickable = clickableForResult(target.element);
		if (clickable) {
			clickElement(clickable);
			const navigation = await waitForResultNavigation(beforeUrl, beforeTitle);
			dismissedSearchUi = await dismissReaderSearchUi();
			openedResult = {
				index: resultIndex,
				title: target.title,
				pageLabel: target.pageLabel,
				...navigation,
				dismissedSearchUi,
			};
		} else {
			openedResult = {
				index: resultIndex,
				title: target.title,
				pageLabel: target.pageLabel,
				error: "The selected result did not expose a clickable element.",
				navigated: false,
			};
		}
	}
	// Never leave the reader's search overlay open behind the tool result:
	// later highlights would land on the search-state URL/DOM, and closing
	// the panel afterwards can re-render the content and break those marks.
	if (!dismissedSearchUi?.dismissed) {
		const finalDismissal = await dismissReaderSearchUi();
		if (finalDismissal?.attempted || !dismissedSearchUi) dismissedSearchUi = finalDismissal;
	}
	return {
		ok: true,
		dismissedSearchUi,
		surface: "textbook-search",
		source: "reader-search-ui",
		adapter,
		query,
		capabilities: {
			hasSearchControl: controls.length > 0,
			hasSearchInput: true,
			canOpenResult: resultEntries.some((entry) => entry.clickable),
		},
		searchControl: usedControl
			? {
				label: usedControl.label,
				selector: selectorFor(usedControl.element),
				score: usedControl.score,
			}
			: null,
		input: {
			label: searchInput.label,
			selector: selectorFor(searchInput.element),
		},
		resultCount: results.length,
		totalResultCount,
		results,
		openedResult,
		url: location.href,
		title: document.title,
	};
}

async function collectConsoleEvents(tabId, options = {}) {
	const durationMs = clampNumber(options.durationMs, 3000, { min: 0, max: 60000 });
	const maxEntries = clampNumber(options.maxEntries, 50, { min: 1, max: 500 });

	return await withDebugger(tabId, async ({ send }) => {
		const entries = [];
		const seen = new Set();

		const pushEntry = (entry) => {
			const normalized = {
				kind: entry.kind || "console",
				level: entry.level || "info",
				type: entry.type || entry.kind || "console",
				text: truncateText(entry.text || "", 2000),
				url: entry.url || "",
				lineNumber: typeof entry.lineNumber === "number" ? entry.lineNumber : undefined,
				timestamp: typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
			};
			const signature = JSON.stringify([
				normalized.kind,
				normalized.level,
				normalized.type,
				normalized.text,
				normalized.url,
				normalized.lineNumber,
			]);
			if (seen.has(signature)) return;
			seen.add(signature);
			entries.push(normalized);
			if (entries.length > maxEntries) entries.shift();
		};

		const onEvent = (source, method, params = {}) => {
			if (source.tabId !== tabId) return;

			if (method === "Runtime.consoleAPICalled") {
				const firstFrame = params.stackTrace?.callFrames?.[0];
				pushEntry({
					kind: "console",
					level: params.type || "log",
					type: params.type || "log",
					text: (params.args || []).map(remoteObjectToText).join(" ") || "(no arguments)",
					url: firstFrame?.url || "",
					lineNumber: typeof firstFrame?.lineNumber === "number" ? firstFrame.lineNumber + 1 : undefined,
					timestamp: Date.now(),
				});
				return;
			}

			if (method === "Runtime.exceptionThrown") {
				const details = params.exceptionDetails || {};
				const firstFrame = details.stackTrace?.callFrames?.[0];
				pushEntry({
					kind: "exception",
					level: "error",
					type: "exception",
					text: details.exception?.description || details.text || "Exception thrown",
					url: details.url || firstFrame?.url || "",
					lineNumber:
						typeof details.lineNumber === "number"
							? details.lineNumber + 1
							: typeof firstFrame?.lineNumber === "number"
								? firstFrame.lineNumber + 1
								: undefined,
					timestamp: Date.now(),
				});
				return;
			}

			if (method === "Log.entryAdded") {
				const entry = params.entry || {};
				pushEntry({
					kind: "logEntry",
					level: entry.level || "info",
					type: entry.source || "log",
					text: entry.text || "",
					url: entry.url || "",
					lineNumber: typeof entry.lineNumber === "number" ? entry.lineNumber + 1 : undefined,
					timestamp: typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
				});
			}
		};

		debuggerApi.onEvent.addListener(onEvent);
		try {
			await send("Runtime.enable");
			await send("Log.enable");
			await send("Page.enable");

			if (options.reload) {
				await send("Page.reload", { ignoreCache: Boolean(options.ignoreCache) });
			}

			await delay(durationMs);
			return entries.sort((a, b) => a.timestamp - b.timestamp);
		} finally {
			debuggerApi.onEvent.removeListener(onEvent);
		}
	});
}

async function collectNetworkEvents(tabId, options = {}) {
	const durationMs = clampNumber(options.durationMs, 4000, { min: 0, max: 60000 });
	const maxEntries = clampNumber(options.maxEntries, 100, { min: 1, max: 1000 });
	const bodyMaxEntries = clampNumber(options.bodyMaxEntries, 3, { min: 1, max: 20 });
	const bodyMaxChars = clampNumber(options.bodyMaxChars, 4000, { min: 100, max: 200000 });
	const includeRequestHeaders = Boolean(options.includeRequestHeaders);
	const includeResponseHeaders = Boolean(options.includeResponseHeaders);
	const includeBodies = Boolean(options.includeBodies);
	const matchUrlContains =
		typeof options.matchUrlContains === "string" && options.matchUrlContains.trim()
			? options.matchUrlContains.toLowerCase()
			: undefined;
	const onlyFailures = Boolean(options.onlyFailures);

	return await withDebugger(tabId, async ({ send }) => {
		const records = new Map();
		const archived = [];

		const createRecord = (requestId) => ({
			requestId,
			url: "",
			method: "GET",
			resourceType: "other",
			initiatorType: "",
			failed: false,
			finished: false,
			requestHeaders: undefined,
			responseHeaders: undefined,
		});

		const cloneRecord = (record) => ({
			...record,
			requestHeaders: record.requestHeaders ? { ...record.requestHeaders } : undefined,
			responseHeaders: record.responseHeaders ? { ...record.responseHeaders } : undefined,
		});

		const archiveRecord = (record) => {
			archived.push(cloneRecord(record));
			if (archived.length > maxEntries * 2) archived.shift();
		};

		const getRecord = (requestId) => {
			const existing = records.get(requestId);
			if (existing) return existing;
			const created = createRecord(requestId);
			records.set(requestId, created);
			return created;
		};

		const onEvent = (source, method, params = {}) => {
			if (source.tabId !== tabId) return;

			if (method === "Network.requestWillBeSent") {
				if (params.redirectResponse) {
					const previous = records.get(params.requestId);
					if (previous) {
						previous.status = params.redirectResponse.status;
						previous.statusText = params.redirectResponse.statusText;
						previous.mimeType = params.redirectResponse.mimeType;
						previous.fromDiskCache = Boolean(params.redirectResponse.fromDiskCache);
						previous.fromServiceWorker = Boolean(params.redirectResponse.fromServiceWorker);
						if (includeResponseHeaders) {
							previous.responseHeaders = normalizeHeaders(params.redirectResponse.headers);
						}
						previous.finished = true;
						previous.redirectedTo = params.request?.url || "";
						archiveRecord(previous);
					}
				}

				const record = createRecord(params.requestId);
				record.url = params.request?.url || "";
				record.method = params.request?.method || "GET";
				record.resourceType = params.type || "other";
				record.initiatorType = params.initiator?.type || "";
				record.startTime = typeof params.timestamp === "number" ? params.timestamp : undefined;
				record.redirectedFrom = params.redirectResponse?.url || undefined;
				if (includeRequestHeaders) {
					record.requestHeaders = normalizeHeaders(params.request?.headers);
				}
				records.set(params.requestId, record);
				return;
			}

			if (method === "Network.responseReceived") {
				const record = getRecord(params.requestId);
				record.url = record.url || params.response?.url || "";
				record.resourceType = params.type || record.resourceType;
				record.status = params.response?.status;
				record.statusText = params.response?.statusText;
				record.mimeType = params.response?.mimeType;
				record.fromDiskCache = Boolean(params.response?.fromDiskCache);
				record.fromServiceWorker = Boolean(params.response?.fromServiceWorker);
				if (includeResponseHeaders) {
					record.responseHeaders = normalizeHeaders(params.response?.headers);
				}
				return;
			}

			if (method === "Network.loadingFinished") {
				const record = getRecord(params.requestId);
				record.finished = true;
				record.endTime = typeof params.timestamp === "number" ? params.timestamp : undefined;
				return;
			}

			if (method === "Network.loadingFailed") {
				const record = getRecord(params.requestId);
				record.failed = true;
				record.finished = true;
				record.errorText = params.errorText;
				record.canceled = Boolean(params.canceled);
				record.endTime = typeof params.timestamp === "number" ? params.timestamp : undefined;
			}
		};

		debuggerApi.onEvent.addListener(onEvent);
		try {
			await send("Network.enable");
			await send("Page.enable");
			if (options.reload) {
				await send("Page.reload", { ignoreCache: Boolean(options.ignoreCache) });
			}
			await delay(durationMs);

			const allRecords = [...archived, ...records.values()]
				.sort((a, b) => (a.startTime || 0) - (b.startTime || 0))
				.map(cloneRecord);

			let selectedRecords = allRecords;
			if (matchUrlContains) {
				selectedRecords = selectedRecords.filter((record) =>
					String(record.url || "").toLowerCase().includes(matchUrlContains),
				);
			}
			if (onlyFailures) {
				selectedRecords = selectedRecords.filter((record) => record.failed);
			}
			selectedRecords = selectedRecords.slice(-maxEntries);

			if (includeBodies) {
				let bodyCandidates = selectedRecords.filter((record) => {
					if (record.failed) return false;
					if (onlyFailures) return false;
					if (typeof record.status === "number" && [101, 204, 205, 304].includes(record.status)) return false;
					if (!record.finished) return false;
					if (!isTextualMimeType(record.mimeType, record.url)) return false;
					return true;
				});

				bodyCandidates = bodyCandidates
					.sort((a, b) => {
						const priority = (record) => {
							switch (String(record.resourceType || "").toLowerCase()) {
								case "document":
									return 5;
								case "xhr":
								case "fetch":
									return 4;
								case "stylesheet":
									return 3;
								case "script":
									return 2;
								default:
									return 1;
							}
						};
						return priority(b) - priority(a) || (b.startTime || 0) - (a.startTime || 0);
					})
					.slice(0, bodyMaxEntries);

				for (const record of bodyCandidates) {
					try {
						const bodyPayload = await send("Network.getResponseBody", { requestId: record.requestId });
						record.responseBody = formatResponseBodyPayload(bodyPayload, record.mimeType, bodyMaxChars);
					} catch (error) {
						record.responseBodyError = error?.message || String(error);
					}
				}
			}

			return selectedRecords.map((record) => ({
				requestId: record.requestId,
				url: record.url,
				method: record.method,
				resourceType: record.resourceType,
				initiatorType: record.initiatorType,
				status: record.status,
				statusText: record.statusText,
				mimeType: record.mimeType,
				failed: record.failed,
				errorText: record.errorText,
				canceled: record.canceled,
				fromDiskCache: record.fromDiskCache,
				fromServiceWorker: record.fromServiceWorker,
				redirectedFrom: record.redirectedFrom,
				redirectedTo: record.redirectedTo,
				requestHeaders: includeRequestHeaders ? record.requestHeaders : undefined,
				responseHeaders: includeResponseHeaders ? record.responseHeaders : undefined,
				responseBody: record.responseBody,
				responseBodyError: record.responseBodyError,
				durationMs:
					typeof record.startTime === "number" && typeof record.endTime === "number"
						? Math.max(0, Math.round((record.endTime - record.startTime) * 1000))
						: undefined,
			}));
		} finally {
			debuggerApi.onEvent.removeListener(onEvent);
		}
	});
}

async function handleCommand(name, args = {}) {
	const commandStartedAt = Date.now();
	addTidyListeners();
	try {
		return await handleCommandInner(name, args);
	} finally {
		const elapsedMs = Date.now() - commandStartedAt;
		if (elapsedMs > 500) log("slow command", name, `${elapsedMs}ms`);
	}
}

async function handleCommandInner(name, args = {}) {
	switch (name) {
		case "ping": {
			return {
				pong: true,
				extensionVersion: chrome.runtime.getManifest().version,
				runtimeRevision: ONHAND_EXTENSION_RUNTIME_REVISION,
				state: await snapshotState(),
			};
		}
		case "list_tabs":
		case "get_state": {
			return await snapshotState(args);
		}
		case "search_linked_pdf_corpus": {
			const commandStartedAt = Date.now();
			const overallTimeoutMs = Number(args.overallTimeoutMs) > 0
				? Math.max(100, Math.min(120000, Number(args.overallTimeoutMs)))
				: 30000;
			const remainingOverallMs = () => Math.max(0, overallTimeoutMs - (Date.now() - commandStartedAt));
			const tab = await resolveReadTargetTab(args);
			const linkScrape = withTabCommand(tab.id, async () => {
				const collect = pageFunctionCall(collectPdfLinksInPage, { limit: 100 });
				return await evaluateInTab(tab.id, collect.expression, collect.options);
			});
			const links = await withOperationTimeout(linkScrape, Math.max(100, remainingOverallMs()), "PDF corpus search deadline exceeded");
			if (args.linksOnly === true) return { tab: simplifyTab(tab), linkedPdfCount: Array.isArray(links) ? links.length : 0 };
			// Only DOM access belongs under the serialized 15-second tab-command
			// budget. Corpus fetch, parse, and ranking can legitimately take longer
			// and do not hold page or debugger state after the link scrape finishes.
			const corpus = await searchPdfCorpus({
				sources: Array.isArray(links) ? links : [],
				evidenceSlots: Array.isArray(args.evidenceSlots) ? args.evidenceSlots : [],
				maxSources: args.maxSources,
				maxMatchesPerSlot: args.maxMatchesPerSlot,
				concurrency: args.concurrency,
				overallTimeoutMs: Math.max(100, remainingOverallMs()),
				privateWindow: tab.incognito === true,
			});
			if (!corpus.readableSourceCount && corpus.failures?.length) {
				console.warn("Onhand linked-PDF corpus search could not read any sources", corpus.failures.slice(0, 4));
			}
			return {
				tab: simplifyTab(tab),
				linkedPdfCount: Array.isArray(links) ? links.length : 0,
				corpus,
			};
		}
		case "activate_tab": {
			const tab = await resolveTargetTab(args, { loadsTab: true });
			const focusedTab = await focusTab(tab.id);
			return {
				tab: simplifyTab(focusedTab),
			};
		}
			case "close_scaffolding_tabs": {
				const requested = (Array.isArray(args.tabIds) ? args.tabIds : [])
					.map((id) => Number(id))
					.filter((id) => Number.isFinite(id) && id > 0);
				const closedTabIds = [];
				for (const tabId of requested.slice(0, 20)) {
					try {
						const tab = await chrome.tabs.get(tabId);
						// Never close a tab the user is looking at, wherever it is.
						if (!tab || tab.active) continue;
						await chrome.tabs.remove(tabId);
						closedTabIds.push(tabId);
					} catch {}
				}
				return { closedTabIds, closedCount: closedTabIds.length };
			}
			case "navigate": {
				// A link that says it downloads, and answers with a PDF, goes straight
				// to Onhand's viewer: sending a tab there first would only put a copy
				// of the file in the reader's Downloads.
				if (isDownloadLinkUrl(args.url) && (await probeAddressIsPdf(args.url)) === true) {
					return await openSavedAddressAfterNavigation(args, null, true);
				}
				const navigation = await navigateBrowser(args);
				if (navigation.savedAddress) return await openSavedAddressAfterNavigation(args, navigation);
				const probeError = await probeTabScriptable(navigation.tab?.id);
				const blocked = classifyBlockedNavigation(navigation.tab, probeError, navigation.addressFailed);
				const onhandPdfViewer = await mountOnhandPdfViewerForBackgroundPdf(navigation, blocked, args.pdfWait);
				return {
					tab: simplifyTab(navigation.tab),
					navigation: {
						createdNewTab: navigation.createdNewTab,
						reusedExistingTab: navigation.reusedExistingTab,
						...(onhandPdfViewer ? { onhandPdfViewer } : {}),
					},
					...(blocked ? { blocked } : {}),
				};
			}
			case "open_pdf_in_onhand_viewer": {
				// Managed Live can call this before the normal agent's PDF preflight.
				// Reuse a native PDF too, not only an already-mounted Onhand viewer.
				let targetArgs = args;
				if (shouldDetachPdfViewerOpenFromSourceTab(args)) {
					const existingTab = await findExistingPdfViewerTab(args.pdfUrl, args.windowId);
					if (existingTab) targetArgs = { ...args, tabId: existingTab.id, newTab: false };
				}
				// A pdfUrl-only newTab open has no meaningful source tab: resolving
				// one falls back to whatever tab is active, so the whole open (PDF
				// load + viewer install) must finish inside that unrelated tab's
				// command budget while selection/page probes aim at it. Give the
				// PDF its own tab up front and serialize there instead.
				if (shouldDetachPdfViewerOpenFromSourceTab(targetArgs)) {
					const detachedTab = await chrome.tabs.create({
						active: args.active !== false,
						...(typeof args.windowId === "number" ? { windowId: args.windowId } : {}),
					});
					const openTimeoutMs = Math.max(
						clampNumber(args.timeoutMs, 15000, { min: 100, max: 120000 }) * 2 + 5000,
						ONHAND_PDF_VIEWER_SLOW_SITE_READY_TIMEOUT_MS + TAB_COMMAND_TIMEOUT_MS,
					);
					return await withTabCommand(detachedTab.id, async () => {
						try {
							return await openPdfInOnhandViewer({
								...args,
								tabId: detachedTab.id,
								newTab: false,
								detachedNewTab: true,
								disableSelectionHandoff: true,
							});
						} catch (error) {
							const currentTab = await chrome.tabs.get(detachedTab.id).catch(() => detachedTab);
							const blocked = classifyBlockedNavigation(currentTab, error);
							if (blocked) throw new Error(`The PDF tab is blocked before it can load. ${blocked.detail}`);
							throw error;
						}
					}, openTimeoutMs);
				}
				const openStartedAt = Date.now();
				// Asked again about a tab that was just found still waiting on its
				// site: say so now, before another wait for it to load.
				if (typeof targetArgs.tabId === "number") {
					const namedTab = await chrome.tabs.get(targetArgs.tabId).catch(() => null);
					if (pdfTabLoadGaveUpRecently(namedTab, targetArgs)) throw new Error(TAB_STILL_LOADING_MESSAGE);
				}
				const tab = await resolveTargetTab(targetArgs);
				if (pdfTabLoadGaveUpRecently(tab, targetArgs)) throw new Error(TAB_STILL_LOADING_MESSAGE);
				// Each step inside has its own limit; this one only has to outlast
				// a viewer that is waiting for a slow site to send the file.
				return await withTabCommand(tab.id, async () => {
					try {
						return await openPdfInOnhandViewer({ ...targetArgs, tabId: tab.id, openStartedAt });
					} catch (error) {
						const blocked = classifyBlockedNavigation(tab, error);
						if (blocked) throw new Error(`The PDF tab is blocked before it can load. ${blocked.detail}`);
						throw error;
					}
					// An open that is not about the address this tab is waiting on
					// (a PDF named for a new tab) still runs.
				}, ONHAND_PDF_VIEWER_SLOW_SITE_READY_TIMEOUT_MS + TAB_COMMAND_TIMEOUT_MS, { allowStuckPendingTab: !pdfOpenConcernsPendingTab(tab, targetArgs) });
			}
		case "get_cookies": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const cookies = await getCookiesForTab(tab.id);
				return {
					tab: simplifyTab(tab),
					cookies,
				};
			});
		}
		case "run_js": {
			// Also the runtime's own channel for scripts it builds (scroll restore,
			// replay). In Firefox the model-facing browser_run_js tool is never
			// offered (RUNTIME_JS_ALLOWED), so only those reach this command there.
			if (typeof args.expression !== "string" || !args.expression.trim()) {
				throw new Error("run_js requires a non-empty 'expression'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				let result;
				try {
					result = await evaluateInTab(tab.id, args.expression);
				} catch (error) {
					if (isUnreadableTabError(tab, error)) throw createUnreadableTabError(tab, error);
					throw error;
				}
				return {
					tab: simplifyTab(tab),
					result,
				};
			});
		}
		case "get_dom": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				let outerHTML;
				try {
					outerHTML = await getDomOuterHtml(tab.id);
				} catch (error) {
					if (isUnreadableTabError(tab, error)) throw createUnreadableTabError(tab, error);
					throw error;
				}
				return {
					tab: simplifyTab(tab),
					outerHTML,
				};
			});
		}
		case "extract_content": {
			const tab = await resolveReadTargetTab(args);
			return await readWhilePageGrows(tab.id, args.maxChars || PAGE_READ_MODEL_CHARS, () => withTabCommand(tab.id, async () => {
				let content;
				try {
					const read = pageFunctionCall(extractReadableContentInPage, { maxChars: args.maxChars, query: args.query, startBlock: args.startBlock });
					content =
						(await extractGoogleDocsTextExportForTab(tab, { maxChars: args.maxChars, startBlock: args.startBlock })) ||
						(await evaluateInTab(tab.id, read.expression, read.options));
					// The end of a document can be a few words, or nothing. A search of
					// the tab's frames for more would bring back its first part.
					if (!(content?.source === "google-docs-export" && content.startBlock > 0)) {
						content = await maybeGetDebuggerFrameReadableContent(tab, content, {
							maxChars: args.maxChars,
							query: args.query,
						});
					}
				} catch (error) {
					if (isUnreadableTabError(tab, error)) content = unsupportedTabPayload(tab, error);
					else throw error;
				}
				const searchResults = await searchResultLinksForTab(tab);
				const collapsedLinks = args.startBlock ? null : await collapsedSectionLinksForTab(tab);
				const found = { ...leftOutNote(tab.id), ...(searchResults ? { searchResults } : {}), ...(collapsedLinks ? { collapsedLinks } : {}) };
				return {
					tab: simplifyTab(tab),
					content: content && typeof content === "object" ? { ...content, ...found } : content,
				};
			}));
		}
		case "textbook_search": {
			if (typeof args.query !== "string" || !args.query.trim()) {
				throw new Error("textbook_search requires a non-empty 'query'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				let search;
				const targetTab =
					args.waitForLoad === false
						? tab
						: await waitForTabComplete(
							tab.id,
							clampNumber(args.loadTimeoutMs, 12000, { min: 500, max: 60000 }),
						);
				try {
					const searchTimeoutMs = clampNumber(args.timeoutMs, 3500, { min: 800, max: 8000 });
					const readyTimeoutMs = clampNumber(args.readyTimeoutMs, 10000, { min: 0, max: 20000 });
					const evaluationTimeoutMs = searchTimeoutMs + readyTimeoutMs + 2500;
					const searchCall = pageFunctionCall(searchTextbookReaderInPage, {
						query: args.query,
						maxResults: args.maxResults,
						openResult: args.openResult,
						resultIndex: args.resultIndex,
						timeoutMs: searchTimeoutMs,
						readyTimeoutMs,
						knownReader: isLikelyOnlineTextbookReaderTab(targetTab),
					});
					search = await evaluateInTab(targetTab.id, searchCall.expression, { ...searchCall.options, timeoutMs: evaluationTimeoutMs });
				} catch (error) {
					if (isUnreadableTabError(tab, error)) throw createUnreadableTabError(tab, error);
					throw error;
				}
				return {
					tab: simplifyTab(await chrome.tabs.get(targetTab.id)),
					search,
				};
			});
		}
		case "highlight_text": {
			if (typeof args.text !== "string" || !args.text.trim()) {
				throw new Error("highlight_text requires a non-empty 'text'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				if (!args.pdfAnchor && isGoogleDocsDocumentUrl(tab.url)) {
					return await highlightGoogleDocsViaPdfViewer(tab, args);
				}
				// A PDF still in the browser's own viewer (opened before Onhand
				// touched it) gets Onhand's viewer, as PDF reads already do.
				const place = () => runPdfViewerToolkitMethod(tab, "highlightText", args.text, {
					occurrence: args.occurrence,
					clearExisting: args.clearExisting,
					scrollIntoView: args.scrollIntoView,
					exactOnly: args.exactOnly,
					allowApproximate: args.allowApproximate,
					reuseExisting: args.reuseExisting,
					searchOnce: args.searchOnce,
					pdfAnchor: args.pdfAnchor,
					anchor: args.anchor,
					...pageMoveForTab(args.pageMove, tab),
				});
				const annotation = await place().catch(async (error) => {
					if (!/No visible text matched/i.test(String(error?.message || error)) || !(await waitForRestOfPage(tab.id, args.exactOnly))) throw error;
					return await place();
				}).catch((error) => {
					if (error instanceof Error && leftOutNote(tab.id).unfinished && /^No visible text matched/.test(error.message)) error.message += "\nA part of this page did not answer in time, so the text may be in it.";
					throw error;
				});
				return {
					tab: simplifyTab(tab),
					annotation,
				};
			}, args.pdfWait && isGoogleDocsDocumentUrl(tab.url) ? ONHAND_PDF_VIEWER_SLOW_SITE_READY_TIMEOUT_MS + TAB_COMMAND_TIMEOUT_MS : undefined);
		}
		case "show_note": {
			if (typeof args.annotationId !== "string" || !args.annotationId.trim()) {
				throw new Error("show_note requires a non-empty 'annotationId'");
			}
			if (typeof args.note !== "string" || !args.note.trim()) {
				throw new Error("show_note requires a non-empty 'note'");
			}
			const tab = await googleDocsMarkTab(await resolveTargetTab(args), args);
			return await withTabCommand(tab.id, async () => {
				// framed: the note may quote another tab (an outside app wrote it),
				// so its title and text must not be readable by this page. They go
				// to Onhand's own frame; the page gets an empty card around it.
				const frame = args.framed === true ? await createNoteFrame(tab.id, args.note, args.label) : null;
				let note;
				try {
					note = await runPageToolkitMethod(tab.id, "showNote", args.annotationId, frame ? "" : args.note, {
						label: frame ? "" : args.label,
						scrollIntoView: args.scrollIntoView,
						block: args.block,
						...(frame ? { frame } : {}),
						...pageMoveForTab(args.pageMove, tab),
					});
				} catch (error) {
					if (frame) await chrome.storage.session.remove(`${NOTE_FRAME_STORAGE_PREFIX}${frame.token}`).catch(() => {});
					throw error;
				}
				if (frame && note && typeof note === "object") {
					note.text = args.note.trim().slice(0, 500);
					note.label = String(args.label || "").replace(/\s+/g, " ").trim() || "Onhand";
				}
				return {
					tab: simplifyTab(tab),
					note,
				};
			});
		}
		case "reopen_onhand_pdf_viewer": {
			// Internal session-restore command (no browser_* tool maps here, so the
			// model cannot reach it): reopen the Onhand viewer for a previously
			// annotated source recorded in the session. Trusting the stored URL is
			// what lets citation clicks revive a closed local-file viewer without
			// routing file:// through browser_navigate.
			const requestedViewerUrl = String(args.viewerUrl || "").trim();
			const requestedPdfUrl = String(args.pdfUrl || "").trim();
			let viewerUrl = "";
			if (requestedViewerUrl) {
				if (!isOwnExtensionPdfViewerUrl(requestedViewerUrl)) {
					throw new Error("reopen_onhand_pdf_viewer only accepts Onhand's own viewer URLs.");
				}
				viewerUrl = requestedViewerUrl;
			} else if (requestedPdfUrl && (isFileUrl(requestedPdfUrl) || isLikelyPdfResourceUrl(requestedPdfUrl))) {
				viewerUrl = buildOnhandPdfViewerUrl(requestedPdfUrl);
			}
			if (!viewerUrl) throw new Error("reopen_onhand_pdf_viewer requires a viewerUrl or pdfUrl.");
			const sourcePdfUrl = extractPdfSourceUrlFromViewerLikeUrl(viewerUrl) || requestedPdfUrl;
			// Without file access (always on Firefox), the viewer asks the reader
			// to choose the local file again.
			if (isFileUrl(sourcePdfUrl)) grantOnhandPdfViewerFileSource(sourcePdfUrl);
			let created = await chrome.tabs.create({
				url: isHttpsUrl(sourcePdfUrl) ? "about:blank" : viewerUrl,
				active: args.active !== false,
			});
			if (isHttpsUrl(sourcePdfUrl)) {
				grantOnhandPdfViewerCredentialedSource(created.id, sourcePdfUrl);
				created = await chrome.tabs.update(created.id, { url: viewerUrl });
			}
			const timeoutMs = clampNumber(args.timeoutMs, 20000, { min: 100, max: 120000 });
			const viewerReady = await safeWaitForInlineOnhandPdfViewerReady(created.id, timeoutMs, sourcePdfUrl);
			return {
				tab: simplifyTab(await chrome.tabs.get(created.id)),
				viewerUrl,
				pdfUrl: sourcePdfUrl,
				viewerReady,
				opened: true,
			};
		}
		case "scroll_to_annotation": {
			if (typeof args.annotationId !== "string" || !args.annotationId.trim()) {
				throw new Error("scroll_to_annotation requires a non-empty 'annotationId'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const annotation = await runPageToolkitMethod(tab.id, "scrollToAnnotation", args.annotationId, {
					block: args.block,
					target: args.target,
					...pageMoveForTab(args.pageMove, tab),
				});
				return {
					tab: simplifyTab(tab),
					annotation,
				};
			});
		}
		case "capture_state": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				if (isGoogleDocsDocumentUrl(tab.url)) {
					return {
						tab: simplifyTab(tab),
						page: googleDocsCaptureStatePayload(tab),
					};
				}
				const page = await fillFramedNoteText(await runPageToolkitMethod(tab.id, "captureState"));
				return {
					tab: simplifyTab(tab),
					page,
				};
			});
		}
		case "get_visible_text": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				if (isGoogleDocsDocumentUrl(tab.url)) {
					const content = await extractGoogleDocsTextExportForTab(tab, { maxChars: args.maxChars });
					return {
						tab: simplifyTab(tab),
						visible: googleDocsVisibleTextPayloadFromExport(tab, content, {
							maxChars: args.maxChars,
							maxBlocks: args.maxBlocks,
						}),
					};
				}
				const visible = await runPageToolkitMethod(tab.id, "getVisibleText", {
					maxChars: args.maxChars,
					maxBlocks: args.maxBlocks,
				});
				const searchResults = await searchResultLinksForTab(tab);
				const collapsedLinks = await collapsedSectionLinksForTab(tab);
				const found = { ...leftOutNote(tab.id), ...(searchResults ? { searchResults } : {}), ...(collapsedLinks ? { collapsedLinks } : {}) };
				return {
					tab: simplifyTab(tab),
					visible: visible && typeof visible === "object" ? { ...visible, ...found } : visible,
				};
			});
		}
		case "pdf_restore_scroll": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const payload = {
					command: "page-toolkit-method",
					methodName: "restoreScrollPosition",
					args: [{ scrollX: args.scrollX, scrollY: args.scrollY }],
				};
				let scroll;
				try {
					scroll = await callOnhandPdfViewerFrameViaRuntimePort(tab.id, payload, "No Onhand PDF viewer runtime port found");
				} catch {
					scroll = await callOnhandPdfViewerFrameViaBridge(tab.id, payload, "Could not restore the Onhand PDF viewer reading position.");
				}
				return { tab: simplifyTab(tab), scroll };
			});
		}
		case "pdf_search": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const search = await runPdfViewerToolkitMethod(tab, "searchPdf", {
					query: args.query,
					text: args.text,
					// Other wordings to search in the same call.
					queries: Array.isArray(args.alsoSearch) ? args.alsoSearch : Array.isArray(args.queries) ? args.queries : undefined,
					maxMatches: args.maxMatches,
					limit: args.limit,
					maxContextChars: args.maxContextChars,
					// exactOnly: the phrase itself or nothing. passagesOnly: rank
					// passages by the words, from minPageNumber on.
					exactOnly: args.exactOnly === true,
					passagesOnly: args.passagesOnly === true,
					minPageNumber: args.minPageNumber,
				});
				return {
					tab: simplifyTab(tab),
					search,
				};
			});
		}
		case "pdf_find_citation": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				// findCitation lives only in the Onhand viewer, so go straight
				// to the viewer executors instead of the generic page toolkit.
				const payload = {
					command: "page-toolkit-method",
					methodName: "findCitation",
					args: [{ reference: args.reference ?? args.label ?? args.query }],
				};
				let citation;
				try {
					citation = await callOnhandPdfViewerFrameViaRuntimePort(tab.id, payload, "No Onhand PDF viewer runtime port found");
				} catch {
					citation = await callOnhandPdfViewerFrameViaBridge(
						tab.id,
						payload,
						"Citation lookup needs the Onhand PDF viewer. Open the PDF with browser_open_pdf_in_onhand_viewer first.",
					);
				}
				return {
					tab: simplifyTab(tab),
					citation,
				};
			});
		}
		case "pdf_read_pages": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const pages = await runPdfViewerToolkitMethod(tab, "readPdfPages", {
					pages: args.pages,
					page: args.page,
					pageNumber: args.pageNumber,
					startPage: args.startPage,
					endPage: args.endPage,
					maxPages: args.maxPages,
					maxChars: args.maxChars,
				});
				return {
					tab: simplifyTab(tab),
					pages,
				};
			});
		}
		case "pdf_jump_to_page": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const jumpArgs = {
					pageNumber: args.pageNumber,
					page: args.page,
					text: args.text,
					occurrence: args.occurrence,
					pdfAnchor: args.pdfAnchor,
				};
				let jump = null;
				if (String(args.pdfAnchor?.viewer || "").toLowerCase() === "onhand-pdf-viewer") {
					try {
						jump = await withOperationTimeout(
							executePageToolkitMethodViaOnhandPdfViewerFrame(tab.id, "jumpToPdfPage", [jumpArgs], await getPageToolkitOptions(tab)),
							PDF_READER_FRAME_EXECUTION_TIMEOUT_MS,
							"Onhand PDF viewer frame toolkit timed out: jumpToPdfPage",
						);
					} catch (frameError) {
						if (!isMissingOnhandPdfViewerFrameError(frameError)) throw frameError;
					}
				}
				if (!jump) {
					jump = await runPageToolkitMethod(tab.id, "jumpToPdfPage", jumpArgs);
				}
				return {
					tab: simplifyTab(tab),
					jump,
				};
			});
		}
		case "pdf_capture_page_image": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const image = await runPdfViewerToolkitMethod(tab, "capturePdfPageImage", {
					pageNumber: args.pageNumber,
					page: args.page,
					format: args.format,
					quality: args.quality,
				});
				return {
					tab: simplifyTab(tab),
					...image,
				};
			});
		}
		case "get_visible_region_image": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const image = await getVisibleRegionSnapshot(tab.id, args);
				const data = typeof image.dataUrl === "string" && image.dataUrl.includes(",") ? image.dataUrl.split(",")[1] : "";
				return {
					tab: simplifyTab(image.tab),
					dataUrl: image.dataUrl,
					data,
					mimeType: image.mimeType,
					method: image.method,
					label: image.label,
					region: image.region,
					viewport: image.viewport,
					capturedAt: image.capturedAt,
				};
			});
		}
		case "get_selection": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				let pageSelection;
				try {
					pageSelection = await runPageToolkitMethod(tab.id, "getSelectionInfo");
				} catch (error) {
					if (!isRestrictedScriptingError(error) || !isLikelyNativeChromePdfSelectionTab(tab)) throw error;
					pageSelection = {
						surface: "pdf",
						viewer: "chrome-pdf-viewer",
						source: "native-chrome-pdf-viewer-restricted-main-frame",
						hasSelection: false,
						text: "",
						mainFrameSelectionError: error?.message || String(error),
					};
					}
					// Onhand's viewer covers the tab and has said what is selected in
					// it. The readers below look for a selection underneath, through
					// the debugger and the clipboard, and cost every question about
					// an open PDF half a second.
					if (pageSelection?.viewer === "onhand-pdf-viewer") return { tab: simplifyTab(tab), selection: pageSelection };
					let selection = await maybeGetGoogleScholarReaderSelection(tab, pageSelection);
					selection = await maybeGetNativeChromePdfViewerSelection(tab, selection);
					selection = await maybeGetBrowserClipboardPdfSelection(tab, selection);
					selection = await maybeGetGoogleDocsClipboardSelection(tab, selection);
					selection = await maybeGetDebuggerFrameSelection(tab, selection);
					return {
						tab: simplifyTab(tab),
						selection,
					};
				});
			}
		case "get_viewport_headings": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				if (isGoogleDocsDocumentUrl(tab.url)) {
					const content = await extractGoogleDocsTextExportForTab(tab, { maxChars: 2000 });
					return {
						tab: simplifyTab(tab),
						headings: googleDocsViewportHeadingsPayloadFromExport(tab, content, {
							maxHeadings: args.maxHeadings,
						}),
					};
				}
				const headings = await runPageToolkitMethod(tab.id, "getViewportHeadings", {
					maxHeadings: args.maxHeadings,
				});
				return {
					tab: simplifyTab(tab),
					headings,
				};
			});
		}
		// The open page and page count of a PDF in the Onhand viewer, standalone
		// or inline in the PDF's own tab, for voice page commands. Other tabs
		// report no page. The runtime-port lookup is a map read, so it is tried
		// on any tab; the script bridge only on viewer URLs.
		case "pdf_page_status": {
			const tab = await resolveReadTargetTab(args);
			const statusCommand = { command: "status" };
			for (const readStatus of [
				() => callOnhandPdfViewerFrameViaRuntimePort(tab.id, statusCommand, "No Onhand PDF viewer runtime port found"),
				...(isOnhandPdfViewerLikeUrl(tab.url) ? [() => callOnhandPdfViewerFrameViaBridge(tab.id, statusCommand, "No Onhand PDF viewer frame context found")] : []),
			]) {
				try {
					const status = await readStatus();
					const pageNumber = normalizePdfPageNumber(status?.pageNumber);
					const pageCount = Number.parseInt(String(status?.pageCountText || "").replace(/[^0-9]/g, ""), 10) || null;
					if (status?.ready && pageNumber) return { tab: simplifyTab(tab), pageNumber, pageCount };
				} catch {}
			}
			return { tab: simplifyTab(tab), pageNumber: null, pageCount: null };
		}
		case "get_scroll_state": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const scroll = await runPageToolkitMethod(tab.id, "getScrollState");
				return {
					tab: simplifyTab(tab),
					scroll,
				};
			});
		}
		case "show_page_notice": {
			// A short message from Onhand in the corner of a page. The words are
			// fixed, chosen by `kind`; only the chat app's name and a count are
			// filled in. Used when highlights saved for the page could not be
			// found on it. It says what happened and where the quote is, and
			// gives no reason: the page may have changed, the app may have
			// reworded the passage, or the words may sit where Onhand cannot mark.
			const tab = await resolveTargetTab(args);
			if (!canRunPageToolkitOnTab(tab)) return { tab: simplifyTab(tab), shown: false };
			const toolkitOptions = await getPageToolkitOptions(tab);
			const app = String(args.app || "").replace(/\s+/g, " ").trim().slice(0, 40);
			const count = Number.isInteger(args.count) && args.count > 1 ? Math.min(args.count, 99) : 1;
			const message =
				args.kind === "passage_not_found"
					? `Onhand could not find ${count > 1 ? `${count} passages` : "the passage"} ${app || "the chat app"} quoted from this page. ${count > 1 ? "The quotes are" : "The quote is"} in Onhand's panel.`
					: "";
			if (!message) throw new Error("show_page_notice requires a known 'kind'");
			const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: showOnhandPageNotice, args: [message, String(toolkitOptions?.theme || "system")] });
			return { tab: simplifyTab(tab), shown: injected?.result === true };
		}
		case "clear_annotations": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const cleared = await runPageToolkitMethod(tab.id, "clearAnnotations");
				return {
					tab: simplifyTab(tab),
					...cleared,
				};
			});
		}
		// Which of a session's earlier highlights and passages this tab still
		// holds (see checkStillShown in the page toolkit). "known: false" means
		// the page could not be asked; the caller then changes nothing. With an
		// answer's "pageMove" the page also says whether a mark placed now could
		// move it ("pageMove": { pageMoved, pageHeld }).
		//
		// The page's own document answers first. An item marked "frame" may
		// have been read or highlighted inside one of the page's frames (a
		// lesson in a course site's frame): when the page's own document lacks
		// it, the frames are asked, and unless every frame answers, such an
		// item comes back "unsure" and is not called gone.
		case "check_still_shown": {
			const items = (Array.isArray(args.items) ? args.items : []).slice(0, 60).map((item) => ({
				key: String(item?.key ?? ""),
				annotationId: String(item?.annotationId || "").trim(),
				pieces: (Array.isArray(item?.pieces) ? item.pieces : []).map((piece) => String(piece || "").slice(0, 400)).filter(Boolean).slice(0, 8),
				frame: item?.frame === true,
			}));
			const tab = await resolveReadTargetTab(args);
			const unknown = { tab: simplifyTab(tab), known: false, items: [] };
			if (!items.length || !canRunPageToolkitOnTab(tab) || isChromeWebStoreUrl(tab.url) || isGoogleDocsDocumentUrl(tab.url) || isOnhandPdfViewerLikeUrl(tab.url)) return unknown;
			return await withTabCommand(tab.id, () =>
				withOperationTimeout(
					(async () => {
						// What a page still arriving lacks may only be late.
						if (await pageArrival(tab.id)) return unknown;
						// By the route every page tool takes. A bare scripting call
						// builds the toolkit with eval, which Chromium refuses to an
						// extension's page scripts: every answer was then "unknown".
						const top = await runPageToolkitMethod(tab.id, "checkStillShown", items, pageMoveForTab(args.pageMove, tab));
						const answers = new Map((Array.isArray(top?.items) ? top.items : []).map((item) => [String(item?.key ?? ""), item]));
						if (!answers.size) return unknown;
						// The reader's place is the page's own document's: its
						// frames are not asked whether the page may move.
						const pageMove = top?.pageMove && typeof top.pageMove === "object" ? { pageMove: { pageMoved: top.pageMove.pageMoved === true, ...(top.pageMove.pageHeld ? { pageHeld: String(top.pageMove.pageHeld).slice(0, 20) } : {}) } } : {};
						// Only what the page's own document holds nothing of: the
						// caller calls nothing else gone.
						const mayBeGone = (item) => !item || (item.marked !== true && Number(item.found) === 0);
						const askFrames = items.filter((item) => item.frame && mayBeGone(answers.get(item.key)));
						if (askFrames.length) {
							const frames = await checkStillShownInFrames(tab.id, askFrames, await getPageToolkitOptions(tab)).catch(() => null);
							for (const item of askFrames) {
								const own = answers.get(item.key) || { key: item.key, marked: false, found: 0, pieces: item.pieces.length };
								const framed = frames?.complete ? frames.items.find((entry) => entry?.key === item.key) : null;
								answers.set(
									item.key,
									framed
										? { key: item.key, marked: own.marked === true || framed.marked === true, found: Math.max(Number(own.found) || 0, Number(framed.found) || 0), pieces: Math.max(Number(own.pieces) || 0, Number(framed.pieces) || 0) }
										: { ...own, unsure: true },
								);
							}
						}
						return { tab: simplifyTab(tab), known: true, items: [...answers.values()], ...pageMove };
					})(),
					STILL_SHOWN_COMMAND_TIMEOUT_MS,
					"Timed out asking the page what it still shows",
				),
			);
		}
		case "remove_annotations": {
			const annotationIds = (Array.isArray(args.annotationIds) ? args.annotationIds : [])
				.map((id) => String(id || "").trim())
				.filter(Boolean);
			if (!annotationIds.length) throw new Error("remove_annotations requires a non-empty 'annotationIds' array");
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const removed = await runPageToolkitMethod(tab.id, "removeAnnotations", annotationIds);
				return {
					tab: simplifyTab(tab),
					...removed,
				};
			});
		}
		case "find_citation": {
			const claim = typeof args.text === "string" ? args.text.trim() : "";
			const reference = typeof args.reference === "string" || typeof args.reference === "number" ? String(args.reference).trim() : "";
			if (!claim && !reference) throw new Error("find_citation requires 'text' (the claim, quoted exactly) or 'reference' (the marker number)");
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => ({
				tab: simplifyTab(tab),
				...(await runPageToolkitMethod(tab.id, "findCitations", claim, { reference })),
			}));
		}
		case "find_elements": {
			if (typeof args.text !== "string" || !args.text.trim()) {
				throw new Error("find_elements requires a non-empty 'text'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const matches = await runPageToolkitMethod(tab.id, "findElementsByText", args.text, {
					interactiveOnly: args.interactiveOnly,
					exact: args.exact,
					includeHidden: args.includeHidden,
					maxResults: args.maxResults,
				});
				return {
					tab: simplifyTab(tab),
					matches,
				};
			});
		}
		case "click": {
			if (typeof args.selector !== "string" || !args.selector.trim()) {
				throw new Error("click requires a non-empty 'selector'");
			}
			const tab = await resolveTargetTab(args);
			return await withPageChange(tab, async () => {
				const clickCall = pageFunctionCall(clickElementInPage, { selector: args.selector });
				const element = await evaluateInTab(tab.id, clickCall.expression, clickCall.options);
				return {
					tab: simplifyTab(tab),
					element,
				};
			});
		}
		case "type_text": {
			if (typeof args.selector !== "string" || !args.selector.trim()) {
				throw new Error("type_text requires a non-empty 'selector'");
			}
			if (typeof args.text !== "string") {
				throw new Error("type_text requires a string 'text'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const typeCall = pageFunctionCall(typeIntoElementInPage, {
					selector: args.selector,
					text: args.text,
					clear: args.clear,
					submit: args.submit,
				});
				const element = await evaluateInTab(tab.id, typeCall.expression, typeCall.options);
				return {
					tab: simplifyTab(tab),
					element,
				};
			});
		}
		case "wait_for_selector": {
			if (typeof args.selector !== "string" || !args.selector.trim()) {
				throw new Error("wait_for_selector requires a non-empty 'selector'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const waitCall = pageFunctionCall(waitForSelectorInPage, {
					selector: args.selector,
					timeoutMs: args.timeoutMs,
					visible: args.visible,
				});
				const element = await evaluateInTab(tab.id, waitCall.expression, waitCall.options);
				return {
					tab: simplifyTab(tab),
					element,
				};
			});
		}
		case "collect_console": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const entries = await collectConsoleEvents(tab.id, args);
				return {
					tab: simplifyTab(tab),
					entries,
				};
			});
		}
		case "collect_network": {
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const entries = await collectNetworkEvents(tab.id, args);
				return {
					tab: simplifyTab(tab),
					entries,
				};
			});
		}
		case "click_text": {
			if (typeof args.text !== "string" || !args.text.trim()) {
				throw new Error("click_text requires a non-empty 'text'");
			}
			const tab = await resolveTargetTab(args);
			return await withPageChange(tab, async () => {
				const result = await runPageToolkitMethod(tab.id, "clickByText", args.text, {
					exact: args.exact,
					includeHidden: args.includeHidden,
					maxResults: args.maxResults,
				});
				return {
					tab: simplifyTab(tab),
					element: result.element,
					matches: result.matches,
				};
			});
		}
		case "type_by_label": {
			if (typeof args.labelText !== "string" || !args.labelText.trim()) {
				throw new Error("type_by_label requires a non-empty 'labelText'");
			}
			if (typeof args.text !== "string") {
				throw new Error("type_by_label requires a string 'text'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const result = await runPageToolkitMethod(tab.id, "typeByLabel", args.labelText, args.text, {
					clear: args.clear,
					submit: args.submit,
					exact: args.exact,
					includeHidden: args.includeHidden,
				});
				return {
					tab: simplifyTab(tab),
					element: result.element,
					matchedBy: result.matchedBy,
					matches: result.matches,
				};
			});
		}
		case "pick_elements": {
			if (typeof args.message !== "string" || !args.message.trim()) {
				throw new Error("pick_elements requires a non-empty 'message'");
			}
			const tab = await resolveTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const selection = await runPageToolkitMethod(tab.id, "pickElements", args.message);
				return {
					tab: simplifyTab(tab),
					selection,
				};
			});
		}
		case "capture_screenshot": {
			const tab = await resolveReadTargetTab(args);
			return await withTabCommand(tab.id, async () => {
				const screenshot = await captureTabScreenshot(tab.id, args);
				// captureVisibleTab takes the tab that is in front by now.
				if (args.bringToFront === false) await requireTabInFront(tab.id);
				return {
					tab: simplifyTab(screenshot.tab),
					dataUrl: screenshot.dataUrl,
					method: screenshot.method,
				};
			});
		}
		case "open_onhand_sidebar": {
			const windowId = await resolveSidebarWindowId(args);
			return await openSidebarForWindow(windowId);
		}
		case "close_onhand_sidebar": {
			const windowId = await resolveSidebarWindowId(args);
			return await closeSidebarForWindow(windowId);
		}
		default:
			throw new Error(`Unknown command: ${name}`);
	}
}

chrome.storage.onChanged.addListener((changes, areaName) => {
	if (areaName !== "local") return;
	if (changes.onhandReviewSnoozes) onhandBrowserRuntime?.invalidateReviewCache();
	if (changes[ONHAND_THEME_STORAGE_KEY]) {
		syncAnnotationThemeInOpenTabs().catch((error) => log("Annotation theme sync after settings change failed", error));
	}
	if (changes[ONHAND_CONTEXT_MENU_STORAGE_KEY]) {
		syncContextMenu().catch((error) => log("Could not update the right-click menu", error?.message || String(error)));
	}
	if (ONHAND_CONNECTOR_SETTING_KEYS.some((key) => changes[key])) {
		syncConnector().catch((error) => log("Could not update the connector", error?.message || String(error)));
	}
});

if (chrome.sidePanel?.onOpened?.addListener) {
	chrome.sidePanel.onOpened.addListener(async (info) => {
		if (typeof info?.windowId === "number") {
			await setSidebarWindowOpen(info.windowId, true);
			await requestSidebarQuickOpen(info.windowId);
			getOnhandBrowserRuntime().trackEvent("sidepanel_opened", { result: "ok" }).catch(() => {});
		}
	});
}

if (chrome.sidePanel?.onClosed?.addListener) {
	chrome.sidePanel.onClosed.addListener(async (info) => {
		if (typeof info?.windowId === "number") {
			await setSidebarWindowOpen(info.windowId, false);
			getOnhandBrowserRuntime().trackEvent("sidepanel_closed", { result: "ok" }).catch(() => {});
		}
	});
}

chrome.runtime.onConnect.addListener((port) => {
	if (port?.name !== ONHAND_PDF_VIEWER_PORT_NAME) return;
	const senderUrl = port?.sender?.url || "";
	const senderOrigin = port?.sender?.origin || "";
	const ownExtensionOrigin = new URL(chrome.runtime.getURL("")).origin;
	const isOwnPdfViewerSender =
		isOwnExtensionPdfViewerUrl(senderUrl) ||
		senderOrigin === ownExtensionOrigin ||
		(port?.sender?.id === chrome.runtime.id && (!senderUrl || senderUrl.startsWith(chrome.runtime.getURL(""))));
	if (!isOwnPdfViewerSender) {
		try {
			port.disconnect();
		} catch {}
		return;
	}
	port.onMessage.addListener((message) => {
		if (message?.type !== "onhand-pdf-viewer-register") return;
		registerOnhandPdfViewerPort(port, message.sourceUrl);
	});
	port.onDisconnect.addListener(() => {
		unregisterOnhandPdfViewerPort(port);
	});
});

const liveInterruptionChecks = new Map();
async function checkLiveInterruption(message) {
	const runtime = getOnhandBrowserRuntime();
	const state = await runtime.getState();
	if (!state.preferences?.liveInterruptionEnabled || state.preferences?.liveDelegation !== "responses"
		|| (message.sessionId !== state.currentSession?.sessionId && message.sessionId !== state.currentSession?.sessionFile)) {
		throw new Error("Interruption checks are not enabled for this conversation.");
	}
	const key = message.sessionId;
	const previous = liveInterruptionChecks.get(key);
	if (previous?.running || Date.now() - (previous?.started || 0) < 500) throw new Error("Interruption check already pending.");
	const check = { started: Date.now(), running: true }; liveInterruptionChecks.set(key, check);
	// Bound bookkeeping across many saved conversations. Never evict a live check.
	for (const [id, entry] of liveInterruptionChecks) if (id !== key && !entry.running) liveInterruptionChecks.delete(id);
	try {
		const credential = await runtime.getOpenAIRealtimeCredential();
		const result = await globalThis.OnhandLiveInterruptions.classify(message.context, credential.apiKey);
		const current = await runtime.getState();
		if (message.sessionId !== current.currentSession?.sessionId && message.sessionId !== current.currentSession?.sessionFile) throw new Error("Voice conversation changed.");
		return result;
	} finally { check.running = false; }
}

async function createLiveCallWithStoredApiKey(browserSdp, options = {}) {
	const sdp = typeof browserSdp === "string" ? browserSdp : "";
	if (sdp.length > 65536 || !sdp.startsWith("v=0") || !/m=audio\s/.test(sdp) || !/m=application\s/.test(sdp)) {
		throw new Error("Browser SDP is missing required audio/data-channel media sections.");
	}
	const runtime = getOnhandBrowserRuntime();
	const credential = await runtime.getOpenAIRealtimeCredential();
	const state = await runtime.getState();
	if (options.sessionId !== state.currentSession?.sessionId && options.sessionId !== state.currentSession?.sessionFile) throw new Error("Voice conversation changed.");
	const responsesConfig = state.preferences?.liveDelegation !== "responses" ? null : await runtime.liveResponses({ operation: "config", sessionId: options.sessionId });
	const createSession = async (decisionsConfig) => {
		const response = await fetch("https://api.openai.com/v1/live/sessions", {
			method: "POST",
			headers: { Authorization: `Bearer ${credential.apiKey}`, "Content-Type": "application/json", "OpenAI-Safety-Identifier": "onhand-browser-extension" },
			body: JSON.stringify({ session: globalThis.OnhandLiveVoice.sessionConfig(state, responsesConfig, decisionsConfig), transport: { type: "webrtc", sdp } }),
			signal: AbortSignal.timeout(30000),
		});
		return { response, result: await response.json().catch(() => null) };
	};
	// Client sessions use Live's native Decisions delegation: Live asks
	// Decisions which spoken page command (if any) a handed-off request is, so
	// Onhand no longer makes that call itself. A key or account that cannot use
	// it (for example, a restricted key without Decisions access) falls back to
	// plain client delegation and Onhand's own routing call.
	const decisionsConfig = responsesConfig || state.preferences?.liveNativeDecisions === false ? null : runtime.voiceCommandDecisionsConfig();
	let { response, result } = await createSession(decisionsConfig);
	let delegation = responsesConfig ? "responses" : decisionsConfig ? "decisions" : "client", nativeDecisionsError = "";
	if (!response.ok && decisionsConfig && response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 429) {
		nativeDecisionsError = String(result?.error?.message || `HTTP ${response.status}`).slice(0, 300);
		({ response, result } = await createSession(null));
		delegation = "client";
	}
	if (!response.ok) {
		const detail = String(result?.error?.message || `HTTP ${response.status}`).slice(0, 600);
		throw new Error(`GPT-Live session setup failed: ${detail}`);
	}
	if (!result?.session?.id || !result?.transport?.sdp) throw new Error("Live returned no session ID or SDP answer.");
	return { sessionId: result.session.id, sdp: result.transport.sdp, model: globalThis.OnhandLiveVoice.MODEL, delegation, nativeDecisionsError };
}

const REALTIME_BROWSER_TOOL_COMMANDS = Object.freeze({
	browser_list_tabs: "list_tabs",
	browser_activate_tab: "activate_tab",
	browser_navigate: "navigate",
	browser_find_elements: "find_elements",
	browser_find_citation: "find_citation",
	browser_click: "click",
	browser_click_text: "click_text",
	browser_open_pdf_in_onhand_viewer: "open_pdf_in_onhand_viewer",
	browser_pdf_search: "pdf_search",
	browser_pdf_read_pages: "pdf_read_pages",
	browser_pdf_jump_to_page: "pdf_jump_to_page",
	browser_pdf_capture_page_image: "pdf_capture_page_image",
	browser_pdf_find_citation: "pdf_find_citation",
	browser_get_visible_text: "get_visible_text",
	browser_get_visible_region_image: "get_visible_region_image",
	browser_extract_content: "extract_content",
	browser_textbook_search: "textbook_search",
	browser_get_selection: "get_selection",
	browser_get_viewport_headings: "get_viewport_headings",
	browser_get_scroll_state: "get_scroll_state",
	browser_highlight_text: "highlight_text",
	browser_show_note: "show_note",
	browser_scroll_to_annotation: "scroll_to_annotation",
	browser_clear_annotations: "clear_annotations",
});

function sanitizeRealtimeBrowserToolArgsForCommand(command, args = {}) {
	const sanitized = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
	if (command === "navigate" || command === "open_pdf_in_onhand_viewer") {
		if (!Object.prototype.hasOwnProperty.call(sanitized, "newTab")) sanitized.newTab = false;
		if (sanitized.newTab === true && !Object.prototype.hasOwnProperty.call(sanitized, "active")) sanitized.active = false;
	}
	return sanitized;
}

function normalizeRealtimeBrowserToolArgs(args = {}) {
	const raw = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
	const aliases = {
		tab_id: "tabId",
		title_contains: "titleContains",
		url_contains: "urlContains",
		new_tab: "newTab",
		wait_for_load: "waitForLoad",
		timeout_ms: "timeoutMs",
		pdf_url: "pdfUrl",
		max_matches: "maxMatches",
		max_context_chars: "maxContextChars",
		page_number: "pageNumber",
		start_page: "startPage",
		end_page: "endPage",
		max_pages: "maxPages",
		max_chars: "maxChars",
		max_blocks: "maxBlocks",
		max_headings: "maxHeadings",
		clear_existing: "clearExisting",
		scroll_into_view: "scrollIntoView",
		exact_only: "exactOnly",
		allow_approximate: "allowApproximate",
		reuse_existing: "reuseExisting",
		annotation_id: "annotationId",
		label_text: "labelText",
		interactive_only: "interactiveOnly",
		include_hidden: "includeHidden",
		max_results: "maxResults",
		duration_ms: "durationMs",
		max_entries: "maxEntries",
		ignore_cache: "ignoreCache",
		only_failures: "onlyFailures",
		match_url_contains: "matchUrlContains",
		include_request_headers: "includeRequestHeaders",
		include_response_headers: "includeResponseHeaders",
		include_bodies: "includeBodies",
		body_max_entries: "bodyMaxEntries",
		body_max_chars: "bodyMaxChars",
		delay_ms: "delayMs",
		include_html: "includeHtml",
		include_screenshot: "includeScreenshot",
		anchor_text: "anchorText",
		text_excerpt: "textExcerpt",
		source_text: "sourceText",
		exact_text: "exactText",
	};
	for (const [from, to] of Object.entries(aliases)) {
		if (Object.prototype.hasOwnProperty.call(raw, from) && !Object.prototype.hasOwnProperty.call(raw, to)) {
			raw[to] = raw[from];
		}
	}
	if (!String(raw.text || "").trim()) {
		const nestedAnchor = raw.anchor && typeof raw.anchor === "object" ? raw.anchor : {};
		const nestedSource = raw.source && typeof raw.source === "object" ? raw.source : {};
		for (const candidate of [
			raw.quote,
			raw.phrase,
			raw.query,
			raw.anchorText,
			raw.textExcerpt,
			raw.sourceText,
			raw.exactText,
			nestedAnchor.text,
			nestedAnchor.quote,
			nestedAnchor.text_excerpt,
			nestedSource.text,
			nestedSource.quote,
			nestedSource.text_excerpt,
		]) {
			const text = String(candidate || "").replace(/\s+/g, " ").trim();
			if (text) {
				raw.text = text;
				break;
			}
		}
	}
	return raw;
}

const reportedMessageErrors = new WeakSet();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
	if (message?.target === "offscreen" || message?.target === "sidebar") return false;
	if (message?.type === "frame:answers") return void noteFrameAnswer(message, _sender);
	(async () => {
		// Uncaught errors from Onhand's own pages (page-error-reporter.js). The
		// runtime sends them to Sentry only when diagnostics are on.
		if (message?.type === "page:runtime-error") {
			if (!String(_sender?.url || "").startsWith(chrome.runtime.getURL(""))) {
				sendResponse({ ok: false, error: "Only Onhand pages can report page errors." });
				return;
			}
			const page = String(message.page || "").replace(/[^a-z0-9-]/gi, "").slice(0, 40) || "page";
			const result = await getOnhandBrowserRuntime().captureRuntimeException({
				messageType: `page:${page}`,
				message: message.message,
				stack: message.stack,
			});
			sendResponse({ ok: true, captured: Boolean(result?.captured) });
			return;
		}

		// Options page and the side panel's menu: is the connector on, and has a
		// program connected to it?
		if (message?.type === "connector:status") {
			if (!String(_sender?.url || "").startsWith(chrome.runtime.getURL(""))) {
				sendResponse({ ok: false, error: "Only Onhand pages can read the connector's status." });
				return;
			}
			await syncConnector();
			const account = await connectorAccount();
			const switches = globalThis.OnhandConnector.switchesFromStored(
				await chrome.storage.local.get({ [globalThis.OnhandConnector.ENABLED_STORAGE_KEY]: false, [globalThis.OnhandConnector.LOCAL_ENABLED_STORAGE_KEY]: null }),
			);
			sendResponse({ ok: true, web: switches.web, links: connectorLinks.map((entry) => ({ kind: entry.kind, state: entry.link.state() })), account: account ? { email: account.email } : null });
			return;
		}

		// Options page and the side panel's menu: sign this browser in to an
		// Onhand account, or out of it.
		if (message?.type === "connector:account:signin" || message?.type === "connector:account:signout" || message?.type === "connector:account:manage") {
			if (!String(_sender?.url || "").startsWith(chrome.runtime.getURL(""))) {
				sendResponse({ ok: false, error: "Only Onhand pages can change the connector's account." });
				return;
			}
			if (message.type === "connector:account:manage") {
				sendResponse(await openConnectorAccountPage(_sender?.tab));
				return;
			}
			sendResponse(message.type === "connector:account:signin" ? await startConnectorAccountSignIn(_sender?.tab, { forUsage: message.purpose === "usage" }) : await signOutConnectorAccount());
			return;
		}

		// The side panel's notice about Onhand in ChatGPT: the reader chose
		// "Add to ChatGPT".
		if (message?.type === "connector:chatgpt:add") {
			if (!String(_sender?.url || "").startsWith(chrome.runtime.getURL(""))) {
				sendResponse({ ok: false, error: "Only Onhand pages can add Onhand to ChatGPT." });
				return;
			}
			sendResponse(await addOnhandToChatgpt(_sender?.tab));
			return;
		}

		// The side panel, when it opens: how much of today's Onhand Free limit
		// is used, for its notice that the limit is near.
		if (message?.type === "free-tier:refresh-usage") {
			if (!String(_sender?.url || "").startsWith(chrome.runtime.getURL(""))) {
				sendResponse({ ok: false, error: "Only Onhand pages can ask for Onhand Free's usage." });
				return;
			}
			sendResponse(await getOnhandBrowserRuntime().refreshFreeTierUsage());
			return;
		}

		// The side panel's "Add ... more" button: more Onhand Free calls today
		// for a signed-in browser that has used most of its day.
		if (message?.type === "free-tier:add-usage") {
			if (!String(_sender?.url || "").startsWith(chrome.runtime.getURL(""))) {
				sendResponse({ ok: false, error: "Only Onhand pages can add Onhand Free calls." });
				return;
			}
			sendResponse(await getOnhandBrowserRuntime().addFreeTierUsage());
			return;
		}

		if (message?.type === "get-status") {
			const runtime = getOnhandBrowserRuntime();
			const browserRuntime = await runtime.getSettings().catch((error) => ({
				error: error?.message || String(error),
			}));
			sendResponse({
				ok: true,
				status: {
					runtime: "browser-extension",
					browserRuntime,
					extensionVersion: chrome.runtime.getManifest().version,
					runtimeRevision: ONHAND_EXTENSION_RUNTIME_REVISION,
				},
			});
			return;
		}

		if (message?.type === "debug:free-tier-bypass-state") {
			sendResponse(await freeTierBypassState("status"));
			return;
		}

		if (message?.type === "debug:set-free-tier-bypass") {
			const secret = String(message.secret || "").trim();
			if (secret.length < ONHAND_FREE_QUOTA_BYPASS_MIN_LENGTH) {
				sendResponse({
					ok: false,
					error: `Bypass secret must be at least ${ONHAND_FREE_QUOTA_BYPASS_MIN_LENGTH} characters.`,
				});
				return;
			}
			const expiresAt = String(message.expiresAt || "").trim();
			await chrome.storage.local.set({
				[ONHAND_FREE_QUOTA_BYPASS_STORAGE_KEY]: secret,
				...(expiresAt ? { [ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT_STORAGE_KEY]: expiresAt } : {}),
			});
			sendResponse(await freeTierBypassState("enable"));
			return;
		}

		if (message?.type === "debug:clear-free-tier-bypass") {
			await chrome.storage.local.remove([
				ONHAND_FREE_QUOTA_BYPASS_STORAGE_KEY,
				ONHAND_FREE_QUOTA_BYPASS_EXPIRES_AT_STORAGE_KEY,
			]);
			sendResponse(await freeTierBypassState("disable"));
			return;
		}

		if (message?.type === "pdf-viewer:authorize-file-source") {
			sendResponse({ ok: await authorizeOnhandPdfViewerFileSource(_sender, message.url) });
			return;
		}

		if (message?.type === "pdf-viewer:authorize-credentialed-source") {
			sendResponse({ ok: await authorizeOnhandPdfViewerCredentialedSource(_sender, message.url, message.stillDownloading === true) });
			return;
		}

		if (message?.type === "pdf-viewer:load-authorized-source") {
			sendResponse({ ok: true, ...(await loadAuthorizedPdfBytesFromTab(_sender, message.url, message.savedCopyOnly === true)) });
			return;
		}

		if (message?.type === "debug:fetch-turn-trace") {
			const runtime = getOnhandBrowserRuntime();
			sendResponse(await runtime.getDebugTraces(message.limit));
			return;
		}

		if (message?.type === "browser-runtime:classify-intent-eval") {
			const runtime = getOnhandBrowserRuntime();
			sendResponse({
				ok: true,
				result: await runtime.classifyPromptIntentForEval(String(message.prompt || ""), {
					provider: typeof message.provider === "string" ? message.provider : undefined,
					engine: typeof message.engine === "string" ? message.engine : undefined,
					model: typeof message.model === "string" && message.model ? message.model : undefined,
					page: message.page && typeof message.page === "object"
						? { title: String(message.page.title || "").slice(0, 300), url: String(message.page.url || "").slice(0, 500) }
						: null,
				}),
			});
			return;
		}

		if (message?.type === "browser-runtime:update-settings") {
			const runtime = getOnhandBrowserRuntime();
			const settings = await runtime.updateSettings({
				aiProvider: message.aiProvider,
				aiModel: message.aiModel,
				aiApiKey: message.aiApiKey,
				aiApiKeys: message.aiApiKeys,
				authMode: message.authMode,
				realtimeVoiceEnabled: message.realtimeVoiceEnabled,
				liveDelegation: message.liveDelegation,
				liveInterruptionEnabled: message.liveInterruptionEnabled,
				liveNativeDecisions: message.liveNativeDecisions,
				liveResponsesModel: message.liveResponsesModel,
				diagnosticsEnabled: message.diagnosticsEnabled,
				advancedRuntimeInspectionEnabled: message.advancedRuntimeInspectionEnabled,
				experimentalModelLaneClassifier: message.experimentalModelLaneClassifier,
				codexSpeed: message.codexSpeed,
				followUpSuggestionsEnabled: message.followUpSuggestionsEnabled,
			});
			void updateUninstallUrl().catch(() => {});
			sendResponse({
				ok: true,
				settings,
			});
			return;
		}


		if (message?.type === "browser-runtime:remove-api-key") {
			const runtime = getOnhandBrowserRuntime();
			const settings = await runtime.removeApiKey(message.providerId);
			sendResponse({
				ok: true,
				settings,
			});
			return;
		}

		if (message?.type === "browser-runtime:track-event") {
			const runtime = getOnhandBrowserRuntime();
			const result = await runtime.trackEvent(String(message.eventName || ""), message.data && typeof message.data === "object" ? message.data : {});
			sendResponse({ ok: true, result });
			return;
		}

		if (message?.type === "browser-runtime:oauth-sign-in") {
			const runtime = getOnhandBrowserRuntime();
			const settings = await runtime.signIn({
				providerId: message.providerId,
				aiModel: message.aiModel,
			});
			sendResponse({
				ok: true,
				settings,
			});
			return;
		}

		if (message?.type === "browser-runtime:oauth-sign-out") {
			const runtime = getOnhandBrowserRuntime();
			const settings = await runtime.signOut(message.providerId);
			sendResponse({
				ok: true,
				settings,
			});
			return;
		}

		if (message?.type === "mic-permission:result") {
			chrome.runtime
				.sendMessage({
					type: "sidebar:mic-permission-result",
					ok: Boolean(message.ok),
					error: typeof message.error === "string" ? message.error : "",
				})
				.catch(() => {});
			sendResponse({ ok: true });
			return;
		}

		if (message?.type === "offscreen-heartbeat") {
			sendResponse({ ok: true });
			return;
		}

		if (message?.type === "sidebar:get-window-state") {
			const windowId = await resolveSidebarMessageWindowId(message, _sender);
			sendResponse({
				ok: true,
				open: await isSidebarOpenForWindow(windowId),
			});
			return;
		}

		if (message?.type === "sidebar:native-panel-opened") {
			const windowId = await resolveSidebarMessageWindowId(message, _sender);
			await setSidebarWindowOpen(windowId, true);
			// Chrome and Edge report an opened panel through sidePanel.onOpened
			// above. Firefox and Opera have no such event, so their installs never
			// showed "opened the panel": 9 of 22 Firefox installs in three weeks
			// sent nothing after "installed", and nothing said whether they had
			// seen Onhand at all (2026-11-29).
			if (!chrome.sidePanel?.onOpened?.addListener) {
				getOnhandBrowserRuntime().trackEvent("sidepanel_opened", { result: "ok" }).catch(() => {});
			}
			sendResponse({ ok: true, windowId, open: true });
			return;
		}

		if (message?.type === "sidebar:fetch-state") {
			const runtime = getOnhandBrowserRuntime();
			// A panel's first request after opening: after a while away it
			// starts on an empty session, settled before any state is read.
			if (message.panelOpening === true) await runtime.panelOpened();
			let resolvedTab = null;
			let tabCaptureError = "";
			try {
				resolvedTab = await resolveTargetTab({ windowId: message.windowId });
			} catch (error) {
				tabCaptureError = error?.message || String(error);
			}
			const { state: runtimeState, historyRevision, historyUnchanged, lastMessage } = await runtime.getSidebarState({
				knownHistoryRevision: typeof message.knownHistoryRevision === "string" ? message.knownHistoryRevision : undefined,
				activeUrl: resolvedTab?.url || "",
			});
			const state = runtimeState && typeof runtimeState === "object" ? { ...runtimeState } : runtimeState;
			if (state && typeof state === "object") {
				state.preferences = {
					...(state.preferences || {}),
					extensionVersion: chrome.runtime.getManifest().version,
					runtimeRevision: ONHAND_EXTENSION_RUNTIME_REVISION,
				};
				if (resolvedTab) state.tab = simplifyTab(resolvedTab);
				if (tabCaptureError) state.tabCaptureError = tabCaptureError;
				try {
					// A fresh page capture shares the tab's serialized command queue
					// with the active turn's tool calls: state polling during a turn
					// stacked capture_state behind slow tool work, and every later
					// command's budget paid for the pileup (timeouts start at
					// enqueue). While a request is active, serve the last capture
					// instead of queueing a new one; idle polls reuse a capture
					// younger than the TTL. A cached capture is only served for the
					// tab it was taken on.
					//
					// A new capture is waited for only briefly: the page answers
					// when it can, and the conversation is not held back for it.
					// One that is still being taken is marked pending here and
					// arrives with a later poll.
					const resolvedTabId = typeof state.tab?.id === "number" ? state.tab.id : null;
					let seen = null;
					if (state.activeRequestId) {
						seen = panelPageCapture.cached(resolvedTabId);
					} else {
						seen = await panelPageCapture.look({ windowId: message.windowId, tabId: resolvedTabId });
					}
					if (seen?.error) throw seen.error;
					if (seen?.pending) state.pageCapturePending = true;
					if (seen && "page" in seen) {
						state.tab = seen.tab || state.tab || null;
						state.page = seen.page || null;
					}
				} catch (error) {
					state.pageCaptureError = error?.message || String(error);
				}
			}
			sendResponse({
				ok: true,
				state,
				historyRevision,
				historyUnchanged,
				lastMessage,
			});
			return;
		}

		if (message?.type === "sidebar:live-session") {
			sendResponse({ ok: true, result: await createLiveCallWithStoredApiKey(message.sdp, { sessionId: message.sessionId }) });
			return;
		}

		if (message?.type === "sidebar:live-interruption-check") {
			sendResponse({ ok: true, result: await checkLiveInterruption(message) });
			return;
		}

		if (message?.type === "sidebar:live-responses") {
			const { operation, sessionId, requestId, prompt, reply, name, callId, args, error, aborted, modelCalls, voiceCallId, revision, superseded } = message;
			const result = await getOnhandBrowserRuntime().liveResponses({ operation, sessionId, requestId, prompt, reply, name, callId, args, error, aborted, modelCalls, voiceCallId, revision, superseded, targetWindowId: message.windowId });
			sendResponse({ ok: true, result });
			return;
		}

		if (message?.type === "sidebar:live-transcript-turns") {
			const { sessionId, callId, revision, turns } = message;
			sendResponse({ ok: true, result: await getOnhandBrowserRuntime().recordLiveTranscriptTurns({ sessionId, callId, revision, turns }) });
			return;
		}

		if (message?.type === "sidebar:live-image" || message?.type === "sidebar:live-text-file") {
			const runtime = getOnhandBrowserRuntime();
			const state = await runtime.getState();
			if (message.sessionId !== state.currentSession?.sessionId && message.sessionId !== state.currentSession?.sessionFile) throw new Error("Voice conversation changed.");
			const credential = await runtime.getOpenAIRealtimeCredential();
			const result = message.type === "sidebar:live-image"
				? await uploadLiveImage(message.dataUrl, credential.apiKey)
				: await uploadLiveText(message.text, credential.apiKey);
			sendResponse({ ok: true, result });
			return;
		}

		// Runs one page-toolkit command directly; used by the real-browser test
		// harnesses (anchoring, PDF sweeps) rather than by the side panel.
		if (message?.type === "sidebar:browser-tool") {
			const tool = String(message.tool || "");
			const command = REALTIME_BROWSER_TOOL_COMMANDS[tool] || "";
			if (!command || (message.command && message.command !== command)) {
				throw new Error(`Unsupported browser tool: ${tool || "(missing)"}`);
			}
			const normalizedArgs = normalizeRealtimeBrowserToolArgs(message.args || {});
			const result = await handleCommand(command, {
				...sanitizeRealtimeBrowserToolArgsForCommand(command, normalizedArgs),
				windowId: typeof message.windowId === "number" ? message.windowId : undefined,
			});
			sendResponse({
				ok: true,
				result,
			});
			return;
		}

		// Saves a finished turn with its page actions; used by the real-browser
		// workflow harnesses to seed conversations.
		if (message?.type === "sidebar:record-turn") {
			const runtime = getOnhandBrowserRuntime();
			sendResponse({
				ok: true,
				result: await runtime.recordRealtimeVoiceTurn({
					voiceTurnId: message.voiceTurnId,
					kind: message.kind,
					userPrompt: message.userPrompt,
					reply: message.reply,
					status: message.status,
					pageActions: Array.isArray(message.pageActions) ? message.pageActions : [],
				}),
			});
			return;
		}

		// A spoken request Live handed off: carry it out directly when it is a
		// simple page command, otherwise report it unhandled for the agent.
		if (message?.type === "sidebar:voice-route") {
			const runtime = getOnhandBrowserRuntime();
			sendResponse({
				ok: true,
				result: await runtime.routeVoiceCommand({
					prompt: String(message.prompt || ""),
					context: Array.isArray(message.context) ? message.context : [],
					sessionId: typeof message.sessionId === "string" ? message.sessionId : "",
					windowId: typeof message.windowId === "number" ? message.windowId : undefined,
					stoppedWork: Boolean(message.stoppedWork),
				}),
			});
			return;
		}

		// Live's native Decisions delegation already chose an action: carry it out
		// when it is valid now and confident, otherwise report it unhandled.
		if (message?.type === "sidebar:voice-command") {
			const runtime = getOnhandBrowserRuntime();
			sendResponse({
				ok: true,
				result: await runtime.runVoiceCommand({
					prompt: String(message.prompt || ""),
					action: String(message.action || ""),
					confidence: message.confidence == null ? undefined : Number(message.confidence),
					sessionId: typeof message.sessionId === "string" ? message.sessionId : "",
					windowId: typeof message.windowId === "number" ? message.windowId : undefined,
					stoppedWork: Boolean(message.stoppedWork),
				}),
			});
			return;
		}

		if (message?.type === "sidebar:voice-command-state") {
			const runtime = getOnhandBrowserRuntime();
			sendResponse({
				ok: true,
				result: await runtime.voiceCommandState({
					sessionId: typeof message.sessionId === "string" ? message.sessionId : "",
					windowId: typeof message.windowId === "number" ? message.windowId : undefined,
				}),
			});
			return;
		}

		// Test-only switch for Live's native Decisions delegation (no options UI).
		if (message?.type === "sidebar:set-live-native-decisions") {
			const runtime = getOnhandBrowserRuntime();
			const settings = await runtime.updateSettings({ liveNativeDecisions: Boolean(message.enabled) });
			sendResponse({ ok: true, liveNativeDecisions: settings?.liveNativeDecisions !== false });
			return;
		}

		if (message?.type === "sidebar:set-learning-mode") {
			const runtime = getOnhandBrowserRuntime();
			const settings = await runtime.updateSettings({
				learningMode: Boolean(message.learningMode),
			});
			sendResponse({
				ok: true,
				settings,
			});
			return;
		}

		if (message?.type === "sidebar:snooze-review") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.snoozeReview({
				conceptKey: message.conceptKey,
				days: typeof message.days === "number" && Number.isFinite(message.days) ? message.days : undefined,
				targetWindowId: typeof message.windowId === "number" ? message.windowId : undefined,
			});
			sendResponse({
				ok: true,
				snoozedUntil: response.snoozedUntil,
				reviews: response.reviews,
			});
			return;
		}

		if (message?.type === "sidebar:list-sessions") {
			const runtime = getOnhandBrowserRuntime();
			if (message.panelOpening === true) await runtime.panelOpened();
			const response = await runtime.listSessions(typeof message.limit === "number" && Number.isFinite(message.limit) ? message.limit : undefined);
			sendResponse({
				ok: true,
				currentSession: response.currentSession,
				sessions: response.sessions,
				totalCount: response.totalCount,
				hasMore: response.hasMore,
			});
			return;
		}

		if (message?.type === "sidebar:get-session-replay") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.getSessionReplay(message.sessionPath);
			sendResponse({
				ok: true,
				...response,
			});
			return;
		}

		if (message?.type === "sidebar:export-notes") {
			const runtime = getOnhandBrowserRuntime();
			const notes = await runtime.exportSessionNotes(typeof message.sessionPath === "string" ? message.sessionPath : "");
			sendResponse({ ok: true, notes });
			return;
		}

		if (message?.type === "sidebar:get-replay-artifact") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.getReplayArtifact(message.artifactId);
			sendResponse({
				ok: true,
				...response,
			});
			return;
		}

		if (message?.type === "sidebar:new-session") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.startNewSession({
				targetWindowId: typeof message.windowId === "number" ? message.windowId : undefined,
				keepPageMarks: message.keepPageMarks === true,
			});
			sendResponse({
				ok: true,
				created: response.created,
				currentSession: response.currentSession,
			});
			return;
		}

		if (message?.type === "sidebar:switch-session") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.switchSession(message.sessionPath, {
				targetWindowId: typeof message.windowId === "number" ? message.windowId : undefined,
			});
			sendResponse({
				ok: true,
				switched: response.switched,
				currentSession: response.currentSession,
			});
			return;
		}

		if (message?.type === "sidebar:delete-session") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.deleteSession(message.sessionPath, {
				targetWindowId: typeof message.windowId === "number" ? message.windowId : undefined,
			});
			await chrome.storage.local.remove(`onhandLiveTranscript:${response.deletedSessionId}`);
			forgetLinkedPdfText();
			sendResponse({
				ok: true,
				deletedSessionId: response.deletedSessionId,
				currentSession: response.currentSession,
			});
			return;
		}

		if (message?.type === "sidebar:rename-session") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.renameSession(message.sessionName);
			sendResponse({
				ok: true,
				currentSession: response.currentSession,
			});
			return;
		}

		if (message?.type === "sidebar:restore-session") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.restoreSession(message.sessionPath);
			sendResponse({
				ok: true,
				restoredPages: response.restoredPages || [],
				restoredCount: response.restoredCount || 0,
			});
			return;
		}

			if (message?.type === "sidebar:open-pdf-viewer") {
				const result = await handleCommand("open_pdf_in_onhand_viewer", {
					tabId: typeof message.tabId === "number" ? message.tabId : undefined,
					windowId: typeof message.windowId === "number" ? message.windowId : undefined,
					forceReload: true,
					includeDiagnostics: true,
					localFileChoiceResult: true,
				});
				sendResponse({
					ok: true,
				result,
			});
			return;
		}

		if (message?.type === "sidebar:submit-prompt") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.submitPrompt({
				prompt: message.prompt,
				displayPrompt: message.displayPrompt,
				sessionId: message.sessionId,
				clientRequestId: message.clientRequestId,
				voiceContext: message.voiceContext,
				attachments: Array.isArray(message.attachments) ? message.attachments : [],
				source: typeof message.source === "string" ? message.source : "sidebar",
				// How the question was asked (a starter, the suggested follow-up,
				// the right-click menu); counted as a usage event, nothing else.
				entry: typeof message.entry === "string" ? message.entry : "",
				learningMode: Boolean(message.learningMode),
				targetWindowId: typeof message.windowId === "number" ? message.windowId : undefined,
			});
			sendResponse({
				ok: true,
				requestId: response.requestId,
			});
			return;
		}

		if (message?.type === "sidebar:submit-error-report") {
			const runtime = getOnhandBrowserRuntime();
			const result = await runtime.submitErrorReport(String(message.turnId || ""));
			sendResponse({ ok: true, result });
			return;
		}

		if (message?.type === "sidebar:preview-answer-feedback") {
			const result = await getOnhandBrowserRuntime().previewAnswerFeedback({ turnId: String(message.turnId || "") });
			sendResponse({ ok: true, result });
			return;
		}

		if (message?.type === "sidebar:submit-answer-feedback") {
			const result = await getOnhandBrowserRuntime().submitAnswerFeedback({
				turnId: String(message.turnId || ""),
				reason: String(message.reason || ""),
				comment: String(message.comment || ""),
			});
			sendResponse({ ok: true, result });
			return;
		}

		if (message?.type === "sidebar:activate-action") {
			const runtime = getOnhandBrowserRuntime();
			const result = await runtime.activateAction(message.key, {
				sessionPath: typeof message.sessionPath === "string" ? message.sessionPath : "",
			});
			sendResponse({
				ok: true,
				result,
			});
			return;
		}

		if (message?.type === "sidebar:jump-learner-source") {
			const runtime = getOnhandBrowserRuntime();
			const result = await runtime.jumpToLearnerSource({
				annotationId: typeof message.annotationId === "string" ? message.annotationId : "",
				matchedText: typeof message.matchedText === "string" ? message.matchedText : "",
				artifactId: typeof message.artifactId === "string" ? message.artifactId : "",
				url: typeof message.url === "string" ? message.url : "",
				tabTitle: typeof message.tabTitle === "string" ? message.tabTitle : "",
				conceptLabel: typeof message.conceptLabel === "string" ? message.conceptLabel : "",
				target: message.target === "note" ? "note" : "annotation",
			});
			sendResponse({ ok: true, result });
			return;
		}

		if (message?.type === "sidebar:scroll-to-annotation") {
			const annotationId = typeof message.annotationId === "string" ? message.annotationId.trim() : "";
			if (!annotationId) {
				throw new Error("Annotation id is required.");
			}
			const args = {
				annotationId,
				target: message.target === "note" ? "note" : "annotation",
			};
			if (typeof message.tabId === "number") {
				args.tabId = message.tabId;
			}
			const result = await handleCommand("scroll_to_annotation", args);
			sendResponse({
				ok: true,
				result,
			});
			return;
		}

		if (message?.type === "sidebar:stop") {
			const runtime = getOnhandBrowserRuntime();
			const response = await runtime.stop(typeof message.requestId === "string" ? message.requestId : undefined);
			sendResponse({
				ok: true,
				stopped: response.stopped,
				currentSession: response.currentSession,
			});
			return;
		}

		if (message?.type === "sidebar:close") {
			const windowId =
				typeof message.windowId === "number" ? message.windowId : typeof _sender?.tab?.windowId === "number" ? _sender.tab.windowId : null;
			const result = await closeSidebarForWindow(windowId);
			sendResponse({
				ok: true,
				...result,
			});
			return;
		}

		sendResponse({ ok: false, error: "Unknown message" });
	})().catch((error) => {
		// Two messages can share one failure (a second sign-in start waits on the
		// first), so each error object is reported once.
		if (!(error && typeof error === "object" && reportedMessageErrors.has(error))) {
			if (error && typeof error === "object") reportedMessageErrors.add(error);
			getOnhandBrowserRuntime().captureRuntimeException({
				messageType: message?.type || "unknown",
				message: error?.message || String(error),
				stack: error?.stack || "",
				authPage: error?.authPage || "",
			}).catch(() => {});
		}
		sendResponse({ ok: false, error: error?.message || String(error) });
	});

	return true;
});

// A store install opens the welcome page once. Chrome hides a new extension in
// its puzzle-piece menu, and the welcome page is a readable page for the first
// question (new users otherwise start on the Web Store, which no extension can
// read). Unpacked loads, including every test profile, skip it.
const ONHAND_WELCOME_URL = "https://useonhand.com/welcome.html";

async function openWelcomePageAfterInstall(details) {
	if (details?.reason !== "install") return false;
	const self = await chrome.management.getSelf();
	if (!self || self.installType === "development") return false;
	await chrome.tabs.create({ url: ONHAND_WELCOME_URL, active: true });
	return true;
}

// Answered questions, counted on this device for the rating prompt
// (sidebar.js) and the uninstall page. Only the number is kept.
const ONHAND_ANSWERED_QUESTIONS_KEY = "onhandAnsweredQuestions";
// Debug-CLI, eval and acceptance runs tag their source; they aren't a reader's questions.
const TEST_PROMPT_SOURCE_PATTERN = /(^|[-_:])(cli|acceptance|bypass|smoke|test|trajectory|eval|probe)([-_:]|$)/i;

async function recordAnsweredQuestion(event) {
	if (event?.result !== "ok" || TEST_PROMPT_SOURCE_PATTERN.test(String(event.source || ""))) return false;
	const stored = await chrome.storage.local.get(ONHAND_ANSWERED_QUESTIONS_KEY);
	const count = (Number(stored?.[ONHAND_ANSWERED_QUESTIONS_KEY]) || 0) + 1;
	await chrome.storage.local.set({ [ONHAND_ANSWERED_QUESTIONS_KEY]: count });
	await updateUninstallUrl();
	return true;
}

// Once a UTC day while the browser runs with Onhand installed, diagnostics
// (when the reader shares them) say the install is still there, and roughly
// how many questions it has had answered. Nothing about what was asked.
const ONHAND_ACTIVE_DAY_KEY = "onhandDiagnosticsActiveDay";
let activeDayCheck = null;

function trackActiveDay() {
	activeDayCheck ||= (async () => {
		const day = new Date().toISOString().slice(0, 10);
		const stored = await chrome.storage.local.get([ONHAND_ACTIVE_DAY_KEY, ONHAND_ANSWERED_QUESTIONS_KEY]);
		if (stored?.[ONHAND_ACTIVE_DAY_KEY] === day) return false;
		const bucket = answeredQuestionsBucket(Number(stored?.[ONHAND_ANSWERED_QUESTIONS_KEY]) || 0);
		const result = `answered_${bucket.replace("-", "_").replace("+", "_plus")}`;
		const { tracked } = await getOnhandBrowserRuntime().trackEvent("extension_active", { result });
		// Not shared today: ask again at the next start rather than marking the day.
		if (tracked) await chrome.storage.local.set({ [ONHAND_ACTIVE_DAY_KEY]: day });
		return Boolean(tracked);
	})().finally(() => {
		activeDayCheck = null;
	});
	return activeDayCheck;
}

// Removing a store install opens a one-question survey on useonhand.com. Its
// details ride in the URL fragment, which the browser never sends to a
// server; the page sends them only with an answer the person submits.
const ONHAND_UNINSTALL_URL = "https://useonhand.com/uninstalled.html";

function answeredQuestionsBucket(count) {
	if (count <= 0) return "0";
	if (count === 1) return "1";
	return count <= 5 ? "2-5" : "6+";
}

function onhandSetupKind(settings) {
	if (!(settings?.hasAiApiKey || settings?.hasOAuthCredentials || settings?.hasSelectedProviderApiKey)) return "none";
	if (settings.aiProvider === "onhand-free") return "free";
	return settings.authMode === "oauth" ? "signin" : "key";
}

function browserKind() {
	if (IS_FIREFOX) return "firefox";
	const ua = navigator.userAgent || "";
	if (/Edg\//.test(ua)) return "edge";
	return /OPR\//.test(ua) ? "opera" : "chrome";
}

async function updateUninstallUrl() {
	if (typeof chrome.runtime.setUninstallURL !== "function") return false;
	const self = await chrome.management.getSelf();
	if (!self || self.installType === "development") return false;
	const [stored, settings] = await Promise.all([
		chrome.storage.local.get(ONHAND_ANSWERED_QUESTIONS_KEY),
		getOnhandBrowserRuntime().getSettings(),
	]);
	const details = new URLSearchParams({
		v: chrome.runtime.getManifest().version,
		b: browserKind(),
		m: onhandSetupKind(settings),
		q: answeredQuestionsBucket(Number(stored?.[ONHAND_ANSWERED_QUESTIONS_KEY]) || 0),
	});
	await chrome.runtime.setUninstallURL(`${ONHAND_UNINSTALL_URL}#${details}`);
	return true;
}

// After an update, the side panel shows what changed once (whats-new.js).
// Updates that land before the panel opens keep the oldest version, so the
// note covers all of them.
const ONHAND_WHATS_NEW_SINCE_KEY = "onhandWhatsNewSince";

async function rememberVersionBeforeUpdate(details) {
	if (details?.reason !== "update" || !details.previousVersion) return false;
	const stored = await chrome.storage.local.get(ONHAND_WHATS_NEW_SINCE_KEY);
	if (stored?.[ONHAND_WHATS_NEW_SINCE_KEY]) return false;
	await chrome.storage.local.set({ [ONHAND_WHATS_NEW_SINCE_KEY]: details.previousVersion });
	return true;
}

chrome.runtime.onInstalled.addListener((details) => {
	void openWelcomePageAfterInstall(details).catch((error) => log("Could not open the welcome page", error?.message || String(error)));
	void rememberVersionBeforeUpdate(details).catch((error) => log("Could not record the version before the update", error?.message || String(error)));
	void updateUninstallUrl().catch((error) => log("Could not set the uninstall page", error?.message || String(error)));
	void syncContextMenu().catch((error) => log("Could not set up the right-click menu", error?.message || String(error)));
	const reason = details?.reason === "update" ? "extension_updated" : details?.reason === "install" ? "extension_installed" : "";
	if (!reason) return;
	getOnhandBrowserRuntime().trackEvent(reason, { result: "ok" }).catch(() => {});
});

// The browser keeps the uninstall page between sessions; refreshing it at
// startup catches a setup changed without a question since.
chrome.runtime.onStartup?.addListener(() => {
	void updateUninstallUrl().catch((error) => log("Could not set the uninstall page", error?.message || String(error)));
	void syncContextMenu().catch((error) => log("Could not set up the right-click menu", error?.message || String(error)));
});

chrome.action.onClicked.addListener(() => {
	const firefoxSidebarAction = chrome.sidePanel?.open ? null : getFirefoxSidebarAction();
	if (firefoxSidebarAction) {
		firefoxSidebarAction.toggle().catch((error) => log("Could not toggle the Firefox sidebar", error?.message || String(error)));
	}
});

// A page the reader has highlights from gets a small mark on the toolbar icon
// when it is opened again, as a reminder that they are there. The address is
// compared with those of the saved sessions on this device and goes nowhere
// else. Not in Firefox, where hearing of every page would start a sleeping
// background each time (tidyOnTabEvent), nor in Opera, whose toolbar icon only
// points to the sidebar.
const SAVED_MARKS_BADGE_COLOR = "#ea9d34";
const SAVED_MARKS_TITLE = "Onhand: you have highlights saved from this page";

async function showSavedMarksBadge(tabId, url) {
	const marked = await getOnhandBrowserRuntime().hasSavedMarks(url);
	// The tab can have gone on to another page meanwhile, which has its own turn.
	if ((await chrome.tabs.get(tabId)).url !== url) return;
	await Promise.all([
		marked && chrome.action.setBadgeBackgroundColor({ tabId, color: SAVED_MARKS_BADGE_COLOR }),
		// A space draws the mark with nothing in it.
		chrome.action.setBadgeText({ tabId, text: marked ? " " : "" }),
		chrome.action.setTitle({ tabId, title: marked ? SAVED_MARKS_TITLE : chrome.runtime.getManifest().action.default_title }),
	]);
}

if (!IS_FIREFOX && !getOperaSidebarAction()) {
	chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
		// "loading" alone is a reload. The browser clears a tab's mark with each
		// page it loads, but not when a page only changes its own address.
		if (!changeInfo?.url && changeInfo?.status !== "loading") return;
		// Also refused when the tab was closed meanwhile.
		showSavedMarksBadge(tabId, tab?.url || "").catch((error) => log("Could not mark the toolbar icon", error?.message || String(error)));
	});
}

// The welcome page on useonhand.com has an "Open Onhand" button, so a new
// user doesn't first have to find the extension in the puzzle-piece menu. The
// click's user gesture carries through the message, which opening the side
// panel needs. The manifest's externally_connectable admits only that site.
chrome.runtime.onMessageExternal?.addListener((message, sender, sendResponse) => {
	if (message?.type === "onhand:ping") {
		sendResponse({ ok: true });
		return false;
	}
	const windowId = sender?.tab?.windowId;
	if (message?.type !== "onhand:open-panel" || typeof windowId !== "number") return false;
	openSidebarForWindow(windowId)
		.then(() => requestSidebarQuickOpen(windowId))
		.then(() => sendResponse({ ok: true }), (error) => sendResponse({ ok: false, error: error?.message || String(error) }));
	return true;
});

// Right-clicking selected text offers "Explain with Onhand", so a reader who
// is stuck on a passage doesn't have to remember the toolbar button. The click
// opens the panel and hands it the selected text, and the panel asks about it
// (sidebar.js, askFromQuickOpenRequest). Options can turn the entry off.
const ONHAND_CONTEXT_MENU_ID = "onhand-explain-selection";
const ONHAND_CONTEXT_MENU_STORAGE_KEY = "onhandContextMenuEnabled";
const ONHAND_CONTEXT_MENU_MAX_CHARS = 4000;

async function syncContextMenu() {
	const menus = chrome.contextMenus;
	if (!menus?.create) return false;
	const stored = await chrome.storage.local.get({ [ONHAND_CONTEXT_MENU_STORAGE_KEY]: true });
	await menus.removeAll();
	if (stored[ONHAND_CONTEXT_MENU_STORAGE_KEY] === false) return false;
	await new Promise((resolve) => {
		menus.create({ id: ONHAND_CONTEXT_MENU_ID, title: "Explain with Onhand", contexts: ["selection"] }, () => {
			// A second sync racing this one finds the entry already there.
			void chrome.runtime.lastError;
			resolve();
		});
	});
	return true;
}

chrome.contextMenus?.onClicked?.addListener((info, tab) => {
	if (info?.menuItemId !== ONHAND_CONTEXT_MENU_ID) return;
	const text = String(info.selectionText || "").trim().slice(0, ONHAND_CONTEXT_MENU_MAX_CHARS);
	if (!text) return;
	// Browsers open the panel only while the click is being handled, so the
	// open starts before anything is awaited. A click inside the panel itself
	// has no tab, and the panel is already open.
	const tabWindowId = typeof tab?.windowId === "number" ? tab.windowId : null;
	const opened = tabWindowId === null ? Promise.resolve() : openSidebarForWindow(tabWindowId);
	Promise.resolve(opened)
		.catch((error) => log("Could not open Onhand from the right-click menu", error?.message || String(error)))
		.then(async () => {
			const windowId = tabWindowId ?? (await resolveSidebarWindowId({}));
			if (typeof windowId === "number") await requestSidebarQuickOpen(windowId, { ask: { text } });
		})
		.catch((error) => log("Could not ask Onhand from the right-click menu", error?.message || String(error)));
});

chrome.windows.onRemoved.addListener(async (windowId) => {
	await setSidebarWindowOpen(windowId, false);
});

// --- Connector (connector.js) ------------------------------------------------
let connectorReadsQueue = Promise.resolve();
//
// Lets a chat app or agent the reader already uses read the pages they have
// open and highlight passages on them: chat websites through Onhand's relay,
// a program on this computer directly. Each has its own switch in settings,
// both off unless turned on; with both off nothing here connects anywhere and
// no alarm is set. Chat websites find this browser by a link the reader
// pastes, or by an Onhand account the reader signed this browser in to.
const ONHAND_CONNECTOR_ALARM = "onhand-connector-reconnect";
const ONHAND_CONNECTOR_SETTING_KEYS = [
	globalThis.OnhandConnector.ENABLED_STORAGE_KEY,
	globalThis.OnhandConnector.LOCAL_ENABLED_STORAGE_KEY,
	globalThis.OnhandConnector.TOKEN_STORAGE_KEY,
	globalThis.OnhandConnector.RELAY_URL_STORAGE_KEY,
	globalThis.OnhandConnector.ACCOUNT_STORAGE_KEY,
];
// The relay in use: Onhand's own unless a development address is stored.
async function connectorRelayUrl() {
	const key = globalThis.OnhandConnector.RELAY_URL_STORAGE_KEY;
	const stored = await chrome.storage.local.get({ [key]: "" });
	return globalThis.OnhandConnector.relayUrlInUse(stored[key]);
}
// What a listener for one of the relay's pages takes in Firefox, so that no
// other page starts a sleeping background. Any host, because a relay used for
// development has its own; the listener checks the address. Chrome has no filter.
const relayPageFilter = (path) => (IS_FIREFOX ? [{ urls: [`*://*${path}`, `*://*${path}?*`], properties: ["url"] }] : []);
let connectorLinks = [];
let connectorConfigKey = "";
let connectorSyncChain = Promise.resolve();

const connectorSessionStorage = () => chrome.storage.session || chrome.storage.local;

const connectorToolDeps = {
	async listTabs() {
		const [tabs, focusedWindow] = await Promise.all([chrome.tabs.query({}), chrome.windows.getLastFocused().catch(() => null)]);
		return { tabs, focusedWindowId: focusedWindow?.id ?? null };
	},
	runCommand: (name, args) => handleCommand(name, args),
	isPdfTab: (tab) => isOwnExtensionPdfViewerUrl(tab?.url) || isLikelyPdfResourceUrl(tab?.url),
	isOwnViewerUrl: (url) => isOwnExtensionPdfViewerUrl(url),
	pdfSourceUrl: (url) => extractPdfSourceUrlFromViewerLikeUrl(url) || "",
	async getLastReadTabId() {
		const key = globalThis.OnhandConnector.LAST_READ_TAB_STORAGE_KEY;
		const stored = await connectorSessionStorage().get({ [key]: null });
		return typeof stored[key] === "number" ? stored[key] : null;
	},
	async setLastReadTabId(tabId) {
		await connectorSessionStorage().set({ [globalThis.OnhandConnector.LAST_READ_TAB_STORAGE_KEY]: tabId });
	},
	// Keeps a chat app's marks as a session in history and gives each mark a
	// link the app can cite. Returns one link per mark, in order.
	// Which conversation in the chat app a call belongs to, with the tab made
	// ready for it (another conversation's marks are cleared from it).
	async beginMarks({ client, chat, tab }) {
		return await getOnhandBrowserRuntime().beginConnectorMarks({ client, chat, tabId: tab?.id });
	},
	async recordMarks({ client, chat, marks }) {
		const saved = await getOnhandBrowserRuntime().recordConnectorMarks({ client, chat, marks });
		const sessionId = String(saved?.sessionId || "");
		const actionKeys = Array.isArray(saved?.actionKeys) ? saved.actionKeys : [];
		const sites = Array.isArray(saved?.sites) ? saved.sites : [];
		if (!sessionId) return [];
		const base = globalThis.OnhandConnector.markLinkBase(await connectorRelayUrl());
		const tokens = await connectorMarkLinkTokens(sessionId, actionKeys, sites);
		return tokens.map((token, index) => (token ? globalThis.OnhandConnector.markLink(base, token, String(sites[index] || "")) : ""));
	},
	// Highlights can be saved for a page on this computer only when the relay
	// in use is itself on this computer: a development setup, whose test
	// pages are local. Everyone else's saved pages are on the public web.
	async allowLocalPages() {
		return globalThis.OnhandConnector.isLocalRelayUrl(await connectorRelayUrl());
	},
	// A page an app read, or a look at the list of open pages, added to the
	// list in Onhand's settings so the reader can see it: which page, never
	// what it says. One at a time, so two reads close together are both kept.
	async recordRead(read) {
		const save = async () => {
			const key = globalThis.OnhandConnector.READS_STORAGE_KEY;
			const stored = await chrome.storage.local.get({ [key]: [] });
			await chrome.storage.local.set({ [key]: globalThis.OnhandConnector.addRead(stored[key], read) });
		};
		const saved = connectorReadsQueue.then(save);
		connectorReadsQueue = saved.catch(() => {});
		await saved;
	},
	// One use of a connector tool, by its fixed name. Sent only where the
	// reader shares usage data, like every other feature count.
	countUse(feature) {
		void getOnhandBrowserRuntime()
			.trackEvent("feature_used", { result: feature })
			.catch(() => {});
	},
};

// Runs in the page (Onhand's isolated world): a small card in the corner
// that says one thing and goes away. Its words are Onhand's own.
function showOnhandPageNotice(message, theme) {
	const HOST_ATTRIBUTE = "data-onhand-page-notice";
	for (const old of document.querySelectorAll(`[${HOST_ATTRIBUTE}]`)) old.remove();
	const dark = theme === "dark" || (theme !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true);
	const host = document.createElement("div");
	host.setAttribute(HOST_ATTRIBUTE, "");
	host.style.cssText = "all: initial !important; position: fixed !important; top: 16px !important; right: 16px !important; z-index: 2147483647 !important;";
	const root = host.attachShadow({ mode: "closed" });
	const card = document.createElement("div");
	card.setAttribute("role", "status");
	card.style.cssText = [
		"box-sizing: border-box",
		"max-width: min(22rem, calc(100vw - 32px))",
		"padding: 12px 14px 13px",
		`background: ${dark ? "#1f1d2e" : "#e6dbd1"}`,
		`color: ${dark ? "#e0def4" : "#575279"}`,
		`border: 1px solid ${dark ? "#44415a" : "#cac1b9"}`,
		`border-left: 3px solid ${dark ? "#f6c177" : "#ea9d34"}`,
		"border-radius: 3px",
		"box-shadow: 0 6px 24px rgba(0, 0, 0, 0.18)",
		'font: 15px/1.45 "New York", "Iowan Old Style", Charter, Georgia, serif',
	].join(";");
	const head = document.createElement("div");
	head.style.cssText = `display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 6px; font: 600 11px/1 "Ioskeley Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 0.08em; text-transform: uppercase; color: ${dark ? "#908caa" : "#797593"};`;
	const name = document.createElement("span");
	name.textContent = "Onhand";
	const close = document.createElement("button");
	close.type = "button";
	close.setAttribute("aria-label", "Dismiss");
	close.textContent = "×";
	close.style.cssText = "all: unset; cursor: pointer; font: 16px/1 system-ui, sans-serif; padding: 0 2px; color: inherit;";
	const body = document.createElement("div");
	body.textContent = message;
	head.append(name, close);
	card.append(head, body);
	root.append(card);
	const remove = () => host.remove();
	close.addEventListener("click", remove);
	setTimeout(remove, 20000);
	(document.body || document.documentElement).append(host);
	return true;
}

// Which saved mark each link names: token → [session id, page action key,
// time made] and, for a highlight saved for a page that was not open, the
// site its link shows. A token is random and says nothing about the mark, and it is
// not the id the mark carries in the page, which the page's own scripts can
// read. Kept on this device only; the oldest go first past the limit.
const CONNECTOR_MARK_LINKS_STORAGE_KEY = "onhandConnectorMarkLinks";
const CONNECTOR_MARK_LINKS_KEEP = 2000;
let connectorMarkLinkChain = Promise.resolve();

// sites: for a highlight saved for a page that was not open, the site its
// link shows and must lead to; "" for a mark made on an open page.
function connectorMarkLinkTokens(sessionId, actionKeys, sites = []) {
	const run = async () => {
		const stored = await chrome.storage.local.get({ [CONNECTOR_MARK_LINKS_STORAGE_KEY]: {} });
		const index = stored[CONNECTOR_MARK_LINKS_STORAGE_KEY] && typeof stored[CONNECTOR_MARK_LINKS_STORAGE_KEY] === "object" ? stored[CONNECTOR_MARK_LINKS_STORAGE_KEY] : {};
		const known = new Map(
			Object.entries(index)
				.filter(([, entry]) => Array.isArray(entry) && entry[0] === sessionId)
				.map(([token, entry]) => [entry[1], token]),
		);
		const now = Date.now();
		const tokens = actionKeys.map((actionKey) => {
			if (!actionKey) return "";
			// The same mark sent again keeps the link it already has.
			let token = known.get(actionKey);
			if (!token) {
				token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, "0")).join("");
				known.set(actionKey, token);
			}
			const site = String(sites[actionKeys.indexOf(actionKey)] || "");
			index[token] = site ? [sessionId, actionKey, now, site] : [sessionId, actionKey, now];
			return token;
		});
		const entries = Object.entries(index);
		if (entries.length > CONNECTOR_MARK_LINKS_KEEP) {
			entries.sort((left, right) => (Number(right[1]?.[2]) || 0) - (Number(left[1]?.[2]) || 0));
			for (const [token] of entries.slice(CONNECTOR_MARK_LINKS_KEEP)) delete index[token];
		}
		await chrome.storage.local.set({ [CONNECTOR_MARK_LINKS_STORAGE_KEY]: index });
		return tokens;
	};
	const result = connectorMarkLinkChain.then(run, run);
	connectorMarkLinkChain = result.catch(() => {});
	return result;
}

// A mark's link was opened in this browser: show the mark in its own tab
// (reopening the page and putting the mark back if need be) and close the
// tab the link opened in. An address that names no saved mark is left alone,
// and the page it loads explains itself.
async function openConnectorMarkLink(linkTabId, address) {
	const connector = globalThis.OnhandConnector;
	const stored = await chrome.storage.local.get({ [CONNECTOR_MARK_LINKS_STORAGE_KEY]: {} });
	const bases = [...new Set([connector.MARK_LINK_DEFAULT_BASE, connector.markLinkBase(await connectorRelayUrl())])];
	const { token, site } = connector.markLinkTarget(address, bases);
	const entry = token ? stored[CONNECTOR_MARK_LINKS_STORAGE_KEY]?.[token] : null;
	if (!Array.isArray(entry)) return { opened: false, reason: token ? "unknown" : "not-a-link" };
	const [sessionId, actionKey, , savedSite = ""] = entry;
	// A highlight saved for a page the chat app found: its link opens that
	// page, so it has to say which site that is, and say it truthfully.
	if (String(savedSite || "") !== site) return { opened: false, reason: "site-mismatch" };
	await getOnhandBrowserRuntime().activateAction(actionKey, { sessionPath: sessionId });
	// The link's tab was only a way in. One opened by a click goes away; one
	// the reader typed the address into goes back to where it was.
	const linkTab = await chrome.tabs.get(linkTabId).catch(() => null);
	if (linkTab && connector.markLinkToken(linkTab.url || linkTab.pendingUrl || "", bases) === token) {
		if (typeof linkTab.openerTabId === "number") await chrome.tabs.remove(linkTabId).catch(() => {});
		else await chrome.tabs.goBack(linkTabId).catch(() => chrome.tabs.remove(linkTabId).catch(() => {}));
	}
	return { opened: true };
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
	const address = String(changeInfo?.url || "");
	if (!globalThis.OnhandConnector.couldBeMarkLink(address)) return;
	openConnectorMarkLink(tabId, address).catch((error) => log("Could not open a highlight link", error?.message || String(error)));
}, ...relayPageFilter("/go"));

// --- Connector account --------------------------------------------------------
//
// Signing this browser in to an Onhand account (the relay's half is
// workers/connector/src/accounts.mjs). The reader starts it in settings. A
// tab opens on the relay's own page, where they sign in and confirm; that
// page ends at an address carrying a one-time grant after its "#", which
// this extension reads from the tab and trades, together with a secret it
// kept, for this browser's key. A page cannot finish a sign-in that was not
// started here: the grant is no use without the secret, and the secret never
// leaves the extension.
const CONNECTOR_ACCOUNT_CHECKED_KEY = "onhandConnectorAccountCheckedAt";

async function connectorAccount() {
	const key = globalThis.OnhandConnector.ACCOUNT_STORAGE_KEY;
	const stored = await chrome.storage.local.get({ [key]: null });
	return globalThis.OnhandConnector.accountFromStored(stored[key]);
}

const connectorBrowserName = () =>
	globalThis.OnhandConnector.browserName({ brands: navigator.userAgentData?.brands, platform: navigator.userAgentData?.platform, userAgent: navigator.userAgent });

// The extension's own calls to the relay's account pages. They carry no
// cookie: the relay answers them for a grant or for this browser's key.
async function postToConnectorRelay(path, body) {
	const base = globalThis.OnhandConnector.relayWebBase(await connectorRelayUrl());
	return fetch(`${base}${path}`, { method: "POST", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

// openerTab: the settings tab the reader clicked in, so the sign-in tab
// opens beside it and closing it comes back there.
//
// forUsage: asked for by one of the side panel's Onhand Free prompts, by a
// reader who wants the higher daily limit an account gives. That sign-in
// leaves chat apps off, and the relay's page says so. Not when chat websites
// are already on here: apps on the account would then reach this browser,
// so the usual page, which says they will, is the honest one. In Firefox,
// which has no connector, a sign-in is never for anything but the limit.
//
// next: "chatgpt" for a sign-in started from the side panel's notice about
// Onhand in ChatGPT. Onhand's page in ChatGPT opens in the sign-in's place
// once it is done (finishConnectorAccountSignIn).
async function startConnectorAccountSignIn(openerTab, { forUsage = false, next = "" } = {}) {
	const connector = globalThis.OnhandConnector;
	// Asked only now that the reader has chosen to sign in: does this relay
	// have accounts at all?
	const base = connector.relayWebBase(await connectorRelayUrl());
	// With a time limit: the reader is waiting on a button, and a relay that
	// never answers should end in the message below, not in nothing.
	const offered = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, { credentials: "omit", signal: AbortSignal.timeout(8000) }).then(
		(response) => response.ok,
		() => false,
	);
	if (!offered) return { ok: false, error: "Onhand's sign-in cannot be reached right now. Check your connection and try again." };
	const verifier = connector.generatePairingCode();
	const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, "0")).join("");
	const switches = connector.switchesFromStored(await chrome.storage.local.get({ [connector.ENABLED_STORAGE_KEY]: false, [connector.LOCAL_ENABLED_STORAGE_KEY]: null }));
	const usageOnly = IS_FIREFOX || (forUsage === true && !switches.web);
	await connectorSessionStorage().set({ [connector.ACCOUNT_PENDING_STORAGE_KEY]: { state, verifier, at: Date.now(), usageOnly, ...(next === "chatgpt" && !usageOnly ? { next } : {}) } });
	const theme = (await chrome.storage.local.get({ [ONHAND_THEME_STORAGE_KEY]: "light" }))[ONHAND_THEME_STORAGE_KEY];
	const url = connector.accountConnectAddress(await connectorRelayUrl(), { challenge: await connector.s256(verifier), state, name: connectorBrowserName(), theme, usageOnly });
	const beside = typeof openerTab?.id === "number" ? { openerTabId: openerTab.id, index: openerTab.index + 1, windowId: openerTab.windowId } : {};
	await chrome.tabs.create({ url, ...beside });
	return { ok: true };
}

// "Add to ChatGPT" in the side panel's notice. ChatGPT reaches this browser
// through the reader's Onhand account, so a browser that is not signed in
// signs in first, and Onhand's page in ChatGPT then opens in the sign-in's
// place. A browser that is signed in goes straight there. One signed in
// with chat apps turned off (a sign-in made for Onhand Free's limit, or the
// switch in Options) has them turned on: the notice said it would.
async function addOnhandToChatgpt(openerTab) {
	const connector = globalThis.OnhandConnector;
	if (IS_FIREFOX) return { ok: false, error: "Onhand for Firefox does not work with chat apps yet." };
	const account = await connectorAccount();
	if (!account) {
		const started = await startConnectorAccountSignIn(openerTab, { next: "chatgpt" });
		return started.ok ? { ok: true, step: "sign-in" } : started;
	}
	const stored = await chrome.storage.local.get({ [connector.ENABLED_STORAGE_KEY]: false, [connector.LOCAL_ENABLED_STORAGE_KEY]: null });
	const switches = connector.switchesFromStored(stored);
	// The other switch is written as it stands (see signedInUpdate).
	if (!switches.web) await chrome.storage.local.set({ [connector.ENABLED_STORAGE_KEY]: true, [connector.LOCAL_ENABLED_STORAGE_KEY]: switches.local });
	const beside = typeof openerTab?.id === "number" ? { openerTabId: openerTab.id, index: openerTab.index + 1, windowId: openerTab.windowId } : {};
	try {
		await chrome.tabs.create({ url: connector.CHATGPT_PLUGIN_URL, ...beside });
		return { ok: true, step: "opened" };
	} catch (error) {
		return { ok: false, error: error?.message || "Could not open ChatGPT." };
	}
}

// The account's page on the relay, in a new tab and in Onhand's theme. The
// page asks for a sign-in of its own when this browser has none there.
async function openConnectorAccountPage(openerTab) {
	const theme = (await chrome.storage.local.get({ [ONHAND_THEME_STORAGE_KEY]: "light" }))[ONHAND_THEME_STORAGE_KEY];
	const url = globalThis.OnhandConnector.accountPageAddress(await connectorRelayUrl(), theme);
	const beside = typeof openerTab?.id === "number" ? { openerTabId: openerTab.id, index: openerTab.index + 1, windowId: openerTab.windowId } : {};
	try {
		await chrome.tabs.create({ url, ...beside });
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error?.message || "Could not open your account page." };
	}
}

// A tab reached the address the connect page ends at.
async function finishConnectorAccountSignIn(tabId, address) {
	const connector = globalThis.OnhandConnector;
	const landing = connector.accountLanding(address, await connectorRelayUrl());
	if (!landing) return { finished: false, reason: "not-a-landing" };
	const key = connector.ACCOUNT_PENDING_STORAGE_KEY;
	const pending = connector.pendingAccountSignIn((await connectorSessionStorage().get({ [key]: null }))[key]);
	// Not a sign-in this browser started, or one that ran out: left alone.
	if (!pending || pending.state !== landing.state) return { finished: false, reason: "not-started-here" };
	await connectorSessionStorage().remove(key);
	if (landing.cancelled) {
		await chrome.tabs.remove(tabId).catch(() => {});
		return { finished: false, reason: "cancelled" };
	}
	const response = await postToConnectorRelay("/account/browsers", { grant: landing.grant, verifier: pending.verifier, name: connectorBrowserName() });
	const account = response.ok ? connector.accountFromStored(await response.json().catch(() => null)) : null;
	// The page says what to do when its tab stays open.
	if (!account) return { finished: false, reason: "refused" };
	// Signed in, and chat websites on: the reader said yes to both on the
	// relay's page, wherever they started from (the side panel's menu has no
	// switch to turn on first). A sign-in for Onhand Free's limit alone
	// stores the account and turns nothing on, as its page said.
	const switches = await chrome.storage.local.get({ [connector.ENABLED_STORAGE_KEY]: false, [connector.LOCAL_ENABLED_STORAGE_KEY]: null });
	await chrome.storage.local.set(connector.signedInUpdate(switches, account, { usageOnly: pending.usageOnly }));
	// A sign-in the reader started with "Add to ChatGPT" goes on to Onhand's
	// page there: a new tab where the sign-in's tab was, so that Back on
	// ChatGPT's page does not lead to the sign-in's last page. Any other
	// sign-in ends where it began.
	if (pending.next === "chatgpt") {
		const signInTab = await chrome.tabs.get(tabId).catch(() => null);
		const place = signInTab ? { index: signInTab.index, windowId: signInTab.windowId, ...(typeof signInTab.openerTabId === "number" ? { openerTabId: signInTab.openerTabId } : {}) } : {};
		await chrome.tabs.create({ url: connector.CHATGPT_PLUGIN_URL, ...place }).catch(() => {});
	}
	await chrome.tabs.remove(tabId).catch(() => {});
	// The limit is the higher one from now on: the side panel is told.
	void getOnhandBrowserRuntime().refreshFreeTierUsage().catch(() => {});
	return { finished: true };
}

async function signOutConnectorAccount() {
	const connector = globalThis.OnhandConnector;
	const account = await connectorAccount();
	await chrome.storage.local.remove(connector.ACCOUNT_STORAGE_KEY);
	// The relay is told too, so the key stops working there. If it cannot be
	// reached the browser is signed out here all the same, and can be removed
	// on the account page.
	if (account) await postToConnectorRelay("/account/browser/signout", { browserId: account.browserId, browserKey: account.browserKey }).catch(() => {});
	// Onhand Free's limit is the ordinary one again.
	void getOnhandBrowserRuntime().refreshFreeTierUsage().catch(() => {});
	return { ok: true };
}

// Asks the relay whether this browser is still on its account, and signs it
// out here when the relay says it is not. Only that clear answer does: a
// relay that cannot be reached says nothing either way.
async function checkConnectorAccount({ minGapMs = 30 * 1000 } = {}) {
	// When it last asked is kept where it outlives this worker's sleeps.
	const store = connectorSessionStorage();
	const last = Number((await store.get({ [CONNECTOR_ACCOUNT_CHECKED_KEY]: 0 }))[CONNECTOR_ACCOUNT_CHECKED_KEY]) || 0;
	if (Date.now() - last < minGapMs) return;
	await store.set({ [CONNECTOR_ACCOUNT_CHECKED_KEY]: Date.now() });
	const account = await connectorAccount();
	if (!account) return;
	const response = await postToConnectorRelay("/account/browser/status", { browserId: account.browserId, browserKey: account.browserKey }).catch(() => null);
	if (response?.status !== 401) return;
	// Unless the reader has signed in again in the meantime.
	if ((await connectorAccount())?.browserId === account.browserId) await chrome.storage.local.remove(globalThis.OnhandConnector.ACCOUNT_STORAGE_KEY);
}

// A browser signed in only for Onhand Free's limit keeps no connection to the
// relay, so nothing tells it when it is signed out from the account's page.
// Onhand Free does: its answer about today's usage says whether the request
// counted as signed in. When it did not, though an account is stored here,
// the relay is asked.
const ONHAND_FREE_USAGE_STORAGE_KEY = "onhandFreeTierUsage";
chrome.storage.onChanged.addListener((changes, areaName) => {
	if (areaName !== "local" || changes[ONHAND_FREE_USAGE_STORAGE_KEY]?.newValue?.signedIn !== false) return;
	connectorAccount()
		.then((account) => (account ? checkConnectorAccount({ minGapMs: 10 * 60 * 1000 }) : null))
		.catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
	const address = String(changeInfo?.url || "");
	if (!globalThis.OnhandConnector.couldBeAccountLanding(address)) return;
	finishConnectorAccountSignIn(tabId, address).catch((error) => log("Could not finish signing in to the Onhand account", error?.message || String(error)));
}, ...relayPageFilter("/account/browser-connected"));

// Brings the open connections in line with the settings. A wake-up with
// unchanged settings only retries a connection that is down.
function syncConnector() {
	connectorSyncChain = connectorSyncChain.then(syncConnectorNow, syncConnectorNow);
	return connectorSyncChain;
}

async function syncConnectorNow() {
	const connector = globalThis.OnhandConnector;
	const stored = await chrome.storage.local.get({
		[connector.ENABLED_STORAGE_KEY]: false,
		[connector.LOCAL_ENABLED_STORAGE_KEY]: null,
		[connector.TOKEN_STORAGE_KEY]: "",
		[connector.RELAY_URL_STORAGE_KEY]: "",
		[connector.ACCOUNT_STORAGE_KEY]: null,
	});
	const token = String(stored[connector.TOKEN_STORAGE_KEY] || "");
	const paired = connector.PAIRING_CODE_PATTERN.test(token);
	const switches = connector.switchesFromStored(stored);
	const account = connector.accountFromStored(stored[connector.ACCOUNT_STORAGE_KEY]);
	const relayUrl = connector.relayUrlInUse(stored[connector.RELAY_URL_STORAGE_KEY]);
	// Each switch opens its own link: a program on this computer is dialed
	// only when its switch is on, with the pairing code. The relay is dialed
	// only when chat websites are on and this browser is signed in to an
	// Onhand account, and that link is proved with the browser's key: it is
	// the one an app that signed in to the same account is sent down.
	// Never in Firefox, which leaves the connector out: an account there is
	// for Onhand Free's higher limit and nothing else.
	const targets = IS_FIREFOX ? [] : [
		...(paired && switches.local ? [{ kind: "local", baseUrl: connector.DEFAULT_LOCAL_URL, token }] : []),
		...(account && switches.web ? [{ kind: "account", baseUrl: relayUrl, token: account.browserKey, id: account.browserId }] : []),
	];
	const enabled = targets.length > 0;
	const configKey = JSON.stringify(targets);
	if (configKey === connectorConfigKey) {
		for (const entry of connectorLinks) entry.link.nudge();
		return;
	}
	connectorConfigKey = configKey;
	for (const entry of connectorLinks) entry.link.stop();
	connectorLinks = targets.map(({ kind, baseUrl, token: secret, id }) => ({
		kind,
		link: connector.createLink({
			kind,
			baseUrl,
			token: secret,
			id,
			version: chrome.runtime.getManifest().version,
			onCall: (tool, args, meta) => connector.runTool(tool, args, connectorToolDeps, meta),
			// The relay closes a signed-in browser's link with these codes when
			// the browser was signed out or its key is not the one on record.
			// A link that will not open at all may mean the same, so that is
			// asked about too, now and then.
			onClosed: (code) => {
				if (kind !== "account") return;
				checkConnectorAccount({ minGapMs: code === 4005 || code === 4003 ? 30 * 1000 : 10 * 60 * 1000 }).catch(() => {});
			},
			log,
		}),
	}));
	for (const entry of connectorLinks) entry.link.start();
	// A closed connection can only be retried while the worker is awake, and
	// the worker sleeps after 30 s without one. The alarm wakes it to try again.
	if (enabled) await chrome.alarms?.create(ONHAND_CONNECTOR_ALARM, { periodInMinutes: 0.5 });
	else await chrome.alarms?.clear(ONHAND_CONNECTOR_ALARM);
}

chrome.alarms?.onAlarm.addListener((alarm) => {
	if (alarm?.name !== ONHAND_CONNECTOR_ALARM) return;
	syncConnector().catch((error) => log("Connector retry failed", error?.message || String(error)));
});

initializeExtensionSurface();
syncConnector().catch((error) => log("Could not start the connector", error?.message || String(error)));
