#!/usr/bin/env python3
"""Upload a signed Wallet AAB to the configured Google Play track."""

import json
import os
import sys
from pathlib import Path
from urllib.parse import quote

PACKAGE_NAME = "org.privatedao.wallet"
API_ROOT = "https://androidpublisher.googleapis.com/androidpublisher/v3"
SCOPES = ["https://www.googleapis.com/auth/androidpublisher"]


def publish(bundle: Path, version_code: int, track: str, service_account_json: str) -> None:
    try:
        from google.oauth2.service_account import Credentials
        from google.auth.transport.requests import AuthorizedSession
    except ImportError as error:
        raise SystemExit("Install the pinned Google authentication client before publishing.") from error

    if not bundle.is_file() or bundle.stat().st_size == 0:
        raise SystemExit("The signed Android App Bundle is missing or empty.")
    if version_code < 1 or version_code > 2_100_000_000:
        raise SystemExit("Android versionCode is outside the supported range.")
    if not track or not track.replace("-", "").replace("_", "").isalnum():
        raise SystemExit("Invalid Google Play release track.")

    try:
        account = json.loads(service_account_json)
        credentials = Credentials.from_service_account_info(account, scopes=SCOPES)
    except (ValueError, TypeError, KeyError) as error:
        raise SystemExit("Google Play service-account configuration is invalid.") from error
    session = AuthorizedSession(credentials)
    app = quote(PACKAGE_NAME, safe="")

    response = session.post(
        f"{API_ROOT}/applications/{app}/edits",
        params={"changesInReviewBehavior": "ERROR_IF_IN_REVIEW"},
        timeout=30,
    )
    if response.status_code not in (200, 201):
        raise SystemExit(f"Google Play could not create a release edit (HTTP {response.status_code}).")
    edit_id = response.json().get("id")
    if not isinstance(edit_id, str) or not edit_id:
        raise SystemExit("Google Play did not return an edit ID.")

    with bundle.open("rb") as stream:
        response = session.post(
            f"{API_ROOT}/applications/{app}/edits/{quote(edit_id, safe='')}/bundles",
            params={"uploadType": "media"},
            data=stream,
            headers={"content-type": "application/octet-stream"},
            timeout=(30, 300),
        )
    if response.status_code != 200:
        raise SystemExit(f"Google Play rejected the signed App Bundle (HTTP {response.status_code}).")
    uploaded_code = response.json().get("versionCode")
    if uploaded_code != version_code:
        raise SystemExit("Google Play returned a different versionCode than the reviewed release manifest.")

    track_url = (
        f"{API_ROOT}/applications/{app}/edits/{quote(edit_id, safe='')}/tracks/"
        f"{quote(track, safe='')}"
    )
    response = session.put(
        track_url,
        json={
            "track": track,
            "releases": [{"versionCodes": [version_code], "status": "completed"}],
        },
        timeout=30,
    )
    if response.status_code != 200:
        raise SystemExit(f"Google Play rejected the release track update (HTTP {response.status_code}).")

    response = session.post(
        f"{API_ROOT}/applications/{app}/edits/{quote(edit_id, safe='')}:commit",
        params={"changesInReviewBehavior": "ERROR_IF_IN_REVIEW"},
        timeout=30,
    )
    if response.status_code != 200:
        raise SystemExit(f"Google Play could not commit the release edit (HTTP {response.status_code}).")
    print(json.dumps({
        "status": "submitted",
        "package": PACKAGE_NAME,
        "track": track,
        "versionCode": version_code,
    }, sort_keys=True))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: publish-google-play.py <signed-app-bundle.aab> <version-code>")
    service_account = os.environ.get("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON", "")
    if not service_account:
        raise SystemExit("Configure GOOGLE_PLAY_SERVICE_ACCOUNT_JSON in repository secrets.")
    publish(
        Path(sys.argv[1]),
        int(sys.argv[2]),
        os.environ.get("GOOGLE_PLAY_TRACK", "production"),
        service_account,
    )
