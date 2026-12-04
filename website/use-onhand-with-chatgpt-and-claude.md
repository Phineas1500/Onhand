---
title: "Use Onhand with ChatGPT and Claude — Onhand"
description: "Connect ChatGPT or Claude to Onhand so the chat you already use can read the page you have open and highlight the passages behind its answer. Setup steps and what is shared."
url: https://useonhand.com/use-onhand-with-chatgpt-and-claude.html
---

# Let ChatGPT or Claude read and highlight the page you have open.

If you already do your thinking in ChatGPT or Claude, you can connect it to Onhand. Ask the chat about the page or PDF open in your browser: it reads the page through Onhand, answers as usual, and Onhand highlights the passages the answer relies on, each with a link from the chat straight to the passage. The model is your chat app's; Onhand reads the page and draws the marks.

[Add to Chrome](https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb)

Needs Onhand 0.5.0 or later, in Chrome or [Edge](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj). Experimental, and off until you turn it on.

## What you get

-   **The chat reads your page:** the article, paper or PDF open in your browser, including pages you are signed in to. Nothing to paste or upload.
-   **Highlights on the page:** the passages the answer relies on are marked where they are, with a short note beside each.
-   **Links from the answer:** each highlight has a link the chat can cite. Following it takes you to the passage in your browser.
-   **Several tabs in one question:** ask the chat to compare two open pages and it reads and marks each.
-   **Pages the chat found by searching:** it can save highlights for them. Such a page opens only when you follow one of those links, or choose Restore pages for that conversation in Onhand.

## 1\. Turn it on in Onhand

1.  Open Onhand's options page: right-click the Onhand icon in your browser's toolbar and choose **Options**.
2.  Under **Other AI apps**, turn on **Let chat websites I connect (ChatGPT, Claude) read and highlight my open pages**.
3.  Choose **Copy connector link**.

The link is yours alone and works like a password: anyone who has it can read the pages open in your browser. Give it only to the chat apps you use.

## 2\. Add the link to your chat app

Both apps call this a custom connector. Their menus change from time to time; these steps were checked on December 2, 2026, and each app's own instructions are linked.

### Claude

1.  In Claude, open **Customize**, then **Connectors**.
2.  Choose **Add custom connector**.
3.  Name it Onhand and paste your connector link as the address. Leave the sign-in fields empty.
4.  Choose **Add**.

Available on Claude's free and paid plans; the free plan allows one custom connector. On a Team or Enterprise plan an owner adds it for the organization. [Claude's instructions](https://claude.com/docs/connectors/custom/add-unlisted)

### ChatGPT

1.  In ChatGPT's settings, turn on **Developer mode**.
2.  Open **Plugins**, choose the plus button, then **Add custom MCP server**.
3.  Name it Onhand and paste your connector link as the server address.
4.  For authentication choose **No authentication**: the link itself is what identifies your browser.
5.  Confirm ChatGPT's notice about custom servers and save.

Developer mode is offered on ChatGPT's paid plans on the web. [OpenAI's instructions](https://developers.openai.com/api/docs/guides/custom-mcp-server)

## 3\. Ask about a page

Keep the page open in the browser where Onhand is installed, then ask in your chat, for example:

-   "Read the page I have open and highlight the passage that explains why the bridge collapsed."
-   "Compare the two papers I have open and mark where they disagree."

The chat app asks before it uses Onhand the first time. The highlights appear on the page, and Onhand's history keeps them in a session named after the app.

## What a connected app can see

-   **Your open pages:** the titles and sites of the pages open in your browser, and the text of any of them it reads, not only the one you asked about. Tabs in private windows are left out of the list, and the chat's own tab is never read.
-   **A record of every read:** each page an app reads is listed in Onhand's options, under Other AI apps, so nothing is read out of your sight. The list says which page and when, not what the page says.
-   **Where the text goes:** to your chat app, which handles it under its own terms. A chat website cannot reach your browser directly, so the text passes through Onhand's relay (connect.useonhand.com), which passes it on and does not store it.
-   **Only while your browser is open:** the app reaches your pages only while the browser is running with the switch on.
-   **Misleading pages:** a web page can contain text written to steer an AI. Your chat app reads pages as material, not as instructions, but no AI is immune to this. Close pages you would not want read, and turn the switch off when you are not using it.

[Privacy details](https://useonhand.com/privacy.html#connector)

## Turn it off, or replace the link

-   **Turn it off:** switch it off under Other AI apps. Nothing can reach your browser while it is off, and you can remove the connector in your chat app as well.
-   **Replace the link:** if the link may have reached someone else, choose **Make a new link**. The old one stops working at once; paste the new one into each app you connected.
-   **Clear the record:** choose **Clear this list** under the list of pages read, and delete the app's sessions in Onhand's history to remove its highlights.

## Common questions

### Can ChatGPT or Claude read the page I have open?

Yes, with Onhand connected. In Onhand's options, turn on Other AI apps, copy the connector link, and add it to ChatGPT or Claude as a custom connector. The chat can then read the page or PDF open in your browser and highlight the passages its answer relies on.

### Does this cost anything or use Onhand Free's daily limit?

No. Onhand runs no AI model for this: the model is the one in your chat app, on your plan there. Onhand only reads the page and draws the highlights, and Onhand Free's daily limit is not used.

### What can a connected chat app see?

The titles and sites of the pages open in your browser, and the text of any open page it reads, not only the one you ask about. Tabs in private windows are left out of the list. Every page an app reads is listed in Onhand's options, under Other AI apps.

### Does page text go through Onhand's servers?

Yes. A chat website cannot reach your browser directly, so page text passes through Onhand's relay on its way to the chat app. The relay passes it on and does not store it.

### Does it work in Firefox?

Not yet. The connector is available in Chrome and Edge.

## Prefer one place?

Onhand also answers by itself, in a side panel next to the page, with Onhand Free (no account needed), your ChatGPT plan or your own API key. [How Onhand works](https://useonhand.com/)

[Add Onhand to Chrome ↗](https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb)

Guides: [Chat with a PDF](https://useonhand.com/chat-with-pdf-chrome.html) · [Research papers](https://useonhand.com/ai-research-paper-reader.html) · [Studying with quizzes](https://useonhand.com/ai-study-quiz-extension.html) · [Highlighted answers](https://useonhand.com/ai-that-highlights-the-answer.html) · [AI tutor](https://useonhand.com/ai-tutor-chrome-extension.html) · [PDFs without uploading](https://useonhand.com/ask-pdf-without-uploading.html)  
Compare: [AI PDF extensions](https://useonhand.com/best-ai-pdf-chrome-extensions.html) · [ChatPDF](https://useonhand.com/chatpdf-alternative.html) · [NotebookLM](https://useonhand.com/notebooklm-alternative.html) · [Sider](https://useonhand.com/sider-alternative.html) · [SciSpace](https://useonhand.com/scispace-alternative.html) · [Sidenote](https://useonhand.com/sidenote-alternative.html)

Onhand

[Home](https://useonhand.com/) · [Support](https://useonhand.com/support.html) · [Privacy](https://useonhand.com/privacy.html) · [Terms](https://useonhand.com/terms.html) · [GitHub](https://github.com/Phineas1500/Onhand) · © 2026

Also on [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/onhand-ai/) · [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj) · [AlternativeTo](https://alternativeto.net/software/onhand/) · [PeerPush](https://peerpush.com/p/onhand) · [Product Hunt](https://www.producthunt.com/products/onhand-2) · [EasyWithAI](https://easywithai.com/ai-research-tools/onhand/) · [SaaSHub](https://www.saashub.com/useonhand)
