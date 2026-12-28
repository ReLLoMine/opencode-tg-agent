#!/usr/bin/env bash
# Thin backward-compatible wrapper: all work is done by cross-platform build_tinyasr.py.
# Prefer:  python scripts/build_tinyasr.py   (works on Linux and Windows)
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if command -v python3 >/dev/null 2>&1; then
  exec python3 "$DIR/build_tinyasr.py" "$@"
else
  exec python "$DIR/build_tinyasr.py" "$@"
fi
