---
title: "Open-source AI extension for Firefox: PDFs and web pages — Onhand"
description: "Onhand is a free, open-source AI add-on for Firefox. Ask about the PDF or web page you're reading and it highlights the answer on the page. No account needed."
url: https://useonhand.com/ai-firefox-extension.html
---

# An open-source AI add-on for Firefox, for PDFs and web pages.

Onhand is a free, open-source Firefox extension for asking questions about the PDF, research paper or web page you have open. It answers in Firefox's sidebar and highlights the passage it used, right on the page, with a short note in the margin. Onhand Free needs no account and no API key.

[Add to Firefox](https://addons.mozilla.org/firefox/addon/onhand-ai/)

Free to start. No account needed. Open source. Also on [Chrome](https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb) and [Edge](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj).

## How it works in Firefox

1.  Add Onhand from [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/onhand-ai/). It needs Firefox 140 or later on a computer.
2.  Open a web page or a PDF, then click the Onhand button in the toolbar or press `Ctrl+Shift+Space` (`⌘+Shift+Space` on a Mac). Onhand opens in Firefox's sidebar.
3.  Click **Try Onhand free** and ask your question.
4.  Onhand reads the page, answers in the sidebar, and highlights the passage it used, with a note beside it.

## What it can do

-   **Web pages:** articles, documentation and course pages, including pages you're signed in to.
-   **PDFs on the web:** papers, textbooks and readings open in Onhand's own PDF viewer, where it can search the document and highlight it.
-   **PDFs on your computer:** open the file in Firefox and pick it when Onhand asks, or drop it into Onhand's viewer.
-   **Papers and their references:** ask what a reference like \[14\] says, and Onhand opens the cited paper and answers from it.
-   **More than one tab:** with related pages open in other tabs, Onhand can read them too and highlight each point in the source it came from.

Learning mode asks guiding questions, gives hints and quizzes you on the page instead of handing over the answer. Sessions are saved in your browser with their highlights and notes, so you can reopen a paper and pick up where you left off.

## Open source, and what that covers

-   **The code is public.** Onhand is on [GitHub](https://github.com/Phineas1500/Onhand) under the Apache 2.0 license.
-   **One source for every browser.** The Firefox add-on is built from the same code as the Chrome extension. You can build it yourself with `npm ci` and `npm run package:firefox`; [the Firefox notes in the repository](https://github.com/Phineas1500/Onhand/blob/main/docs/FIREFOX.md) list what the Firefox package changes.
-   **Mozilla gets the source too.** Each version sent to Firefox Add-ons goes with its source code for Mozilla's reviewers.
-   **No code from the model.** The Firefox add-on runs only the code it ships. It never runs code written by the AI model.

Open source describes the add-on, not the AI model. Answers come from a hosted model: OpenAI's with Onhand Free, or the provider you choose.

## What is sent, and what stays in Firefox

-   **Stays in Firefox:** your saved sessions, highlights and notes, and any API key you add.
-   **Sent to the AI:** your question and the text Onhand needs to answer it. For a figure, an equation or a scanned page, that can include a picture of that part of the page.
-   **With Onhand Free:** the request passes through Onhand's server on its way to OpenAI. The server forwards it and counts it against the daily limit; it doesn't store your questions, the page text or the answers. In Hong Kong and Macau, where OpenAI isn't offered, the request goes to another model provider, named in the privacy policy.
-   **With your own API key or ChatGPT sign-in:** the request goes from Firefox to the provider you chose.
-   **Diagnostics are your choice:** Firefox asks whether to share technical data when you install Onhand. Onhand sends anonymous diagnostics only if you allow it, and Onhand Free works either way. You can change the choice in `about:addons`.
-   **No account needed:** an Onhand account is optional. Signing in raises Onhand Free's daily limit, and Firefox asks you before any sign-in starts.

Onhand starts with the page you ask about. It may also read other open tabs that are clearly related to your question; unrelated tabs aren't read just because they're open. [Privacy details](https://useonhand.com/privacy.html)

## If you want a model that runs on your computer

Onhand doesn't run local models. If nothing may leave your computer, pick an add-on that talks to a model on your own machine. Page Assist is an open-source Firefox add-on that works with models you run yourself through Ollama, and it can chat with a web page or a PDF in its sidebar.

The trade is setup against privacy. With a local model you install and run the model yourself, and the text stays on your computer. Onhand needs no setup and marks the passage behind each answer on the page, and the text it needs goes to a hosted model.

Page Assist details are from its [Firefox Add-ons listing](https://addons.mozilla.org/firefox/addon/page-assist/), checked December 5, 2026. Onhand isn't affiliated with Page Assist.

## How Onhand in Firefox differs from Chrome

It is the same Onhand, with these differences.

|  | Firefox | Chrome and Edge |
| --- | --- | --- |
| Where Onhand opens | Firefox's sidebar | The browser's side panel |
| Files on your computer | For a PDF, pick the file when Onhand asks or drop it into Onhand's viewer. Other saved pages can't be read, because Firefox doesn't let add-ons open files on your computer. | Pick the PDF when Onhand asks, or allow Onhand to open files once in the browser's extension settings |
| Anonymous diagnostics | Your choice, in every mode | Required with Onhand Free, optional otherwise |
| Voice | Not available yet | Available with an OpenAI API key |
| Use with ChatGPT and Claude | Not available | Available: [connect a chat app](https://useonhand.com/use-onhand-with-chatgpt-and-claude.html) so it can read the page you have open |

## Common questions

### Is there a Firefox add-on that lets me chat with a PDF or web page using AI?

Yes. Onhand is a free Firefox add-on for asking questions about the PDF or web page you have open. It answers in Firefox's sidebar and highlights the passage it used on the page, with a note in the margin.

### Is there an open-source AI extension for Firefox?

Yes. Onhand is open source under Apache 2.0, with its code on GitHub, and the Firefox add-on is built from the same source as the Chrome extension. The AI model is hosted: Onhand sends your question and the text needed to answer it to the provider you choose.

### Does Onhand work with a local model such as Ollama?

No. Onhand uses a hosted AI model. If nothing may leave your computer, use an add-on that connects to a model running on your own machine, such as Page Assist.

### Do I need an account or an API key?

No. Onhand Free needs neither and has a daily limit. For more, sign in with your ChatGPT plan or use your own OpenAI, Anthropic, Google Gemini or OpenRouter API key.

### Does it work in Zen, LibreWolf and other browsers built on Firefox?

Browsers built on Firefox 140 or later can install Onhand from Firefox Add-ons. Each release is tested in Zen, which is built on Firefox. Firefox for Android isn't supported.

## Try it

Add Onhand to Firefox, open the page you're reading, and click the Onhand button or press `Ctrl+Shift+Space` (`⌘+Shift+Space` on a Mac). Onhand Free needs no account or API key and has a daily limit; you can also sign in with your ChatGPT plan or use your own OpenAI, Anthropic, Google Gemini or OpenRouter key.

[Add Onhand to Firefox ↗](https://addons.mozilla.org/firefox/addon/onhand-ai/)

Guides: [Chat with a PDF](https://useonhand.com/chat-with-pdf-chrome.html) · [Research papers](https://useonhand.com/ai-research-paper-reader.html) · [Studying with quizzes](https://useonhand.com/ai-study-quiz-extension.html) · [Highlighted answers](https://useonhand.com/ai-that-highlights-the-answer.html) · [AI tutor](https://useonhand.com/ai-tutor-chrome-extension.html) · [PDFs without uploading](https://useonhand.com/ask-pdf-without-uploading.html)  
Compare: [AI PDF extensions](https://useonhand.com/best-ai-pdf-chrome-extensions.html) · [ChatPDF](https://useonhand.com/chatpdf-alternative.html) · [NotebookLM](https://useonhand.com/notebooklm-alternative.html) · [Sider](https://useonhand.com/sider-alternative.html) · [SciSpace](https://useonhand.com/scispace-alternative.html) · [Sidenote](https://useonhand.com/sidenote-alternative.html)

Onhand

[Home](https://useonhand.com/) · [Support](https://useonhand.com/support.html) · [Privacy](https://useonhand.com/privacy.html) · [Terms](https://useonhand.com/terms.html) · [GitHub](https://github.com/Phineas1500/Onhand) · © 2026

Also on [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/onhand-ai/) · [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj) · [AlternativeTo](https://alternativeto.net/software/onhand/) · [PeerPush](https://peerpush.com/p/onhand) · [Product Hunt](https://www.producthunt.com/products/onhand-2) · [EasyWithAI](https://easywithai.com/ai-research-tools/onhand/) · [SaaSHub](https://www.saashub.com/useonhand)
