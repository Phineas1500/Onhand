---
title: "Use Onhand with ChatGPT and Claude — Onhand"
description: "Connect ChatGPT or Claude to Onhand so the chat you already use can read the page you have open and highlight the passages behind its answer. Setup steps and what is shared."
url: https://useonhand.com/use-onhand-with-chatgpt-and-claude.html
---

# Let ChatGPT or Claude read and highlight the page you have open.

If you already do your thinking in ChatGPT or Claude, you can connect it to Onhand. Ask the chat about the page or PDF open in your browser: it reads the page through Onhand, answers as usual, and Onhand highlights the passages the answer relies on, each with a link from the chat straight to the passage. The model is your chat app's; Onhand reads the page and draws the marks.

[Add to Chrome](https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb)

Needs Onhand 0.5.1 or later and a free Onhand account, in Chrome or [Edge](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj). Experimental, and off until you turn it on.

## What you get

-   **The chat reads your page:** the article, paper or PDF open in your browser, including pages you are signed in to. Nothing to paste or upload.
-   **Highlights on the page:** the passages the answer relies on are marked where they are, with a short note beside each.
-   **Links from the answer:** each highlight has a link the chat can cite. Following it takes you to the passage in your browser.
-   **Several tabs in one question:** ask the chat to compare two open pages and it reads and marks each.
-   **Pages the chat found by searching:** it can save highlights for them. Such a page opens only when you follow one of those links, or choose Restore pages for that conversation in Onhand.

## 1\. Sign in, in Onhand

1.  Open Onhand's side panel: click the Onhand icon in your browser's toolbar.
2.  Open the menu at the top of the panel (the three dots) and choose **Sign in**.
3.  A tab opens on connect.useonhand.com. Sign in with Google, or with a code sent to your email address, then choose **Connect this browser**.

That turns the connector on for this browser. The same **Sign in** is in Onhand's options page, under **Other AI apps**, along with the switch that turns the connector off.

The first sign-in makes your Onhand account. It is free, has no password, and holds your email address and which browsers and apps you connected, never your pages. A chat app finds your browser through it, which is why the connector needs one. The rest of Onhand works without an account.

The address Claude asks for in the next step is `https://connect.useonhand.com/mcp`. It is the same for everyone and is no secret: signing in is what makes it reach your browser and no one else's.

## 2\. Add Onhand to your chat app

In ChatGPT, Onhand is a plugin you install from ChatGPT's directory. In Claude you add it as a custom connector. Their menus change from time to time.

### Claude

1.  In Claude, open **Plugins** and choose **Add**.
2.  Choose **Add custom connector**.
3.  Give it the address `https://connect.useonhand.com/mcp`. Claude fills in a name from the address ("Useonhand MCP"): change it to Onhand. Leave the sign-in fields as Claude sets them.
4.  Choose **Add**, then **Connect**.
5.  Claude sends you to Onhand. Sign in to the same account and choose **Allow**.
6.  Claude asks before each use of a tool at first. To change that, open Onhand's **Permissions** in Claude and choose **Always allow** for the tools you are happy for it to use without asking: reading the open page, listing your open tabs, and highlighting.

Steps checked in Claude on December 4, 2026. Available on Claude's free and paid plans; the free plan allows one custom connector. On a Team or Enterprise plan an owner adds it for the organization. [Claude's instructions](https://claude.com/docs/connectors/custom/add-unlisted)

### ChatGPT

1.  Open [Onhand Page Highlights](https://chatgpt.com/plugins/plugin_asdk_app_6b14622338c08191ad9574e856367e9b) in ChatGPT's plugin directory.
2.  Choose **Install plugin**.
3.  ChatGPT opens Onhand in a new tab. Sign in to the same account and choose **Allow**.

In ChatGPT's plugin directory since December 7, 2026. If you search the directory instead of following the link, look for the full name, Onhand Page Highlights, by Onhand: a plugin named only "Onhand" is a different product.

The page where you choose Allow names the app and lets you leave highlighting out, so the app can read your pages but not mark them. You can change that later for each app on your [account page](https://connect.useonhand.com/account), which **Manage account** on Onhand's menu opens.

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

## Turn it off, or remove an app

-   **Turn it off:** switch it off in Onhand's options page, under Other AI apps. Nothing can reach your browser while it is off, and you stay signed in for when you turn it back on.
-   **Let an app read but not highlight, or allow it later:** on your [account page](https://connect.useonhand.com/account), choose **Stop highlights** or **Allow highlights** beside the app. If the app does not notice the change, start a new chat in it.
-   **Remove one app:** your [account page](https://connect.useonhand.com/account) lists the apps and browsers on your account. Removing an app there ends its access at once, and you can remove the connector in the chat app as well.
-   **Sign this browser out:** choose **Sign out** on Onhand's menu, or remove the browser on your account page.
-   **Delete the account:** on your account page. Your email address and the lists of browsers and apps are deleted with it.
-   **Clear the record:** choose **Clear this list** under the list of pages read, and delete the app's sessions in Onhand's history to remove its highlights.

## If you connected with a private link

Onhand 0.5.0 connected a chat app with a private link you pasted into it. Newer versions use an account instead, and a private link stops reaching your browser once Onhand updates. Remove the old Onhand connector in your chat app, then follow the two steps above.

## Common questions

### Can ChatGPT or Claude read the page I have open?

Yes, with Onhand connected. Choose Sign in on Onhand's menu to make a free Onhand account, then install the Onhand Page Highlights plugin in ChatGPT, or add Onhand to Claude as a custom connector, and sign in to the same account there. The chat can then read the page or PDF open in your browser and highlight the passages its answer relies on.

### Does this cost anything or use Onhand Free's daily limit?

No. Onhand runs no AI model for this: the model is the one in your chat app, on your plan there. Onhand only reads the page and draws the highlights, and Onhand Free's daily limit is not used.

### Do I need an Onhand account for this?

Yes. A chat app's servers find your browser through an Onhand account, so connecting ChatGPT or Claude needs one. It is free, you sign in with Google or a code sent to your email address, and it holds your email address and which browsers and apps you connected, never your pages. The rest of Onhand works without an account.

### What can a connected chat app see?

The titles and sites of the pages open in your browser, and the text of any open page it reads, not only the one you ask about. Tabs in private windows are left out of the list. Every page an app reads is listed in Onhand's options, under Other AI apps.

### Does page text go through Onhand's servers?

Yes. A chat website cannot reach your browser directly, so page text passes through Onhand's relay on its way to the chat app. The relay passes it on and does not store it.

### Does it work in Firefox?

Not yet. The connector is available in Chrome and Edge.

## Prefer one place?

Onhand also answers by itself, in a side panel next to the page, with Onhand Free (no account needed), your ChatGPT plan or your own API key. [How Onhand works](https://useonhand.com/)

[Add Onhand to Chrome ↗](https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb)

Guides: [Chat with a PDF](https://useonhand.com/chat-with-pdf-chrome.html) · [Research papers](https://useonhand.com/ai-research-paper-reader.html) · [Studying with quizzes](https://useonhand.com/ai-study-quiz-extension.html) · [Highlighted answers](https://useonhand.com/ai-that-highlights-the-answer.html) · [AI tutor](https://useonhand.com/ai-tutor-chrome-extension.html) · [PDFs without uploading](https://useonhand.com/ask-pdf-without-uploading.html) · [Onhand for Firefox](https://useonhand.com/ai-firefox-extension.html)  
Compare: [AI PDF extensions](https://useonhand.com/best-ai-pdf-chrome-extensions.html) · [ChatPDF](https://useonhand.com/chatpdf-alternative.html) · [NotebookLM](https://useonhand.com/notebooklm-alternative.html) · [Sider](https://useonhand.com/sider-alternative.html) · [SciSpace](https://useonhand.com/scispace-alternative.html) · [Sidenote](https://useonhand.com/sidenote-alternative.html)

Onhand

[Home](https://useonhand.com/) · [Support](https://useonhand.com/support.html) · [Privacy](https://useonhand.com/privacy.html) · [Terms](https://useonhand.com/terms.html) · [GitHub](https://github.com/Phineas1500/Onhand) · © 2026

Also on [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/onhand-ai/) · [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj) · [AlternativeTo](https://alternativeto.net/software/onhand/) · [PeerPush](https://peerpush.com/p/onhand) · [Product Hunt](https://www.producthunt.com/products/onhand-2) · [EasyWithAI](https://easywithai.com/ai-research-tools/onhand/) · [SaaSHub](https://www.saashub.com/useonhand)
