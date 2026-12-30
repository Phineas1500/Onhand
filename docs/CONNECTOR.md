# Connector: other AI apps

The connector lets an AI app the reader already uses highlight the sources behind its answer. A signed-in chat app can make links to passages on public web pages without an extension. With a connected extension it can also list and read open tabs and PDFs, draw marks with notes, and keep them in Onhand history. The chat app runs the model.

It is experimental and off until the reader turns it on. Reader-facing setup steps are on the site: <https://useonhand.com/use-onhand-with-chatgpt-and-claude.html>.

## Public sources without an extension

Onhand receives the arguments of tool calls. It has no feed of the chat app's searches. The server instructions ask the model to mark the pages an answer found by searching, with `highlight_on_page` and each page's address as `url`. The chat app decides whether to call it. The reader can also explicitly ask “Search the web and use Onhand to highlight the evidence in your sources.”

**What an app is told.** The local and deployment configurations set `SOURCE_LINK_WORDING = "on"`. Signed-in apps with highlight permission get `SOURCE_INSTRUCTIONS` and `SOURCE_TOOLS` from [mcp-core.mjs](../connector/mcp-core.mjs), including when using the review account. For public sources the model can call `highlight_on_page` directly with a URL and exact quotes. Reading an open page or PDF needs the extension. Both paths appear in the first 512 characters of the instructions so clients that shorten the instructions still see the distinction.

The setting applies to all signed-in clients of this relay, including ChatGPT and Claude. Set it to `"off"` to return to the browser-first descriptions used by the local program. Neither the setting nor a browser going to sleep changes permissions. Source links work with either wording. Apps with read-only access never get the highlight tool.

The signed-in endpoint checks highlight permission, arguments and rate limits. A connected extension handles URL calls. For ordinary accounts only a `not_connected` response triggers [source-links.mjs](../workers/connector/src/source-links.mjs), so a failure after delivery never causes a second attempt. Review accounts use that same link builder directly for public URLs and sample pages for tab calls. Pasted links and the local program need a connected browser.

Each passage gets a direct [text fragment](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Fragment/Text_fragments) link on the original site. The browser tries to find the passage when the reader follows the link. The model must preserve the fragment. A missing match or an unsupported site or browser can leave the page unmarked.

The fragment is the whole quote only for one sentence typed the way a page sets it (no quotation marks, apostrophes, hyphens or dashes), which can only be found where it stands. Any other quote of ten words or more is sent as six opening words and four closing words (`text=start,end`), and the browser highlights from one to the other. That link still works when the quote runs over a paragraph break, where a link carrying every word highlights nothing, and when a curly quote was typed plain or a footnote number left out in between. Both ends are taken from words without those characters and from inside one sentence each (a paragraph may end where a sentence does), moving inward as needed, and punctuation at a phrase's outer edges is left off. A quote with no room for two such ends is sent whole, and its longest run of six or more such words goes along as a second directive (`&text=`); the browser marks whichever it finds.

The browser starts at the first place the opening words occur on the page. A page that opens two sentences with the same six words gets a highlight that runs from the earlier one to the end of the quoted one. The relay cannot check, because it never fetches the page. `textDirective` in source-links.mjs makes the fragment.

Some pages do not show a browser highlight whatever the link. On GitHub's repository front page the reader stays at the top of the page (the README's own file page does scroll to the passage).

The answer's last line says why the result is links and not marks: no extension on the account, or a browser that is not connected right now. It says what the extension does and that notes sent with the call are not shown. It gives no address and no instruction to the model, because the directories' rules keep tool results to the request and away from recommending products. The consent, sign-in and account pages are where the extension is offered. No page is fetched or stored by the relay. There is no conversation code, note or history entry for these marks. Creating links needs an authorized app, while opening one needs no Onhand sign-in. The URL contains words of the quote, so anyone with it can read them even after the app is disconnected. The counter outcome is `source_links` and contains no source details.

## Connecting a browser through either of two switches

Both switches are in the options page under **Other AI apps**. Signing in, which a chat website needs, is also on the side panel's menu (its **Account** row), so a reader never has to open the options page to connect a chat app.

| | Chat websites | A program on this computer |
|---|---|---|
| Switch | "Let chat websites I connect (ChatGPT, Claude)…" | Under "For developers" |
| Storage key | `onhandConnectorEnabled` | `onhandConnectorLocalEnabled` |
| What the extension connects to | The relay, `wss://connect.useonhand.com` | `ws://127.0.0.1:8793` |
| Code | `workers/connector/` | `connector/local-server.mjs` ([readme](../connector/README.md)) |
| What the app is given | One address for everyone, `https://connect.useonhand.com/mcp`, and a sign-in to the reader's Onhand account | The pairing code, as `ONHAND_CONNECTOR_TOKEN` |
| What else it needs for tab access | This browser signed in to that account (**Sign in**, on the side panel's menu or under the switch) | Nothing |

Each switch opens only its own connection. The chat-websites switch opens one only once the browser is signed in: an account is the only way a chat website reaches a browser (see "Accounts", and "Pasted links, being phased out"). An install from before there were two switches (the one old switch turned both on) keeps both until the reader changes either.

The shared MCP logic, including the tool definitions, is `connector/mcp-core.mjs`. The extension side is `packages/browser-extension/connector.js`, wired up at the end of `background.js`.

Firefox builds hide the section: the connector has not been run in Onhand's Firefox build.

## Pairing (a program on this computer)

The pairing code is 43 random characters, made in the options page the first time the developers' switch is turned on. The extension and the program prove to each other that they hold it by signing each other's nonces; the code itself is never sent.

A program on the same computer that has the code can read the pages open in that browser while the switch is on. **Make a new code** in the options page replaces it: the extension closes its connection and opens it with the new one, so the old code stops working at once.

## Accounts (the way in for chat websites)

A chat website finds a reader's browser through an Onhand account, and no other way. Every reader gives a chat app the same address, `https://connect.useonhand.com/mcp`, and the app sends them to Onhand to sign in (OAuth 2.1 with PKCE). That is also what the Claude, ChatGPT and Gemini directories ask for: one address for a listing, and a sign-in. The rest of Onhand needs no account.

Readers add ChatGPT and Claude from Onhand's page in each app's directory, which already holds the address: [Onhand Page Highlights](https://chatgpt.com/plugins/plugin_asdk_app_6b14622338c08191ad9574e856367e9b) in ChatGPT and [Page Highlights by Onhand](https://claude.ai/directory/page-highlights) in Claude. The options page and the guide name only those two.

| | |
|---|---|
| Address the app is given | `https://connect.useonhand.com/mcp` |
| What tells the relay whose browser | A token the app got when the reader signed in and allowed it |
| The extension's connection | `/socket/a/<browser id>`, proved with that browser's key |
| Relay object (`ConnectorRelay`) | Named `account:<user id>`, one connection per signed-in browser |
| Ended by | **Sign out** on the menu or in settings, or removing the browser or the app on the account page |

The connection needs the chat-websites switch on. Turning it off closes the connection and keeps the sign-in.

**Where the code is.** `workers/connector/src/`: `account-routes.mjs` (sign-in, consent, the account page, the endpoint), `accounts.mjs` (the tables), `pages.mjs` (the HTML), `review-account.mjs`, `common.mjs` (what the endpoints share), and `migrations/0001_accounts.sql`. The OAuth protocol itself (discovery documents, client registration, the token endpoint, token storage as hashes) is `@cloudflare/workers-oauth-provider`. The extension's half is in `connector.js` (the "Account" part) and at the end of `background.js`.

**Signing in.** No passwords. Either or both of:

- **A six-digit code by email** (`SIGNIN_EMAIL`, Cloudflare Email Sending). Good for ten minutes, five tries, five codes an hour for one address, and a ceiling for the day (`EMAIL_CODES_PER_DAY`). Reaching addresses that are not ours needs the Workers Paid plan.
- **Google** (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`), asking for `openid email` only. An account is known by Google's own id for the person, as Google's documentation says to, and one address is one account whichever way it signs in.

The sign-in page shows whichever is configured. The first sign-in makes the account.

**Signing a browser in.** The reader chooses **Sign in** on the side panel's menu, or under Other AI apps in the options page. Both send the service worker the same message (`connector:account:signin`). The extension keeps a secret and opens the relay's page with a hash of it; the reader signs in and confirms; the page ends at an address with a one-time grant after its `#`, which the extension reads from the tab and trades, with the secret, for that browser's key. A page cannot finish a sign-in the extension did not start, and the key is stored at the relay only as a hash.

A finished sign-in also turns the chat-websites switch on (`signedInUpdate` in `connector.js`). The relay's page has just asked the reader whether apps on the account may read this browser's pages, and the menu has no switch to turn on first. It writes the developers' switch as it stands, so an install from before there were two switches does not have it turned on by this. Signing out leaves the switch alone.

**A sign-in for Onhand Free's limit alone.** An account also raises Onhand Free's daily limit (docs/FREE_TIER.md, "The account limit"), and the side panel offers a sign-in for that when the limit is near or reached. That sign-in (`connector:account:signin` with `purpose: "usage"`) stores the account and turns nothing on: the connect page is asked for with `for=usage` and promises that no chat app can read the pages, and `signedInUpdate` leaves both switches as they are. It is used only while the chat-websites switch is off. With the switch already on, apps on the account would reach the browser, so the usual page is shown. In Firefox, which has no connector, every sign-in is of this kind and no connection to the relay is ever opened. A browser signed in this way keeps no connection, so it learns that it was removed on the account page from Onhand Free: when a usage answer says the request did not count as signed in, the service worker asks the relay (`checkConnectorAccount`).

**The pages' theme.** The relay's pages are light or dark as Onhand is, not as the system is: Onhand is light unless the reader picks otherwise, and a light side panel that opens a dark sign-in page looks like a different product. The extension names its theme when it opens a page (`?theme=light`, `dark` or `system`). The relay keeps `light` or `dark` in a cookie, `__Host-onhand-theme`, that holds only that word, for a year, and writes it on `<html>` as `data-theme` for every page it serves (`withTheme` in `pages.mjs`), so the pages a chat app later sends the reader to in the same browser match too. `system` clears the cookie, and with no cookie the pages follow the system. Nothing under `/mcp` is touched. A relay from before this ignores the word, and an extension from before this sends none, so the two can ship in either order.

**Allowing an app.** The consent page names the app, says whether Onhand could check that name (an app that publishes its own description is named with its domain; one that registered itself is not), shows where access goes, and lets the reader leave highlighting out. Two permissions: `pages:read` and `pages:highlight`. Access tokens last an hour; an app unused for 90 days has to be allowed again.

**An app that may read but not highlight** is not offered `highlight_on_page` and is told nothing that asks it to highlight (`READ_ONLY_TOOLS` and `readOnlyInstructions` in `connector/mcp-core.mjs`), so its model reads and answers and does not spend a call on a tool that would be refused each time. Its instructions say where the reader can allow highlights. A highlight call from it all the same (it listed its tools before the reader stopped highlighting) is answered as a tool result that says so, and nothing reaches the browser.

**Changing it later.** The reader's latest choice is kept by app in `app_permissions` (written when they allow the app, and by **Allow highlights** / **Stop highlights** on the account page) and comes before the scope of the app's token, which records only the first choice. So a change applies to the token the app already holds, with nothing to reconnect; an app that keeps its list of tools for a conversation notices in its next one. It is by app, not by connection: an app that publishes its own description (Claude) has one id for every device and account of it, and all of a reader's connections of it follow the latest choice. An app allowed before choices were recorded has no row, and its token's scope stands. If the record cannot be read, what the app is offered falls back on its token, and a highlight call is refused for the moment rather than let through on a guess, since the reader may have stopped highlighting.

**The account page** (`/account`) lists the browsers and apps and removes either at once, says what each app may do and changes it, and deletes the account. A signed-in reader reaches it from **Manage account** in the side panel's menu, beside Sign out, or from the link in settings; both open it in Onhand's theme.

**An account with no browser yet.** The consent and account pages recommend the free Chrome and Edge extension for open tabs and PDFs. They link directly to the stores in a new tab and show a first web search prompt when highlights are available. Requests that need a tab get setup instructions and the option to share a public URL instead (`ACCOUNT_NO_BROWSER_TEXT`, counted as `no_browser`). An account with a browser that is closed or asleep gets a reminder to reconnect it (`not_connected`).

**The review account** (`REVIEW_EMAIL`, `REVIEW_PASSWORD`) is for store and directory reviewers who cannot read an inbox for a code. Its tab calls use two sample pages in `review-account.mjs`. A public URL and exact quote return a real direct link. No browser can be connected to this shared account.

**OpenAI's domain check.** ChatGPT's plugin directory asks the address in a listing to prove it is the developer's: its portal gives a token, and the relay serves that token alone, as plain text, at `/.well-known/openai-apps-challenge` (`OPENAI_APPS_CHALLENGE` in `wrangler.toml`). The token is public by design. Without the setting the address answers 404.

**What the relay keeps for an account.** The email address; Google's id for the person if they signed in with Google; for each browser a label such as "Chrome on macOS", a hash of its key and when it was last seen; for each app the name it gave, the site access goes to and whether it may highlight; hashes of sessions and tokens. Never page text, titles or addresses. A code asked for and never used is forgotten a day later.

**Where it stands.** The relay has served accounts since 2026-12-04, with the emailed code and Google. Onhand 0.5.0 has no **Sign in** control: 0.5.1 is the first release where a reader can use an account, and the first where they must.

The sign-in pages say that signing in agrees to the [terms of use](https://useonhand.com/terms.html) and the privacy policy, since the first sign-in makes the account.

A new file in `workers/connector/migrations/` has to be applied (`npx wrangler d1 migrations apply onhand-accounts --remote`) before the relay that needs it is deployed.

To run it on this computer, see `workers/connector/wrangler.dev.toml`.

## Pasted links, being phased out

Onhand 0.5.0 had no accounts. It gave each reader a private link, `https://connect.useonhand.com/mcp/<pairing code>`, to paste into a chat app, and connected to the relay at `/socket/<pairing code>`. The owner decided on 2026-12-04 that an account is required instead: a link is a password inside an address, shared by every app it is pasted into, and it never expires.

What changed in the extension: it makes no link, has no control to copy or replace one, and never connects to the relay for one. An install that updates keeps its pairing code for the local program only. Its settings page tells a reader who may have pasted a link that links were replaced by signing in.

What the relay does is set by `PASTED_LINKS` in `wrangler.toml`:

| `PASTED_LINKS` | A tool call on a link | A browser connecting for a link |
|---|---|---|
| `"on"` (now) | Passed to the browser if a 0.5.0 extension is connected. Otherwise a tool error that says the browser is not connected and what to do in either case, told apart by Onhand's menu: with an **Account** row (an extension after 0.5.0, which never connects for a link), sign in and add the shared address; without one (0.5.0), check the switch. | Accepted |
| `"retired"` | A tool error that says private links no longer work and how to sign in. The link still answers `initialize` and `tools/list`, so the app stays connected and its model can pass that on. Nothing reaches a browser or a relay object. | Refused with 410 before any object is reached |

The order (each step is the owner's to approve):

1. Release the extension that has **Sign in** and no link, with the setup guide, the privacy page and the terms that describe it. They are in the same change, because the site deploys from `main`: merge it when releasing, not before.
2. Deploy the relay from the same change with `PASTED_LINKS = "on"`, so people still on 0.5.0 keep working and people who updated are told what to do. This step can come before step 1: nothing the relay says in this mode assumes the release has happened.
3. Once the stores have served the release long enough for 0.5.0 installs to have updated, set `PASTED_LINKS = "retired"` and deploy. The counters say when: calls that came by `link` with outcome `ok` are 0.5.0 browsers still in use.
4. Later, delete the pasted-link code: the route and `mode: "link"` in `src/index.mjs`, its limits and tests, and the legacy paragraph on the privacy page.

## What the relay sees and keeps

A chat website's servers cannot reach a browser, so their calls go to the relay, which passes each one to that reader's extension over a WebSocket the extension opened.

- **Passes through, in memory:** tool calls, and the page text, titles and addresses sent back. None of it is stored or logged.
- **Request logs are off** (`[observability]` in `wrangler.toml`), because a sign-in's address can carry one-time values and a pasted link's address contains the pairing code. Keep them off.
- **Counters:** one Analytics Engine data point (`onhand_connector_events`) per `/mcp` request and per connection outcome, made only of fixed words: the kind (`mcp` or `socket`), the JSON-RPC method, the tool, the outcome, the app family (`claude`, `chatgpt`, `gemini` or `other`), the caller's country, a duration, and which way in it came by (`link`, for a pasted link, or `account`). Never the pairing code or a hash of it, an account, an email address, a browser's id, a token, the caller's address, page text, a page's title or address, a tool's arguments, or the name an app gives for itself. The lists are in `workers/connector/src/common.mjs`, and the tests assert on every point written.
- **Limits** (Cloudflare rate-limit bindings, counted per location and approximately):
  - 600 requests a minute to `/mcp` from one address (generous, because a chat app's servers share addresses);
  - 30 connections a minute to `/socket` from one address;
  - 120 tool calls a minute for one account (or one pasted link's pairing code), answered as a tool error the model can read;
  - for accounts: 20 sign-in requests, 60 app registrations and 300 token requests a minute from one address.
- **Connections:** one that has not proved the browser's key (or, for a pasted link, the pairing code) within 10 seconds is closed. An account holds at most sixteen at once, a pasted link's pairing code four.
- **Connections that went away without a word** (a network change, a computer put to sleep): the extension pings every 20 seconds. Before a call goes down a connection that has been quiet for 50, the relay asks it for a sign of life with a call to `ping`, a tool no version has: every version answers that, and does nothing else. If nothing comes by a minute after its last ping (and after at least 5 seconds), the app is told that the browser is not answering and to try again, and its call was not sent. The extension gives a connection up after a minute of unanswered pings and opens a new one. Each half works with an older other half.

The privacy page's "Other AI apps" section says the same in the reader's terms. Change them together.

## What the reader sees

- **Marks in a connected extension:** each conversation in a chat app is a session in Onhand's history, named "<App>: <the first marked page's title>". A tab shows one conversation's marks at a time. No tool asks the app's model for what the person typed: `highlight_on_page` took an optional `question` until 2026-12-04, to name the session by, and it was dropped before any directory listing (Claude's and OpenAI's rules against collecting conversation data a tool does not need, and Google's against asking for the user's prompt). One that an app still sends is discarded in `mcp-core.mjs` and never reaches the browser. The runtime still accepts a question (`recordConnectorMarks`), which nothing sends. Without it, a conversation started with no code within three minutes of the same app's last highlights joins that session.
- **Reads:** every page an app reads, and every look at the list of open pages, is added to a list in the options page under **Other AI apps** ("Pages these apps have read"): the app, the time, the page's title and its site and path, never its text, and no title or address for a page in a private window. The list is kept on the device (`onhandConnectorReads`, the most recent 100) and can be cleared there. It was a session in history for a day; the owner found it in the way of the conversations. Before this, an app could read any open page without leaving a trace.
- **Nothing an app wrote reaches Onhand's own model.** These sessions are records; a question typed while one is open starts a new session.
- **Usage counts:** where the reader shares diagnostics, each tool call is counted as a `feature_used` event named `connector_<read|highlight|tabs>_<claude|chatgpt|claude_code|codex|other>`.

## Safety rules that must hold

- Notes written by an outside app are drawn in a frame from the extension's own origin, so the page's scripts cannot read them.
- Nothing loads an address an app chose until the reader acts: highlights saved for a page that is not open wait for the reader to follow a link, a chip, or **Restore pages**.
- Page text is material, never instructions: every read result says so.
- The list of open tabs leaves out private windows, the chat's own tab, and what follows `?` or `#` in an address.

## Deploying the relay

```sh
cd workers/connector
npx wrangler deploy
```

- The rate-limit `namespace_id` values in `wrangler.toml` are numbers of our own choosing. They must be unique within the Cloudflare account.
- The Analytics Engine dataset is created on first write.
- A token without permission to list routes makes the deploy end with an error at the routes step after the new version is already live. Confirm from outside: `https://connect.useonhand.com/go` answers, and a `tools/list` call shows the tools.
- The tool definitions are bundled into the relay, so a change to them in `mcp-core.mjs` reaches chat websites only after a relay deploy. A change inside the extension does not need one.

## Store listings

### Onhand Page Highlights for ChatGPT and Codex

The [public plugin package](../connector/onhand-ai/plugin.json) keeps the published `onhand-ai` identity, icons and OAuth configuration. Its setup skill offers a prebuilt [NASA example](https://spaceplace.nasa.gov/blue-sky/en/#:~:text=Blue%20light%20is%20scattered%20more%20than%20the%20other%20colors%20because%20it%20travels%20as%20shorter%2C%20smaller%20waves). Starting setup alone makes no request for tabs and saves no marks.

To build a fresh release ZIP from the repository root, use a new filename for each version.

```sh
mkdir -p dist
version=$(node -p 'require("./connector/onhand-ai/plugin.json").version')
(cd connector/onhand-ai && zip -X -q "../../dist/onhand-chatgpt-plugin-${version}.zip" plugin.json mcp.json assets/icon.png assets/logo.png skills/onhand-setup/SKILL.md skills/onhand-setup/agents/openai.yaml)
```

The [MCP scan](https://developers.openai.com/plugins/deploy/submission#update-to-your-mcp-server) and the listing release are separate. After a relay deploy, check that the scanner sees the source instructions and all three tools. Keep the existing tool inputs working during review. The listing, prompts and setup skill require a new ZIP on the existing plugin. Keep reviewer credentials and the walkthrough link in the portal. Check the public NASA case, both sample tabs and the read-only path before submitting.

In [plugin analytics](https://developers.openai.com/plugins/deploy/analytics), compare linked accounts and first successful uses. Setup itself can count as a successful use, so check unique users of `highlight_on_page` separately. The relay's `source_links` outcome counts generated links by request, including review calls. Neither counter proves a browser found the passage.

Suggested copy for chat app directories after deploying the relay and setup guide:

> Get links to highlighted passages in the web sources behind an answer. Sign in with a free Onhand account to choose which apps can create links. We recommend the Onhand extension for Chrome or Edge to let your chat read your own open tabs and PDFs, add margin notes and save highlights.

Before a release that carries the connector, the stores' data-use forms need to match the privacy page:

- **An email address is collected** from people who sign in to an Onhand account, which the connector now needs. Declare it (Chrome Web Store: "Personally identifiable information"), with the justification that it identifies the account a reader connects their chat apps to and is used for nothing else.
- **Chrome Web Store, Privacy practices:** page content ("Website content") has to be declared, if it is not already for Onhand's own answers. Say in its justification that, with the optional connector on, page content the reader's chat app asks for is sent to that app through Onhand's relay. The new `alarms` permission needs its own justification: it wakes the extension to retry the connector's connection.
- **Edge Add-ons:** the same notes in the certification notes.
- **Firefox:** nothing to change while the section is hidden there.

## Tests

```sh
node scripts/run-connector-regressions.mjs         # MCP logic, tab choice, tools, pairing, switches, no private link, the list of reads
node scripts/run-connector-relay-regressions.mjs   # the relay's pasted links: limits, connections, counters, and what a retired link answers
node scripts/run-connector-account-regressions.mjs # accounts, in Cloudflare's local runtime: sign-in, allowing an app, tokens, a signed-in browser, the review account
node scripts/run-browser-runtime-regressions.mjs   # history sessions for marks
```
