# Onhand Free Tier

The free tier lets users run Onhand without any API key or account (a
browser signed in to the optional Onhand account gets a higher daily limit:
see "The account limit" below). The
extension's "Onhand Free (beta)" provider talks to a small Cloudflare
Worker (`workers/free-tier/`) that forwards chat completions directly to
OpenAI using Onhand's server-side `OPENAI_API_KEY`. Usage is billed to that
key's OpenAI project and draws from its applicable API credits.

## Why this shape

- Text, screenshots, and image-bearing tool results all use `gpt-6-luna`,
  except in the places OpenAI doesn't serve (next item). There is no
  fallback to another model when OpenAI fails.
- **Region route.** OpenAI refuses requests from places it doesn't serve
  (`403 unsupported_country_region_territory`), and its
  [supported-countries page](https://developers.openai.com/api/docs/supported-countries)
  warns that offering access there can get the account blocked. So never
  route those requests to OpenAI through another location. Instead, requests
  whose `request.cf.country` is in `REGION_FALLBACK_COUNTRIES` (default
  `HK,MO`) go to `REGION_FALLBACK_MODEL` (DeepSeek V4.1 Flash) through
  OpenRouter.
  - **Hosts:** pinned to vetted US hosts with `data_collection: "deny"`.
  - **Settings:** reasoning off; cost taken from OpenRouter's reported usage.
  - **Decisions:** refused at once there, so the extension classifies with
    its chat model.
  - **What stays off the list:** mainland China, whose generative-AI rules
    cover foreign services offered there, and sanctioned countries, which US
    hosts can't serve.
  - **Refused up front:** `REGION_UNAVAILABLE_COUNTRIES` (default
    `CN,RU,BY,VE,IR,KP,SY,CU`: places off OpenAI's list that the fallback
    doesn't take) get the `region_unavailable` message at registration,
    which the extension does when Onhand Free is chosen, and on every chat
    and Decisions request, without calling OpenAI. Added 2026-11-07, after a
    mainland China user's first question failed.
  - **Everywhere else:** OpenAI's refusal becomes a clear `region_unavailable`
    message that points to another provider, and the request isn't charged.
  - **History:** added 2026-10-25, after a Hong Kong user's first two
    questions failed. Turn it off with `REGION_FALLBACK_COUNTRIES = ""`.
- **Refused account.** When the provider turns down Onhand's own account (its
  credit or a spending limit is used up, or its key is not accepted), its
  message is about billing the reader has no part in. The Worker answers 503
  `service_unavailable` instead: Onhand Free is temporarily unavailable, the
  problem is on Onhand's side, and another provider can be chosen in options.
  The request isn't charged, and the event says why (`account_...`). An hourly
  check emails about it; see [`FREE_TIER_OPS.md`](FREE_TIER_OPS.md). An
  ordinary rate limit passes through, and the extension tries once more.
- Chat Completions preserves the existing extension stream and function-call
  loop. The Worker explicitly sets `reasoning_effort: "none"`, as required for
  GPT-6 Luna function calling on that endpoint. Reasoning with tools would
  require a separate Responses API migration.
- Chat and Decisions bodies longer than 2,000 characters arrive gzipped
  (`Content-Encoding: gzip`), because every model call of an answer carries the
  whole conversation and sending it was most of the wait on a slow connection.
  Plain bodies are read as before.
  - **A body that cannot be unpacked** (another encoding, broken or cut-off
    gzip) gets a 415 `body_encoding`, before anything is counted or set aside.
  - **The extension's fallback:** after a 415, or the 400 "Request body must
    be JSON." of a Worker from before packed bodies, it sends the same request
    again plain, once, and packs nothing more until its own worker restarts,
    unless something on the way turned the plain one down too.
  - **No reply to a packed body** (a dropped connection, or a model call that
    hears nothing within its first-reply limit) may mean that something on the
    way drops packed ones, so the next request goes plain. If that one is
    answered and no packed one ever was, the extension packs nothing more. If
    packed ones were answered before, the rest of that question goes plain and
    the next question packs again; only a second failure in a row settles it.
  - **A filter or gateway on the way** may answer in the Worker's place. The
    extension knows such a reply by its form: every error of the Worker is JSON
    with an `error.message`, and none of its replies is HTML. A page, or a 4xx
    in another form, is treated like the 415. A 5xx in another form may come
    after the Worker counted the request, so it is treated like no reply.
  - **Order:** deploy the Worker first, then release the extension. The other
    way round still answers, with one wasted upload each time the extension's
    worker starts. Packaging asks the Worker which texts it has (the same
    header, in its reply to `OPTIONS`) and says so when it lacks this version's.
- The instructions and tools are the same in every call: 78 KB of its JSON, 18 KB
  gzipped. The Worker keeps those of the last eight released versions in
  `workers/free-tier/src/fixed-texts.mjs`, each under an id (the start of its
  SHA-256), and the extension sends `{"id": ...}` for one instead of the text.
  - **Where the texts come from:** this repo, through
    `npm run free-tier:fixed-texts`. Nothing a client sends is ever kept, so no
    one can change the instructions another reader's model gets, and nothing a
    reader wrote or read is stored.
  - **When the extension names one:** only after the Worker has listed its ids,
    in the `X-Onhand-Fixed-Texts` header of its reply to a gzipped request that
    came whole (each question's Decisions call, usually). A text the Worker
    does not have goes whole beside the named ones. So an extension released
    before the Worker is deployed, or a Worker without its texts, costs the
    saving and nothing else.
  - **The request is wrapped,** `{"fixed": {the request}}`. A Worker from before
    this finds no allowed model in it and refuses it before counting it. That,
    and a 409 `unknown_fixed_text`, are answered with the whole request, once,
    and names are not used again until they are offered.
  - Limits, holds and body bytes are those of the whole request.
- Image compression, the two-image limit, and conservative 128K visual transcript
  budget remain as client resource controls, not model context limitations.
  The budget cuts material only: page text, tool results and earlier replies.
  The main instructions, and the question and rules of the per-turn message,
  are sent whole.
- The Worker forces Standard processing, one completion, and `store: false`.
  The funding key never enters the extension.
- Devices are identified by an anonymous token issued at first use; no
  emails or page content are stored. The worker keeps only
  daily request counters and a seven-day charge ledger containing generation
  IDs and aggregate usage metadata. For a signed-in browser one of those
  counters is its account's, kept under a label the relay makes up for the
  account; the worker never learns whose account it is.

## The account limit

A browser signed in to an Onhand account (the relay's accounts,
`workers/connector`, docs/CONNECTOR.md) is held to `ACCOUNT_DAILY_REQUEST_CAP`
in place of `DAILY_REQUEST_CAP`. Added 2026-12-04 to give people a reason to
make an account; up to then very few devices had reached 300 calls in a day.

- **How the worker knows.** The extension adds `X-Onhand-Account-Auth:
  <browser id>.<signature>` to its requests: the browser's id on its account
  and an HMAC of that id and the UTC day, keyed with the hash of the
  browser's key (`connector/mcp-core.mjs`: `usageProof`). The key itself is
  never sent. The header's name contains "auth" so that Cloudflare blanks its
  value in the request records Workers Logs keeps (its documented rule for
  header names; this worker samples 10% of requests into those logs). The
  worker asks the relay over a service binding
  (`ONHAND_ACCOUNTS`, the relay's `UsageAccounts` entrypoint, which no
  internet address reaches), and the relay answers with a 32-character label
  for the account or nothing. A yes is believed for `ACCOUNT_KNOWN_SECONDS`
  (default 300), so a browser signed out on the account's page keeps the
  higher limit for at most that long.
- **Two counts.** A signed-in request is counted against its device and
  against its account, and either count can refuse it. One device gains
  nothing from many accounts, and one account nothing from many devices: an
  account's 1,000 calls are shared by all its browsers.
- **Anything short of a yes is signed out.** A malformed header, an unknown
  browser, a relay that is slow (1.5 s) or down: the request is held to the
  ordinary limit. A question is never failed or held up because of the relay.
  A relay that fails or times out is logged as
  `free_tier_account_check_failed` (`error` or `timeout`), without the
  browser's id or signature; an unknown browser is not a failure and logs
  nothing.
- **What the reader sees.** `POST /v1/usage` (device token, optional account
  header) answers `{ used, limit, signedIn, signedInLimit }` and counts
  nothing. The extension asks after each Onhand Free turn. From it the side
  panel shows a notice once 80% of the day is used, an offer under a turn
  refused at the limit (the question is sent again after the sign-in), and a
  line in the menu's Account row. When `signedInLimit` is no more than
  `limit` nothing is offered, so setting `ACCOUNT_DAILY_REQUEST_CAP` equal to
  `DAILY_REQUEST_CAP` turns the whole thing off without a release.
- **Chat apps stay off.** A sign-in started from those notices is for the
  limit alone: the extension stores the account and leaves the connector's
  switches as they are, and the relay's page says so. In Firefox, which has
  no connector, every sign-in is of that kind, and Firefox's own consent
  prompt (optional `authenticationInfo` and `personallyIdentifyingInfo`) comes
  first.
- **Events.** Chat events from a signed-in browser carry `account` in the
  auth-mode field (blob 11). Which account is not recorded.
- **Cost.** At about $0.0004 a call, a device that uses all 1,000 costs about
  $0.41 a day; `DAILY_COST_CAP_USD` still bounds the total.
- **Deploying.** The relay first (it exports `UsageAccounts`), then this
  worker, whose `[[services]]` binding names that class.
- **Trying it locally.** `tmp/account-usage/` (untracked) has the kit: both
  workers run on this computer with a stand-in model, and a headless browser
  goes through the notice, the offer, both kinds of sign-in and a sign-out
  made on the account's page.

### More calls for a signed-in browser

A signed-in browser that has used half of its day can add more calls to it,
free, with one click. Added 2026-12-11: better to give a heavy reader more
than to refuse them, and the calls are cheap (about $0.0004 each).

- **Settings.** `ACCOUNT_EXTRA_REQUESTS` (default 1,000) is how many calls
  one request adds, and `ACCOUNT_EXTRA_PER_DAY` (default 1) how many times a
  day an account may ask. Either at 0 turns it off without a release.
  `ACCOUNT_EXTRA_NEAR_SHARE` (default 0.5) is how much of the present limit
  must be used first.
- **How it is given.** `POST /v1/usage/more` (device token and account
  header, no body). The ledger adds one to the account's count of helpings for
  the day, in the same transaction that checks the rules: a signed-in
  browser, enough of the present limit used, helpings left. A request that
  breaks one is answered 403 `account_required` or 409 `not_near` /
  `none_left`, and adds nothing.
- **What it changes.** Both of the day's limits for that account, the
  device's and the account's, rise by the calls added, so the account's
  browsers share them as they share the limit. Another account on the same
  device gains nothing from them: the device's own count still holds it.
- **What the reader sees.** `/v1/usage` answers `more`: how many calls the
  browser could add now, or 0. The side panel offers them whenever it is
  above 0, so when to offer is this worker's call: in a notice that says how
  much of the day is used ("Add 1,000 more", "Not now"), and under a turn
  refused at the limit, where the question is sent again once they are
  added. A signed-out browser is offered the account instead, as before,
  from 80% of its day.
- **The question.** A reader who has added calls, or who is at the
  signed-in limit with none left to add, is asked once whether they would pay
  for more usage and how much a month (No, $5, $10, $20, Over $20, or Skip).
  The answer is a `feature_used` name (`plan_no`, `plan_usd5`, `plan_usd10`,
  `plan_usd20`, `plan_usd20_plus`, `plan_skipped`; `plan_asked` when it is
  shown), so it reaches the usage page and the weekly digest with the other
  feature counts and is tied to no account. `usage_more_shown` and
  `usage_more_added` count the offer and its use, and the Worker writes a
  `usage_more_added` event of its own for each helping given.
- **Cost.** With the defaults an account can reach 2,000 calls a day, about
  $0.82. `DAILY_COST_CAP_USD` still bounds the total, and every device
  shares it; it was raised from $5 to $10 with this change.
- **Trying it locally.** The kit above, with the Worker's local run given
  `--var ACCOUNT_EXTRA_REQUESTS:50`, and `tmp/more-calls/check-more-calls.mjs`
  (untracked): a headless browser goes from the signed-in limit through the
  offer, the added calls, the question and its answer.

## Cost controls

- client-visible model allowlist: `gpt-6-luna`, plus `openai/gpt-5.6-luna`
  as a compatibility alias for published extensions; both route to GPT-6 Luna
- `DAILY_REQUEST_CAP` (default 300 model calls ≈ 65 ordinary questions or
  ~30-40 Learning research turns/day; raised from 80 on 2026-10-08 and from
  150 on 2026-11-01). Each
  answer adds one short call for the follow-up suggestion under it, tagged
  with that answer's turn id.
- `ACCOUNT_DAILY_REQUEST_CAP` (default 1,000 model calls a day for a browser
  signed in to an Onhand account; see "The account limit" below)
- `ACCOUNT_EXTRA_REQUESTS`, `ACCOUNT_EXTRA_PER_DAY` and
  `ACCOUNT_EXTRA_NEAR_SHARE` (default 1,000 more calls, once a day, for a
  signed-in browser that has used half of its day and asks for them; see
  "More calls for a signed-in browser")
- `DAILY_COST_CAP_USD` (default `$10` shared hosted-model spend/day; raised
  from `$5` on 2026-12-11)
- `REQUEST_COST_RESERVATION_USD` (default `$0.25` estimated hold before dispatch)
- `CONCURRENT_REQUEST_CAP` (default 4 active requests per UTC day)
- `DEVICE_CONCURRENT_REQUEST_CAP` (default 2 active requests per device/day)
- `TURN_MODEL_CALL_CAP` (default 50 model calls in one Onhand UI turn)
- `HEAVY_TURN_MODEL_CALLS`, `HEAVY_TURN_COST_USD`, and
  `HEAVY_TURN_TOKENS` (warning-only ops thresholds)
- `REGISTRATIONS_PER_IP_PER_DAY` (default 5), counted for the caller's
  network and not its one address; see "Sign-ups and new devices" below
- `REGISTRATIONS_OTHER_CLIENTS_PER_DAY` (default 3 sign-ups a day, in all,
  from callers that are not a browser)
- `NEW_DEVICE_DAYS` and `NEW_DEVICE_COST_SHARE` (a device is new for 7 days;
  new devices together may use this share of `DAILY_COST_CAP_USD`. The
  default share is 1, which keeps nothing back; `wrangler.toml` sets 0.5)
- `TELEMETRY_EVENTS_PER_IP_PER_DAY` (default 1000 diagnostics events/day)
- `ERROR_REPORTS_PER_IP_PER_DAY` (default 50 explicit error reports/day)
- `ANSWER_FEEDBACK_PER_IP_PER_DAY` (default 30 "Not helpful" reports/day)
- request body capped at 2.5 million characters, counted after unpacking (a
  gzipped body is unpacked no further than that); either client output limit
  becomes `max_completion_tokens`, clamped to 16384
- `POST /v1/decisions` (the extension's request classifier, about 3,500 input
  tokens or $0.0003 a turn, no output charge): text input and at most 16
  predicate/choice/score questions for `gpt-6-luna` only, body capped at 64,000
  characters, counted the same way.
  It has its own per-device cap, `DAILY_DECISIONS_CAP` (default 400/day),
  instead of `DAILY_REQUEST_CAP`, so the classifier no longer spends one of a
  device's daily model calls per turn; it stops at `DAILY_COST_CAP_USD` and records
  its actual cost there. A new device's calls also stop at the new devices'
  share and count toward it. Before a call is sent, its cost is set aside in
  the day's ledger in one step with those two checks (its body's length as
  tokens, about four times what it will cost), so calls that arrive together
  cannot all pass on the same reading; the real cost replaces it when the
  answer arrives. A call with no answer, or an answer without its usage, is
  charged what was set aside, since it may have been billed; an error answer
  is charged nothing. Warm calls took 180-250 ms end to end on 2026-10-07.

The values in this repo are defaults. The deployed worker may run
different caps (set via wrangler vars), so production limits can be
tuned without a code change or a repo update.

### Sign-ups and new devices

A sign-up costs nothing and gives a device its own daily allowance, so a
program that signs up many devices could spend the whole shared budget and
leave every reader refused until the next UTC day. Three things bound that,
each set by a variable:

- **Sign-ups are counted for a network.** `REGISTRATIONS_PER_IP_PER_DAY`
  counts the first 64 bits of an IPv6 address and the first 24 of an IPv4
  address, so moving to another address of the same network does not start a
  new count. The count is kept under a hash, as the address was; neither is
  stored or recorded as written.
- **Callers that are not a browser get a few sign-ups a day in all.** The
  extension signs up from a browser. `REGISTRATIONS_OTHER_CLIENTS_PER_DAY`
  holds every other caller, from everywhere together, to a handful, and the
  rest get `other_clients_cap`. A user agent is only what the caller says, so
  this stops a program that does not try, and no more.
- **New devices cannot spend the whole day.** A device is new for
  `NEW_DEVICE_DAYS` after its sign-up (the date is kept with its token),
  unless its browser is signed in to an Onhand account. New devices together
  may reserve and spend `NEW_DEVICE_COST_SHARE` of `DAILY_COST_CAP_USD`; past
  that they get `new_device_cost_cap`, with a message that says a free account
  or their own key keeps them going. The rest of the budget stays for devices
  from before and for signed-in ones. This is the one that holds whatever
  addresses and user agents a program uses: making accounts takes an emailed
  code or a Google sign-in each.

What new devices use is recorded on their chat events (`blob11` is `new`;
`account` for a signed-in browser). The hourly check in
`workers/weekly-digest` emails when sign-ups jump or a budget starts
refusing; see [`FREE_TIER_OPS.md`](FREE_TIER_OPS.md).

Before changing the allowlisted model, run the product-shaped comparison in
[`FREE_TIER_MODEL_EVAL.md`](FREE_TIER_MODEL_EVAL.md). It checks model cost,
latency, browser tool behavior, anchored answers, learning-mode coaching, and
homework-refusal behavior against the current default.

After deploying, use [`FREE_TIER_OPS.md`](FREE_TIER_OPS.md) to query the
Cloudflare Analytics Engine dataset for cost, latency, failures, quota pressure,
and advanced runtime-inspection usage.

GPT-6 Luna Standard rates verified September 22, 2026 are $0.10/M input,
$0.01/M cached input, $0.125/M cache writes, and $0.50/M output. Requests
above 272K input tokens use 2x input/cache rates and 1.5x output rates.
Compared with GPT-5.6 Luna Standard rates, ordinary input is 50% cheaper
and output about 58% cheaper. Actual turn cost and latency depend on transcript
size, caching, and tool rounds; the older model's turn measurements do not
establish GPT-6 performance. See [OpenAI pricing](https://developers.openai.com/api/docs/pricing)
and the [migration validation](validation/2026-09-22-gpt6-luna.md).

## Deploying

The daily cost ledger requires the `FREE_TIER_COST_LEDGER` Durable Object
binding and `v1-daily-cost-ledger` SQLite migration in `wrangler.toml`.
The admission/atomic-quota upgrade reuses this class and migration. Read its
[rollout and recovery notes](../workers/free-tier/admission.md) before deployment;
old Workers must be drained because they do not honor reservations or new counters.

Keep the `enable_request_signal` compatibility flag enabled. The Worker listens
to the incoming request's abort signal because a real client disconnect can
skip the response stream's `cancel()` callback in workerd. Both notifications
share one idempotent accounting finalizer.
Deploy the configured `src/worker.mjs` entrypoint, which exports both the HTTP
Worker and the Durable Object. Chat requests fail with 503 if the binding is
missing; they do not silently fall back to non-atomic KV accounting.

For the first rollout from KV accounting, pause new hosted requests (set the
old Worker's `DAILY_COST_CAP_USD` to `0`), wait for its active model requests and
background accounting to finish, then allow at least 60 seconds for KV changes
to propagate before deploying this version with the intended cap restored.
The first ledger access imports that day's existing `cost:YYYY-MM-DD` value
once. Old and new accounting versions must not serve traffic simultaneously:
late writes by the old version after import would not reach the new ledger.
A UTC-day boundary deployment after draining traffic is another clean cutover.
If historical KV undercounting is known, reconcile the old total against
provider charges before the first import; the migration cannot reconstruct
already lost charges. Keep this migration tag in subsequent deployments.

```sh
cd workers/free-tier
npx wrangler login
npx wrangler kv namespace create FREE_TIER_KV   # paste id into wrangler.toml
npx wrangler secret put OPENAI_API_KEY          # OpenAI project with API credits
npx wrangler deploy
```

If deploy fails with Cloudflare API code `10089`, the account still needs
Analytics Engine enabled. Open the dashboard URL from Wrangler's error,
click **Create Dataset**, create `onhand_events`, then rerun
`npx wrangler deploy`. Cloudflare's docs say Workers Analytics Engine
datasets are normally created automatically after the binding exists and
the Worker first writes to them, but the account-level setup gate can
still need this one-time dashboard step.

Then point the extension at the deployed URL without committing the public
endpoint to the repo. Keep it in your ignored local `.env`:

```sh
ONHAND_FREE_TIER_BASE_URL=https://<your-worker>.workers.dev/v1
```

The production Worker also answers on the custom domain `api.useonhand.com`
(`routes` in `wrangler.toml`), and store builds from 0.4.10 use it, because
school web filters often block `*.workers.dev` and many installs are on school
Chromebooks. `workers_dev = true` keeps the workers.dev URL that earlier
published versions call; don't remove it while those versions are in use.

Store packages get the URL at packaging time, so Onhand Free works for store
users without touching extension storage:

```sh
npm run package:chrome
```

This builds the extension, stages a copy, rebuilds only the staged runtime
bundle with `ONHAND_FREE_TIER_BASE_URL` injected, and writes
`dist/onhand-v<version>-chrome.zip`. Tracked source and the tracked
`onhand-runtime.bundle.js` stay URL-free, and the script refuses to package
if either would carry it. Pass `--force` to replace an existing zip for the
same version.

Development builds (`npm run build:extension`) stay unconfigured; set the
override in extension storage instead:

```js
chrome.storage.local.set({ onhandFreeTierBaseUrl: "https://<your-worker>.workers.dev/v1" })
```

Without either, selecting Onhand Free reports that it isn't available in
this build and points the user at another provider.

## Local testing

```sh
cd workers/free-tier
echo 'OPENAI_API_KEY=sk-...' > .dev.vars   # gitignored
npx wrangler dev --local --port 8787
```

Set the extension override to `http://127.0.0.1:8787/v1`, select
"Onhand Free (beta)" in options, and prompt normally.
`npm run test:free-tier-worker-runtime` runs the Worker locally in Miniflare
without a real key, and `npm run test:free-tier-worker-regressions` covers request
shaping, caps, and accounting.

## Monitoring

The worker writes optional custom metrics to the `ONHAND_ANALYTICS`
Workers Analytics Engine binding when it is configured. Missing
Analytics Engine bindings are a no-op so local development and emergency
deploys still work.

Free-tier model calls include private `X-Onhand-Turn-Id` and
`X-Onhand-Session-Id` headers from the extension to the Worker. The
Worker stores those ids in Analytics Engine so ops reports can group
model-call cost by user-visible Onhand turn. The ids are not needed in
the chat payload itself. OpenAI completion usage and the `x-request-id`
response header supply the aggregate model, request identity, and token counts.
The Worker calculates cost using the documented Standard rates, including cache
reads/writes and long-context pricing, and always requests final streamed usage.
If usage is absent after a disconnect or accounting outage, the budget reservation
remains until that UTC day's allowance expires; it is not counted as a known charge.
OpenAI completion IDs are never queried at OpenRouter. The legacy OpenRouter key
is used only to reconcile pre-migration `gen-` records during ledger retention.

Worker-side events:

- `register_success`
- `register_rate_limited`
- `register_denied`
- `chat_auth_denied`
- `chat_quota_denied`
- `chat_turn_quota_denied`
- `chat_cost_quota_denied`
- `chat_request_rejected`
- `chat_upstream_response`
- `chat_stream_complete`
- `chat_stream_error`
- `chat_stream_cancelled`
- `chat_response_complete`
- `free_tier_cost_adjustment`
- `free_tier_accounting_failed`
- `free_tier_accounting_unresolved`
- `free_tier_heavy_turn`
- `telemetry_rate_limited`
- `telemetry_rejected`
- `error_report_submitted`
- `error_report_rate_limited`
- `error_report_rejected`

Extension diagnostics go to `POST /v1/telemetry` and use the same
Analytics Engine dataset. Anonymous diagnostics are required when the
user selects Onhand Free because Onhand hosts the model endpoint; they
remain optional for other authentication modes. The payload excludes
prompts, page content, URLs, screenshots, saved sessions, transcripts,
and keys.

Extension-side events:

- `diagnostics_enabled`
- `extension_installed`
- `extension_updated`
- `options_opened`
- `settings_saved`
- `sidepanel_opened` (Chrome and Edge report it through the side panel's
  own event; Firefox and Opera have none, so from 0.5.0 the panel page
  reports itself when it loads. Before that, a Firefox or Opera install never
  sent this event, whether or not the panel was opened)
- `sidepanel_closed`
- `prompt_submitted`
- `prompt_succeeded`
- `prompt_failed`
- `prompt_stopped`
- `session_started`
- `session_restored`
- `session_restore_failed`
- `feature_used` (the feature's name is the result, `blob3`)
- `extension_active` (once a UTC day while the browser runs with Onhand
  installed, from 0.5.0; the result is the bucket of answered questions:
  `answered_0`, `answered_1`, `answered_2_5` or `answered_6_plus`; it is sent
  when the background starts, and in Firefox after 0.5.6 a page load no longer
  starts it: a day on which the reader neither opens the browser nor uses
  Onhand can have none)

Every event carries an `event_id` (a random UUID). An event the extension
could not deliver waits in extension storage and is sent again with the
same id and an `attempt` count: after 30 seconds, then 2, 10 and 30 minutes,
for at most six tries or one day, 40 events at most. Waiting events are
discarded when diagnostics are turned off. The Worker keeps the ids it has
counted beside the sender's daily counter (deleted with it after seven
days) and answers a repeat with `duplicate: true` without writing it again.
A repeat that arrives from another IP address or on another UTC day is not
recognised and is written twice. The Worker reads the id before counting
only when the request states a `Content-Length` no larger than the body
limit, which browsers always do.

Events from an unpacked build (`chrome.management` reports
`installType: "development"`) carry `dev_build: true`, stored as `double19`.

Explicit error reports go to `POST /v1/error-reports`. These reports do
not require diagnostics to be enabled; they are only sent after the user
clicks "Send anonymized error report" on a failed Onhand reply. The
extension sends a redacted error envelope only: extension version,
runtime revision, auth mode, provider/model category, coarse error kind,
redacted error message/stack, duration, tool activity names/states, and
aggregate counts. It does not send prompts, page content, URLs, titles,
screenshots, saved sessions, transcripts, or keys.

The Worker stores accepted reports in `FREE_TIER_KV` under
`error-report:<report_id>` with a 90-day TTL and writes an
`error_report_submitted` aggregate event to Analytics Engine. Use the
Cloudflare dashboard or KV listing tools to inspect keys with the
`error-report:` prefix.

"Not helpful" under an answer goes to `POST /v1/answer-feedback`, with or
without diagnostics, and only after the reader picks a reason and presses
Send in the card that shows the report. A report holds the reason (`wrong`,
`off_topic`, `unclear`, `marks`, `slow` or `other`), an optional note (1,000
characters at most), extension version, runtime revision, the auth mode,
provider and model that answered, Learning Mode, the page kind (`web`,
`pdf` or `doc`), the turn's duration, the lengths of the question and the
answer, the count of page marks, coarse tool-failure reasons, and up to 16
tool names with their outcomes. It has no question, answer, page text,
address, and no install, session or turn id, so it cannot be joined to
diagnostics events. The Worker keeps each report in `FREE_TIER_KV` under
`answer-feedback:<received ISO time>:<id>` for 90 days, with the country
but no IP, and writes an `answer_feedback` event (reason in `blob3`, page
kind in `blob15`, model in `blob13`). The weekly digest lists the week's
reports and leaves out those from unpacked builds.

Removing a store install opens `useonhand.com/uninstalled.html`
(`chrome.runtime.setUninstallURL` in `background.js`; unpacked builds skip
it). The extension puts its version, browser, setup (`free`, `signin`,
`key` or `none`) and a bucket of answered questions (`0`, `1`, `2-5`,
`6+`) in the URL fragment, which no server sees. If the person picks a
reason and presses Send, the page posts those with the reason, an
optional comment (1,000 characters at most) and an optional email address
to `POST /v1/uninstall-feedback`, capped at
`UNINSTALL_FEEDBACK_PER_IP_PER_DAY` (10). The Worker keeps each answer in
`FREE_TIER_KV` under `uninstall-feedback:<received ISO time>:<id>` for a
year, with the country but no IP, device or install id, and writes an
`uninstall_feedback` event (reason in `blob3`, setup in `blob11`, browser
in `blob12`, question bucket in `blob15`). The weekly digest lists the
week's answers.

The email address is for writing back to someone, for example when what
made them leave is fixed. It is kept only in that KV record (`email`, left
out when none was given or it does not look like an address), never in the
event or a log, and is shown in the weekly digest and on the usage page
beside the answer. Nothing sends mail to it automatically. To delete one on
request, remove its `uninstall-feedback:` key from `FREE_TIER_KV`.

Analytics Engine columns are positional. The event name is stored as the
index and `blob1`; source is `blob2`; result is `blob3`; model/provider
are `blob4`/`blob5`; country/colo/user-agent-family are
`blob6`/`blob7`/`blob8` (since 2026-10-18 a browser's family carries a
coarse OS, such as `chrome/chromeos` or `firefox/windows`; scripts stay
`other`); extension version/runtime revision/auth mode/
AI provider/AI model/device hash/error code are `blob9` through
`blob15`; Onhand turn id/session id/provider generation id/upstream
model/provider request id are `blob16` through `blob20`. Extension prompt
events (`prompt_succeeded`/`prompt_failed`/`prompt_stopped`) have no
upstream model, so their `blob19` carries the turn's coarse tool-failure
reasons instead: `tool:reason*count` entries such as
`get_visible_text:timeout*2,highlight_text:no_match*1`, with the
reason one of `guard`, `timeout`, `no_match`, `tab`, `unreachable`,
`restricted`, `page_changed`, `network`, `bad_args` or `other`. A missed
highlight says more: `no_match`, `weak` (the closest passage shares only part
of the quote), `gone` (the quote is text an earlier answer in the session read
on that page, and the page no longer holds it: its content changed under the
same address), `unread` (the page's text holds none of the quote and no read
of the page gave it to the model: words from a picture of the page, from
another tab, or the model's own), `hidden` or `formula`, with `_pdf` when
asked on a PDF and `_nl` when the quote is not in Latin script. Refusals that never reach a
matcher have their own names: `pdf_surface` (a PDF shown where Onhand cannot
mark it, such as a viewer without a text layer or an embed inside a web
page), `tab_kind` (a tab that is not a web page), `region` (a region
highlight the PDF viewer turned down), `not_pdf` (an address that looked
like a PDF and was a web page), `pdf_load` (the viewer could not load or
read the PDF), `scanned` (the PDF is pictures of pages with no text in it,
so a read came back empty or a quote had nothing to match), `expired_link`
(a PDF's download link had stopped working
and the browser held no copy of the file to open instead), `signin_pdf` (a PDF
behind its site's sign-in, in Onhand's own viewer tab, where the browser left
no way to load it signed in: developer tools turned off on a managed device,
or Firefox) and `download` (an
address the browser saved as a file instead of opening, where the file was not
a PDF Onhand could open). Four name a tab that shows something other than the
page: `error_page` (the browser's own error or warning page, because the site
could not be reached or its certificate was refused; before 0.5.0 this was
filed under `bad_args` for an https address and `other` for an http one),
`tab_loading` (the tab's site had not answered: the open step waits up to 20
seconds for it, and for the next minute other calls on that tab are refused at
once instead of each waiting out its own limit; before 0.5.0 these were
`timeout`), `bot_wall` (a bot check) and `unresponsive` (a dialog on the page
stops scripts). `page_policy` is a page whose own security rules refused
Onhand's script and left no other route (Firefox; up to 0.5.5 this was filed
under `other`). Two more name a turn's own state: `turn_limit` (the turn had
made more than 30 model calls, so page reads and navigation were refused and
the model was told to answer; past 40 calls the next model call goes out
without tools) and `stale_mark` (a highlight asked for by id was no longer on
the page, usually after a reload, and could not be put back from the
session's saved text, on its own page or after reopening that page; this
includes a page whose content changed under the same address). A call
refused by one of Onhand's own rules says which kind: `guard_budget` (the
highlight or note budget for that kind of answer was reached), `guard_fails`
(refused after calls of the same kind kept failing), `guard_tab` (a tab id the
turn had not seen), `guard_weak` (words too thin to be a source, such as a
heading), `guard_held` (marks are held this turn), `guard_repeat` (the same
open, navigation or read again), `guard_search` (one more web search after
several in a row that opened no result), and plain `guard` for the rest. They never contain page text or error messages; the Worker
drops any entry that is not in that shape. Numeric fields are timestamp, status, duration, body bytes,
quota current, quota cap, prompt tokens, completion tokens, total tokens,
cost, action count, artifact count, tool step count, tool failure count,
recovered tool failure count, final tool failure count, tool time,
failed tool time, unpacked build (1 or 0) and earlier delivery tries
(`double1` through `double20`; the two tool times are summed per call, so
parallel calls can add up to more than the turn). Body bytes on
`chat_upstream_response` and `chat_request_rejected` is the length of the
request's JSON after unpacking, not what went over the network; for a gzipped
body refused as too large it is how far the body was unpacked. Analytics Engine takes 20
strings and 20 numbers per event, and both are now full.

Extension prompt events also say what the turn's model calls cost, as the
browser saw them. The Worker only sees the calls that reach it, so a call that
got no reply, and the wait before it was asked again, used to leave no record
(ONH-74). An extension event has no tokens and no provider request id, so
three of those columns carry this instead:

- `double7`: model calls the turn made (the answer's own and its internal
  planning calls; the intent check and the follow-up suggestions are not
  counted, and a voice call's turns report 0 because the Live service makes
  their calls). The Worker's `chat_upstream_response` rows for the same turn
  id count the calls that arrived, plus the follow-up suggestions' call made
  after the answer (usually one). Fewer rows at the Worker than calls in the
  browser means calls that never arrived.
- `double8`: time in those calls, in milliseconds, each from the request
  until its reply ended or failed.
- `double9`: time lost to model calls that failed and were asked again: each
  failed call's own time plus the pause before the next try.
- `blob20`: why they were asked again, as `kind*count` entries such as
  `connection*2,no_reply*1`. The kinds are `connection` (the network dropped),
  `no_reply` (nothing came back within the 90-second limit for a silent
  call), `timeout` (a reply began and went silent for that long, or the
  provider reported a timeout), `busy` (the provider said to try again) and
  `filter` (the provider's content filter cut the reply off). The number of
  retried calls is the sum of the counts. The Worker drops any entry that is
  not in that shape.

A turn's duration less its model time, its tool time and the pauses in
`double9` is time spent on neither: preparing the question, or a browser that
was not running (a phone that put it to sleep). Queries that sum tokens or
cost must keep their filter on the Free chat events, as the ones in this
file and in the ops report do: on `prompt_*` rows `double7` to `double9` are
not tokens.

For free-tier chat events, `action count` is reused as the model-call count
inside the current Onhand turn. `chat_turn_quota_denied` stops a runaway turn
before it can keep making model calls. `chat_cost_quota_denied` stops new model
calls after the shared daily hosted-model cost cap has been reached.
`free_tier_heavy_turn` is warning-only and fires once per turn when a completion
crosses one of the configured heavy-turn thresholds.

`npm run ops:free-tier` also derives an aggregate usage estimate from the
Analytics Engine device hash, source, event, auth mode, AI provider, and AI
model fields. The report counts non-test Onhand Free installs and completed
free-tier chats. The Worker hashes the Free token and the extension hashes its
diagnostics client id, so one install has two device hashes; the report joins
them through the turn and session ids both sides record. An install is a test
when any of its turns carries a debug-CLI source tag (`cli`, `acceptance`,
`agent-trajectory`, `prompt-eval:<variant>`, smoke, probe, bypass), when any
of its extension events is marked as coming from an unpacked build
(`double19`, from 0.5.0), when a script called the Worker without a browser
user agent, or when its hash is passed with `--test-device-hashes`. Their cap hits are classified as test cap
hits, not health alerts, except a script's: it is not a user, but an unknown
script hitting caps still alerts. Manual sidebar testing in a fresh profile carries no
tag; pass that profile's hash with `--test-device-hashes`. Installs that only
installed or updated count as devices without chats. The Markdown summary
intentionally shows only aggregate counts; raw device hashes remain in the JSON
artifact for debugging.

Useful first queries:

```sql
SELECT
  blob1 AS event,
  count() AS events
FROM onhand_events
WHERE timestamp >= NOW() - INTERVAL '1' DAY
GROUP BY event
ORDER BY events DESC
```

```sql
SELECT
  blob1 AS event,
  quantileExact(0.95)(double3) AS p95_ms,
  countIf(blob3 = 'error') AS errors,
  count() AS total
FROM onhand_events
WHERE blob1 IN ('chat_upstream_response', 'chat_stream_complete')
  AND timestamp >= NOW() - INTERVAL '1' DAY
GROUP BY event
```

```sql
SELECT
  sum(double10) AS cost,
  sum(double9) AS tokens,
  countIf(blob1 != 'free_tier_cost_adjustment') AS completions
FROM onhand_events
WHERE blob1 IN ('chat_stream_complete', 'chat_response_complete',
                'chat_stream_cancelled', 'chat_stream_error',
                'free_tier_cost_adjustment')
  AND timestamp >= NOW() - INTERVAL '1' DAY
```

## Operations notes

- Rotating the OpenAI funding key: `npx wrangler secret put OPENAI_API_KEY` again.
- Abuse response: lower `DAILY_REQUEST_CAP`, or delete a token's
  `token:<id>` KV entry to revoke it.
- Cost response: lower `DAILY_COST_CAP_USD` to cap shared daily spend, or lower
  `TURN_MODEL_CALL_CAP` to stop unusually complex single turns earlier.
- Shared daily cost uses one strongly consistent Durable Object per UTC
  request-start day. Completed charges use generation IDs for deduplication;
  a later, larger cost updates only the difference. Streaming, JSON,
  cancellation, and stream-error paths all finalize usage. The deliberate
  quota bypass remains excluded from shared spending.
- Admission atomically reserves an estimated request cost and active capacity,
  together with per-device and per-turn quota increments. IP counters use
  sharded Durable Objects. The allowance checks recorded spend plus outstanding
  holds; provider charges can exceed the estimate, so this remains an admission
  control rather than a guaranteed hard dollar ceiling. See the
  [reservation and recovery policy](../workers/free-tier/admission.md).
- When final generation metadata is unavailable, a Durable Object alarm
  retries it up to twelve times (normally about twelve minutes). Known usage
  is retained even if the initial metadata lookup fails; any later increase emits `free_tier_cost_adjustment`
  containing only the added dollars and zero extra token/call counts. Pending
  generations are retained as `unresolved:*` after retries are exhausted, and
  `free_tier_accounting_unresolved` appears in Worker logs. The ledger expires
  seven days after its UTC day starts.
- If a response ends before exposing either usage or a generation ID, the
  Worker emits `free_tier_accounting_unresolved`; there is no provider handle
  from which to recover a charge automatically. Its reservation remains held
  while capacity is released at settlement (or when its lease expires after a
  crash); uncertain cost is not erased.
  Check provider billing when
  these events or `free_tier_accounting_failed` appear. Analytics are optional
  and are not the authoritative cost ledger.
