#!/usr/bin/env bash
# Build the Rust core on Linux/macOS and copy it to bin/ (both the plain
# name relay.js falls back to and a platform-tagged dsh-remote-core-<os>-<arch>).
# Usage: bash scripts/build.sh [--debug]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEBUG=0
for arg in "$@"; do
  case "$arg" in
    --debug) DEBUG=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

cd "$ROOT/core"
if [ "$DEBUG" = "1" ]; then
  cargo build
  BIN="$ROOT/core/target/debug/dsh-remote-core"
else
  cargo build --release
  BIN="$ROOT/core/target/release/dsh-remote-core"
fi

if [ ! -f "$BIN" ]; then
  echo "built binary not found: $BIN" >&2
  exit 1
fi

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')"
TAG="dsh-remote-core-${OS}-${ARCH}"

mkdir -p "$ROOT/bin"
cp -f "$BIN" "$ROOT/bin/dsh-remote-core"
cp -f "$BIN" "$ROOT/bin/$TAG"
chmod +x "$ROOT/bin/dsh-remote-core" "$ROOT/bin/$TAG"
echo "copied $ROOT/bin/dsh-remote-core and $ROOT/bin/$TAG"
