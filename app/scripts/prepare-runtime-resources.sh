#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec node "$ROOT/scripts/prepare-runtime-resources.mjs" "$@"
