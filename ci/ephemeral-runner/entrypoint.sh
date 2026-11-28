#!/usr/bin/env bash
set -euo pipefail

: "${PDAO_REPOSITORY_URL:?repository URL is required}"
: "${RUNNER_NAME:?runner name is required}"
: "${RUNNER_LABELS:?runner labels are required}"
: "${RUNNER_TOKEN:?single-use runner registration token is required}"

registration_token="$RUNNER_TOKEN"
unset RUNNER_TOKEN

./config.sh \
  --url "$PDAO_REPOSITORY_URL" \
  --token "$registration_token" \
  --name "$RUNNER_NAME" \
  --labels "$RUNNER_LABELS" \
  --work _work \
  --ephemeral \
  --unattended \
  --replace

unset registration_token
exec ./run.sh
