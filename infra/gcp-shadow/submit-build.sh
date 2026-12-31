#!/usr/bin/env bash

set -euo pipefail

if [[ "$#" -ne 6 ]]; then
  echo "usage: $0 <source-sha> <project-id> <region> <service-account> <config> <substitutions>" >&2
  exit 64
fi

SOURCE_SHA="$1"
PROJECT_ID="$2"
REGION="$3"
BUILD_SERVICE_ACCOUNT="$4"
CONFIG="$5"
SUBSTITUTIONS="$6"

BUILD_ID="$(
  gcloud builds submit https://github.com/x-pact-pro/PDAO-Wallet.git \
    --git-source-revision="$SOURCE_SHA" \
    --project="$PROJECT_ID" \
    --region="$REGION" \
    --service-account="$BUILD_SERVICE_ACCOUNT" \
    --config="$CONFIG" \
    --substitutions="$SUBSTITUTIONS" \
    --async \
    --format='value(id)'
)"

if [[ -z "$BUILD_ID" ]]; then
  echo "Cloud Build submission returned no build ID." >&2
  exit 1
fi

echo "Cloud Build submitted: $BUILD_ID"

# gcloud's synchronous submit polls once per second. Five parallel candidate
# builds can therefore exceed the project's 60 GET requests/minute quota even
# when every build is healthy. Poll at a shared-quota-safe cadence and tolerate
# transient quota/API reads without resubmitting the build.
while true; do
  if STATUS="$(
    gcloud builds describe "$BUILD_ID" \
      --project="$PROJECT_ID" \
      --region="$REGION" \
      --format='value(status)' 2>/dev/null
  )"; then
    echo "Cloud Build $BUILD_ID status: $STATUS"
    case "$STATUS" in
      SUCCESS)
        exit 0
        ;;
      FAILURE|INTERNAL_ERROR|TIMEOUT|CANCELLED|EXPIRED)
        gcloud builds describe "$BUILD_ID" \
          --project="$PROJECT_ID" \
          --region="$REGION" \
          --format=json || true
        exit 1
        ;;
      QUEUED|PENDING|WORKING|"")
        ;;
      *)
        echo "Waiting on unrecognized Cloud Build status: $STATUS" >&2
        ;;
    esac
  else
    echo "Cloud Build status read was throttled or unavailable; retrying without resubmission." >&2
  fi
  sleep 15
done
