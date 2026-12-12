# Onhand connector

Lets an AI app you already use read the pages open in your browser and highlight passages on them through Onhand. Onhand runs no model here: the app's model reads and decides, Onhand reads the page and draws the marks.

There are two ways an app reaches Onhand. Each has its own switch in Onhand's settings, under **Other AI apps**, and both are off until you turn them on.

- **Chat websites (ChatGPT, Claude).** A signed-in app can turn exact quotes from public web sources into highlight links without an extension. For open tabs and PDFs, connect the extension through Onhand's relay. [Setup steps](https://useonhand.com/use-onhand-with-chatgpt-and-claude.html). The relay's code is in `workers/connector/`.
- **A program on this computer (Claude Code, Codex and other agents that speak MCP over stdio).** That is `local-server.mjs` in this folder, described below. The relay is not involved and page text does not leave the computer on its way to the agent.

How it works, what the relay sees, and how it is tested: [docs/CONNECTOR.md](../docs/CONNECTOR.md).

## Run the local program

It needs Node 20 or later and this repository (`npm install` once at its root).

1. In Onhand's settings, open **Other AI apps → For developers**, turn on **Let a program on this computer…**, and choose **Copy pairing code**. The code works like a password: anyone who has it can read the pages open in that browser.
2. Register the program with your agent, giving it the code as `ONHAND_CONNECTOR_TOKEN`. For Claude Code:

   ```sh
   claude mcp add onhand -e ONHAND_CONNECTOR_TOKEN=<pairing code> -- node /path/to/Onhand/connector/local-server.mjs
   ```

   Any agent that starts an MCP server as a command works the same way: the command is `node /path/to/Onhand/connector/local-server.mjs` and the environment carries the code.
3. Ask the agent about a page you have open.

The extension connects to the program on `127.0.0.1:8793` (`--port` or `ONHAND_CONNECTOR_PORT` changes it on the program's side only, for tests). The two prove to each other that they hold the same pairing code without sending it. Several agents can run at once: the first copy of the program holds the browser's connection and later copies pass their calls to it.

The first call after the program starts can wait up to about half a minute while the extension reconnects.

## Tools

- `list_open_tabs`: the titles and sites of the pages open in the browser (not their text). Tabs in private windows and the chat's own tab are left out.
- `read_open_page`: the text of one page or PDF, in parts for a long one.
- `highlight_on_page`: highlights passages, with optional notes, on an open page, or saves them for a page the app found by searching (that page opens only when the reader follows a highlight's link).

Every page an app reads is listed for the reader in Onhand's options, under Other AI apps.

## Tests

```sh
node scripts/run-connector-regressions.mjs
node scripts/run-connector-relay-regressions.mjs
```
