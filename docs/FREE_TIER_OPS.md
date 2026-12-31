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
- more than `20` Onhand Free sign-ups in one UTC day of the range
- any sign-up let through from a caller that is not a browser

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

## Sign-up alert

The same Worker looks at the last 24 hours of Onhand Free every hour and emails `DIGEST_TO` when any of these holds:
- sign-ups reach `SIGN_UP_ALERT_SIGN_UPS` (20 in `wrangler.toml`);
- sign-ups tried from callers that are not a browser, let through or refused, reach `SIGN_UP_ALERT_OTHER_CLIENTS` (3);
- the Free service refused a model call for the new devices' part of the day's budget (`new_device_cost_cap`), or for the whole day's (`daily_cost_cap`). An answer and the short classifier call before it both count.

Setting either number to 0 turns that reason off; a refusal for the budget is always reported. While a reason lasts there is one email a day, and one sooner if sign-ups have doubled since the last or a new reason has joined. The email gives counts by country and by kind of browser, what new devices used, and what was refused. It names no address and no device. When the last email went, and for what, is one KV entry, `alert:sign-ups`.

- **Code:** `workers/weekly-digest/src/sign-up-alert.mjs`; `npm run test:weekly-digest` covers it.
- **Run the check now:** `curl -X POST -H "Authorization: Bearer $ONHAND_DIGEST_TRIGGER_SECRET" https://onhand-weekly-digest.<account>.workers.dev/check-sign-ups`. It answers what it counted and whether an email went.
- **The trigger:** the second entry of `crons` in `wrangler.toml`. `src/index.mjs` tells the two triggers apart by that entry's text, so change it in both places.

### A jump in sign-ups

1. Look at who signed up: `npm run ops:free-tier -- --days=2` has a "Sign-ups By Day" table (sign-ups, how many were not from a browser, what was refused, the country with the most), and the usage dashboard shows sign-ups and refusals per day. Many sign-ups from one country with the user agent `other` are a program. Many from browsers, in several countries, are more likely a good day.
2. What already holds a program, without anyone doing anything: the count per network, the few sign-ups a day for callers that are not a browser, and the share of the day's budget that new devices cannot use (see "Sign-ups and new devices" in `FREE_TIER.md`). Readers from before the jump, and signed-in ones, keep being answered.
3. To tighten it without a release, change a variable on the Free service and deploy it: `REGISTRATIONS_OTHER_CLIENTS_PER_DAY = "0"` lets no caller sign up that is not a browser; a lower `NEW_DEVICE_COST_SHARE` leaves new devices less; a longer `NEW_DEVICE_DAYS` keeps the program's devices new for longer. Lower `REGISTRATIONS_PER_IP_PER_DAY` only with care: a classroom shares one address.
4. A device stops being new after `NEW_DEVICE_DAYS`. To end a program's devices for good, their tokens have to be removed from KV (`token:<token>`), which is a change to production data: decide it each time. A removed token's device is told to choose Onhand Free again in Options, so removing a real reader's costs them a step.

## Model call alert

At the same time each hour, the Worker looks at the last 75 minutes of model calls and emails `DIGEST_TO` when OpenAI refused most of the latest ones (at least the last 10 calls, or all there were):
- **For Onhand's account:** one refusal is enough. The Free service records these as `account_` and the reason: `account_credit_balance_exhausted`, `account_insufficient_quota`, a spending or usage limit (`account_project_spend_limit_exceeded` and the like), or `account_key_refused`.
- **For anything else:** three refusals (`upstream_429`, a rate limit, or `upstream_403`).

While it lasts there is one email a day, and one sooner if the reason changes. Once calls are answered again the check forgets the last email, so a new failure on the same day sends another. When the last email went, and for what, is one KV entry, `alert:model-calls`. The email gives counts and times and names no device. It does not cover OpenAI's own failures (5xx), calls that got no reply, or the region route's OpenRouter account.

- **Code:** `workers/weekly-digest/src/model-call-alert.mjs`; `npm run test:weekly-digest` covers it.
- **Run the check now:** as for the sign-ups, with `/check-model-calls` at the end of the address.

### OpenAI refuses the service

Every reader on Onhand Free is told that it is temporarily unavailable, and why the account was refused is not shown to them.

1. `account_credit_balance_exhausted` or `account_insufficient_quota`: add credit in the OpenAI account's billing page. Calls are answered again without a deploy.
2. `account_..._limit_exceeded`: raise that limit in the OpenAI account, or wait for its reset.
3. `account_key_refused`: the key was removed or replaced. Set a working one with `npx wrangler secret put OPENAI_API_KEY` in `workers/free-tier`.
4. `upstream_429`: requests come faster than the account's rate limit allows. It passes by itself; if it returns, ask OpenAI for a higher limit or lower `CONCURRENT_REQUEST_CAP`.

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
- `register_success` and `register_rate_limited` (`network_cap`: the caller's
  network is at its daily limit; `other_clients_cap`: a caller that is not a
  browser, past the day's few): the "Sign-ups By Day" table. See "A jump in
  sign-ups" above.
- `chat_upstream_response` and `chat_stream_error` with an `account_` code:
  OpenAI refuses Onhand's account, so nobody is answered. See "OpenAI refuses
  the service" above.
- `chat_cost_quota_denied` with `new_device_cost_cap`: new devices have used
  their part of the day's budget. Devices from before and signed-in ones are
  still answered; with `daily_cost_cap`, nobody is.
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
