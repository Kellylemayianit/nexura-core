#!/usr/bin/env bash
# Phase 1 acceptance: single-node local testnet.
set -euo pipefail
export DO_NOT_TRACK=1
cd "$(dirname "$0")/.."
ignite chain serve --reset-once --yes --quit-on-fail
