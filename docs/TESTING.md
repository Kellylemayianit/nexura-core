# Testing Nexura end to end

This guide registers you as a fresh developer and tests **every endpoint** of your live Worker, then checks your
Safaricom sandbox credentials. Everything runs from your own terminal. Your keys never leave it.

You need about 30 minutes the first time. Nothing here moves real money.

## 0. What you need

1. **Node 18 or newer.** Check with `node --version`. If it is older or missing, install the current LTS from
   https://nodejs.org (or use nvm, https://github.com/nvm-sh/nvm). The scripts use no packages.
2. **The two scripts.** Pick one:
   - *Clone or pull the repo* and use `gateway/scripts/`.
   - *Copy-paste* (no git needed): on GitHub open `gateway/scripts/e2e-live.mjs`, click **Raw**, select all, copy. In the terminal:
     `mkdir -p ~/nexura-tests && cd ~/nexura-tests && nano e2e-live.mjs`, paste, save (Ctrl+O, Enter, Ctrl+X).
     Do the same for `daraja-sandbox-check.mjs`.
3. **Your Worker secrets.** You set `ADMIN_KEY`, `API_KEY`, `ATTESTOR_KEY` and `CALLBACK_TOKEN` in Cloudflare. You need the same
   values here. (If you saved them in a password manager, copy from there. If you did not, set new ones in Cloudflare first:
   Worker, Settings, Variables and Secrets, Runtime.)

## 1. Give the terminal your secrets (this session only)

`read -rs` hides what you type and does not save it in your shell history. The values disappear when you close the terminal.

```bash
export NEXURA_URL=https://nexura-core.kaelentechnologies.workers.dev
read -rs -p "ADMIN_KEY: " ADMIN_KEY; export ADMIN_KEY; echo
read -rs -p "API_KEY: " API_KEY; export API_KEY; echo
read -rs -p "ATTESTOR_KEY: " ATTESTOR_KEY; export ATTESTOR_KEY; echo
read -rs -p "CALLBACK_TOKEN: " CALLBACK_TOKEN; export CALLBACK_TOKEN; echo
```

`ADMIN_KEY` is enough for most of the test. The other three switch on the ramp-simulation and Daraja-callback checks.

## 2. Register me afresh

This creates a **new developer account for you**, marks it verified, and prints your key(s) once.

```bash
node e2e-live.mjs register --name "Kaelen Technologies" --email you+nexura@gmail.com --production
```

- Use an email that has not been registered. Your earlier test account used `kellylemayian6@gmail.com`, so use a plus-address such
  as `kellylemayian6+nexura@gmail.com` (Gmail delivers it to the same inbox).
- `--production` also marks the account's **business verification (KYB)** as done and issues a production key. You are doing that
  check yourself as the operator, which is fine for your own account. Leave the flag off for a sandbox-only account.
- **Save the printed keys in your password manager immediately.** They are shown once and Nexura keeps only a hash.
- Never paste them into a chat, an email or the repository.

## 3. Run the full test

```bash
node e2e-live.mjs test
```

It takes 1 to 3 minutes. It creates two throwaway developers (`e2e-...@example.test`), uses about seven tiny real Workers AI calls
(a few tokens each, from your free allowance), and never prints their keys. A good run ends with:

```
============================================================
N passed, 0 failed, 1 skipped   (about 150 checks)
All checks passed.
```

One skipped check is normal (the optional SDK check, section 12). Any FAIL line shows what it expected and what it got.

### What each section proves

| # | Section | What it proves |
|---|---|---|
| 1 | Deployment is up | The Worker answers, D1 is connected, the current version is deployed |
| 2 | Access control | No key, wrong key and key-in-the-URL are all refused; your ADMIN_KEY works |
| 3 | Register developers | Accounts start unverified; sandbox keys need KYC and production keys need KYB; duplicates and bad input are refused; secrets are never shown again |
| 4 | AI gateway (mock) | OpenAI-format endpoint, Nexura-format endpoint, models list, tools and tool results, streaming, Idempotency-Key (retry is not charged twice), your own meter units, provider and route setup, **fallback when a provider is unreachable**, keys never returned, **prompts never in the log**, log chain verifies |
| 5 | AI gateway (real Workers AI) | A real model answers, with real usage; tools; the tool-result turn; streaming; **local rate limit then fallback** |
| 6 | Loyalty | Earn, redeem, adjust; retries never double-credit; overspend refused; history; splits always sum exactly; parallel writes lose nothing; ledger verifies |
| 7 | Recommendations | Personalised, similar, popular; unknown items rejected; separate catalogues |
| 8 | Usage and invoicing | You can see calls, tokens and your own units per product, and so can the admin |
| 9 | Quota and isolation | The 4th call over a quota of 3 is refused; one developer cannot see another's data |
| 10 | Production | Separate keys and data; no mock in production; usage kept apart; withdrawing KYB blocks the key at once; revoked keys die at once |
| 11 | Ramp simulation and callbacks | Three separate keys for three roles; settled intents; hostile input handled; the callback endpoint refuses wrong tokens and flags duplicates |
| 12 | Real OpenAI SDK (optional) | The official SDK streams a tool call through Nexura (needs `npm install openai` in the same folder) |
| 13 | Revocation | A revoked key stops working immediately |

To skip the real AI calls: `SKIP_WORKERS_AI=1 node e2e-live.mjs test`.
To test another model: `WORKERS_AI_MODEL=@cf/some/model node e2e-live.mjs test`. The default,
`@cf/meta/llama-3.3-70b-instruct-fp8-fast`, was confirmed on your account (plain answer, tool call and tool-result turn).

## 4. The official OpenAI SDK check (optional, 2 minutes)

```bash
npm install openai      # in the same folder as the script; it only creates a node_modules folder
node e2e-live.mjs test
```

Section 12 now runs. This is the proof that **any customer's existing OpenAI code works by changing the base URL**.

## 5. Check your Safaricom sandbox credentials

You need the **sandbox** app's Consumer Key and Secret (Daraja portal, My Apps) and the sandbox **passkey** (on the STK Push
simulator page). The sandbox shortcode is `174379`, and the test phone number is `254708374149`.

```bash
read -rs -p "Consumer key: " DARAJA_CONSUMER_KEY; export DARAJA_CONSUMER_KEY; echo
read -rs -p "Consumer secret: " DARAJA_CONSUMER_SECRET; export DARAJA_CONSUMER_SECRET; echo
read -rs -p "Passkey: " DARAJA_PASSKEY; export DARAJA_PASSKEY; echo
node daraja-sandbox-check.mjs
```

It proves three things, in order: (1) Safaricom accepts your key and secret; (2) an STK Push is accepted with your shortcode and
passkey; (3) **Safaricom's callback reaches your Worker and is stored in D1**. It refuses to run against anything but the sandbox, and
it never prints your secrets or the callback token.

| Result | Meaning |
|---|---|
| ResultCode 0 | The simulated payment succeeded |
| ResultCode 1032 | The simulated user cancelled. Delivery is still proven, which is what this check is for |
| ResultCode 1037 | Timed out waiting for the user |
| No callback within 90 s | The sandbox is sometimes slow. Wait a minute and run `curl -H "x-api-key: $API_KEY" $NEXURA_URL/v1/callbacks`. If it never appears, your `CALLBACK_TOKEN` here does not match the Worker's secret (a wrong token is a silent 404) |

## 6. If something fails

| You see | Most likely cause | Fix |
|---|---|---|
| `ADMIN_KEY is not set` | The terminal was closed or the export was skipped | Repeat step 1 |
| `YOUR ADMIN_KEY is accepted` fails | Typo, or the Worker's secret is a different value | Re-save `ADMIN_KEY` in Cloudflare (Runtime, not Build) and retry |
| `storage is d1` fails | The D1 binding is missing from the last deploy | Worker, Deployments: read the latest build log |
| Section 5 skipped: no AI binding | `"ai": {"binding": "AI"}` missing from `wrangler.jsonc` | Add it, commit, wait for the build |
| Real model call fails (400 or 404) | The model name is not on your account any more | Pick one from the dashboard (AI, Workers AI, Models) and set `WORKERS_AI_MODEL` |
| `429 QUOTA_EXCEEDED` outside section 9 | A sandbox daily quota of 1,000 was used up | Wait until 00:00 UTC, or raise it with a PATCH on the developer |
| 5xx on everything, late in the day | D1 free daily limit reached | Wait, or move to the Workers Paid plan |
| Section 11 skipped | `API_KEY` was not exported | Repeat step 1 |

Test data: the `e2e-*@example.test` developers and their rows are harmless. Ask me to purge them whenever you like.

## 7. Ready for Coda: the checklist

- [ ] `node e2e-live.mjs test` ends with **0 failed** (with Workers AI on).
- [ ] The OpenAI SDK check (section 12) passes.
- [ ] `daraja-sandbox-check.mjs` passes, including callback delivery.
- [ ] One **real provider key from Coda's actual providers** has been tested by hand. Add it with `read -rs` so the key never shows on screen:
  ```bash
  read -rs -p "Provider key: " PKEY; echo
  curl -s -X PUT "$NEXURA_URL/v1/ai/providers/nvidia" -H "x-api-key: $YOUR_KEY" -H "content-type: application/json" \
    -d "{\"type\":\"openai\",\"api_key\":\"$PKEY\",\"base_url\":\"https://integrate.api.nvidia.com/v1\",\"models\":[\"<model-id-from-their-catalogue>\"]}"
  ```
  Then call it with the OpenAI SDK, once normally and once with `stream: true`.
- [ ] Observability **Logs** are switched on in the Worker, so you can see errors when Coda reports a problem.
- [ ] Terms and a privacy note exist (prompts pass through; cached answers sit in KV for the cache time; idempotent results are stored encrypted for 10 minutes).
- [ ] Pricing for Coda is agreed (what you charge per AI token or per call).

Then: register Coda as its own developer (section 2 shows how), verify them, and give them a sandbox key first.
