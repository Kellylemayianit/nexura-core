# Nexura

Infrastructure for building on blockchain and AI without the plumbing.

Nexura sits in front of ramp partners, AI model providers and chain templates, so a developer or
business calls one API instead of integrating, verifying with and maintaining each provider
separately.

> **Status: early.** The gateway serves developer accounts, API keys, usage metering, an AI gateway, a
> loyalty ledger and a recommendation API. The Cosmos chain is a scaffold. No payment partner is integrated
> yet, and nothing in this repo moves real money.

## What Nexura is, and is not

- **Is:** an orchestration layer. Developers call Nexura endpoints; Nexura routes to partners.
- **Is not (by design):** a custodian or issuer. Nexura does not hold customer funds or reserves.
  Fiat movement and reserve custody sit with licensed partners. Nexura earns fees into its own
  company wallet.
- **Pre-licensing.** Nexura is not yet licensed. The production ramp path depends on partner
  agreements and on legal review in each country. Sandbox access involves no real money.

## Capabilities

| Capability | What it gives developers | State |
|---|---|---|
| Ramp orchestration | One API for on/off-ramp partners, driven by an intent state machine | State machine, simulation, and Daraja sandbox callback verification (5/5) done. Daraja toolkit is next. |
| Fiat oracle | Multiple attestors confirm each fiat leg before the next step runs | Protos and scaffold only |
| AI gateway | One endpoint in front of many model providers: fallback routing, caching, bring-your-own-key, tamper-evident call logs | Built, live-verified on Cloudflare D1 |
| Loyalty ledger | Closed-loop points with idempotent earn/redeem, verifiable history, revenue-split calculator | Built, live-verified on Cloudflare D1 |
| Recommendations | Item-to-item and tag-based recommendations from your own catalog and events | Built (pilot scale), tested |
| Accounts and metering | Developer keys, sandbox quota, usage reports for invoicing | Built, tested. Billing is manual for now. |
| Chain and zone templates | Hub chain plus app-chain templates (public, private, hybrid) | Cosmos scaffold, modules empty |
| Identity mapping | Phone or identifier to account | Scaffold only |

## Access model

- **Sandbox:** developer sign-up with identity verification (ID or passport, through a verification
  vendor). No real money. Daily call quota.
- **Production:** business verification (KYB), plus whatever the partner for that rail requires.

## Repository layout

```
gateway/      Platform APIs (AI gateway, loyalty, recs, accounts, ramp simulation) on Cloudflare Workers + D1/KV. Zero dependencies.
x/            Cosmos modules: ramp, fiatoracle, zoneregistry, nexuratex, identitymap
x/ramp/types/fsm.go    ramp intent state machine (pure Go) with tests
proto/nexura/ contracts for ramp, fiatoracle, zoneregistry
app/ cmd/ api/         generated chain wiring (do not hand-edit)
scripts/      toolchain setup, scaffold, local net, FSM test
docs/         BUILD.md, DEPLOYMENT.md, TESTING.md, AUDIT.md
.github/workflows/     ci, live-e2e, live-daraja, chain-smoke, release
```

## Run it

Gateway tests (Node 22+, 156 tests):

```
cd gateway && npm test
```

Ramp state machine (Go 1.26):

```
cd x/ramp/types && go test -v fsm.go fsm_test.go
```

Local chain (uses Ignite v28.11.2; see `docs/BUILD.md`):

```
bash scripts/00-setup.sh
bash scripts/02-localnet.sh
```

## Docs

- [`docs/BUILD.md`](docs/BUILD.md): phases, design decisions, what is done and what is next
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md): deploying the gateway, secrets, onboarding a developer, Daraja sandbox setup
- [`docs/TESTING.md`](docs/TESTING.md): end-to-end testing against the live Worker and Daraja sandbox
- [`docs/AUDIT.md`](docs/AUDIT.md): system audit findings and their status

## Secrets

Never commit API keys, provider credentials or `.env` files. This repository is currently public (add a `LICENSE` file before promoting externally). Never print secrets in logs or workflows.
