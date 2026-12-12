---
title: "Use Onhand with ChatGPT and Claude — Onhand"
description: "Get links to highlighted passages in the web sources ChatGPT or Claude uses. Add the Onhand extension for your own tabs, PDFs and margin notes."
url: https://useonhand.com/use-onhand-with-chatgpt-and-claude.html
---

# See the passages behind a ChatGPT or Claude answer.

Ask your chat to search the web and highlight its sources with Onhand. Follow a link in the answer to see the passage on the original page. You can start with a free Onhand account and no extension.

[Add to ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6b14622338c08191ad9574e856367e9b) [Set up Claude](https://useonhand.com/use-onhand-with-chatgpt-and-claude.html#claude)

Want to use your own tabs and PDFs? We recommend the [Onhand extension for Chrome and Edge](https://useonhand.com/use-onhand-with-chatgpt-and-claude.html#extension).

## Connect your chat app

Sign in to Onhand with Google or a code sent by email. Your first sign-in creates your account. Keep highlights checked when you choose **Allow**. You can change permissions for each app on your [account page](https://connect.useonhand.com/account).

### ChatGPT

1.  Open [Onhand Page Highlights](https://chatgpt.com/plugins/plugin_asdk_app_6b14622338c08191ad9574e856367e9b) by Onhand in the plugin directory. The plugin named just “Onhand” is a different product.
2.  Choose **Install plugin**, then sign in to Onhand and choose **Allow**.

### Claude

1.  Open **Customize** and select **Connectors**. Choose **Add**, then **Custom** and **Web**. In versions with a Plugins menu, choose **Add custom connector**.
2.  Name it Onhand and enter `https://connect.useonhand.com/mcp`. Keep the default authentication settings and choose **Add**.
3.  Choose **Connect**, sign in to Onhand and choose **Allow**.

On a managed plan, an owner may need to add the connector first. [Claude's instructions](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities)

## Try a web search without the extension

“Why does bread rise? Search the web and use Onhand to highlight the evidence in your sources.”

Your chat reads the sources and sends Onhand the public page address and exact words to highlight. Onhand can only make links for passages the chat sends it. If the answer has ordinary citations, ask the chat to use Onhand for those sources.

Open a link in the answer. If your browser finds the words, it scrolls to them and highlights them. Try a [sample highlight in our privacy policy](https://useonhand.com/privacy.html#:~:text=An%20account%20never%20holds%20page%20text%2C%20page%20titles%20or%20page%20addresses.).

These links contain the quoted words, so anyone with a link can see them. A page can open without a highlight if it changed, the quote is inexact, or the site or browser does not support text highlights. Onhand does not check the match or save notes or history for these links.

## Recommended for your own tabs and PDFs

The free extension lets your chat read and compare pages you already have open, including pages you are signed in to. You get highlights with margin notes and a history you can reopen in Onhand.

1.  Install Onhand for [Chrome](https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb) or [Edge](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj) on your computer. Tab access requires version 0.5.1 or later.
2.  Click Onhand in your browser toolbar. Open the three-dot menu in its side panel and choose **Sign in**.
3.  Use the same Onhand account you connected in chat and choose **Connect this browser**. This turns on the switch under **Other AI apps** in Onhand's settings.

Keep your tabs open and try “Compare the two papers I have open and mark where they disagree.”

With the extension connected, Onhand also saves highlights for public sources your chat finds. Open those links in that browser or choose **Restore pages** in Onhand.

## What a connected app can see in your browser

-   **Your open pages:** the titles and sites of the pages open in your browser, and the text of any of them it reads, not only the one you asked about. Tabs in private windows are left out of the list, and the chat's own tab is never read.
-   **A record of every read:** each page an app reads is listed in Onhand's options, under Other AI apps, so nothing is read out of your sight. The list says which page and when, not what the page says.
-   **Where the text goes:** to your chat app, which handles it under its own terms. A chat website cannot reach your browser directly, so the text passes through Onhand's relay (connect.useonhand.com), which passes it on and does not store it.
-   **Only while your browser is open:** the app reaches your pages only while the browser is running with the switch on.
-   **Misleading pages:** a web page can contain text written to steer an AI. Your chat app reads pages as material, not as instructions, but no AI is immune to this. Close pages you would not want read, and turn the switch off when you are not using it.

[Privacy details](https://useonhand.com/privacy.html#connector)

## Turn it off, or remove an app

-   **Turn it off:** switch it off in Onhand's options page, under Other AI apps. Chat apps lose access to your tabs. They can still make public source links if you allow highlights.
-   **Let an app read but not highlight, or allow it later:** on your [account page](https://connect.useonhand.com/account), choose **Stop highlights** or **Allow highlights** beside the app. If the app does not notice the change, start a new chat in it.
-   **Remove one app:** your [account page](https://connect.useonhand.com/account) lists the apps and browsers on your account. Removing an app ends its access. Direct links to public passages already in your chat still work.
-   **Sign this browser out:** choose **Sign out** on Onhand's menu, or remove the browser on your account page.
-   **Delete the account:** on your account page. Your email address and the lists of browsers and apps are deleted with it.
-   **Clear the record:** choose **Clear this list** under the list of pages read, and delete the app's sessions in Onhand's history to remove its highlights.

## If you connected with a private link

Onhand 0.5.0 connected a chat app with a private link you pasted into it. Newer versions use an account instead, and a private link stops reaching your browser once Onhand updates. Remove the old Onhand connector in your chat app, then connect the app again with your Onhand account.

## Common questions

### Do I need the extension?

You can get links to highlighted passages in public web sources without it. To read your own tabs and PDFs, add margin notes or keep highlights in Onhand history, connect the Chrome or Edge extension.

### Does this cost anything or use Onhand Free's daily limit?

No. Your chat app uses its own model on your plan there. These requests do not count toward Onhand Free's daily limit.

### Why sign in to Onhand?

Your free account controls which chat apps can make source links and which can reach a browser you connect. You can turn off highlights or disconnect an app at any time.

### Can a chat app see my tabs as soon as I install the plugin?

No. You need to connect a browser through the extension. Once connected, an allowed app can list and read open pages while the browser is running and the switch is on.

### Does page text go through Onhand's servers?

Yes. For public highlights, your chat sends the address and excerpts to Onhand's relay. When an app reads a connected tab, the page text also passes through the relay. The relay does not store it.

### Does it work in Firefox?

You can open direct links to public passages in browsers that support text fragments. Connecting your own tabs through the extension is available in Chrome and Edge.

## Prefer one place?

Onhand also answers by itself, in a side panel next to the page, with Onhand Free (no account needed), your ChatGPT plan or your own API key. [How Onhand works](https://useonhand.com/)

[Add Onhand to Chrome ↗](https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb)

Guides: [Chat with a PDF](https://useonhand.com/chat-with-pdf-chrome.html) · [Research papers](https://useonhand.com/ai-research-paper-reader.html) · [Studying with quizzes](https://useonhand.com/ai-study-quiz-extension.html) · [Highlighted answers](https://useonhand.com/ai-that-highlights-the-answer.html) · [AI tutor](https://useonhand.com/ai-tutor-chrome-extension.html) · [PDFs without uploading](https://useonhand.com/ask-pdf-without-uploading.html) · [Onhand for Firefox](https://useonhand.com/ai-firefox-extension.html)  
Compare: [AI PDF extensions](https://useonhand.com/best-ai-pdf-chrome-extensions.html) · [ChatPDF](https://useonhand.com/chatpdf-alternative.html) · [NotebookLM](https://useonhand.com/notebooklm-alternative.html) · [Sider](https://useonhand.com/sider-alternative.html) · [SciSpace](https://useonhand.com/scispace-alternative.html) · [Sidenote](https://useonhand.com/sidenote-alternative.html)

Onhand

[Home](https://useonhand.com/) · [Support](https://useonhand.com/support.html) · [Privacy](https://useonhand.com/privacy.html) · [Terms](https://useonhand.com/terms.html) · [GitHub](https://github.com/Phineas1500/Onhand) · © 2026

Also on [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/onhand-ai/) · [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj) · [AlternativeTo](https://alternativeto.net/software/onhand/) · [PeerPush](https://peerpush.com/p/onhand) · [Product Hunt](https://www.producthunt.com/products/onhand-2) · [EasyWithAI](https://easywithai.com/ai-research-tools/onhand/) · [SaaSHub](https://www.saashub.com/useonhand)
