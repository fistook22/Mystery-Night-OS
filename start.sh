#!/usr/bin/env bash
# Mystery Night OS — start the server. Settings come from .env (see .env.example).
set -e
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "Installing dependencies (first run)…"
  npm install
fi
exec npm start
