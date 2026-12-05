# Chrome Web Store listing copy

Source of truth for the Onhand store listing. Paste the sections below
into the Chrome Web Store dashboard when updating the listing.

## Name (75-character field)

Onhand: Chat with PDFs & Webpages, Answers Highlighted

The store name is `extName` in `packages/browser-extension/_locales/en/messages.json`
(the manifest `name` points at it), so it changes only with a release.
Chrome also shows it in its extensions menu and side panel picker.

## Summary (132-character field)

Ask about any webpage, PDF or research paper: Onhand highlights the answer on the page and can quiz you on it. Free, no sign-up.

The summary is `extDescription` in the same file (the manifest `description`
points at it), so it also changes only with a release.

## Detailed description

One paragraph per line, so it pastes into the dashboard without stray line breaks.

Onhand is a free AI reading assistant for Chrome. Ask a question about the webpage, PDF or research paper you're reading, and Onhand highlights the passage that answers it, leaves a note in the margin, and explains it in the side panel.

Free to try: no API key, no account. Choose Onhand Free in the side panel and start asking, with a daily usage cap. For more, sign in with your ChatGPT plan or bring your own API key (OpenAI, Anthropic, Google Gemini, or any OpenRouter model).

WHAT IT DOES

— Chat with any PDF or webpage, and see the source. Every answer points at the passage that supports it, highlighted on the page with a note in the margin, so you can check it yourself instead of trusting a chat transcript.

— Reads research papers properly. A built-in PDF viewer handles papers, textbooks and long documents, with the same highlights and notes as on webpages.

— Chases citations. Ask "what does [14] actually say?" and Onhand finds the reference, opens the cited paper, and highlights the answer inside it.

— Compares sources. Ask how the paper you're reading relates to another open tab, and each claim is highlighted in the source it came from.

— Quizzes you while you study. Learning mode adds quick comprehension checks as you read and tracks the concepts you've covered, instead of just handing over answers.

— Voice mode. Ask aloud while keeping your eyes on the page (uses an OpenAI API key).

Study sessions are saved locally in your browser, so you can close a paper and pick the conversation back up later.

WHO IT'S FOR

Students, researchers and anyone reading something hard: journal articles and preprints, textbooks and lecture slides, documentation, long reports. Onhand explains the source in front of you instead of sending you to a chatbot in another tab.

PRIVACY

Onhand starts with the active page. To answer your request it may rank titles and URLs of eligible open tabs and read clearly related open tabs — in any mode, without switching your view; unrelated tabs are not read merely because they are open.

In API-key and ChatGPT sign-in modes, relevant request and page content goes to your selected provider. In Onhand Free mode, request content goes through Onhand's hosted Cloudflare Worker to OpenAI's API; anonymous diagnostics are required for reliability, quota, cost, and abuse monitoring. Diagnostics and explicit error reports do not include prompts, page content, URLs, screenshots, transcripts, saved sessions, or keys.

Open source (Apache 2.0): github.com/Phineas1500/Onhand
Guides and comparisons: useonhand.com

## Other languages

The listing is translated into Spanish (`es` for Spain, `es_419` for Latin
America, same text), Brazilian Portuguese (`pt_BR`), French (`fr`), German
(`de`), Japanese (`ja`), Turkish (`tr`) and Arabic (`ar`). The store shows a
visitor the listing in their own language, and searches in that language
match it. Onhand's own interface is still English. Each translated
description says so in its third paragraph, and says that a question asked in
that language is answered in it, whatever language the page is in.
`evals/non-english/answer-language-cases.json` checks that claim: one question
per language about an English page, each of which must be answered in the
question's language (7 of 7 on Onhand Free, 2026-12-01).

For each language:

- **Name and summary:** `packages/browser-extension/_locales/<locale>/messages.json`.
  They ship inside the package, so they change only with a release. Same
  limits as English: 75 and 132 characters.
- **Detailed description:** `docs/store-listing/<locale>.txt`, one paragraph
  per line. Paste it into the dashboard after uploading the package:
  `pbcopy < docs/store-listing/fr.txt` copies one.

Where to paste:

- **Chrome Web Store:** Store listing tab, language dropdown at the top. Pick
  each language and paste its description. Screenshots and the video can stay
  as they are; a language without its own uses the English ones.
- **Edge Add-ons (Partner Center):** Store listings. Every language in the
  package gets a row, and **Publish stays disabled until each row has a
  description and a logo**. Paste the description, and use "Duplicate" under
  the logo to copy it from English to every other language.
- **Firefox (AMO):** the Firefox package is English only (see
  `docs/FIREFOX.md`). AMO keeps translations in its own listing editor.

The translated descriptions say "for your browser" where English says "for
Chrome", so the same file works in both stores.

When the English name, summary or description changes, change every language
with it: the stores ask for the same content in each one. `npm run
test:preflight` and both `package:*` scripts fail if a language is missing a
piece or runs over a limit (`scripts/lib/store-locales.mjs`). The Chrome Web
Store doesn't fall back from a regional language to its parent (a listing with
only `es` shows English to a visitor browsing in Latin American Spanish), so a
new language may need more than one folder.

The translations were written by Claude and reviewed by a second pass of the
same kind, not by native speakers. A correction from a native speaker is
welcome.

## Chrome Web Store privacy fields

Use these as the source text for the Developer Dashboard privacy and
review fields. Keep this consistent with `website/privacy.html`.

### Single purpose

Onhand is a contextual learning and research assistant that starts with the
active webpage or PDF, may use clearly related user-opened sources when needed,
answers from those sources, and adds highlights, notes, and saved local study sessions.

### Permission justifications

`tabs`

Used to identify the active tab, build a local metadata index of eligible open
tabs, target clearly related sources for user-requested assistance, and switch
or open a source tab when the user asks to see it or navigation is needed.
Learning mode may read and annotate a clearly related background tab without
changing focus; unrelated tabs are not read merely because they are open.

`activeTab`

Used to act on the tab the user is currently viewing when they invoke
Onhand — reading its content, annotating it, or answering about it —
granted by the user's own gesture rather than standing access to every tab.

`storage`

Used to store extension settings, authentication mode, provider
configuration, anonymous free-tier token, saved sessions, highlights,
notes, and local replay artifacts.

`unlimitedStorage`

Used because saved study sessions may include local page snapshots,
screenshots, transcripts, highlights, notes, and PDF artifacts.

`debugger`

Used to inspect and annotate pages, collect console/network diagnostics
when the user asks for debugging help, support PDF-reader frames, and
capture visible page regions. Onhand attaches only while performing a
user-requested browser action.

`sidePanel`

Used to provide the Onhand chat, learning, voice, and session UI inside
Chrome's side panel.

`offscreen`

Used for extension-owned background processing needed by the browser
runtime and media/session flows.

`scripting`

Used to inject bundled Onhand page tools into the active tab or a specifically
targeted, clearly related open tab so Onhand can read visible text, highlight
passages, add notes, capture state, and restore saved annotations.

`webNavigation`

Used to track page/frame navigation state for page reading, PDF viewer
handoff, and annotation restore.

`clipboardRead`

Used to capture the text the user has selected on the page. Onhand reads
back the user's selection during a copy probe, and preserves whatever was
on the clipboard beforehand so it can be restored afterward.

`clipboardWrite`

Used for that same selection capture — Onhand briefly writes a probe
marker, triggers a copy of the user's selection, then writes the user's
original clipboard contents back. This is needed for editors such as
Google Docs where the selected text is not exposed in the page DOM.

`contextMenus`

Used to add one "Explain with Onhand" entry to the right-click menu when
the user has selected text. Clicking it opens the side panel and asks
about the selected passage. The entry can be turned off in Onhand's
options.

`alarms`

Used only by the optional connector under "Other AI apps", which is off
until the user signs in to an Onhand account or turns it on. While it is
on, a timer wakes the extension
every half minute to restore its connection to Onhand's relay when the
browser has put the extension to sleep. No timer is set while the
connector is off.

Host permissions: `http://*/*`, `https://*/*`, `http://localhost/*`,
`http://127.0.0.1/*`, `file:///*`

Used so Onhand can work on webpages or PDFs the user opens, including clearly
related sources selected during Learning mode, local development pages, and
user-opened local files when Chrome grants file URL access. Onhand reads page
content only for user-facing page assistance, annotation, debugging, or
saved-session restore.

### Remote code declaration

For the next store build, Onhand keeps `browser_run_js` as a constrained,
model-facing runtime-state escape hatch. It is selected only for explicit
JavaScript/runtime-state requests or complex client-side pages where safer
browser tools cannot answer the user-facing question. The model instructions
require it to stay read-only unless the user explicitly asks for page
interaction, and to avoid cookies, storage, secrets, payment fields, or
unrelated page data. Users can disable this capability from the options
page with **Allow advanced runtime inspection for complex websites**.

Reviewer note text:

Onhand includes a constrained advanced runtime-inspection tool for complex
client-side websites. The tool can run read-only JavaScript on the active
page only when the user explicitly asks for JavaScript/runtime-state
inspection or when normal page-reading, DOM, screenshot, console, network,
and selector tools cannot answer the user's question. It is not used for
ordinary page/PDF Q&A, Learning Mode, or generic console/network debugging.
Users can disable it in options. Anonymous diagnostics record only
started/succeeded/failed event names for this tool; diagnostics never
include JavaScript expressions, prompts, page content, URLs, screenshots,
saved sessions, transcripts, or keys.

Onhand bundles its Sentry SDK locally. It does not load the remote Sentry
loader script in the store build. Sentry receives only redacted crash and
exception events when anonymous diagnostics are enabled, plus a redacted
event when the user explicitly clicks "Send anonymized error report".

Onhand should not load or execute remotely hosted JavaScript bundles in
the store build. The extension package includes its runtime, page tools,
PDF viewer, and vendor assets. Remote AI APIs and the Onhand Free Worker
are data/model endpoints, not remotely hosted extension code.

WebAssembly note: the extension CSP includes `'wasm-unsafe-eval'` so the
bundled PDF.js viewer can compile its packaged image decoders (JBIG2/JPX,
used by scanned PDFs). No WebAssembly is fetched or executed from outside
the extension package.

Review note: Chrome's remote-hosted-code guidance treats JavaScript or
WASM executed from outside the extension package as sensitive, including
some `chrome.debugger` execution patterns. Because `browser_run_js` remains
available to remote model output in constrained circumstances, disclose this
clearly in reviewer notes and ask Chrome Web Store support for guidance if
the dashboard remote-code field is ambiguous.

### Data usage disclosure

Disclose collection/handling of:

- Website content: visible page text, selected text, PDF text, headings,
  page screenshots or visible-region captures when needed for visual
  grounding, and page URLs/titles for source context.
- Personal communications: only when the user chooses to run Onhand on
  webmail, chat, messaging, or similar pages.
- Location: request IP address for short-lived Onhand Free, diagnostics,
  explicit error-report and answer-feedback rate limits, plus aggregate
  country/Cloudflare data center metadata for operations.
- User activity: user prompts, learning-mode responses, extension
  actions, tool activity names/states, diagnostics event names, and
  aggregate counts. Diagnostics events carry random identifiers made on
  the device (install, session, question and event; the install
  identifier is stored only as a hash) and include a once-a-day event
  saying Onhand is still installed. "Not helpful" answer feedback is sent
  only when the user presses Send: a fixed reason, an optional note, and a
  description of the turn without its text or any identifier.
- Web history: titles and URLs of eligible open tabs, indexed locally for
  the workspace scan that finds clearly related sources; unrelated tabs
  are not read merely because they are open.
- Personally identifiable information: an email address, only for a user
  who signs in to the optional Onhand account. The account connects
  another AI app (ChatGPT, Claude) to their browser and raises Onhand
  Free's daily limit. The address is kept by Onhand's relay with the
  browsers and apps the user connected, and deleted with the account.
  Onhand Free never receives it: for a signed-in browser it keeps a daily
  request count under a label that says nothing about the person. The
  rest of Onhand needs no account. (New in 0.5.1: tick this box in the
  dashboard.)
- Authentication information: provider API keys and ChatGPT (OpenAI Codex) sign-in
  state, stored locally in extension storage when the user chooses those
  modes; and, for a user who signs in to the Onhand account, the key
  that identifies their browser to Onhand's relay, also stored locally.
  Onhand Free is sent a signature made with that key, never the key.
- User-generated content: saved highlights, notes, transcripts, local
  study sessions, and replay artifacts.

Data use certifications:

- Onhand does not sell user data.
- Onhand does not use extension data for advertising or creditworthiness.
- Onhand uses page content only to provide user-facing page assistance,
  annotations, PDF support, debugging, voice tutoring, and saved-session
  restore.
- In direct-provider modes, request content is sent to the provider the
  user selected. In Onhand Free mode, request content goes through
  Onhand's hosted Cloudflare Worker to OpenAI's API.
- Anonymous diagnostics, Sentry crash events, explicit error reports and
  answer feedback exclude prompts, page content, URLs, page titles,
  screenshots, saved sessions, transcripts, and keys.
