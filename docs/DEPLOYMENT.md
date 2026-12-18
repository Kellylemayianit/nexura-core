# Deployment guide

Everything here works from a browser plus `curl`. Nothing needs to be installed on your PC.

## Status (17 Dec 2026)

| Item | State |
|---|---|
| Repo on GitHub, CI green | Done |
| Worker `nexura-core` deployed from GitHub (Workers Builds, branch `main`, root `gateway`) | Done. Every commit to `main` redeploys. |
| D1 database `nexura-platform` and KV namespace `nexura-cache` | Created. Bound in `gateway/wrangler.jsonc`. |
| Worker secrets (`ADMIN_KEY`, `ENCRYPTION_KEY`, `API_KEY`, `ATTESTOR_KEY`, `CALLBACK_TOKEN`) | **You set these (section 3).** |
| First pilot developer onboarded | Not yet (section 5) |
| Daraja sandbox toolkit | Not started |
| `chain-smoke` (boot the chain in CI) | Not confirmed green. Not needed for the product track. |

## 0. What runs where

| Piece | Where |
|---|---|
| API (platform products + ramp simulation) | Cloudflare Worker `nexura-core` (`gateway/`) |
| All platform state (accounts, keys, usage, ledger, logs, recommendations) | Cloudflare **D1** `nexura-platform` |
| AI response cache | Cloudflare **KV** `nexura-cache` (optional; falls back to D1) |
| Tests | GitHub Actions |
| Hub chain (Go) | Not deployed. Parked until the product track has paying users. |

Why both D1 and KV: D1 gives transactions, atomic counters and constraints, so the ledger and quotas stay correct
under parallel load. KV is eventually consistent and cannot do that, so it only holds the cache, where staleness is
harmless. Vercel cannot host the platform APIs (no D1); use the Worker.

## 1. How a deploy happens

Commit to `main` (upload or edit files on GitHub) -> Cloudflare builds `gateway/` and runs `npx wrangler deploy` ->
the bindings in `gateway/wrangler.jsonc` attach automatically. Watch it under the Worker -> **Deployments**.
The URL does not change. The database schema is created by the Worker itself on its first request.

## 2. Tests

Actions tab -> `ci`: `gateway-tests` runs all gateway tests on Node 22 (including the Go/JavaScript state-machine
parity check) and `ramp-state-machine-go` runs the Go state machine tests. Green tick = passed.

## 3. Secrets (you do this once)

Worker `nexura-core` -> **Settings -> Variables and Secrets -> Add**, type **Secret**. Generate each value yourself
(do not paste secrets into chats or the repo):

| Name | What it protects | How to make it |
|---|---|---|
| `ADMIN_KEY` | Creating developers, issuing keys, the ramp simulation's admin actions | `openssl rand -hex 32` |
| `ENCRYPTION_KEY` | Encrypts customers' AI provider keys at rest | `openssl rand -base64 32` |
| `API_KEY` | The ramp simulation's user routes | `openssl rand -hex 32` |
| `ATTESTOR_KEY` | The ramp simulation's attest route | `openssl rand -hex 32` |
| `CALLBACK_TOKEN` | Secret path for Daraja callbacks (section 7) | `openssl rand -hex 24` |

No `openssl`? Use any password manager's generator for 32+ random characters (for `ENCRYPTION_KEY` it must be base64
of exactly 32 bytes, so use `openssl rand -base64 32` or a base64 generator set to 32 bytes).

A route whose key is missing is **closed** (401/503), never open. Keep `ENCRYPTION_KEY` safe: if you lose it, stored
customer provider keys cannot be decrypted; if it leaks, rotate it and ask customers to re-add their keys.

## 4. Verify

Send keys in **headers** (URLs end up in logs). Replace HOST (`nexura-core.kaelentechnologies.workers.dev`):

```
curl https://HOST/
# expect "storage": "d1" and "cache": "kv"

curl -H "x-api-key: YOUR_API_KEY" https://HOST/v1/selftest
# expect "failed": 0

curl https://HOST/v1/selftest
# expect 401 (or 503 if API_KEY is not set yet)

curl -H "x-admin-key: YOUR_ADMIN_KEY" https://HOST/v1/admin/developers
# expect {"developers": []} on a fresh database
```

## 5. Onboard a pilot developer

```
# 1. create
curl -X POST https://HOST/v1/admin/developers -H "x-admin-key: ADMIN" -H "content-type: application/json" \
  -d '{"name":"Pilot One","email":"dev@example.com"}'
# 2. after YOU verify their identity (vendor or by hand), mark it
curl -X PATCH https://HOST/v1/admin/developers/DEV_ID -H "x-admin-key: ADMIN" -H "content-type: application/json" \
  -d '{"kyc":"verified"}'
# 3. issue a sandbox key (shown once)
curl -X POST https://HOST/v1/admin/developers/DEV_ID/keys -H "x-admin-key: ADMIN" -H "content-type: application/json" \
  -d '{"env":"sandbox"}'
```

Send the key over a private channel. For production, verify their business, set `{"kyb":"verified"}`, then issue
`{"env":"production"}`. Do not store passport images in this system.

**Invoicing:** `GET /v1/admin/developers/DEV_ID/usage?days=30` returns calls and AI tokens per day and product.

## 6. Free-plan limits to know (checked 17 Dec 2026)

| Limit (Workers Free) | Value | What it means here |
|---|---|---|
| D1 rows written | 100,000 / day | Each product call writes about 2 to 4 rows, so roughly 25,000 to 50,000 calls a day |
| D1 rows read | 5,000,000 / day | A recommendation call reads that space's events (max 20,000), so keep catalogs small or upgrade |
| D1 enforcement | queries **fail** past the daily limit (since 1 Sep 2026) | Unlikely for pilots; the Worker answers 5xx until 00:00 UTC |
| D1 queries per request | 50 | Handlers stay below this; heavy contention on one ledger can approach it and returns a clean 503 "busy" |
| KV writes | 1,000 / day | Only the AI cache writes here; when exhausted, calls still work, just uncached |
| D1 database size | 500 MB | Plenty for pilots |

The Workers Paid plan ($5/month) lifts these. Consider it before the first paying client.

## 7. Daraja callbacks

The callback URL is `https://HOST/v1/callbacks/daraja/stk/<CALLBACK_TOKEN>`. It is disabled until `CALLBACK_TOKEN`
is set, a wrong token answers 404, and it is rate limited (120 per minute). Callbacks are recorded in their own log
(`GET /v1/callbacks`), apart from the event log, so a flood cannot erase real events.

Still to do before real callbacks: verify each one by querying STK Push status, and never credit anything from the
callback body alone. Callback records currently live in memory (they reset on restart); persist them in D1 when the
Daraja toolkit is built.

## 8. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `GET /` shows `"storage": "none"` | The D1 binding is missing. Check `gateway/wrangler.jsonc` and the last deployment. |
| Platform calls answer 503 `STORAGE_NOT_CONFIGURED` | Same as above. |
| 401 on every call | Missing or wrong key header, or the secret is not set. |
| 503 `ROLE_NOT_CONFIGURED` | That role's secret (`API_KEY`, `ATTESTOR_KEY`, `ADMIN_KEY`) is not set on the Worker. |
| 503 `ENCRYPTION_NOT_CONFIGURED` | Set `ENCRYPTION_KEY` before adding AI provider keys. |
| 429 `QUOTA_EXCEEDED` | Sandbox daily quota reached (resets 00:00 UTC). Raise it with a PATCH on the developer. |
| 5xx everywhere, late in the day | D1 free daily limit reached (section 6). |
| Old behavior after a commit | The build failed. Worker -> Deployments -> open the latest build log. |
| `ramp-state-machine-go` red | Open the job and read the first compile error. |

## 9. Daraja sandbox credentials (do this last)

Portal: https://developer.safaricom.co.ke

1. Sign up or log in.
2. **My Apps -> Add a new app.** Name it, tick the sandbox products you need (at minimum M-Pesa Express / STK Push), create it.
3. Open the app and copy the **Consumer Key** and **Consumer Secret**.
4. Under **APIs -> M-Pesa Express** (the simulator) take the sandbox **Passkey**. The sandbox test shortcode for STK Push is `174379`.
5. Use a Safaricom test phone number from the simulator, not a real customer number.
6. The **callback URL must be public HTTPS**. Your Worker URL qualifies; use the tokenised path from section 7: `https://nexura-core.kaelentechnologies.workers.dev/v1/callbacks/daraja/stk/<CALLBACK_TOKEN>`.

Sandbox base URL: `https://sandbox.safaricom.co.ke`. Flow:

1. `GET /oauth/v1/generate?grant_type=client_credentials` with Basic auth (Consumer Key : Consumer Secret) returns an access token.
2. `POST /mpesa/stkpush/v1/processrequest` with the Bearer token. `Password` = base64(shortcode + passkey + timestamp); `Timestamp` = `YYYYMMDDHHmmss`.
3. Daraja posts the result to your `CallBackURL`.
4. `POST /mpesa/stkpushquery/v1/query` to confirm the final status.

Store the credentials as Worker secrets (**Settings -> Variables and Secrets**):
`DARAJA_CONSUMER_KEY`, `DARAJA_CONSUMER_SECRET`, `DARAJA_PASSKEY`, `DARAJA_SHORTCODE` (the callback secret is the `CALLBACK_TOKEN` you already set).
Never paste them into the repo, an issue, or a chat.

Going live later means different credentials, `https://api.safaricom.co.ke`, a real shortcode and a
regenerated security credential. Treat that as a separate step.
