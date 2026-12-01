# Free Tier Ops

Use this report after deploying the free-tier Worker to check whether Onhand Free
is healthy, cheap, and abuse-resistant.

## Required Access

Create a Cloudflare API token with `Account | Account Analytics | Read`, then
run:

```sh
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run ops:free-tier
```

The report queries the `onhand_events` Workers Analytics Engine dataset and
writes JSON plus Markdown under `tmp/free-tier-ops/`.

## Useful Commands

```sh
npm run ops:free-tier:check
npm run ops:free-tier -- --dry-run --print-sql
npm run ops:free-tier -- --days=1
npm run ops:free-tier -- --days=14 --limit=50
npm run ops:free-tier -- --json
```

Use `npm run ops:free-tier:check` as the normal daily/local check after a
free-tier smoke test. It runs a 1-day report, writes the usual JSON and
Markdown artifacts, and exits non-zero only for critical checks. Warning checks
still print in the report but do not fail the command.

Default critical checks:

- average daily free-tier cost above `$1`
- prompt failures above `0`
- provider stream errors above `0`
- free-tier quota/cost denials above `0`
- final unrecovered tool failures above `0`
- `browser_run_js` failures above `0`

Default warning checks:

- average completion cost above `$0.01`
- recovered tool failures above `5`
- `browser_run_js` invocations above `10`
- heavy-turn guardrail events above `5`

Override thresholds with flags such as `--max-daily-cost=2`,
`--max-avg-cost=0.02`, or `--max-heavy-turns=10`. The same values can be set
through `FREE_TIER_ALERT_MAX_*` environment variables; run
`npm run ops:free-tier -- --help` for the exact names.

## Weekly digest

`workers/weekly-digest` emails a summary of real Onhand Free use every Monday at 13:00 UTC:
- real installs seen that week, how many are new, and how many asked a question;
- a ChromeOS count, plus breakdowns by OS, country and version;
- each install's first-seen date and what it did.

It uses the same real-versus-test classification as the ops report (`scripts/lib/free-tier-usage.mjs`).

Setup, from `workers/weekly-digest`:
- **Deploy:** `npx wrangler deploy`.
- **Secrets:** set with `npx wrangler secret put`:
  - `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (Account Analytics Read);
  - `DIGEST_TO`, which must be a verified Email Routing destination address on the account;
  - `DIGEST_TRIGGER_SECRET`;
  - optionally `TEST_DEVICE_HASHES`.
- **Send one now:** `curl -X POST -H "Authorization: Bearer $ONHAND_DIGEST_TRIGGER_SECRET" https://onhand-weekly-digest.<account>.workers.dev/`. Without the secret the URL answers 404.

The OS comes from the Worker's user-agent field, recorded since 2026-10-18. Installs whose network blocks Onhand Free never reach the Worker, so compare the digest with installs in the Chrome Web Store dashboard.

## Usage dashboard

The same Worker serves a private page with the day-to-day picture, read live from Analytics Engine each time it loads:
- how many people asked, how many questions, and how those ended, per day and per install;
- who asked for the first time and who came back on a later day;
- questions that failed or were stopped, and the page actions that failed;
- Onhand Free calls, cost and limit use per UTC day, with sign-ups and refusals;
- installs that opened Onhand without asking, features used, uninstall survey answers and "Not helpful" reports;
- the version each store serves and its user count.

Ranges are today, 3, 7, 14 or 30 days, counted midnight to midnight in `DASHBOARD_TIME_ZONE`. The page shows event names, counts, timings and the first 8 characters of each install's anonymous id; usage events carry no page or prompt text. Our own installs are left out the same way the digest leaves them out, and listed apart at the bottom of the page.

- **On this computer:** `npm run usage:dashboard`, then open `http://127.0.0.1:8791/`. It needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (Account Analytics Read; Workers KV Storage Read adds the survey answers) in the environment, answers only on this computer, and asks for no password. `TEST_DEVICE_HASHES` lists our own installs.
- **Deployed:** the page is served at `https://stats.useonhand.com/` (`DASHBOARD_HOST` in `wrangler.toml`) once the `DASHBOARD_PASSWORD` secret is set, 16 characters or more: `npx wrangler secret put DASHBOARD_PASSWORD`, then `npx wrangler deploy`. Signing in sets a cookie for 30 days; changing the password signs everyone out. Without the secret, and on any other host, the Worker answers 404 as before.
- **Leaving our own installs out:** `TEST_DEVICE_HASHES` takes whole hashes or the first 8 or more characters of each, which is how the dashboard shows an install. Add an install's code there when it turns up under "Who asked" and is ours.
- **Code:** `scripts/lib/usage-dashboard.mjs` builds the data, `workers/weekly-digest/src/dashboard-page.mjs` draws it, and `workers/weekly-digest/src/dashboard.mjs` handles sign-in and the queries. `npm run test:usage-dashboard` covers all three.

## What To Watch

- `chat_stream_complete` and `chat_response_complete` volume: successful streaming and JSON free-tier calls.
- `chat_stream_error`, `chat_request_rejected`, `chat_quota_denied`,
  `chat_turn_quota_denied`, and `chat_cost_quota_denied`: user-visible failure
  pressure.
- `total_cost` and `avg_cost`: whether the configured hosted models are staying within the
  intended free-tier economics.
- `Turn Costs`: model-call count, tokens, cost, and streamed duration grouped
  by the Onhand UI turn id; older completions before turn attribution show as
  `unknown`.
- `Guardrail Events`: heavy-turn warnings plus per-turn and shared daily cost
  cap denials. `free_tier_heavy_turn` is warning-only; the two
  `*_quota_denied` rows are user-visible stops.
- `free_tier_accounting_failed` / `free_tier_accounting_unresolved`: charges
  requiring investigation. The daily Durable Object ledger is authoritative;
  the sampled analytics report is an estimate. Its cost totals include terminal
  JSON, cancelled, and errored responses plus late cost adjustments. Adjustments
  do not add another call or repeat token usage.
- `p95_ms`: whether the model provider is creating slow responses.
- `quota_and_rejections`: abuse pressure or overly strict caps.
- `browser_run_js_*`: constrained advanced runtime-inspection usage. Unexpected
  growth here means the prompts or the runtime-inspection setting gate need another review.

The Worker records Analytics Engine fields as documented in `docs/FREE_TIER.md`.
The ops script uses `_sample_interval` in aggregates because Workers Analytics
Engine can sample high-volume datasets.

## Local accounting verification

`npm run test:free-tier-worker-regressions` uses synthetic provider responses
and covers completed/cancelled/errored streams, JSON, concurrent updates,
generation deduplication, midnight rollover, metadata reconciliation, and the
intentional quota bypass. It makes no hosted model calls.

To also run the SQLite Durable Object integration in Cloudflare's local
`workerd` runtime, install Miniflare in a temporary directory (without changing
project dependencies), then point the test at its module:

```sh
npm install --prefix /tmp/onhand-worker-test miniflare
ONHAND_MINIFLARE_MODULE=/tmp/onhand-worker-test/node_modules/miniflare/dist/src/index.js npm run test:free-tier-worker-regressions
```

This optional integration requires localhost listeners, uses mocked outbound
provider responses, and tests the real Worker-to-Durable-Object RPC/storage
path. The integration also disconnects a real HTTP client from the Worker's own
workerd socket and checks the cancellation event and ledger charge; cancelling
a directly returned JavaScript response does not cover this runtime behavior.
It does not use production bindings, API keys, or deploy anything.
