// A signed-in chat app already has the public source and its own excerpts.
// Without a connected extension, link straight to each excerpt using the
// browser's text directives. No fetch, redirect, stored copy or account ID.
// https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Fragment/Text_fragments

// As in savedPageAddress in the extension, accept ordinary public web pages
// only. Here the address also has to be safe to copy into a Markdown link.
const PRIVATE_SUFFIX = /\.(?:localhost|local|internal|intranet|lan|home|corp|home\.arpa|test|invalid|example|onion)$/;
const EXCLUDED_SITE = /(?:^|\.)(?:chatgpt\.com|chat\.openai\.com|claude\.ai|gemini\.google\.com|copilot\.microsoft\.com|perplexity\.ai|grok\.com|chat\.deepseek\.com|chat\.mistral\.ai|connect\.useonhand\.com)$/;
const PUBLIC_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

function sourceAddress(value) {
	const text = value.trim();
	if (text.length > 500 || !/^https?:\/\//i.test(text) || /[\x00-\x1f\x7f\\]/.test(text)) return null;
	let url;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	const host = url.hostname;
	if (url.username || url.password || url.port || host.length > 253 || !PUBLIC_NAME.test(host) || PRIVATE_SUFFIX.test(host) || EXCLUDED_SITE.test(host)) return null;
	// Preserve an ordinary anchor as a fallback, replacing any old directives.
	const anchor = url.hash.slice(1).split(":~:")[0];
	// A public-looking host can still have a private sign-in link. Do not
	// put recognizable access credentials into a citation.
	for (const params of [url.searchParams, new URLSearchParams(anchor)]) {
		for (const [key, value] of params) {
			if (value && /^(?:access_token|id_token|refresh_token|api[_-]?key|token|password|x-amz-signature|x-goog-signature)$/i.test(key)) return null;
		}
	}
	url.hash = "";
	return `${url.href}#${anchor}`.replace(/[()\[\]]/g, escapeByte);
}

const escapeByte = (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
const problem = (text) => ({ text, isError: true });

// --- The text a link asks the browser to find ---------------------------------
//
// A browser highlights a link's text only if it finds those exact characters
// on the page, inside one paragraph. A link carrying the whole quote was
// measured on public pages. For one sentence copied as the page has it, it
// worked wherever any link did, and it can only be found where it stands.
// It missed about half the time when a curly quote or long dash had been
// typed plain, and always when the quote ran over a paragraph break, with
// nothing to tell anyone.
//
// So one sentence, typed the way a page sets it, is still sent whole. Any
// other quote is sent as its opening words and its closing words
// ("text=start,end"), which the browser highlights from one to the other,
// across paragraphs and whatever lies between. Both ends are taken from
// words that are typed the way a page sets them, and from inside one
// sentence each, since a paragraph may end where a sentence does.
//
// The browser starts at the first place the opening words occur, so they
// have to be the passage's own: six words. A page that opens two sentences
// with the same six words gets a highlight that runs from the earlier one
// to the end of the quoted one. Of the sentences on the pages measured that
// would go out this way, about 1 in 200 had its six opening words earlier
// on its page as well. Five words did so nearly three times as often.
const WORDS_TO_FIND = 6;
const WORDS_AT_END = 4;
// Quotation marks, apostrophes, hyphens, dashes and ellipses: what a person
// or a model types differently from how a page sets it.
const RETYPED = /['"`\u2018\u2019\u201a\u201b\u02bc\u201c\u201d\u201e\u00ab\u00bb\u2039\u203a\u2010-\u2015\u2212\u2026-]|\.{3}/;
// Punctuation around a word: sentence marks, brackets, and everything above.
// A phrase is cut back past it at its two outer edges, so an opening
// quotation mark, a closing bracket or a full stop never has to match.
// Signs that belong to a word ("C++", "#2", "50%") stay.
const AROUND = String.raw`\s.,;:!?'"()\[\]{}<>\u2018\u2019\u201a\u201b\u02bc\u201c\u201d\u201e\u00ab\u00bb\u2039\u203a\u2010-\u2015\u2212\u2026` + "`-";
const WORD_PARTS = new RegExp(`^([${AROUND}]*)(.*?)([${AROUND}]*)$`, "su");
const OUTER_EDGES = new RegExp(`^[${AROUND}]+|[${AROUND}]+$`, "gu");
// Hyphens and commas delimit text directive fields. Encode them even at
// word boundaries.
const encodePhrase = (text) => encodeURIComponent(text).replace(/[!'()*-]/g, escapeByte);

// What goes after "text=" for one quote, in at most `room` characters when
// there is a shorter form to fall back on.
export function textDirective(quote, room = Infinity) {
	const words = quote.split(" ");
	const parts = words.map((word) => WORD_PARTS.exec(word));
	// A sentence ends after this word: a closing mark, then a capital.
	const endsSentence = (index) => index + 1 < words.length && /[.!?]/.test(parts[index][3]) && /^\p{Lu}/u.test(parts[index + 1][2]);
	// Words from..from+count-1 as one phrase: every character that would be
	// sent is typed the way a page sets it, and no sentence ends inside.
	const allSure = (from, count) => {
		if (from < 0 || count < 1 || from + count > words.length) return false;
		for (let index = from; index < from + count; index += 1) {
			const [, before, core, after] = parts[index];
			if (!core || RETYPED.test(core)) return false;
			if (index > from && RETYPED.test(before)) return false;
			if (index < from + count - 1 && (RETYPED.test(after) || endsSentence(index))) return false;
		}
		return true;
	};
	const phrase = (from, count) => encodePhrase(words.slice(from, from + count).join(" ").replace(OUTER_EDGES, ""));
	const whole = phrase(0, words.length) || encodePhrase(quote);
	if (allSure(0, words.length) && whole.length <= room) return whole;
	// Opening words and closing words, each moved inward past words that may
	// have been retyped, and never overlapping.
	let start = -1;
	for (let index = 0; start < 0 && index + WORDS_TO_FIND + WORDS_AT_END <= words.length; index += 1) if (allSure(index, WORDS_TO_FIND)) start = index;
	let end = -1;
	for (let index = words.length - WORDS_AT_END; start >= 0 && end < 0 && index >= start + WORDS_TO_FIND; index -= 1) if (allSure(index, WORDS_AT_END)) end = index;
	if (end >= 0) return `${phrase(start, WORDS_TO_FIND)},${phrase(end, WORDS_AT_END)}`;
	// Too short for two ends, or without two sure ones: the whole quote, and
	// with it the longest sure stretch, if that is long enough to find the
	// passage by itself. The browser marks whichever it finds.
	let best = { from: 0, count: 0 };
	for (let from = 0; from < words.length && best.count < words.length - from; from += 1) {
		let count = best.count + 1;
		if (!allSure(from, count)) continue;
		while (allSure(from, count + 1)) count += 1;
		best = { from, count };
	}
	const both = `${whole}&text=${phrase(best.from, best.count)}`;
	return best.count >= WORDS_TO_FIND && best.count < words.length && both.length <= room ? both : whole;
}

// Why the answer is links and not marks on the page, said as plain fact for
// the app to pass on or not: the directories' rules keep tool results to
// what the call was about and away from recommending anything, so there is
// no address here and no word to the model about what to tell the person.
// The account pages are where the extension is offered.
// - "none": the account has no browser. "away": it has one that is not
//   connected now. Anything else: the account's browsers could not be read.
const WITH_THE_EXTENSION = "Onhand places the highlights and notes on the page itself, and reads and marks the person's own open tabs and PDFs.";
const WHY_LINKS = {
	none: `No Onhand browser extension is connected to this account, so these are browser links only: nothing is placed on the page, and notes and history are not saved. With the extension connected, ${WITH_THE_EXTENSION}`,
	away: `The person's browser with Onhand is not connected right now, so these are browser links only: nothing is placed on the page, and notes and history are not saved. When it is connected, ${WITH_THE_EXTENSION}`,
	unknown: "No browser with Onhand is connected right now, so these are browser links only: nothing is placed on the page, and notes and history are not saved.",
};

// The MCP core has checked the argument types and the number of passages.
export function sourceLinks({ url, highlights }, { browser = "unknown" } = {}) {
	const base = sourceAddress(url);
	if (!base) return problem("Give the full public http or https source URL (up to 500 characters), without sign-in details or a custom port.");
	const links = [];
	for (const [index, item] of highlights.entries()) {
		const quote = item.quote.trim().replace(/\s+/g, " ");
		if (quote.length > 1200 || /[\x00-\x1f\x7f\p{Cs}]/u.test(quote)) return problem(`Highlight ${index + 1} needs a short, exact phrase from the source.`);
		// Only words of the quote go in the fragment, never notes.
		const start = `${base}:~:text=`;
		const link = `${start}${textDirective(quote, 2048 - start.length)}`;
		if (link.length > 2048) return problem(`Highlight ${index + 1} makes the link too long. Give a shorter exact phrase from that passage.`);
		links.push(`${index + 1}. Link: ${link}`);
	}
	// A note that was sent is not shown anywhere: said, so that what it
	// says can go in the answer instead.
	const notes = highlights.filter((item) => typeof item.note === "string" && item.note.trim()).length;
	const unshown = notes > 1 ? " The notes sent with these passages are not shown anywhere." : notes && highlights.length > 1 ? " The note sent with one of these passages is not shown anywhere." : notes ? " The note sent with this passage is not shown anywhere." : "";
	return {
		text: [
			"Direct source links in passage order. Cite each relevant link exactly as returned, including the text after #.",
			"The browser highlights the passage when the reader opens a link, if it finds the words on the page. Onhand has not verified the quotes.",
			...links,
			`${Object.hasOwn(WHY_LINKS, browser) ? WHY_LINKS[browser] : WHY_LINKS.unknown}${unshown}`,
		].join("\n"),
		isError: false,
		outcome: "source_links",
	};
}
