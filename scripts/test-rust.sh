#!/usr/bin/env bash
# Run the Rust unit tests on Linux/macOS.
# Usage: bash scripts/test-rust.sh [--debug]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/core"

if [ "${1:-}" = "--debug" ]; then
  cargo test
else
  cargo test --release
fi
