const RUNTIME_STORAGE_KEY = "onhandBrowserRuntime";
const THEME_STORAGE_KEY = "onhandSidebarTheme";
const CODEX_PROVIDER = "openai-codex";
const CODEX_MODEL = "gpt-6-luna";
const FREE_TIER_PROVIDER = "onhand-free";
const API_PROVIDERS = {
	openai: {
		name: "OpenAI",
		defaultModel: "gpt-6-luna",
		keyLabel: "OpenAI API key",
		keyPlaceholder: "sk-...",
		keyPrefix: "sk-",
		capabilities: { realtime: true, vision: true, tools: true, structuredOutput: true },
	},
	anthropic: {
		name: "Anthropic",
		defaultModel: "claude-opus-5-5",
		keyLabel: "Anthropic API key",
		keyPlaceholder: "sk-ant-...",
		keyPrefix: "sk-ant-",
		capabilities: { realtime: false, vision: true, tools: true, structuredOutput: true },
	},
	google: {
		name: "Google Gemini",
		defaultModel: "gemini-3.8-flash",
		keyLabel: "Gemini API key",
		keyPlaceholder: "AIza...",
		keyPrefix: "AIza",
		capabilities: { realtime: false, vision: true, tools: true, structuredOutput: true },
	},
	openrouter: {
		name: "OpenRouter",
		defaultModel: "deepseek/deepseek-v4-flash",
		keyLabel: "OpenRouter API key",
		keyPlaceholder: "sk-or-...",
		keyPrefix: "sk-or-",
		capabilities: { realtime: false, vision: false, tools: true, structuredOutput: false },
	},
	"onhand-free": {
		name: "Onhand Free",
		defaultModel: "gpt-6-luna",
		keyLabel: "No key needed",
		keyPlaceholder: "",
		keyless: true,
		// The free-tier worker only serves its allowlisted model, so a
		// custom-model field would be a dead end.
		lockedModels: true,
		capabilities: { realtime: false, vision: false, tools: true, structuredOutput: false },
	},
};
const VOICE_MODEL = "GPT-Live 1.1";
const VOICE_PRICE = "$0.05 per connected minute, plus model usage";
const DIAGNOSTICS_OPTIONAL_HELP =
	"Sends the extension version, model category, event names, coarse errors, redacted crash reports and counts, under a random ID for this install. Never prompts, page content, URLs, screenshots, saved sessions, transcripts or keys.";
const DIAGNOSTICS_FREE_HELP =
	"Required for Onhand Free, so Onhand can watch reliability, usage limits, costs, crashes and abuse. Still never sends prompts, page content, URLs, screenshots, saved sessions, transcripts or keys.";
const DIAGNOSTICS_FIREFOX_HELP =
	"Firefox decides this: it asks whether to share technical data when you install Onhand, and you can change it in about:addons under Onhand's Permissions and data. Never sends prompts, page content, URLs, screenshots, saved sessions, transcripts or keys.";
const IS_FIREFOX = typeof globalThis.browser?.runtime?.getBrowserInfo === "function";
// In Firefox, Mozilla's built-in consent for technical data replaces Onhand's
// own switch (see diagnosticsSharingAllowed in browser-runtime.ts).
let firefoxTechnicalDataGranted = false;
// Text fields save this long after the last keystroke, and right away when
// they lose focus.
const TYPING_SAVE_DELAY_MS = 1000;

const authModeRadios = [...document.querySelectorAll('input[name="authMode"]')];
const authModeInput = {
	get value() {
		return authModeRadios.find((radio) => radio.checked)?.value || "oauth";
	},
	set value(mode) {
		for (const radio of authModeRadios) radio.checked = radio.value === mode;
	},
};
const modePanels = [...document.querySelectorAll("[data-mode-panel]")];
const providerInput = document.getElementById("aiProvider");
const modelFieldEl = document.getElementById("modelField");
const modelSelectEl = document.getElementById("aiModelSelect");
const aiModelInput = document.getElementById("aiModel");
const modelHelpEl = document.getElementById("modelHelp");
const capabilityStatusEl = document.getElementById("capabilityStatus");
const apiKeySectionEl = document.getElementById("apiKeySection");
const aiApiKeyInput = document.getElementById("aiApiKey");
const apiKeyLabelEl = document.getElementById("apiKeyLabel");
const apiKeyHelpEl = document.getElementById("apiKeyHelp");
const removeKeyButton = document.getElementById("removeKey");
const codexSpeedFieldEl = document.getElementById("codexSpeedField");
const codexSpeedInput = document.getElementById("codexSpeed");
const openAiKeyFieldEl = document.getElementById("openAiKeyField");
const openAiKeyOptionalEl = document.getElementById("openAiKeyOptional");
const openAiKeyHomeEl = document.getElementById("openAiKeyHome");
const voiceOpenAiKeyHomeEl = document.getElementById("voiceOpenAiKeyHome");
const realtimeOpenAiApiKeyInput = document.getElementById("realtimeOpenAiApiKey");
const realtimeOpenAiKeyHelpEl = document.getElementById("realtimeOpenAiKeyHelp");
const realtimeVoiceEnabledInput = document.getElementById("realtimeVoiceEnabled");
const realtimeVoiceHelpEl = document.getElementById("realtimeVoiceHelp");
const voiceOptionsEl = document.getElementById("voiceOptions");
const liveDelegationInput = document.getElementById("liveDelegation");
const liveResponsesModelFieldEl = document.getElementById("liveResponsesModelField");
const liveResponsesModelInput = document.getElementById("liveResponsesModel");
const liveInterruptionInput = document.getElementById("liveInterruptionEnabled");
const diagnosticsEnabledInput = document.getElementById("diagnosticsEnabled");
const diagnosticsHelpEl = document.getElementById("diagnosticsHelp");
const advancedRuntimeInspectionEnabledInput = document.getElementById("advancedRuntimeInspectionEnabled");
const followUpSuggestionsEnabledInput = document.getElementById("followUpSuggestionsEnabled");
if (IS_FIREFOX) {
	// Firefox builds never run page scripts (see RUNTIME_JS_ALLOWED in
	// browser-runtime.ts), so the switch has nothing to control there.
	advancedRuntimeInspectionEnabledInput?.closest(".toggle-field")?.setAttribute("hidden", "");
	globalThis.browser.permissions
		.getAll()
		.then((permissions) => {
			firefoxTechnicalDataGranted = Array.isArray(permissions?.data_collection) && permissions.data_collection.includes("technicalAndInteraction");
			syncDiagnosticsFields();
		})
		.catch(() => {});
}
const experimentalModelLaneClassifierInput = document.getElementById("experimentalModelLaneClassifier");
const statusEl = document.getElementById("status");
const codexAuthSummaryEl = document.getElementById("codexAuthSummary");
const authProgressEl = document.getElementById("authProgress");
const codexSignInButton = document.querySelector(`[data-oauth-provider="${CODEX_PROVIDER}"]`);
const signOutAuthButton = document.getElementById("signOutAuth");
const toastEl = document.getElementById("toast");
let runtimePublicSettings = null;
let pendingApiKeys = {};
let lastStatus = null;
// The reader's own diagnostics choice. Onhand Free requires diagnostics and
// shows the box ticked while it is selected, but with autosave a glance at
// the Free option must not leave diagnostics on after switching away.
let diagnosticsChoice = false;

function applyOnhandTheme(value) {
	const theme = String(value || "light").toLowerCase();
	document.documentElement.dataset.onhandTheme = ["light", "dark", "system"].includes(theme) ? theme : "light";
}

chrome.storage.local.get({ [THEME_STORAGE_KEY]: "light" }).then((stored) => applyOnhandTheme(stored[THEME_STORAGE_KEY]));
chrome.storage.onChanged.addListener((changes, area) => {
	if (area === "local" && changes[THEME_STORAGE_KEY]) applyOnhandTheme(changes[THEME_STORAGE_KEY].newValue);
});

let toastTimer = null;
function showToast(message, kind = "") {
	toastEl.textContent = message;
	toastEl.className = `toast show${kind ? ` ${kind}` : ""}`;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		toastEl.className = `toast${kind ? ` ${kind}` : ""}`;
	}, kind === "error" ? 5000 : 1600);
}

function renderStatus(data) {
	statusEl.textContent = typeof data === "string" ? data : JSON.stringify(data, null, 2);
}

function renderAuthProgress(event) {
	const lines = [
		event.status ? `${event.status}` : "",
		event.detail ? `${event.detail}` : "",
		event.url ? `${event.url}` : "",
	].filter(Boolean);
	authProgressEl.hidden = false;
	authProgressEl.textContent = lines.join(" · ") || "Signing in…";
}

// Programmatic updates must not move the caret or overwrite what the reader
// is typing while an autosave refreshes the form.
function setInputValue(input, value) {
	if (document.activeElement === input || input.value === value) return;
	input.value = value;
}

function isCodexSignInMode() {
	return authModeInput.value === "oauth";
}

// "Onhand Free" is its own choice in the UI, but it is stored as authMode
// "api-key" + provider "onhand-free" so the runtime and the sidebar onboarding
// flow need no schema change.
function isFreeTierMode() {
	return authModeInput.value === "free";
}

function getProviderMeta(providerId) {
	return API_PROVIDERS[providerId] || API_PROVIDERS.openai;
}

function getOAuthProviderMeta(providerId) {
	return runtimePublicSettings?.oauthProviders?.find((provider) => provider.id === providerId) || null;
}

function getProviderDefaultModel(providerId) {
	if (providerId === CODEX_PROVIDER) return getOAuthProviderMeta(providerId)?.defaultModel || CODEX_MODEL;
	return getProviderMeta(providerId).defaultModel;
}

function selectedProvider() {
	if (isCodexSignInMode()) return CODEX_PROVIDER;
	if (isFreeTierMode()) return FREE_TIER_PROVIDER;
	return providerInput.value || "openai";
}

function selectedApiKeyProvider() {
	if (isCodexSignInMode()) return "openai";
	if (isFreeTierMode()) return FREE_TIER_PROVIDER;
	return providerInput.value || "openai";
}

function selectedModel() {
	return aiModelInput.value.trim() || getProviderDefaultModel(selectedProvider());
}

function providerModels(providerId) {
	return runtimePublicSettings?.providerModels?.[providerId] || [];
}

function hasSavedKey(providerId) {
	return Boolean(runtimePublicSettings?.apiKeyProviders?.find((provider) => provider.id === providerId)?.hasApiKey);
}

function populateModelSelect(providerId, selectedId) {
	const models = providerModels(providerId);
	const fallbackModelId = getProviderDefaultModel(providerId);
	const lockedModels = Boolean(getProviderMeta(providerId).lockedModels);
	modelSelectEl.textContent = "";
	for (const model of models) {
		const option = document.createElement("option");
		option.value = model.id;
		option.textContent = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
		modelSelectEl.append(option);
	}
	if (lockedModels && !models.length) {
		const option = document.createElement("option");
		option.value = fallbackModelId;
		option.textContent = fallbackModelId;
		modelSelectEl.append(option);
	}
	if (!lockedModels) {
		const customOption = document.createElement("option");
		customOption.value = "__custom__";
		customOption.textContent = models.length ? "Other model…" : "Model id";
		modelSelectEl.append(customOption);
	}
	if (models.some((model) => model.id === selectedId)) {
		modelSelectEl.value = selectedId;
		setInputValue(aiModelInput, selectedId);
		aiModelInput.hidden = true;
	} else if (lockedModels) {
		modelSelectEl.value = models[0]?.id || fallbackModelId;
		setInputValue(aiModelInput, modelSelectEl.value);
		aiModelInput.hidden = true;
	} else {
		modelSelectEl.value = "__custom__";
		setInputValue(aiModelInput, selectedId || fallbackModelId);
		aiModelInput.hidden = false;
	}
}

function isOpenAiApiKeyMode() {
	return authModeInput.value === "api-key" && (providerInput.value || "openai") === "openai";
}

function isRealtimeVoiceEnabled() {
	return Boolean(realtimeVoiceEnabledInput.checked);
}

// Only API-key models can lack a feature Onhand needs; say so, otherwise stay quiet.
function syncCapabilityStatus() {
	capabilityStatusEl.hidden = true;
	if (authModeInput.value !== "api-key") return;
	const providerId = selectedProvider();
	const modelId = selectedModel();
	const meta = getProviderMeta(providerId);
	const model = providerModels(providerId).find((candidate) => candidate.id === modelId);
	const caps = model
		? { vision: model.input?.includes?.("image"), tools: Boolean(model.tools), structuredOutput: Boolean(model.structuredOutput) }
		: meta.capabilities;
	const unsupported = [caps.vision ? "" : "images", caps.tools ? "" : "page tools", caps.structuredOutput ? "" : "structured output"].filter(Boolean);
	if (!unsupported.length) return;
	capabilityStatusEl.hidden = false;
	capabilityStatusEl.textContent = `${meta.name} ${modelId} may not support ${unsupported.join(", ")}. Onhand shows an error if a request needs one.`;
}

// Ultrafast is offered per model. A model without it shows Standard and Fast,
// and an Ultrafast choice made on another model drops to Fast.
function syncCodexSpeedField() {
	const models = providerModels(CODEX_PROVIDER);
	const model = models.find((candidate) => candidate.id === selectedModel());
	// Until the model list has loaded, the saved choice stays as it is.
	const speeds = !models.length ? ["standard", "fast", "ultrafast"] : Array.isArray(model?.speeds) ? model.speeds : ["standard", "fast"];
	for (const option of codexSpeedInput.options) {
		const offered = speeds.includes(option.value);
		option.hidden = !offered;
		option.disabled = !offered;
	}
	if (!speeds.includes(codexSpeedInput.value)) codexSpeedInput.value = speeds.includes("fast") ? "fast" : "standard";
}

function syncAuthModeFields() {
	const mode = authModeInput.value;
	for (const panel of modePanels) panel.hidden = panel.dataset.modePanel !== mode;
	codexSpeedFieldEl.hidden = mode !== "oauth";
	if (mode === "oauth") {
		modelFieldEl.hidden = false;
		const currentModelId = aiModelInput.value.trim();
		const models = providerModels(CODEX_PROVIDER);
		if (!currentModelId || (models.length && !models.some((model) => model.id === currentModelId))) {
			aiModelInput.value = getProviderDefaultModel(CODEX_PROVIDER);
		}
		populateModelSelect(CODEX_PROVIDER, aiModelInput.value.trim());
		modelHelpEl.textContent = "Which models you can pick depends on your ChatGPT plan.";
	} else if (mode === "free") {
		modelFieldEl.hidden = true;
		aiModelInput.value = getProviderDefaultModel(FREE_TIER_PROVIDER);
		populateModelSelect(FREE_TIER_PROVIDER, aiModelInput.value);
	} else {
		modelFieldEl.hidden = false;
		const providerId = providerInput.value || "openai";
		const currentModelId = aiModelInput.value.trim();
		const isOtherModeModel =
			currentModelId === CODEX_MODEL ||
			providerModels(CODEX_PROVIDER).some((model) => model.id === currentModelId) ||
			(currentModelId === getProviderDefaultModel(FREE_TIER_PROVIDER) && !providerModels(providerId).some((model) => model.id === currentModelId));
		if (!currentModelId || isOtherModeModel) aiModelInput.value = getProviderMeta(providerId).defaultModel;
		populateModelSelect(providerId, aiModelInput.value.trim());
		modelHelpEl.textContent = "";
	}
	modelHelpEl.hidden = !modelHelpEl.textContent;
	syncCodexSpeedField();
	syncDiagnosticsFields();
	syncApiKeyFields();
	syncCapabilityStatus();
}

function syncDiagnosticsFields() {
	if (IS_FIREFOX) {
		diagnosticsEnabledInput.checked = firefoxTechnicalDataGranted;
		diagnosticsEnabledInput.disabled = true;
		diagnosticsHelpEl.textContent = DIAGNOSTICS_FIREFOX_HELP;
		return;
	}
	if (isFreeTierMode()) {
		diagnosticsEnabledInput.checked = true;
		diagnosticsEnabledInput.disabled = true;
		diagnosticsHelpEl.textContent = DIAGNOSTICS_FREE_HELP;
		return;
	}
	diagnosticsEnabledInput.checked = diagnosticsChoice;
	diagnosticsEnabledInput.disabled = false;
	diagnosticsHelpEl.textContent = DIAGNOSTICS_OPTIONAL_HELP;
}

function syncApiKeyFields() {
	const providerId = selectedApiKeyProvider();
	const meta = getProviderMeta(providerId);
	apiKeySectionEl.hidden = authModeInput.value !== "api-key" || Boolean(meta.keyless);
	apiKeyLabelEl.textContent = meta.keyLabel;
	aiApiKeyInput.placeholder = meta.keyPlaceholder;
	setInputValue(aiApiKeyInput, pendingApiKeys[providerId] || "");
	removeKeyButton.hidden = !hasSavedKey(providerId);
	syncApiKeyHelp();
	syncRealtimeVoiceFields();
}

// A key for another provider, or part of a key, saves fine and then fails on
// the first question, so the help line says so while the key is in view.
function apiKeyMismatchNote(providerId, key) {
	const meta = getProviderMeta(providerId);
	if (!key || !meta.keyPrefix) return "";
	const owner = Object.values(API_PROVIDERS)
		.filter((candidate) => candidate.keyPrefix && key.startsWith(candidate.keyPrefix))
		.sort((left, right) => right.keyPrefix.length - left.keyPrefix.length)[0];
	if (owner === meta) return "";
	if (owner) return `This looks like a key for ${owner.name}, not ${meta.name}. Pick ${owner.name} above, or paste your ${meta.name} key.`;
	return `${meta.name} keys start with ${meta.keyPrefix}. Check that you copied the whole key.`;
}

function syncApiKeyHelp() {
	const providerId = selectedApiKeyProvider();
	const note = apiKeyMismatchNote(providerId, String(pendingApiKeys[providerId] || "").trim());
	apiKeyHelpEl.classList.toggle("warn", Boolean(note));
	apiKeyHelpEl.textContent = note || (hasSavedKey(providerId) ? "Saved. Stored only in this browser." : "Stored only in this browser.");
}

// One OpenAI API key field serves both voice and, with a ChatGPT plan, the
// quick request check that lets answers start sooner. It sits under the
// model in ChatGPT mode and under Voice otherwise; with OpenAI as the API-key
// provider, that key already is the OpenAI key.
function syncRealtimeVoiceFields() {
	const enabled = isRealtimeVoiceEnabled();
	const openAiKey = isOpenAiApiKeyMode() ? aiApiKeyInput.value.trim() : String(pendingApiKeys.openai || "");
	const hasOpenAiKey = Boolean(openAiKey) || hasSavedKey("openai");
	const showInModel = isCodexSignInMode();
	const showInVoice = !showInModel && enabled && !isOpenAiApiKeyMode();
	openAiKeyFieldEl.hidden = !showInModel && !showInVoice;
	if (showInModel && openAiKeyFieldEl.parentElement !== openAiKeyHomeEl) openAiKeyHomeEl.append(openAiKeyFieldEl);
	if (showInVoice && openAiKeyFieldEl.parentElement !== voiceOpenAiKeyHomeEl) voiceOpenAiKeyHomeEl.append(openAiKeyFieldEl);
	openAiKeyOptionalEl.hidden = !showInModel;
	setInputValue(realtimeOpenAiApiKeyInput, pendingApiKeys.openai || "");
	const saved = hasSavedKey("openai") ? "Saved. " : "";
	realtimeOpenAiKeyHelpEl.textContent = showInModel
		? `${saved}Lets answers start up to 2 seconds sooner (Onhand uses it for a quick check of each request, about $0.0003) and turns on voice. Stored only in this browser.`
		: `${saved}Voice uses this key for ${VOICE_MODEL}. Stored only in this browser.`;

	voiceOptionsEl.hidden = !enabled;
	realtimeVoiceHelpEl.classList.remove("warn");
	if (!enabled) {
		realtimeVoiceHelpEl.textContent = `Talk with Onhand using ${VOICE_MODEL}: ${VOICE_PRICE}. Needs an OpenAI API key.`;
	} else if (!hasOpenAiKey) {
		realtimeVoiceHelpEl.textContent = `Add an OpenAI API key ${showInModel ? "above" : "below"} to start voice.`;
		realtimeVoiceHelpEl.classList.add("warn");
	} else {
		realtimeVoiceHelpEl.textContent = `On. ${VOICE_PRICE[0].toUpperCase()}${VOICE_PRICE.slice(1)}.`;
	}
}

function syncLiveFields() {
	liveResponsesModelFieldEl.hidden = liveDelegationInput.value !== "responses";
}

function collectApiKeys() {
	if (!apiKeySectionEl.hidden) pendingApiKeys[selectedApiKeyProvider()] = aiApiKeyInput.value.trim();
	if (!openAiKeyFieldEl.hidden) pendingApiKeys.openai = realtimeOpenAiApiKeyInput.value.trim();
	return Object.fromEntries(Object.entries(pendingApiKeys).filter(([, key]) => key));
}

async function loadForm() {
	const stored = await chrome.storage.local.get({ [RUNTIME_STORAGE_KEY]: null });
	const runtimeSettings = stored[RUNTIME_STORAGE_KEY]?.settings || {};
	pendingApiKeys = { ...(runtimeSettings.aiApiKeys || {}) };
	if (runtimeSettings.aiApiKey && !pendingApiKeys.openai) pendingApiKeys.openai = runtimeSettings.aiApiKey;
	const storedProvider = API_PROVIDERS[runtimeSettings.aiProvider] ? runtimeSettings.aiProvider : "openai";
	authModeInput.value =
		runtimeSettings.authMode === "api-key" ? (storedProvider === FREE_TIER_PROVIDER ? "free" : "api-key") : "oauth";
	providerInput.value = storedProvider === FREE_TIER_PROVIDER ? "openai" : storedProvider;
	realtimeVoiceEnabledInput.checked = Boolean(runtimeSettings.realtimeVoiceEnabled);
	// Mirrors the runtime's one-time voice migration: values saved before it
	// adopt the Onhand agent as Live's backend; later saved choices are kept.
	const voiceChoicesSaved = runtimeSettings.voiceDefaultsMigrated === true;
	liveDelegationInput.value = voiceChoicesSaved && runtimeSettings.liveDelegation === "responses" ? "responses" : "client";
	liveInterruptionInput.checked = Boolean(runtimeSettings.liveInterruptionEnabled);
	liveResponsesModelInput.value = runtimeSettings.liveResponsesModel === "gpt-5.6-luna" ? "gpt-5.6-luna" : "gpt-5.6-terra";
	syncLiveFields();
	diagnosticsChoice = Boolean(runtimeSettings.diagnosticsEnabled);
	diagnosticsEnabledInput.checked = diagnosticsChoice;
	advancedRuntimeInspectionEnabledInput.checked = runtimeSettings.advancedRuntimeInspectionEnabled !== false;
	// A choice saved before the three-way setting was a Fast mode checkbox.
	const savedSpeed = runtimeSettings.codexSpeed || (runtimeSettings.codexFastModeEnabled === true ? "fast" : "standard");
	codexSpeedInput.value = ["fast", "ultrafast"].includes(savedSpeed) ? savedSpeed : "standard";
	// Default-on: unset storage renders checked, like the classifier below.
	followUpSuggestionsEnabledInput.checked = runtimeSettings.followUpSuggestionsEnabled !== false;
	// Default-on (see DEFAULT_SETTINGS): unset storage must render CHECKED, or
	// the first autosave would write an explicit false and silently opt the
	// user out before their first turn. A false saved without the marker is the
	// old default and no choice, as the runtime reads it too.
	experimentalModelLaneClassifierInput.checked = runtimeSettings.modelLaneClassifierDefaultMigrated !== true || runtimeSettings.experimentalModelLaneClassifier !== false;
	const modelProviderId = isCodexSignInMode() ? CODEX_PROVIDER : isFreeTierMode() ? FREE_TIER_PROVIDER : providerInput.value;
	aiModelInput.value = runtimeSettings.aiModel || getProviderDefaultModel(modelProviderId);
	syncAuthModeFields();
}

function syncCodexAuthCard() {
	const codex = runtimePublicSettings?.signedInProviders?.find((provider) => provider.id === CODEX_PROVIDER);
	const signedIn = Boolean(codex?.signedIn);
	codexSignInButton.hidden = signedIn;
	signOutAuthButton.hidden = !signedIn;
	if (!signedIn) {
		codexAuthSummaryEl.textContent = "Not signed in.";
		return;
	}
	const identity = codex.email || codex.accountId || "";
	codexAuthSummaryEl.textContent = codex.expired
		? "Session expired. Sign out, then sign in again."
		: `Signed in${identity ? ` as ${identity}` : ""}.`;
}

async function refreshStatus() {
	const response = await chrome.runtime.sendMessage({ type: "get-status" });
	if (!response?.ok) {
		renderStatus(response?.error || "Could not read background status");
		return;
	}
	lastStatus = response.status;
	runtimePublicSettings = response.status?.browserRuntime || null;
	syncCodexAuthCard();
	renderStatus(response.status);
	syncAuthModeFields();
}

async function save() {
	const aiApiKeys = collectApiKeys();
	const response = await chrome.runtime.sendMessage({
		type: "browser-runtime:update-settings",
		aiProvider: selectedProvider(),
		aiModel: selectedModel(),
		authMode: isCodexSignInMode() ? "oauth" : "api-key",
		realtimeVoiceEnabled: isRealtimeVoiceEnabled(),
		liveDelegation: liveDelegationInput.value,
		liveInterruptionEnabled: liveInterruptionInput.checked,
		liveResponsesModel: liveResponsesModelInput.value,
		diagnosticsEnabled: isFreeTierMode() || diagnosticsChoice,
		advancedRuntimeInspectionEnabled: Boolean(advancedRuntimeInspectionEnabledInput.checked),
		codexSpeed: codexSpeedInput.value,
		followUpSuggestionsEnabled: Boolean(followUpSuggestionsEnabledInput.checked),
		experimentalModelLaneClassifier: Boolean(experimentalModelLaneClassifierInput.checked),
		aiApiKey: aiApiKeys.openai || "",
		aiApiKeys,
	});
	if (!response?.ok) throw new Error(response?.error || "Could not save settings.");
	await refreshStatus();
}

// Every change saves itself. Saves run one at a time, so a quick run of
// changes cannot finish out of order and leave an older value stored.
//
// A save sends the whole form, so nothing is saved before the stored settings
// are in it: a click that came first stored blanks over the reader's API keys
// and model. The page takes no clicks until then.
let formLoaded = false;
let saveTimer = null;
let saveQueue = Promise.resolve();
function runSave() {
	saveTimer = null;
	saveQueue = saveQueue.then(async () => {
		try {
			await save();
			showToast("Saved");
		} catch (error) {
			showToast(`Couldn't save: ${error?.message || String(error)}`, "error");
		}
	});
	return saveQueue;
}

function scheduleSave(delayMs = 0) {
	if (!formLoaded) return;
	clearTimeout(saveTimer);
	saveTimer = setTimeout(runSave, delayMs);
}

async function removeSelectedKey() {
	const providerId = selectedApiKeyProvider();
	pendingApiKeys[providerId] = "";
	aiApiKeyInput.value = "";
	const response = await chrome.runtime.sendMessage({ type: "browser-runtime:remove-api-key", providerId });
	if (!response?.ok) throw new Error(response?.error || "Could not remove the API key.");
	await refreshStatus();
	showToast("Key removed");
}

async function signIn(providerId, defaultModel) {
	if (providerId !== CODEX_PROVIDER) throw new Error("Only ChatGPT sign-in is supported.");
	authModeInput.value = "oauth";
	if (!aiModelInput.value.trim()) aiModelInput.value = defaultModel || getProviderDefaultModel(CODEX_PROVIDER);
	syncAuthModeFields();
	renderAuthProgress({ status: "Opening ChatGPT sign-in…" });
	const response = await chrome.runtime.sendMessage({ type: "browser-runtime:oauth-sign-in", providerId, aiModel: selectedModel() });
	if (!response?.ok) throw new Error(response?.error || "Sign-in failed.");
	authProgressEl.hidden = true;
	await loadForm();
	await refreshStatus();
	showToast("Signed in");
}

async function signOutSelectedProvider() {
	const response = await chrome.runtime.sendMessage({ type: "browser-runtime:oauth-sign-out", providerId: CODEX_PROVIDER });
	if (!response?.ok) throw new Error(response?.error || "Could not sign out.");
	await loadForm();
	await refreshStatus();
	showToast("Signed out");
}

async function trackOptionsOpened() {
	await chrome.runtime
		.sendMessage({
			type: "browser-runtime:track-event",
			eventName: "options_opened",
			data: { result: "ok" },
		})
		.catch(() => {});
}

const reportError = (error) => showToast(error?.message || String(error), "error");

for (const radio of authModeRadios) {
	radio.addEventListener("change", () => {
		syncAuthModeFields();
		scheduleSave();
	});
}
providerInput.addEventListener("change", () => {
	aiModelInput.value = getProviderMeta(providerInput.value).defaultModel;
	syncAuthModeFields();
	scheduleSave();
});
modelSelectEl.addEventListener("change", () => {
	if (modelSelectEl.value === "__custom__") {
		aiModelInput.hidden = false;
		aiModelInput.focus();
		return;
	}
	aiModelInput.value = modelSelectEl.value;
	aiModelInput.hidden = true;
	syncCodexSpeedField();
	syncCapabilityStatus();
	scheduleSave();
});
aiModelInput.addEventListener("input", () => {
	syncCodexSpeedField();
	syncCapabilityStatus();
	scheduleSave(TYPING_SAVE_DELAY_MS);
});
aiApiKeyInput.addEventListener("input", () => {
	pendingApiKeys[selectedApiKeyProvider()] = aiApiKeyInput.value.trim();
	syncApiKeyHelp();
	syncRealtimeVoiceFields();
	scheduleSave(TYPING_SAVE_DELAY_MS);
});
realtimeOpenAiApiKeyInput.addEventListener("input", () => {
	pendingApiKeys.openai = realtimeOpenAiApiKeyInput.value.trim();
	syncRealtimeVoiceFields();
	scheduleSave(TYPING_SAVE_DELAY_MS);
});
for (const input of [aiModelInput, aiApiKeyInput, realtimeOpenAiApiKeyInput]) {
	input.addEventListener("change", () => scheduleSave());
}
realtimeVoiceEnabledInput.addEventListener("change", () => {
	syncRealtimeVoiceFields();
	scheduleSave();
});
liveDelegationInput.addEventListener("change", () => {
	syncLiveFields();
	scheduleSave();
});
diagnosticsEnabledInput.addEventListener("change", () => {
	diagnosticsChoice = diagnosticsEnabledInput.checked;
	scheduleSave();
});
for (const input of [liveResponsesModelInput, liveInterruptionInput, codexSpeedInput, followUpSuggestionsEnabledInput, advancedRuntimeInspectionEnabledInput, experimentalModelLaneClassifierInput]) {
	input.addEventListener("change", () => scheduleSave());
}
removeKeyButton.addEventListener("click", () => removeSelectedKey().catch(reportError));
signOutAuthButton.addEventListener("click", () => signOutSelectedProvider().catch(reportError));
codexSignInButton.addEventListener("click", () =>
	signIn(codexSignInButton.dataset.oauthProvider, codexSignInButton.dataset.defaultModel).catch((error) => {
		authProgressEl.hidden = true;
		reportError(error);
	}),
);
document.getElementById("copyStatus").addEventListener("click", async () => {
	try {
		await refreshStatus();
		await navigator.clipboard.writeText(JSON.stringify(lastStatus, null, 2));
		showToast("Status copied");
	} catch (error) {
		reportError(error);
	}
});
chrome.runtime.onMessage.addListener((message) => {
	if (message?.type === "browser-runtime:auth-progress") renderAuthProgress(message.event || {});
});
// The side panel's "don't show these" box writes the same key.
const WHATS_NEW_OPT_OUT_STORAGE_KEY = "onhandWhatsNewOptOut";
const whatsNewEnabledInput = document.getElementById("whatsNewEnabled");
chrome.storage.local
	.get({ [WHATS_NEW_OPT_OUT_STORAGE_KEY]: false })
	.then((stored) => {
		whatsNewEnabledInput.checked = !stored[WHATS_NEW_OPT_OUT_STORAGE_KEY];
	})
	.catch(reportError);
whatsNewEnabledInput.addEventListener("change", async () => {
	try {
		await chrome.storage.local.set({ [WHATS_NEW_OPT_OUT_STORAGE_KEY]: !whatsNewEnabledInput.checked });
		showToast("Saved");
	} catch (error) {
		reportError(error);
	}
});
// The background adds or removes the right-click entry when this key changes.
const CONTEXT_MENU_STORAGE_KEY = "onhandContextMenuEnabled";
const contextMenuEnabledInput = document.getElementById("contextMenuEnabled");
chrome.storage.local
	.get({ [CONTEXT_MENU_STORAGE_KEY]: true })
	.then((stored) => {
		contextMenuEnabledInput.checked = stored[CONTEXT_MENU_STORAGE_KEY] !== false;
	})
	.catch(reportError);
contextMenuEnabledInput.addEventListener("change", async () => {
	try {
		await chrome.storage.local.set({ [CONTEXT_MENU_STORAGE_KEY]: Boolean(contextMenuEnabledInput.checked) });
		showToast("Saved");
	} catch (error) {
		reportError(error);
	}
});
// The connector (connector.js): another AI app reads and highlights the
// reader's open pages. Two switches: chat websites, which reach this browser
// through Onhand's relay, and a program on this computer. A chat website
// finds this browser by the Onhand account it is signed in to; a program on
// this computer is paired with a code. The background connects when these
// keys change.
const connector = globalThis.OnhandConnector;
const connectorSectionEl = document.getElementById("connectorSection");
const connectorEnabledInput = document.getElementById("connectorEnabled");
const connectorLocalEnabledInput = document.getElementById("connectorLocalEnabled");
const connectorDetailsEl = document.getElementById("connectorDetails");
const connectorLocalOptionsEl = document.getElementById("connectorLocalOptions");
const connectorLocalDetailsEl = document.getElementById("connectorLocalDetails");
const connectorLocalStatusEl = document.getElementById("connectorLocalStatus");
const newConnectorCodeButton = document.getElementById("newConnectorCode");
const newConnectorCodeConfirmEl = document.getElementById("newConnectorCodeConfirm");
const connectorLinkRetiredNoteEl = document.getElementById("connectorLinkRetiredNote");
const connectorAccountSignedOutEl = document.getElementById("connectorAccountSignedOut");
const connectorAccountSignedInEl = document.getElementById("connectorAccountSignedIn");
const connectorAccountStatusEl = document.getElementById("connectorAccountStatus");
const connectorAccountManageEl = document.getElementById("connectorAccountManage");
const connectorAccountAddressEl = document.getElementById("connectorAccountAddress");
// ChatGPT is added from Onhand's page in its plugin directory, the same one
// the side panel's notice opens.
document.getElementById("connectorChatgptPlugin").href = connector.CHATGPT_PLUGIN_URL;
let connectorStatusTimer = null;
let connectorRenderedOnce = false;
async function readConnectorSettings() {
	const stored = await chrome.storage.local.get({
		[connector.ENABLED_STORAGE_KEY]: false,
		[connector.LOCAL_ENABLED_STORAGE_KEY]: null,
		[connector.TOKEN_STORAGE_KEY]: "",
		[connector.RELAY_URL_STORAGE_KEY]: "",
		[connector.ACCOUNT_STORAGE_KEY]: null,
	});
	return {
		...connector.switchesFromStored(stored),
		token: String(stored[connector.TOKEN_STORAGE_KEY] || ""),
		relayUrl: connector.relayUrlInUse(stored[connector.RELAY_URL_STORAGE_KEY]),
		account: connector.accountFromStored(stored[connector.ACCOUNT_STORAGE_KEY]),
	};
}
const connectorLinkState = (links, kind) => (links || []).find((entry) => entry.kind === kind)?.state || "";
// email: shown as text, never as markup.
function connectorAccountStatusText(links, email) {
	const who = email ? `Signed in as ${email}.` : "Signed in.";
	return connectorLinkState(links, "account") === "connected"
		? `${who} An app you signed in to with this account can reach this browser while it is open.`
		: `${who} Not connected yet: Onhand keeps trying to reach its relay (connect.useonhand.com).`;
}
function connectorLocalStatusText(links) {
	return connectorLinkState(links, "local") === "connected" ? "Connected to a program on this computer." : "On, and waiting. No connector program is running on this computer.";
}
async function refreshConnectorStatus() {
	const response = await chrome.runtime.sendMessage({ type: "connector:status" }).catch(() => null);
	if (!response?.ok) return;
	connectorLocalStatusEl.textContent = connectorLocalStatusText(response.links);
	connectorAccountStatusEl.textContent = connectorAccountStatusText(response.links, response.account?.email || "");
}
function showNewConnectorCodeConfirm(shown) {
	newConnectorCodeButton.hidden = shown;
	newConnectorCodeConfirmEl.hidden = !shown;
}
async function renderConnector() {
	const settings = await readConnectorSettings();
	connectorEnabledInput.checked = settings.web;
	connectorLocalEnabledInput.checked = settings.local;
	connectorDetailsEl.hidden = !settings.web;
	connectorLocalDetailsEl.hidden = !settings.local;
	connectorAccountSignedOutEl.hidden = Boolean(settings.account);
	connectorAccountSignedInEl.hidden = !settings.account;
	// The one address every reader gives Claude, shown as text: it is no
	// private link, and a button that copied something unseen read like one.
	connectorAccountAddressEl.textContent = connector.accountEndpoint(settings.relayUrl);
	connectorAccountManageEl.href = connector.accountPageAddress(settings.relayUrl, (await chrome.storage.local.get({ [THEME_STORAGE_KEY]: "light" }))[THEME_STORAGE_KEY]);
	// Before accounts, turning this switch on made a pairing code and a link
	// that carried it. A browser that still holds a code and has not signed
	// in may have such a link pasted into a chat app, where it no longer works.
	connectorLinkRetiredNoteEl.hidden = !connector.PAIRING_CODE_PATTERN.test(settings.token);
	// The developer part opens by itself only for someone already using it.
	if (!connectorRenderedOnce && settings.local) connectorLocalOptionsEl.open = true;
	connectorRenderedOnce = true;
	showNewConnectorCodeConfirm(false);
	clearInterval(connectorStatusTimer);
	connectorStatusTimer = null;
	if (!settings.web && !settings.local) return;
	await refreshConnectorStatus();
	connectorStatusTimer = setInterval(() => refreshConnectorStatus().catch(() => {}), 2000);
}
async function saveConnectorSwitches() {
	try {
		const settings = await readConnectorSettings();
		// Both switches are stored each time, so an install from before there
		// were two stops following the one old switch.
		const update = {
			[connector.ENABLED_STORAGE_KEY]: Boolean(connectorEnabledInput.checked),
			[connector.LOCAL_ENABLED_STORAGE_KEY]: Boolean(connectorLocalEnabledInput.checked),
		};
		// The pairing code is for a program on this computer. It is made the
		// first time that switch is turned on and kept after that, so turning
		// it off and on doesn't break a paired program.
		if (connectorLocalEnabledInput.checked && !connector.PAIRING_CODE_PATTERN.test(settings.token)) {
			update[connector.TOKEN_STORAGE_KEY] = connector.generatePairingCode();
		}
		await chrome.storage.local.set(update);
		await renderConnector();
		showToast("Saved");
	} catch (error) {
		reportError(error);
	}
}
connectorEnabledInput.addEventListener("change", saveConnectorSwitches);
connectorLocalEnabledInput.addEventListener("change", saveConnectorSwitches);
document.getElementById("copyConnectorToken").addEventListener("click", async () => {
	try {
		await navigator.clipboard.writeText((await readConnectorSettings()).token);
		showToast("Pairing code copied");
	} catch (error) {
		reportError(error);
	}
});
// The account. Signing in happens on the relay's own page, in a tab the
// background opens; this page shows the result when the stored account
// changes.
document.getElementById("connectorAccountSignIn").addEventListener("click", async () => {
	try {
		const response = await chrome.runtime.sendMessage({ type: "connector:account:signin" });
		if (!response?.ok) showToast(response?.error || "Could not start signing in.");
	} catch (error) {
		reportError(error);
	}
});
document.getElementById("connectorAccountSignOut").addEventListener("click", async () => {
	try {
		await chrome.runtime.sendMessage({ type: "connector:account:signout" });
		await renderConnector();
		showToast("Signed out. Apps connected through your account can no longer reach this browser.");
	} catch (error) {
		reportError(error);
	}
});
document.getElementById("copyConnectorAccountAddress").addEventListener("click", async () => {
	try {
		await navigator.clipboard.writeText(connector.accountEndpoint((await readConnectorSettings()).relayUrl));
		showToast("Connector address copied");
	} catch (error) {
		reportError(error);
	}
});
// A new pairing code. The background closes its connection to the program on
// this computer and opens it again with the new code, so the old code stops
// working at once.
newConnectorCodeButton.addEventListener("click", () => showNewConnectorCodeConfirm(true));
document.getElementById("cancelNewConnectorCode").addEventListener("click", () => showNewConnectorCodeConfirm(false));
document.getElementById("confirmNewConnectorCode").addEventListener("click", async () => {
	try {
		await chrome.storage.local.set({ [connector.TOKEN_STORAGE_KEY]: connector.generatePairingCode() });
		await renderConnector();
		showToast("New code made. Give it to the connector program.");
	} catch (error) {
		reportError(error);
	}
});
// The pages apps have read (connector.js: addRead), newest first. Titles and
// addresses come from the pages, so they are set as text, never as markup.
const connectorReadsListEl = document.getElementById("connectorReadsList");
const connectorReadsEmptyEl = document.getElementById("connectorReadsEmpty");
const connectorReadsFooterEl = document.getElementById("connectorReadsFooter");
function connectorReadTime(at) {
	const time = new Date(Number(at) || 0);
	if (!Number(at) || Number.isNaN(time.getTime())) return "";
	const clock = time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return time.toDateString() === new Date().toDateString() ? `Today, ${clock}` : `${time.toLocaleDateString([], { month: "short", day: "numeric" })}, ${clock}`;
}
async function renderConnectorReads() {
	const stored = await chrome.storage.local.get({ [connector.READS_STORAGE_KEY]: [] });
	const reads = (Array.isArray(stored[connector.READS_STORAGE_KEY]) ? stored[connector.READS_STORAGE_KEY] : []).filter((read) => read && typeof read === "object");
	connectorReadsListEl.replaceChildren(
		...reads
			.slice()
			.reverse()
			.map((read) => {
				const item = document.createElement("li");
				const when = document.createElement("time");
				when.textContent = connectorReadTime(read.at);
				const what = document.createElement("span");
				what.textContent = connector.readInWords(read);
				item.append(when, what);
				return item;
			}),
	);
	connectorReadsListEl.hidden = reads.length === 0;
	connectorReadsFooterEl.hidden = reads.length === 0;
	connectorReadsEmptyEl.hidden = reads.length > 0;
}
document.getElementById("clearConnectorReads").addEventListener("click", async () => {
	try {
		await chrome.storage.local.set({ [connector.READS_STORAGE_KEY]: [] });
		await renderConnectorReads();
		showToast("List cleared");
	} catch (error) {
		reportError(error);
	}
});
chrome.storage.onChanged.addListener((changes, area) => {
	if (area === "local" && changes[connector.READS_STORAGE_KEY] && !IS_FIREFOX) renderConnectorReads().catch(() => {});
	// Signed in (in the tab the sign-in opened) or signed out (here, or by
	// the relay after this browser was removed on the account page).
	// The account link carries Onhand's theme, so a new theme redraws it too.
	if (area === "local" && (changes[connector.ACCOUNT_STORAGE_KEY] || changes[THEME_STORAGE_KEY]) && !IS_FIREFOX) renderConnector().catch(() => {});
});

// Firefox builds leave the connector out for now: it has not been run there.
if (IS_FIREFOX) connectorSectionEl.hidden = true;
else {
	renderConnector().catch(reportError);
	renderConnectorReads().catch(reportError);
}
// Chrome lets Onhand read file:// pages only after the reader turns on file
// access for it. Changing that restarts Onhand, which closes this page, so the
// state is read once. Firefox can't grant it; its viewer asks for a local PDF.
const localFilesStatusEl = document.getElementById("localFilesStatus");
const localFilesAllowEl = document.getElementById("localFilesAllow");
async function renderLocalFileAccess() {
	if (IS_FIREFOX) {
		localFilesStatusEl.textContent =
			"Firefox doesn't let add-ons read files on your computer. To use Onhand on a PDF you saved, choose Open PDF in Onhand's menu and pick the file.";
		return;
	}
	const allowed = await new Promise((resolve) => chrome.extension.isAllowedFileSchemeAccess((value) => resolve(Boolean(value))));
	localFilesStatusEl.textContent = allowed
		? "On. Onhand can read PDFs and pages you open from your computer."
		: "Off. Onhand can't read pages you open from your computer. For a PDF, Open PDF in Onhand's menu can ask you to pick the file instead.";
	localFilesAllowEl.hidden = allowed;
}
document.getElementById("allowLocalFiles").addEventListener("click", () => {
	chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }).catch(reportError);
});
renderLocalFileAccess().catch((error) => {
	localFilesStatusEl.textContent = "";
	reportError(error);
});
// A change still waiting out the typing delay is saved when the page closes.
window.addEventListener("pagehide", () => {
	if (saveTimer) runSave();
});

// The form first: it needs only what is stored, and the background can take a
// while to wake.
await loadForm()
	.then(() => {
		formLoaded = true;
		document.querySelector(".page").removeAttribute("inert");
	})
	.catch((error) => showToast(`Couldn't load your settings: ${error?.message || String(error)}. Reload this page to try again.`, "error"));
await refreshStatus().catch((error) => renderStatus(error?.message || String(error)));
await trackOptionsOpened();
