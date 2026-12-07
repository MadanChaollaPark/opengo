#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Install Node.js 22 or newer and add node to PATH." >&2
  exit 1
fi
exec node app/server/server.js --setup --open
