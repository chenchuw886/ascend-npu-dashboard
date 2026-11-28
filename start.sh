#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js (>= 18) not found in PATH. Please install Node.js first." >&2
  exit 1
fi

export PORT="${PORT:-8787}"
export POLL_MS="${POLL_MS:-3000}"

echo "Starting NPU Dashboard on http://127.0.0.1:${PORT} (poll=${POLL_MS}ms) ..."
exec "$NODE_BIN" "$DIR/server.js"
