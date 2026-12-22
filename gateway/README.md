# gateway

Zero-dependency HTTP API (standard `Request`/`Response`). Runs on Cloudflare Workers with D1 and KV. (Vercel can run the ramp simulation only.)

Two parts:

1. **Ramp simulation** (`/v1/intents`, `/v1/simulate/*`, ...): a mock of the ramp state machine. No real money.
2. **Product APIs** (developer key required): AI gateway, loyalty ledger, recommendations, plus accounts, keys and usage.

```
cd gateway && npm test     # 152 tests, no installs needed (Node 22)
```

## Access model

| Step | Who | How |
|---|---|---|
| Create developer | you (admin) | `POST /v1/admin/developers` with `x-admin-key` |
| Verify | you (admin) | `PATCH` the developer: `kyc: "verified"` (sandbox) / `kyb: "verified"` (production) |
| Issue a key | you (admin) | `POST /v1/admin/developers/:id/keys {env: "sandbox"|"production"}`. Shown once. |
| Call the APIs | developer | `x-api-key: nx_test_...` (or `Authorization: Bearer ...`). Never in the URL. |

- Sandbox keys (`nx_test_`) have a daily call quota (default 1,000, per developer, resets 00:00 UTC), enforced atomically. Production keys (`nx_live_`) are metered, not capped.
- Sandbox and production data are separate. One developer never sees another's data.
- Keys are stored as SHA-256 hashes. Withdrawing KYC/KYB blocks existing keys immediately.
- `GET /v1/me` and `GET /v1/usage?days=30` show the caller and their metered usage.

## AI gateway

Bring your own provider keys; Nexura authenticates, routes, limits, caches and logs. It never inspects what a call is for.
Two entry points share one engine, one log chain and one meter:

```
POST /v1/ai/chat/completions   OpenAI chat format, streaming or not. Any OpenAI SDK works: set baseURL to https://HOST/v1/ai
POST /v1/ai/chat               Nexura envelope {messages, route?, provider?, model?, cache?} (unchanged; now also takes tools and parts)
GET  /v1/ai/models             OpenAI-style model list + providers, their models, and the routes that use them (no secrets)
PUT|GET|DELETE /v1/ai/providers/:name    {type: "openai"|"anthropic"|"google"|"workers-ai", api_key?, models: [...], base_url?, rpm?, rpd?, timeout_ms?, idle_timeout_ms?}
PUT|GET|DELETE /v1/ai/routes/:name       {targets: [{provider, model}, ...], cache_ttl?}
GET  /v1/ai/logs[/verify|/head]
```

```js
import OpenAI from "openai";
const client = new OpenAI({ apiKey: "nx_live_...", baseURL: "https://HOST/v1/ai" });
const stream = await client.chat.completions.create({ model: "my-route", messages, tools, stream: true });
```

**What `model` means** on `/chat/completions`: a route name, or `provider/model` (split at the first slash, so
`openrouter/meta-llama/llama-3` works), or `default`. Anything else is a 404 `model_not_found` in OpenAI's error shape.
In sandbox, `mock-1` (or any `mock...`) uses the built-in mock provider, which also supports tools and streaming.

**Passed through:** `tools`, `tool_choice`, `parallel_tool_calls`, `response_format` (`json_object`, `json_schema`),
`temperature`, `top_p`, `max_tokens`, `stop`, `seed`, `presence_penalty`, `frequency_penalty`; message roles
`system`, `developer`, `user`, `assistant` (with `tool_calls`) and `tool`; content as a string or parts
(`text`, `image_url` with an https URL or a base64 data URL). `n` must be 1. Other part types are rejected with a 400.

**Anthropic provider type:** requests and responses are translated both ways (system and developer messages become
`system`; tool calls and results become `tool_use`/`tool_result`; images become image blocks; `stop_reason` becomes
`finish_reason`). Anthropic has no native JSON mode here, so `response_format` is sent as an instruction to the model.

**Streaming (`stream: true`):**
- Fallback to the next target happens only **before the first chunk** is ready (HTTP error, timeout, empty stream, or
  an error event first). After that the target is committed; if it fails, the client gets an `error` event, never a
  silent switch to another model.
- The call is logged and metered **once, after the stream ends**, using the provider's final usage chunk (estimated, and
  marked `usage_source: "estimated"`, when the provider sends none). If the client disconnects, the upstream request is
  cancelled and the call is still logged (`status: "client_closed"`) and metered for what was produced.
- The usage chunk is forwarded to the client only if it sends `stream_options: {include_usage: true}`.
- Streams are not cached. Limits: 30 s to the first chunk, 60 s of silence between chunks.

**Provider types:**
- `openai`: any OpenAI-compatible API (OpenRouter, NVIDIA, Groq, ...). Set `base_url` (https, public hosts only).
- `anthropic`: Claude, translated to and from the OpenAI format.
- `google`: Gemini through Google's OpenAI-compatible endpoint (supports tools and streaming). Only `api_key` and `models`; the URL is fixed.
- `workers-ai`: Cloudflare Workers AI through the `AI` binding in `wrangler.jsonc`. **No api_key.** Older `@cf/...` models answer
  in a `{response, tool_calls}` shape and newer models in full OpenAI shape; both are handled. Model names go in as
  `wai/@cf/meta/llama-3.3-70b-instruct-fp8-fast`. Without the binding, adding one answers 503 `WORKERS_AI_NOT_CONFIGURED`.
  Checked against the live Workers AI API (Dec 2026): answers carry OpenAI-style `choices` (older models also a `response` field), tool calls
  come back as `tool_calls`, and an assistant message with `content: null` is **rejected**, so Nexura sends `""` instead. Model names change:
  list the current ones in the Cloudflare dashboard (AI, Workers AI, Models).

**Provider guards** (per provider, optional):
- `rpm` / `rpd`: requests per minute / per UTC day, counted atomically. A limited target is **skipped without sending anything** and
  recorded as `rate_limited_local` in `attempts`. If every target on a route is limited, the answer is `429` with `Retry-After`.
  Only providers that set a limit cost database writes.
- After a `429` from a provider, it cools down for the `Retry-After` it sent (seconds or an HTTP date; 30 s if it sent none;
  at most 1 hour). Targets in cool-down are skipped the same way.
- `GET /v1/ai/providers` shows `last_status`, `last_status_at` and `cooldown_until`. They are written only when they change.

**Timeouts:** `timeout_ms` (1,000 to 120,000; default 30,000) covers a whole non-streaming call and the wait for a stream's first chunk.
`idle_timeout_ms` (1,000 to 300,000; default 60,000) is the longest silence allowed between chunks of a stream.

**Idempotency-Key** (non-streaming only, both endpoints): send the header and a retry returns the stored result with
`x-nexura-idempotent-replay: true`. It is not run, logged or metered again. The same key with a different request is `422`;
a request still running is `409` (retry shortly); a failed call does not keep the key. Results are stored **encrypted**
and expire after 10 minutes. Needs `ENCRYPTION_KEY`. Streaming requests with the header are refused (400).

**Your own meter units:** send `x-nexura-meter: label=amount[,label=amount]` (up to 3; label lowercase letters, digits, - _;
amount a number up to 1,000,000,000, rounded). Nexura stores them as separate counters (`meter:<label>` in `GET /v1/usage`) next to
the real ones and gives them no meaning. They never change quotas or token counts. Recorded only when the call succeeds
(for a stream: when it ends normally); not recorded again on an idempotent replay.

**Limits:** request body 4 MB on the AI endpoints (base64 images fit), message text 200,000 characters, 200 messages,
128 tools. Responses carry `x-nexura-call-id`, `x-nexura-route`, `x-nexura-provider` headers.

**Errors:** `/chat/completions` returns OpenAI's `{error: {message, type, param, code}}`; the rest of the API returns
Nexura's `{error: {code, message}}`. Fallback rules are unchanged: 429, 5xx, timeouts, 401/403/404 try the next
target; a 400 stops.

**Log:** hashes only (request, response, usage, latency, provider). Never prompts, answers, tool names or arguments.
Verify with `GET /v1/ai/logs/verify`.

Re-run the SDK check yourself: `cd gateway && npm install --no-save openai && node scripts/sdk-conformance.mjs`.

**Free plan note:** a Worker on the free plan has a small CPU allowance per request (10 ms). Streaming is mostly waiting,
which is free, but parsing large JSON bodies (several MB of images) or very long streams uses CPU. Not measured on a real
deployment yet; if you see CPU errors, the Workers Paid plan lifts the limit.

## Loyalty ledger

Closed-loop points. No transfers between members, no cash-out: points are not money.

```
POST /v1/loyalty/programs                       {name, id?, unit?}
POST /v1/loyalty/programs/:id/earn|redeem       {member, points, reference?, idempotency_key?}
POST /v1/loyalty/programs/:id/adjust            {member, points (±), reason}
GET  /v1/loyalty/programs/:id/members/:member   balance + recent history
GET  /v1/loyalty/programs/:id/verify            ledger integrity check
POST /v1/loyalty/splits                         {amount, parties: [{id, bps}]}  (bps sum to 10000; parts always sum to amount)
```

Every change is one atomic transaction, and parallel writers are safe. Send an `idempotency_key` on every earn/redeem so a retry never double-credits.

## Recommendations

Item-to-item collaborative filtering + tag similarity + popularity. Sized for pilots (5,000 items, 50,000 events per space).

```
PUT  /v1/recs/items                {items: [{id, title?, tags?}]}
POST /v1/recs/events               {events: [{user, item, type: view|like|purchase|dislike}]}
GET  /v1/recs/users/:id?limit=10   personalized (popular for new users)
GET  /v1/recs/items/:id/similar
GET  /v1/recs/popular      GET /v1/recs/stats
```

Add `?space=name` to keep separate catalogs.

## Scripts (run from your own terminal; see docs/TESTING.md)

| Script | What it does |
|---|---|
| `scripts/e2e-live.mjs test` | Tests **every endpoint** of a deployment end to end (13 sections, about 150 checks). One file, no packages. |
| `scripts/e2e-live.mjs register` | Registers a fresh developer account and prints its key(s) once. |
| `scripts/daraja-sandbox-check.mjs` | Checks your Safaricom sandbox credentials and that Safaricom's callback reaches your Worker. Sandbox only. |
| `scripts/sdk-conformance.mjs` | Runs the real OpenAI SDK against the Worker code with scripted providers (`npm install --no-save openai` first). |

The first two scripts are also run by `npm test` against the real Worker code, so they cannot drift out of date.

## Configuration (Worker bindings and secrets)

| Name | Kind | What |
|---|---|---|
| `DB` | D1 binding (in `wrangler.jsonc`) | All platform state. Without it the platform APIs answer 503. |
| `NEXURA_CACHE` | KV binding (in `wrangler.jsonc`) | AI response cache only. Optional: falls back to D1. |
| `ADMIN_KEY` | secret | `/v1/admin/*` and the ramp simulation's admin actions. Unset = 503. |
| `ENCRYPTION_KEY` | secret | base64 of 32 random bytes. Needed to store customers' AI provider keys. |
| `API_KEY` | secret | Ramp simulation user routes. Unset = locked. |
| `ATTESTOR_KEY` | secret | Ramp simulation attest route. Unset = 503. |
| `CALLBACK_TOKEN` | secret | Secret path segment for Daraja callbacks. Unset = callbacks disabled. |

All keys travel in headers only (`x-api-key`, `x-admin-key`, `x-attestor-key`), never in the URL.

## Known limits

- Built for pilots on the Cloudflare free plan: see `docs/DEPLOYMENT.md` section 6 for the numbers.
- Usage counters are exact (atomic SQL) and fine for invoicing pilots; billing-grade reconciliation is still to build.
- The recommendation engine recomputes per request and reads up to 20,000 events per space; it is not for large catalogs.
- The ramp simulation (`/v1/intents`, `/v1/simulate/*`) is in memory by design and resets; it moves no money.
- Tests need Node 22 (they use the built-in SQLite as a stand-in for D1).
