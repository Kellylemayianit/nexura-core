# Audit tracker

Source: "Nexura Core: System Audit" (17 Dec 2026, snapshot `nexura-core-main`). Each finding was checked against the
code on 17 Dec 2026; all of the repo-level findings reproduced. This file tracks what is fixed and what is open.

**Status key:** Fixed (code + test) · Partly · Open · Info

## Fix first

| # | Finding | Status | Where |
|---|---|---|---|
| 1 | Off-ramp can be paid twice: no on-chain `MsgStartPayout` (confirmed: the proto has only create, cancel, resolve-ambiguous, update-params) | **Open** (chain design) | Add `MsgStartPayout`, collection start, quarantine, reversal, refund messages to `proto/nexura/ramp/v1/tx.proto` **before** writing keepers. Engine rule: send fiat only after the start-payout tx is final. |
| 2a | Off-ramp attestor disagreement leaves the intent stuck | **Fixed** (simulation + FSM) | Disagreement escalates `PAYOUT_PENDING` to `AMBIGUOUS`, which already has a resolution path. `engine.test.js` |
| 2b | On-ramp can expire after attestors reported funds | **Fixed** | Expiry refused while any attestation exists; disagreeing deposits move to `QUARANTINED` (new transition in Go **and** JS, parity-tested). |
| 2c | Mint blocked leaves the intent in `ATTESTED` with no exit | **Fixed** | New actions `quarantine`, `release`, `reject`. |
| 2d | Overpayment rejected | **Fixed** | Accepted; only the requested amount is minted; the excess is recorded (`excess`, flag `overpaid`). Refunding the excess is an off-chain step, still to build. |
| 2e | Governed dispute resolution | **Partly** | Quarantine and ambiguous give the states; who may resolve them (governance, slashing) is chain design, still open. |
| 3 | Cosmos SDK 0.50 / ibc-go 8 end of life | **Open** (confirmed) | Docs confirm SDK 0.50 is EOL and 0.55 ships ML-DSA keys. Plan the upgrade before keepers. 0.55 also removes `x/params` (your modules use it) and newer ibc-go drops the capability module (zoneregistry uses it). Not done here: it needs a Go toolchain. |

## Structure

| Finding | Status |
|---|---|
| State machine exists twice, no parity test | **Fixed**: `gateway/test/parity.test.js` reads `fsm.go` and fails CI if the tables differ |
| `nexuratex` and `identitymap` add surface early | **Open**: decide to drop them from the build until needed |
| Names drift (`nexurad`, `nexura-cored`, `nexuracore`) | **Open** (cosmetic) |
| Chain smoke ignores unit-test failures; CI never builds the chain | **Open**: `continue-on-error` is still there; fix once a Go environment can show what fails |

## Fundamentals

| Finding | Status |
|---|---|
| Is a chain needed yet? | **Addressed**: the product track (accounts, AI gateway, loyalty, recommendations) runs on D1 with no chain |
| Attestor independence; 2 of 2 liveness (plan 2 of 3) | **Open** (design) |
| No idempotency on create | **Fixed in the simulation** (`request_id`); the chain message still needs a request ID |
| `provider_id` never set by any message | **Open** |
| Reversal shortfall: who covers it | **Open** (business decision) |

## Security

| Finding | Status |
|---|---|
| One API key for users, attestors, admin; open if unset | **Fixed**: three roles with three keys; any role without a key is closed. Platform uses per-developer keys plus an admin key. |
| Release workflow on every push with write access; floating refs | **Partly**: now tag/manual only; 3 actions pinned to commit hashes. Still unpinned: `ignite/cli/...@main`, `delete-tag-and-release`, `action-gh-release`, `setup-node` (needs exact hashes, which could not be looked up from the build sandbox). |
| Callback needs no authentication; 250 fake calls erased real events | **Fixed**: secret path token, rate limit, separate log, and callbacks are now stored in D1 with an exact duplicate flag across Worker instances. |
| `safetyBps` of 1,000,000 accepted | **Fixed** in the gateway (max 10,000). On-chain check **Open**. |
| `counterparty_commitment` is a guessable plain hash | **Open** (chain/proto): use a keyed hash or random salt |
| `mintingPaused: "false"` pauses minting | **Fixed** (must be a real boolean) |
| Malformed input returns 500 with internal text (`null` body, `__proto__`) | **Fixed**: clean 400/404; internals only in the server log |
| API key accepted in the URL | **Fixed** (headers only) |

## Scaling

| Finding | Status |
|---|---|
| Gateway state in memory | **Fixed for the platform** (D1 transactions, atomic counters, unique constraints, concurrency tests). The ramp simulation stays in memory by design. |
| Unbounded growth | **Partly**: callbacks, idempotency and dedupe memory are capped; simulation intents are not |
| Chain: expiry index, daily totals, load tests | **Open** |

## Post-quantum and regulation

- **Post-quantum (Info):** SDK 0.55 adds ML-DSA keys; IBC support lags, so do not move validators first. Nothing holds value yet. Revisit at the upgrade.
- **Kenya (Info, not legal advice):** the VASP regulations (22 Jul 2026) set stablecoin issuers at KES 300 million paid-up capital (the draft said 500 million); payment processors are a separate, lower category (KES 10 million). The one-year transition for existing providers ended 4 Nov 2026. Having a partner issue the asset may not remove your own duties as a processor. Get Kenyan counsel before any live pilot.

## Not verified here

The Go changes (one transition and one test) could not be compiled in the build sandbox; the `ramp-state-machine-go`
CI job will compile them, and the parity test confirms the tables match. The chain itself was not built or run.
