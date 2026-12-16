#!/usr/bin/env bash
# Phase 0: toolchain on Linux Mint / Ubuntu. Run once.
set -euo pipefail
GO_VERSION="${GO_VERSION:-1.26.0}"   # required by the generated module dependency graph
if ! GOTOOLCHAIN=local go version 2>/dev/null | grep -q "go${GO_VERSION} "; then
  curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" -o /tmp/go.tgz
  sudo rm -rf /usr/local/go && sudo tar -C /usr/local -xzf /tmp/go.tgz
  echo 'export PATH=$PATH:/usr/local/go/bin:$HOME/go/bin' >> ~/.bashrc
  export PATH=$PATH:/usr/local/go/bin:$HOME/go/bin
fi
mkdir -p "$HOME/go/bin"
ln -sf "$(command -v go)" "$HOME/go/bin/go${GO_VERSION}"
export PATH="$HOME/go/bin:$PATH"
sudo apt-get update && sudo apt-get install -y git make gcc jq curl
# Ignite CLI (pin the Cosmos SDK 0.50-compatible CLI)
export DO_NOT_TRACK=1
TMP_IGNITE="$(mktemp -d)"
curl -fsSL https://codeload.github.com/ignite/cli/tar.gz/refs/tags/v28.11.2 \
  | tar -xz -C "$TMP_IGNITE" --strip-components=1
(
  cd "$TMP_IGNITE"
  go build -o /usr/local/bin/ignite ./ignite/cmd/ignite
)
rm -rf "$TMP_IGNITE"
# buf (proto lint/generate)
go install github.com/bufbuild/buf/cmd/buf@v1.34.0
go version && ignite version && buf --version
