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

## What the relay sees and keeps

A chat website's servers cannot reach a browser, so their calls go to the relay, which passes each one to that reader's extension over a WebSocket the extension opened.

- **Passes through, in memory:** tool calls, and the page text, titles and addresses sent back. None of it is stored or logged.
- **Request logs are off** (`[observability]` in `wrangler.toml`), because a request's address contains the pairing code. Keep them off.
- **Counters:** one Analytics Engine data point (`onhand_connector_events`) per `/mcp` request and per connection outcome, made only of fixed words: the kind (`mcp` or `socket`), the JSON-RPC method, the tool, the outcome, the app family (`claude`, `chatgpt` or `other`), the caller's country and a duration. Never the pairing code or a hash of it, the caller's address, page text, a page's title or address, a tool's arguments, or the name an app gives for itself. The lists are at the top of `workers/connector/src/index.mjs`, and a test asserts on every point written.
- **Limits** (Cloudflare rate-limit bindings, counted per location and approximately):
  - 600 requests a minute to `/mcp` from one address (generous, because a chat app's servers share addresses);
  - 30 connections a minute to `/socket` from one address;
  - 120 tool calls a minute for one pairing code, answered as a tool error the model can read.
- **Connections:** one that has not proved the pairing code within 10 seconds is closed, and a pairing code holds at most four at once.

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
node scripts/run-browser-runtime-regressions.mjs   # history sessions for marks
```
