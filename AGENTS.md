# Agent Notes

- After changing `packages/browser-extension/` or rebuilding `packages/browser-extension/onhand-runtime.bundle.js`, use Computer Use to reload the unpacked Onhand extension in Chrome from `chrome://extensions` before live validation. If the page renders blank or the old service worker stays alive, close the Onhand side panel first and open `chrome://extensions` in a fresh Chrome tab/window before clicking reload.
- Without Computer Use (e.g. Claude Code, or while Codex delegation is off), reload over the browser's remote-debugging port instead: `npm run debug:reload-extension -- --port=<port>`. It runs the same `chrome://extensions` reload, so the old service worker is replaced.

## Waiting, and sharing one machine

Several agents often work on this repository on one Mac at the same time. An audit of 12 weeks of sessions (ONH-93) found that most of the lost time was waiting done badly, not slow code.

- **GitHub checks:** run `gh run watch <run id> --exit-status` in the background and do something else. If a push has started no run after five minutes, look at GitHub's status page once, then close and reopen the pull request. Do not keep polling.
- **Your own processes:** wait for a process id, or for a file the command writes when it is done. Never `until ! pgrep -f <name>`: the loop's own command line contains the name, so it waits for itself.
- **Suite output:** send it to a file and read that. Do not run a suite again to see another part of its output.
- **Browser runs after a rebuild:** use a new profile. An old one can keep the previous service worker, and then the whole run measures the old build.
- **Evals on Onhand Free:** count the model calls before starting. The limit is per device and per UTC day ([docs/FREE_TIER.md](docs/FREE_TIER.md)), and a run that reaches it can only wait for the next day.
- **New worktrees on a Mac:** `cp -Rc ../<another worktree>/node_modules node_modules` takes seconds and almost no disk space, because the files are shared until one changes. Run `npm ci` only when `package-lock.json` differs. Do not link the folder: bundle paths would change.
- **Timings:** look at `uptime` first. A number measured while other suites run says nothing.
