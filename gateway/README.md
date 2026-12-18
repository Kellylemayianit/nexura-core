# gateway

Zero-dependency HTTP API (standard `Request`/`Response`). Runs on Cloudflare Workers with D1 and KV. (Vercel can run the ramp simulation only.)

Two parts:

1. **Ramp simulation** (`/v1/intents`, `/v1/simulate/*`, ...): a mock of the ramp state machine. No real money.
2. **Product APIs** (developer key required): AI gateway, loyalty ledger, recommendations, plus accounts, keys and usage.

```
cd gateway && npm test     # 89 tests, no installs needed (Node 22)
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

Bring your own provider keys. Nexura stores them encrypted and routes calls.

```
PUT  /v1/ai/providers/:name   {type: "openai"|"anthropic", api_key, models: [...], base_url?}
PUT  /v1/ai/routes/:name      {targets: [{provider, model}, ...], cache_ttl?: seconds}
POST /v1/ai/chat              {messages, route?: "default", provider?, model?, temperature?, max_tokens?, cache?: bool}
GET  /v1/ai/logs?limit=50     GET /v1/ai/logs/verify     GET /v1/ai/logs/head
```

- `type: "openai"` works with any OpenAI-compatible API (set `base_url`, https only).
- A route is an ordered fallback list: 429, 5xx, timeouts and auth errors move to the next target; a 400 stops (retrying cannot help).
- Sandbox needs no provider: the built-in `mock` provider answers, so you can try the API with no keys.
- Every call is appended to a hash-chained log holding hashes, latency, tokens and provider, **never prompts or answers**. `verify` re-checks the chain; `head` is the hash to publish or later anchor on-chain.
- Not supported yet: streaming.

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
