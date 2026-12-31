// What's new, shown once in the side panel the first time it opens after an
// update (see showWhatsNewAfterUpdate in sidebar.js).
//
// Every release adds an entry for its version, newest first: one to three
// short lines about changes a reader would notice, or an empty list when
// nothing visible changed. Packaging and the sidebar regressions refuse a
// manifest version without an entry. Someone updating across several
// releases sees the newest few lines.
globalThis.ONHAND_WHATS_NEW = Object.freeze([
	{
		version: "0.5.8",
		items: [
			"The next question Onhand suggests is now a button under the answer. One click asks it.",
			"Restored highlights stay on their own passage, large Google Docs take highlights, and stuck adverts or videos no longer hold Onhand up.",
			"ChatGPT sign-in renews itself when ChatGPT refuses it early, and links in answers keep their whole address.",
		],
	},
	{
		version: "0.5.7",
		items: [
			"Answers start sooner, and pages stay smooth: Onhand does far less work on long pages, big PDFs and pages that are still loading.",
			"Large PDFs open on slow connections, long Google Docs are read to the end, and an Onhand Free answer survives a short connection loss.",
			"Firefox: links open in new tabs again, sleeping tabs can be read, and a long answer is kept when you close the sidebar.",
		],
	},
	{
		version: "0.5.6",
		items: [
			"Exercises that show one question at a time: Onhand sees the buttons in view and what each click changed, so it gets further through them.",
			"Selecting text in a PDF no longer jumps when you drag across a margin, a gap between paragraphs or a page break.",
			"Firefox: Onhand can now read whole pages, click and type on many sites whose security rules used to block it.",
		],
	},
	{
		version: "0.5.5",
		items: [
			"Highlights land on the right row in tables, logs and lists whose rows read almost the same.",
			"Far less scrolling through your page when a passage or an earlier highlight is no longer on it.",
			"Onhand Free: when no reply comes, Onhand asks again sooner. If that fails too, it tells you to check your connection.",
		],
	},
	{
		version: "0.5.4",
		items: [
			"Chrome and Edge: Onhand reads pages and opens sign-in PDFs where developer tools are turned off, as on many school Chromebooks.",
			"If a web filter on your network answers in place of Onhand's service, Onhand now says so and what to try, not a technical error.",
			"Highlights keep up with pages that change in place, such as an exercise page that swaps in each new question.",
		],
	},
	{
		version: "0.5.3",
		items: [
			"The page moves once per answer, and never away from text you have selected or a place you scrolled to after asking.",
			"“Is this true?” now checks another source, “tell me more” reads further, and a Search the web button sits under the latest answer.",
			"Onhand can press more kinds of buttons on a page. On Onhand Free, a signed-in browser can add more calls once half the day's are used.",
		],
	},
	{
		version: "0.5.2",
		items: [
			"Onhand Free: a free Onhand account raises your daily limit to more than three times as much. Onhand offers it as you near the limit.",
			"If you reach the limit, sign in and your question is sent again by itself.",
		],
	},
	{
		version: "0.5.1",
		items: [
			"Chrome and Edge: ChatGPT and Claude now connect through a free Onhand account. Choose Sign in on Onhand's menu. Private links are retired.",
			"Chrome and Edge: you decide whether each chat app may highlight or only read your pages. Change it any time under Manage account.",
			"Questions that compare a paper with your own work or another source read further into it, not only its opening pages.",
		],
	},
	{
		version: "0.5.0",
		items: [
			"New in Chrome and Edge (experimental): ChatGPT and Claude can read and highlight your open pages. Turn it on in options, “Other AI apps”.",
			"The side panel opens right away, and starts on an empty session when you have been away for an hour. Earlier sessions stay in history.",
			"PDF answers start sooner and find more passages to highlight. “Not helpful” under an answer tells us when one missed.",
		],
	},
	{
		version: "0.4.21",
		items: [
			"PDFs from course sites such as Canvas and Gradescope open in Onhand's viewer, including download links and links that have expired.",
			"Each note on a page has a short title of its own, and highlights a page reload removed come back when you ask a follow-up.",
			"ChatGPT sign-in: GPT-6.2 Sol, and a choice of Standard, Fast or Ultrafast speed.",
		],
	},
	{
		version: "0.4.20",
		items: [
			"Long PDFs stay fast: highlights and search in a book of hundreds of pages no longer time out, and the viewer uses much less memory.",
			"PDF pages keep loading when you switch to another tab.",
		],
	},
	{
		version: "0.4.19",
		items: [
			"PDFs that a publisher or course page shows inside the page now open in Onhand's viewer, and the text around them can be highlighted.",
			"More PDFs behind a sign-in open, including when another extension is active on the tab.",
			"When highlights keep missing, Onhand stops retrying sooner and answers with what it has.",
		],
	},
	{
		version: "0.4.18",
		items: [
			"Select text on a page, right-click it and pick “Explain with Onhand” to ask about just that part.",
			"Highlights land on more pages: course sites and web apps, pages in other languages, and PDFs where the quoted words differ slightly.",
			"Copy or download a session's highlights, notes and answers from the ⋯ menu.",
		],
	},
	{
		version: "0.4.17",
		items: [
			"Highlights now land in tabs the browser put to sleep and in PDFs the browser is still opening.",
			"When a page action keeps failing, Onhand stops retrying and answers with what it has.",
			"Setup explains a rejected API key, or a country Onhand Free doesn't serve, before your first question.",
		],
	},
	{
		version: "0.4.16",
		items: [
			"Open a PDF saved on your computer by picking the file when Onhand asks. No browser setting to change.",
			"A new conversation suggests three questions that fit the page. Click one to ask it.",
			"Answers about PDFs and homework take fewer steps, so they arrive sooner.",
		],
	},
	{
		version: "0.4.15",
		items: [
			"Voice now tells you before it starts that it runs on your own OpenAI API key, instead of failing after you click it.",
			"Starting ChatGPT sign-in a second time brings you back to the sign-in tab that's already open.",
		],
	},
	{
		version: "0.4.14",
		items: [
			"After each answer, Onhand suggests a next question in the input box. Press Tab to use it, or turn this off in Settings.",
			"Gemini API keys now use Gemini 3.8 Flash, and running out of Google's free-tier requests shows a clear message instead of an error code.",
		],
	},
	{
		version: "0.4.13",
		items: [
			"Signing in with ChatGPT works again. OpenAI stopped offering GPT-5.5 to ChatGPT accounts, so Onhand now uses GPT-6 Luna.",
			"Ask for more sources and Onhand opens real articles from its search, two or three at a time, each with its own highlights.",
			"Onhand Free now works in Hong Kong and Macau, where OpenAI doesn't offer its service.",
		],
	},
	{
		version: "0.4.12",
		items: [],
	},
	{
		version: "0.4.11",
		items: [
			"PDF notes stay beside the page in narrow windows. When there's no room, they fold into tabs you can click open.",
			"Ask Learning mode to “quiz me as we go” and it keeps teaching and asking until you say stop.",
		],
	},
	{
		version: "0.4.10",
		items: ["Onhand Free now runs on api.useonhand.com, which school and work networks are less likely to block."],
	},
	{
		version: "0.4.9",
		items: ["PDF notes sit in the margin beside the page instead of over the text."],
	},
]);
