---
title: "Privacy Policy — Onhand"
description: "Privacy policy for Onhand, a contextual browser extension for page-grounded learning and research."
url: https://useonhand.com/privacy.html
---

# Privacy Policy

Onhand is a browser extension that helps you ask questions about the page you are reading. Sessions stay on your device, and content only goes to an AI provider when you ask Onhand to help.

Last updated: January 1, 2027

[Summary](https://useonhand.com/privacy.html#summary) [Analytics and diagnostics](https://useonhand.com/privacy.html#analytics) [Data Onhand handles](https://useonhand.com/privacy.html#data) [Local storage](https://useonhand.com/privacy.html#storage) [AI providers](https://useonhand.com/privacy.html#providers) [Other AI apps](https://useonhand.com/privacy.html#connector) [Retention and security](https://useonhand.com/privacy.html#retention) [Permissions](https://useonhand.com/privacy.html#permissions) [Your choices](https://useonhand.com/privacy.html#choices) [Contact](https://useonhand.com/privacy.html#contact)

## Summary

Onhand does not sell personal information, and using Onhand needs no account. An Onhand account is optional and does two things: connecting another AI app, such as ChatGPT or Claude, needs one, and a browser signed in to one gets a higher daily limit on Onhand Free. That account holds an email address and what the [Other AI apps](https://useonhand.com/privacy.html#connector) section lists. The extension stores its settings, provider configuration, anonymous free-tier token, and saved study sessions in the extension's local storage (`chrome.storage.local` and IndexedDB) on your device.

When you ask Onhand a question, the extension starts with the active page. It may rank metadata (titles and URLs) from eligible open tabs and read clearly related tabs when they can help answer your request; unrelated tabs are not read merely because they are open. The extension may send relevant page content from the active page or those related sources, your prompt, selected text, screenshots, voice input, or a generated transcript to the AI provider you configured so the model can answer in context.

## Analytics and diagnostics

The public Onhand website uses Google Analytics and Umami to understand aggregate site traffic, such as page views, referrers, browser/device information, and approximate location derived from network data.

These website analytics tools are separate from the Onhand browser extension. Onhand does not send extension prompts, page content, voice input, transcripts, saved sessions, highlights, notes, or provider credentials to Google Analytics or Umami.

The homepage's demo video is hosted on YouTube. The page shows its preview image from YouTube's image server, and the video player loads from youtube-nocookie.com only when you press play; YouTube's privacy policy covers what happens in the player.

After you install Onhand from the Chrome Web Store, it opens a welcome page on this website once. Like the rest of the site, that page uses these website analytics tools.

The extension also includes anonymous diagnostics. Diagnostics are required when you use Onhand Free because Onhand hosts the model endpoint, and are optional for other authentication modes. In Chrome and Edge they are off by default in those modes; you can turn them on with the checkbox when you first set up Onhand, or anytime in Onhand's options. Onhand may send event names (including which Onhand features were used, such as Learning Mode, voice, the right-click menu or exporting notes, and whether a question was asked on a web page, a PDF or a Google Doc), extension version, runtime revision, whether Onhand came from a store or is a development build, selected provider/model category, coarse error categories (including which browser tool failed and a coarse reason, such as a timeout or a highlight whose text was not found, and whether that was on a PDF or in a non-Latin script), timings, and aggregate counts to the Onhand free-tier Worker for reliability, cost, quota, and abuse monitoring. The hosted Worker may use your request IP address for short-lived daily rate limits and may record aggregate network metadata such as country, Cloudflare data center, and user-agent family for operations. When diagnostics are enabled, Onhand may also send redacted crash and exception events to Sentry for issue grouping and stack-trace analysis. Diagnostics do not include prompts, page content, URLs, screenshots, saved sessions, transcripts, or keys, with one exception: if ChatGPT sign-in times out, the Sentry event names the sign-in tab's last page by host and path only (for example auth.openai.com/log-in/password), with the query and any long or email-like part removed. No other tab is recorded. If advanced runtime inspection is used, diagnostics may record only that the constrained JavaScript tool started, succeeded, or failed; they never include the JavaScript expression or page data returned.

Diagnostics events carry identifiers. All of them are random values made on your device: one for the install, one for the current session, one for the question being answered, and one for the event itself. The Onhand Worker keeps the install identifier only as a hash. They let Onhand count installs instead of events, tell a returning install from a new one, put the events of one question together, and count an event once if it is sent twice. With Onhand Free, the session and question identifiers also go with each model request to the Onhand Worker, which uses them to limit how much work one question can do and to match its usage record to the diagnostics of the same question. The Worker does not pass them on to the model provider. None of them is tied to your name, your email address or an account, and removing Onhand deletes them from your device.

Once a day while your browser is running, diagnostics also send an event that says Onhand is still installed, with roughly how many questions that install has had answered (none, one, two to five, or more). An event that cannot be delivered waits in extension storage and is tried again for up to a day; turning diagnostics off discards any that are waiting.

In Firefox, Firefox asks whether to share technical data when you install Onhand, and you can change that choice in about:addons under Onhand's Permissions and data. That choice decides whether Onhand sends diagnostics, in every mode including Onhand Free, which works either way. Firefox also asks before Onhand signs this browser in to an Onhand account, because an account means an email address and a sign-in for this browser; without your yes, no sign-in starts. Firefox versions of Onhand do not include advanced runtime inspection.

If Onhand shows an error, you may also choose to send a one-time anonymized error report even when diagnostics are off. Error reports include a redacted error message and stack trace, extension version, runtime revision, selected provider/model category, coarse error category, tool activity names/states, and aggregate counts. They do not include prompts, page content, URLs, page titles, screenshots, saved sessions, transcripts, or keys. The same redacted error may be sent to Sentry so repeated failures can be grouped by release.

Under each answer, a Not helpful button lets you tell Onhand that the answer missed. It opens a short form that shows exactly what would be sent, and nothing is sent unless you pick what went wrong and press Send. This works the same whether diagnostics are on or off. A report holds your choice, any note you write, extension version, runtime revision, whether Onhand is a development build, how Onhand is set up and the provider/model category that answered, whether Learning Mode was on, whether the page was a web page, a PDF or a Google Doc, how long the answer took, how long your question and the answer were (the number of characters, not the text), how many highlights and notes the answer placed, and the names and outcomes of the tools that ran, with a coarse reason for any that failed. It does not include your question, the answer, page content, URLs, page titles, or any install, session or question identifier. Reports include your country but not your IP address.

When you remove Onhand installed from a browser's add-on store, the browser opens a short survey on useonhand.com asking why. The page address carries Onhand's version, your browser, how you set Onhand up (Onhand Free, a sign-in, your own key, or not yet) and roughly how many questions it answered (none, one, two to five, or more). That part of the address is never sent to a server: the survey sends it only if you pick a reason and press Send, together with any comment you write. Answers include your country but not your IP address or any device or install identifier.

The survey also has an optional box for your email address, for when you would like to hear back. If you fill it in, the address is kept with your answer and used only to write to you about what you told us, for example to say a problem is fixed. It is not added to a mailing list, used for anything else, or shared.

## Data Onhand handles

-   Questions and instructions you type into the Onhand side panel.
-   Voice input and transcripts when you start a voice call.
-   Visible page text, selected passages, headings, URLs, and page titles from the active page and any clearly related open source Onhand inspects for the request.
-   Metadata such as titles and URLs from eligible open tabs, included with each request to rank potentially relevant sources before any related tab content is read.
-   Personal communications if you choose to use Onhand on pages such as webmail, chat, or messaging apps.
-   Optional screenshots or visible-region captures used for visual grounding.
-   Highlights, margin notes, saved sessions, and replay artifacts.
-   For public source highlights, the page address, quotes and any notes a connected chat app sends to Onhand's relay.
-   For a browser you connect, the titles and sites of your open pages and the text of pages a chat app reads through the relay.
-   The Onhand account, if you make one (for that connector, or for Onhand Free's higher daily limit): your email address, and which browsers and chat apps you connected to it.
-   The removal survey, if you answer it after removing Onhand: your answer, and your email address if you choose to leave one.
-   OpenAI Codex sign-in state or provider API keys if you choose to save them.
-   An anonymous Onhand Free token, request IP-derived rate-limit counters, and aggregate location/network metadata if you choose Onhand Free or send diagnostics, error reports or answer feedback.
-   If you use Onhand Free while signed in to an Onhand account: a count of that day's Onhand Free requests for the account.

## Local storage

Onhand saves extension settings, provider configuration, sessions, highlights, notes, transcripts, and captured artifacts locally in browser extension storage. Removing the extension or clearing its extension storage removes this local data.

When a page opens, Onhand compares its address with the addresses of the pages in your saved sessions, so that its toolbar icon can show a small mark on a page you have highlights from. This happens on your device. The addresses of the other pages you open are not saved or sent anywhere for this. Onhand for Firefox does not do it.

Onhand also keeps a count of the questions it has answered, which it uses to ask once for a store rating, for the survey and for the daily diagnostics event described above. The count itself stays in extension storage; the survey and the daily event carry only which of four ranges it falls in.

Onhand does not intentionally upload saved sessions to an Onhand server. Provider credentials are stored by the extension so it can make user-requested model calls. The Onhand Free anonymous token is stored locally so the hosted Worker can enforce daily usage caps without requiring an account.

If this browser is signed in to an Onhand account, its daily limit on Onhand Free is higher. To get it, each Onhand Free request also carries the browser's identifier on that account and a signature that changes every day. Neither is the browser's key or your email address. Onhand Free checks them with the service that keeps accounts, which answers with a label for the account that says nothing about you. Onhand Free keeps a count of the account's requests for the day under that label, for up to a week, and its usage records note only that a request came from a signed-in browser. It does not receive your email address, and it keeps no question or page with the account.

A signed-in browser that has used a good part of its day on Onhand Free can add more requests for that day with a button in the side panel. Onhand Free keeps, under the same label and for the same time, that the account did so. A reader who adds requests, or reaches the limit, may then be asked one question, once: whether they would pay for more usage, and how much a month. Answering is optional. The answer is one of the choices shown, or that the question was skipped, and it is sent with the anonymous diagnostics described above as a feature name. It is not kept with the account or with your email address.

## AI providers

Onhand uses the provider you configure in the extension options page. Current modes include OpenAI Codex sign-in, direct provider API key calls for OpenAI, Anthropic, Google Gemini, and OpenRouter, OpenAI GPT-Live voice (which uses your saved OpenAI platform API key), and Onhand Free.

In direct-provider modes, the extension sends the content needed for your request to the provider you configured. When that provider is OpenAI (Codex sign-in or an OpenAI API key) and you have saved an OpenAI platform API key, Onhand also sends your request text and the open page's title and URL to OpenAI's Decisions API with that key, to decide quickly how to handle the request (for example, whether it is about the open page). Page content is not included. In Onhand Free mode the same request goes to the Decisions API through Onhand's Cloudflare Worker. With any other provider, the configured model makes that decision instead. In voice calls, Onhand also sends each spoken request Live hands it, with the open page's title, the PDF page number, and recent conversation, to the Decisions API with your platform key, to recognize simple page commands such as "next page". In Onhand Free mode, the extension sends the content needed for your request to Onhand's Cloudflare Worker, which forwards the model request directly to OpenAI's official API (GPT-6 Luna). OpenAI doesn't offer its API in Hong Kong or Macau, so for requests from there the Worker sends the model request through OpenRouter to DeepSeek V4.1 Flash instead. It is restricted to US-based hosts that OpenRouter lists as not collecting prompts, and the Decisions request is skipped. The hosted Worker streams the response and enforces quota limits; it does not store prompts, page content, screenshots, transcripts, or model responses as part of normal chat handling.

Content sent to an AI provider or to Onhand Free is handled under the relevant provider's terms and privacy policy. This may include content from clearly related tabs Onhand automatically inspects for the request in any mode. Do not use Onhand with open pages whose relevant contents you do not want sent to your configured provider or, for Onhand Free, through the hosted Onhand Worker.

## Other AI apps (the connector)

When you connect a chat app such as ChatGPT or Claude and allow highlights, it can send Onhand's relay a public source address, quoted passages and optional notes. If no browser is connected, the relay makes links to the original page without fetching it. Each link includes the quoted words after the #. Anyone with the link can see them. These links can stay in your chat or browser history even after you disconnect the app. They contain no Onhand notes or account details.

Access to your open tabs is separate. It is off until you connect the extension from Onhand's menu or under "Other AI apps" in settings. While it is on, a chat app you have connected to the same Onhand account can see the titles and sites of your open pages, read their text and the text of open PDFs and, if you allow highlights, add highlights and notes. Tabs in private windows are left out of the list. You can connect tabs in Chrome and Edge.

The chat app's model does the answering, not Onhand's, and the page text it reads is handled by that app's provider under its own terms. A chat website cannot reach your browser directly, so its requests and the page text sent back pass through an Onhand relay (connect.useonhand.com, a Cloudflare Worker). The relay passes them on in memory. It does not store or log page text, page titles, page addresses or your notes.

For reliability and to prevent abuse, the relay counts each request from a chat app and each connection from your browser: the kind of request, which of Onhand's three tools it used, which app made it (Claude, ChatGPT, Gemini or other), whether it came by a connector link or an account, the country it came from, how it turned out, and how long it took. These counts are kept for three months. The relay also keeps rate-limit counters, for about a minute, based on the IP address a request came from and on your account's random identifier. Neither holds page text, page titles, page addresses or your email address.

**The connector needs an Onhand account.** The rest of Onhand works without one. Signing in also raises Onhand Free's daily limit for this browser. A sign-in started from Onhand Free's own notices about its limit is for the limit alone: it leaves the connector off, so no chat app can read your pages through it. The same is true of every sign-in in the Firefox extension. You sign this browser in from Onhand's menu or under "Other AI apps" in its options, and connect a chat app by signing in to the same account from that app. The relay keeps: your email address; if you sign in with Google, Google's identifier for your Google account; for each browser you sign in, a name such as "Chrome on macOS" and when it last connected; and for each chat app you allow, the name the app gave, the site it sends you back to and whether you let it highlight. Sign-in sessions, the keys that identify your browsers and the tokens given to apps are stored only as one-way hashes. There is no password. An account never holds page text, page titles or page addresses.

Signing in uses either a six-digit code sent to your email address through Cloudflare's email service, or Google sign-in, in which Onhand asks Google only for your email address. The account pages set one cookie on connect.useonhand.com to keep you signed in for up to 30 days; it is not used for anything else. A second cookie holds only the word "light" or "dark", so that these pages match the theme you chose in Onhand. Your account page (connect.useonhand.com/account) lists the browsers and apps on your account, removes any of them at once, and deletes the account with everything above. An email address that asked for a code and never signed in is forgotten within a day or so.

Onhand 0.5.0 connected a chat app with a private connector link in place of an account. Later versions neither make nor use such a link. For people still on 0.5.0 the relay serves existing links for a limited time. A link contains a pairing code that tells the relay which browser is yours, so anyone who has it can read the pages open in that browser while the connector is on, and the relay keeps a rate-limit counter on a one-way hash of the code for about a minute. Updating Onhand ends a link's access to your browser.

In a connected browser, Onhand's options page lists the pages a connected app has read (each page's title and site, not its text), and Onhand's history keeps the highlights and notes the app makes. If you share diagnostics, each use of the connector is also counted by tool and by app (Claude, ChatGPT, Claude Code, Codex or other); the count carries nothing about the page or the request.

Developers can connect a program on their own computer instead. Onhand then talks to that program on the computer only, and the relay is not used.

## Retention and security

Local sessions, highlights, notes, transcripts, screenshots, API keys, and provider settings remain in browser extension storage until you delete them or uninstall the extension.

Onhand Free stores anonymous tokens and short-lived quota or abuse counters in Cloudflare storage, including daily counters based on the request IP address for registration, diagnostics, explicit error report, answer feedback, and removal survey rate limits. Aggregate operations events may include country, Cloudflare data center, and user-agent family. Diagnostics events are kept for three months, and the identifier of each event for up to a week. Explicit anonymized error reports are stored for up to 90 days under a report id so they can be inspected for support and reliability work. Answer feedback is stored for up to 90 days. Removal survey answers are stored for up to a year, with the email address if you left one; ask through the contact below to have it deleted sooner. Redacted Sentry crash and exception events are retained according to the Sentry project retention settings.

Extension-to-provider and extension-to-Onhand Free requests use HTTPS. Onhand does not sell user data, use extension content for advertising, or share extension prompts, page content, screenshots, transcripts, saved sessions, or keys with website analytics services.

## Browser permissions

Onhand requests browser permissions so it can work inside the page you are reading. These permissions support the side panel, active-tab reading, page annotation, PDF support, page screenshots, navigation, and user-invoked browser tools.

The extension uses powerful browser APIs, including debugging and scripting APIs, because Onhand needs to inspect and annotate the page directly. The extension should be used only when you want this page-grounded assistance.

## Your choices

-   You choose when to open the side panel and ask Onhand a question.
-   You choose when to start or stop a voice call.
-   You choose your authentication mode: Onhand Free, OpenAI Codex sign-in, or a provider API key.
-   You can disable anonymous diagnostics unless you are using Onhand Free.
-   You can disable advanced runtime inspection to prevent model-requested JavaScript inspection on active pages.
-   You choose whether to send a one-time anonymized error report after an Onhand error.
-   You choose whether to turn on the connector for other AI apps, which apps you connect, and when to turn it off.
-   You choose whether to make an Onhand account, and you can remove a browser or an app from it, or delete it, on your account page.
-   You can delete saved sessions from the extension UI or by clearing extension storage.
-   You can remove provider credentials from the Onhand options page.
-   You can uninstall the extension at any time from your browser's extensions page, and skip or close the removal survey.

## Contact

For privacy questions, or to have something deleted (for example an email address you left in the removal survey), write to [support@useonhand.com](mailto:support@useonhand.com).

For bugs and other support requests you can also open an issue in the [Onhand GitHub repository](https://github.com/Phineas1500/Onhand/issues). GitHub issues are public, so leave private details out of them.

Onhand

[Home](https://useonhand.com/) · [Support](https://useonhand.com/support.html) · [Terms](https://useonhand.com/terms.html) · [GitHub](https://github.com/Phineas1500/Onhand) · [Sponsor](https://github.com/sponsors/Phineas1500) · © 2026

Also on [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/onhand-ai/) · [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj) · [AlternativeTo](https://alternativeto.net/software/onhand/) · [PeerPush](https://peerpush.com/p/onhand) · [Product Hunt](https://www.producthunt.com/products/onhand-2) · [EasyWithAI](https://easywithai.com/ai-research-tools/onhand/) · [SaaSHub](https://www.saashub.com/useonhand)
