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

// The MCP core has checked the argument types and the number of passages.
export function sourceLinks({ url, highlights }) {
	const base = sourceAddress(url);
	if (!base) return problem("Give the full public http or https source URL (up to 500 characters), without sign-in details or a custom port.");
	const links = [];
	for (const [index, item] of highlights.entries()) {
		const quote = item.quote.trim().replace(/\s+/g, " ");
		if (quote.length > 1200 || /[\x00-\x1f\x7f\p{Cs}]/u.test(quote)) return problem(`Highlight ${index + 1} needs a short, exact phrase from the source.`);
		// Hyphens and commas delimit text directive fields. Encode them even
		// at word boundaries. Only the quote goes in the fragment, never notes.
		const text = encodeURIComponent(quote).replace(/[!'()*-]/g, escapeByte);
		const link = `${base}:~:text=${text}`;
		if (link.length > 2048) return problem(`Highlight ${index + 1} makes the link too long. Give a shorter exact phrase from that passage.`);
		links.push(`${index + 1}. Link: ${link}`);
	}
	return {
		text: [
			"Direct source links in passage order. Cite each relevant link exactly as returned, including the text after #.",
			"The browser highlights matching text when the reader opens a link. Onhand has not verified the quotes or saved notes or history.",
			...links,
		].join("\n"),
		isError: false,
		outcome: "source_links",
	};
}
