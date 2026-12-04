# Connector: other AI apps

The connector lets an AI app the reader already uses (ChatGPT, Claude, Claude Code, Codex) see which pages are open in their browser, read them, and highlight passages on them through Onhand. Onhand runs no model on this path: the app's model reads and decides, and Onhand reads the page and draws the marks.

It is experimental and off until the reader turns it on. Reader-facing setup steps are on the site: <https://useonhand.com/use-onhand-with-chatgpt-and-claude.html>.

## Two paths, two switches

Both switches are in the options page under **Other AI apps**.

| | Chat websites | A program on this computer |
|---|---|---|
| Switch | "Let chat websites I connect (ChatGPT, Claude)…" | Under "For developers" |
| Storage key | `onhandConnectorEnabled` | `onhandConnectorLocalEnabled` |
| What the extension connects to | The relay, `wss://connect.useonhand.com` | `ws://127.0.0.1:8793` |
| Code | `workers/connector/` | `connector/local-server.mjs` ([readme](../connector/README.md)) |
| What the app is given | The connector link, `https://connect.useonhand.com/mcp/<pairing code>` | The pairing code, as `ONHAND_CONNECTOR_TOKEN` |

Each switch opens only its own connection. An install from before there were two switches (the one old switch turned both on) keeps both until the reader changes either.

The shared MCP logic, including the tool definitions, is `connector/mcp-core.mjs`. The extension side is `packages/browser-extension/connector.js`, wired up at the end of `background.js`.

Firefox builds hide the section: the connector has not been run in Onhand's Firefox build.

## Pairing

The pairing code is 43 random characters, made in the options page the first time a switch is turned on. The extension and the program or relay prove to each other that they hold it by signing each other's nonces; the code itself is sent only inside the relay's address, over TLS.

Anyone who has the code, or the link that carries it, can read the pages open in that browser while a switch is on. **Make a new link** in the options page replaces the code: the extension closes its connections and opens them with the new one, so the old link and code stop working at once.

## Accounts (on at the relay, not yet in a release)

An optional Onhand account is a second way for a chat website to find a reader's browser. The pasted link stays, and Onhand itself needs no account. With an account, every reader gives a chat app the same address, `https://connect.useonhand.com/mcp`, and the app sends them to Onhand to sign in (OAuth 2.1 with PKCE). That is what the Claude, ChatGPT and Gemini directories ask for: one address for a listing, and a sign-in.

| | Pasted link | Account |
|---|---|---|
| Address the app is given | `https://connect.useonhand.com/mcp/<pairing code>` | `https://connect.useonhand.com/mcp` |
| What tells the relay whose browser | The pairing code in the address | A token the app got when the reader signed in and allowed it |
| The extension's connection | `/socket/<pairing code>` | `/socket/a/<browser id>`, proved with that browser's key |
| Relay object (one class, `ConnectorRelay`) | Named by the SHA-256 of the pairing code | Named `account:<user id>`, one connection per signed-in browser |
| Ended by | **Make a new link** | **Sign out** in settings, or removing the browser or the app on the account page |

Both need the chat-websites switch on. Turning it off closes both connections and keeps the sign-in.

**Where the code is.** `workers/connector/src/`: `account-routes.mjs` (sign-in, consent, the account page, the endpoint), `accounts.mjs` (the tables), `pages.mjs` (the HTML), `review-account.mjs`, `common.mjs` (what both ways in share), and `migrations/0001_accounts.sql`. The OAuth protocol itself (discovery documents, client registration, the token endpoint, token storage as hashes) is `@cloudflare/workers-oauth-provider`. The extension's half is in `connector.js` (the "Account" part) and at the end of `background.js`.

**Signing in.** No passwords. Either or both of:

- **A six-digit code by email** (`SIGNIN_EMAIL`, Cloudflare Email Sending). Good for ten minutes, five tries, five codes an hour for one address, and a ceiling for the day (`EMAIL_CODES_PER_DAY`). Reaching addresses that are not ours needs the Workers Paid plan.
- **Google** (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`), asking for `openid email` only. An account is known by Google's own id for the person, as Google's documentation says to, and one address is one account whichever way it signs in.

The sign-in page shows whichever is configured. The first sign-in makes the account.

**Signing a browser in.** The reader chooses **Sign in** under Other AI apps. The extension keeps a secret and opens the relay's page with a hash of it; the reader signs in and confirms; the page ends at an address with a one-time grant after its `#`, which the extension reads from the tab and trades, with the secret, for that browser's key. A page cannot finish a sign-in the extension did not start, and the key is stored at the relay only as a hash.

**Allowing an app.** The consent page names the app, says whether Onhand could check that name (an app that publishes its own description is named with its domain; one that registered itself is not), shows where access goes, and lets the reader leave highlighting out. Two permissions: `pages:read` and `pages:highlight`. Access tokens last an hour; an app unused for 90 days has to be allowed again.

**The account page** (`/account`) lists the browsers and apps and removes either at once, and deletes the account.

**The review account** (`REVIEW_EMAIL`, `REVIEW_PASSWORD`) is for store and directory reviewers, who cannot read an inbox for a code. It is the only account with a password, it is answered from two sample pages in `review-account.mjs`, and no browser can be connected to it, since every reviewer knows the password.

**What the relay keeps for an account.** The email address; Google's id for the person if they signed in with Google; for each browser a label such as "Chrome on macOS", a hash of its key and when it was last seen; for each app the name it gave and the site access goes to; hashes of sessions and tokens. Never page text, titles or addresses. A code asked for and never used is forgotten a day later.

**Where it stands.** The relay has served accounts since 2026-12-04: both stores are bound in `wrangler.toml`, the tables are applied, and the sign-in is the emailed code. Pasted links were checked on the real relay before and after. No released extension has the **Sign in** control yet, so nothing links to the account pages.

Still to do (each step is the owner's to approve):

1. **Continue with Google** shows once the two Google secrets are set (an OAuth client whose redirect address is `https://connect.useonhand.com/signin/google/callback`).
2. Release the extension with the **Sign in** control.
3. With it: the setup guide's account steps, the stores' data-use forms (an email address is now collected for those who sign in), and, before any directory listing, the review account's secrets.

The sign-in pages say that signing in agrees to the [terms of use](https://useonhand.com/terms.html) and the privacy policy, since the first sign-in makes the account.

A new file in `workers/connector/migrations/` has to be applied (`npx wrangler d1 migrations apply onhand-accounts --remote`) before the relay that needs it is deployed.

To run it on this computer, see `workers/connector/wrangler.dev.toml`.

## What the relay sees and keeps

A chat website's servers cannot reach a browser, so their calls go to the relay, which passes each one to that reader's extension over a WebSocket the extension opened.

- **Passes through, in memory:** tool calls, and the page text, titles and addresses sent back. None of it is stored or logged.
- **Request logs are off** (`[observability]` in `wrangler.toml`), because a request's address contains the pairing code. Keep them off.
- **Counters:** one Analytics Engine data point (`onhand_connector_events`) per `/mcp` request and per connection outcome, made only of fixed words: the kind (`mcp` or `socket`), the JSON-RPC method, the tool, the outcome, the app family (`claude`, `chatgpt`, `gemini` or `other`), the caller's country, a duration, and which way in it came by (`link` or `account`). Never the pairing code or a hash of it, an account, an email address, a browser's id, a token, the caller's address, page text, a page's title or address, a tool's arguments, or the name an app gives for itself. The lists are in `workers/connector/src/common.mjs`, and the tests assert on every point written.
- **Limits** (Cloudflare rate-limit bindings, counted per location and approximately):
  - 600 requests a minute to `/mcp` from one address (generous, because a chat app's servers share addresses);
  - 30 connections a minute to `/socket` from one address;
  - 120 tool calls a minute for one pairing code or one account, answered as a tool error the model can read;
  - for accounts: 20 sign-in requests, 60 app registrations and 300 token requests a minute from one address.
- **Connections:** one that has not proved the pairing code (or, for an account, the browser's key) within 10 seconds is closed. A pairing code holds at most four at once, an account sixteen.

The privacy page's "Other AI apps" section says the same in the reader's terms. Change them together.

## What the reader sees

- **Marks:** each conversation in a chat app is a session in Onhand's history, named "<App>: <question>". A tab shows one conversation's marks at a time.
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

Before a release that carries the connector, the stores' data-use forms need to match the privacy page:

- **Chrome Web Store, Privacy practices:** page content ("Website content") has to be declared, if it is not already for Onhand's own answers. Say in its justification that, with the optional connector on, page content the reader's chat app asks for is sent to that app through Onhand's relay. The new `alarms` permission needs its own justification: it wakes the extension to retry the connector's connection.
- **Edge Add-ons:** the same notes in the certification notes.
- **Firefox:** nothing to change while the section is hidden there.

## Tests

```sh
node scripts/run-connector-regressions.mjs         # MCP logic, tab choice, tools, pairing, switches, links, the list of reads
node scripts/run-connector-relay-regressions.mjs   # the relay: limits, connections, counters
node scripts/run-connector-account-regressions.mjs # accounts, in Cloudflare's local runtime: sign-in, allowing an app, tokens, a signed-in browser, the review account
node scripts/run-browser-runtime-regressions.mjs   # history sessions for marks
```
