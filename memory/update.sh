#!/usr/bin/env bash
# memory/update.sh — regenerates memory/snapshot.json
# Run: bash memory/update.sh
# Auto-run: .github/workflows/memory.yml on every push

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
OUT="$REPO_ROOT/memory/snapshot.json"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
COMMIT="$(git rev-parse HEAD)"
COMMIT_SHORT="$(git rev-parse --short HEAD)"
COMMIT_MSG="$(git log -1 --pretty=%s)"
COMMIT_DATE="$(git log -1 --pretty=%cI)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
AUTHOR="$(git log -1 --pretty=%an)"

# Count files changed
CHANGED_FILES="$(git diff-tree --no-commit-id -r --name-only HEAD 2>/dev/null | wc -l | tr -d ' ')"

# SHA of key files
sha_of() { sha256sum "$1" 2>/dev/null | awk '{print $1}' || echo "missing"; }

RUNTIME_SHA="$(sha_of "$REPO_ROOT/public/runtime-config.js")"
TRUSTED_SHA="$(sha_of "$REPO_ROOT/src/trustedEndpoints.ts")"
APP_SHA="$(sha_of "$REPO_ROOT/src/App.tsx")"
AUTH_SHA="$(sha_of "$REPO_ROOT/src/auth.ts")"
AGENTS_SHA="$(sha_of "$REPO_ROOT/AGENTS.md")"
MEMORY_SHA="$(sha_of "$REPO_ROOT/memory/decisions.md")"

# Auth0 enabled state
AUTH0_ENABLED="$(grep -oP 'auth0Enabled:\s*\K(true|false)' "$REPO_ROOT/public/runtime-config.js" || echo "unknown")"

# Package version
PKG_VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo "0.0.0")"

cat > "$OUT" << JSON
{
  "_meta": {
    "generated": "$NOW",
    "generator": "memory/update.sh",
    "schema": "1.0"
  },
  "commit": {
    "sha": "$COMMIT",
    "short": "$COMMIT_SHORT",
    "message": "$COMMIT_MSG",
    "date": "$COMMIT_DATE",
    "branch": "$BRANCH",
    "author": "$AUTHOR",
    "files_changed": $CHANGED_FILES
  },
  "deployment": {
    "amplify_app_id": "d1yr54h1b2l04l",
    "amplify_region": "us-east-1",
    "production_url": "https://wallet.privatedao.org",
    "auto_build": false,
    "note": "Trigger deploy: aws amplify start-job --app-id d1yr54h1b2l04l --branch-name main --job-type RELEASE --region us-east-1"
  },
  "auth0": {
    "tenant": "dev-xojmajo443e15z7n.us.auth0.com",
    "client_id": "AA7B5GNSIjiqY1gnzVbTrMIZcK3VYzbc",
    "enabled_in_runtime_config": $AUTH0_ENABLED,
    "callback_url_needed": "https://wallet.privatedao.org/callback",
    "logout_url_needed": "https://wallet.privatedao.org",
    "secret_location": "AWS SM eu-north-1 -> pdao/wallet/auth0"
  },
  "infrastructure": {
    "wallet_api": "https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com",
    "agent_exchange": "https://agents.privatedao.org",
    "solana_rpc": "https://solana-rpc.publicnode.com",
    "ethereum_rpc": "https://ethereum-rpc.publicnode.com"
  },
  "file_hashes": {
    "public/runtime-config.js": "$RUNTIME_SHA",
    "src/trustedEndpoints.ts": "$TRUSTED_SHA",
    "src/App.tsx": "$APP_SHA",
    "src/auth.ts": "$AUTH_SHA",
    "AGENTS.md": "$AGENTS_SHA",
    "memory/decisions.md": "$MEMORY_SHA"
  },
  "package_version": "$PKG_VERSION"
}
JSON

echo "snapshot.json updated → $COMMIT_SHORT ($NOW)"
