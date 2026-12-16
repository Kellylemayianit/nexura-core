# Deployment guide

Everything here works from a browser. Nothing needs to be installed on your PC.

## Status (16 Dec 2026)

| Step | State |
|---|---|
| 1. Repo on GitHub (`Kellylemayianit/nexura-core`, private) | Done |
| 2. `ci` workflow (gateway tests + Go FSM test) | Done, all green |
| 3. Gateway deployed | Done on Cloudflare Workers: `https://nexura-core.kaelentechnologies.workers.dev/` |
| 4. Verify deployment | Root URL responds. Re-run the full table in section 4 with your key. |
| 5. `chain-smoke` (boot a chain in the cloud) | Not confirmed. Run it and record the block height here. |
| 6-8. Secrets, Daraja hardening, troubleshooting | Reference |
| 10. Daraja sandbox credentials | **In progress** |

## 0. What runs where

| Piece | Folder | Where it runs |
|---|---|---|
| Ramp logic simulation (API) | `gateway/` | **Cloudflare Workers** (live). Vercel also works. |
| Automated tests | `.github/workflows/` | **GitHub Actions** (free cloud runners) |
| Hub chain (Go) | repo root | GitHub Actions for build/boot tests now; a VPS or validator servers later |

Vercel and Workers cannot run the chain: they run short request handlers, and a blockchain node is a
long-running process with disk storage.

## 1. Repo on GitHub (done)

Keep the repo **Private**. Everything for the gateway lives in `gateway/`; the chain lives at the repo
root (`app/`, `cmd/`, `x/`, `proto/`). Do not keep a second copy of the gateway at the root: it
drifts from `gateway/` and makes it unclear which one is deployed.

## 2. Automatic tests (done)

Repo page -> **Actions** tab. `ci` runs on every push to `main` and on pull requests:

- **gateway-tests:** `npm test` inside `gateway/` (19 tests).
- **ramp-state-machine-go:** runs only `fsm.go` and `fsm_test.go`. It does not yet run `go test ./...`.

Green tick = passed, red cross = failed, yellow dot = running.

## 3. Deploy the gateway (done on Workers)

The host must be told the app lives in the `gateway` folder (**Root Directory = `gateway`**). If you ever
see the Worker serve old code, check this setting first (Worker -> **Settings -> Build**).

### Cloudflare Workers (current)
1. dash.cloudflare.com -> **Workers & Pages** -> the `nexura-core` Worker, connected to the GitHub repo.
2. Build settings: **Root directory** = `gateway`. It reads `gateway/wrangler.jsonc` (entry `src/worker.js`).
3. **Settings -> Variables and Secrets:** secret `API_KEY` must exist. Redeploy after adding it.

### Vercel (optional second host)
1. vercel.com -> **Add New -> Project** -> import `nexura-core`.
2. **Root Directory:** `gateway`. **Framework Preset:** Other. Build and output settings empty.
3. Environment variable `API_KEY` with a long random value (32+ characters). **Deploy.**
   `gateway/vercel.json` sends every path to `api/index.js`.

(Dashboard labels change over time; if a field has moved, look for "root directory" in build settings.)

**Important: set `API_KEY`.** The gateway only checks the key when `API_KEY` is set. If it is missing,
every route is open to anyone with the URL. Only `/` and `/v1/health` are meant to be public.

## 4. Verify the deployment

Replace `HOST` (`nexura-core.kaelentechnologies.workers.dev`) and `KEY`:

| URL | Expect |
|---|---|
| `https://HOST/` | JSON with the endpoint list |
| `https://HOST/v1/selftest?key=KEY` | `"failed": 0` and `"total": 14` |
| `https://HOST/v1/simulate/offramp_ambiguous_then_paid?key=KEY` | step trace ending in `SETTLED`, with one rejected step |
| `https://HOST/v1/fsm?key=KEY` | table of allowed transitions |
| `https://HOST/v1/selftest` (no key) | `401 UNAUTHORIZED` |

If the last row returns 200 instead of 401, `API_KEY` is not set on the host.

For anything other than quick browser checks, send the key as a header instead of `?key=`:
`curl -H "x-api-key: KEY" https://HOST/v1/selftest`

## 5. Boot the chain in the cloud (no editor, no downloads)

Repo -> **Actions -> chain-smoke -> Run workflow**.

It installs Go and Ignite on GitHub's machines, builds the Hub chain, starts one node and prints the
latest block height. A block height above 0 means a chain is producing blocks. Download the `chain-log`
artifact from the run page to read the full log.

Note: the chain scaffold is now committed, so the workflow's "Scaffold" step is mostly redundant. Also,
`chain-smoke` defaults to Ignite v29.9.0 while `release.yml` and `scripts/00-setup.sh` pin v28.11.2. Pick
one before relying on either.

## 6. Secrets: the rules
- Never commit keys, tokens, `.env`, `.dev.vars` (the `.gitignore` already blocks them).
- App secrets live in Vercel or Cloudflare settings. CI secrets live in repo Settings -> Secrets and variables -> Actions.
- If a secret is ever committed, treat it as leaked: rotate it, don't just delete the file.
- Keep the repo Private.
- This applies to the Daraja Consumer Key, Consumer Secret and Passkey (section 10).

## 7. Before pointing Safaricom Daraja at it
The callback route `/v1/callbacks/daraja/stk` is open (Daraja can't send custom headers). Today it only
logs and detects duplicate callbacks. Before real callbacks:

- Add a secret path token (e.g. `/v1/callbacks/daraja/stk/<random>`) and reject any other path.
- Verify every callback and de-duplicate it (duplicate detection already exists).
- Confirm with an STK Push query (transaction status) before trusting it.
- Only then pass it to the engine. Never credit anything from the callback body alone.

## 8. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Vercel build says no entrypoint | Root Directory isn't `gateway`. |
| Every URL returns 404 on Vercel | `vercel.json` missing from `gateway/`, or Root Directory wrong. |
| 401 on every call | Missing or wrong key. Use `?key=` or the `x-api-key` header. |
| No-key request returns 200 | `API_KEY` is not set on the host. Add it and redeploy. |
| Stateful endpoints forget intents | Serverless instances restart; use `/v1/simulate/*` and `/v1/selftest` for reliable checks. |
| Worker serves old code | Root directory not `gateway`, or the last deploy failed. Check the deployment log. |
| `ramp-state-machine-go` red | Open the job and read the first compile error. |
| `chain-smoke` red at "Scaffold" | Ignite flags differ by version; adjust `scripts/01-scaffold.sh` or drop the step. |

## 9. What's next
1. Run `chain-smoke` and record the block height.
2. Get Daraja sandbox credentials (section 10).
3. Build the Daraja sandbox adapter in TypeScript (token fetch, STK Push, STK Push query, callback route).
4. Build `x/fiatoracle` (see `docs/BUILD.md`, Phase 3), tested through Actions.

## 10. Daraja sandbox credentials

Portal: https://developer.safaricom.co.ke

1. Sign up or log in.
2. **My Apps -> Add a new app.** Name it, tick the sandbox products you need (at minimum M-Pesa Express / STK Push), create it.
3. Open the app and copy the **Consumer Key** and **Consumer Secret**.
4. Under **APIs -> M-Pesa Express** (the simulator) take the sandbox **Passkey**. The sandbox test shortcode for STK Push is `174379`.
5. Use a Safaricom test phone number from the simulator, not a real customer number.
6. The **callback URL must be public HTTPS**. Your Worker URL qualifies; use the tokenised path from section 7, e.g. `https://nexura-core.kaelentechnologies.workers.dev/v1/callbacks/daraja/stk/<random>`.

Sandbox base URL: `https://sandbox.safaricom.co.ke`. Flow:

1. `GET /oauth/v1/generate?grant_type=client_credentials` with Basic auth (Consumer Key : Consumer Secret) returns an access token.
2. `POST /mpesa/stkpush/v1/processrequest` with the Bearer token. `Password` = base64(shortcode + passkey + timestamp); `Timestamp` = `YYYYMMDDHHmmss`.
3. Daraja posts the result to your `CallBackURL`.
4. `POST /mpesa/stkpushquery/v1/query` to confirm the final status.

Store the credentials as Worker secrets (**Settings -> Variables and Secrets**):
`DARAJA_CONSUMER_KEY`, `DARAJA_CONSUMER_SECRET`, `DARAJA_PASSKEY`, `DARAJA_SHORTCODE`, `DARAJA_CALLBACK_TOKEN`.
Never paste them into the repo, an issue, or a chat.

Going live later means different credentials, `https://api.safaricom.co.ke`, a real shortcode and a
regenerated security credential. Treat that as a separate step.
