#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
FORGE_CLI="$APP_DIR/node_modules/.bin/forge"

if [[ ! -x "$FORGE_CLI" ]]; then
  echo "Forge CLI is missing. Run npm install in $APP_DIR first." >&2
  exit 1
fi

read -r -p "Atlassian account email: " ATLASSIAN_EMAIL
read -r -s -p "Scoped Atlassian API token (hidden; never paste it into chat): " ATLASSIAN_TOKEN
printf '\n'

if [[ -z "$ATLASSIAN_EMAIL" || -z "$ATLASSIAN_TOKEN" ]]; then
  echo "Email and token are required." >&2
  unset ATLASSIAN_EMAIL ATLASSIAN_TOKEN
  exit 1
fi

printf '%s' "$ATLASSIAN_TOKEN" | "$FORGE_CLI" login \
  --email "$ATLASSIAN_EMAIL" \
  --read-token \
  --non-interactive
unset ATLASSIAN_TOKEN ATLASSIAN_EMAIL

echo
echo "Available Atlassian Developer Spaces:"
"$FORGE_CLI" developer-spaces list
