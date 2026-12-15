#!/usr/bin/env python3
"""Evaluate optional store submission gates without printing secret values."""

from __future__ import annotations

import os
import sys
from collections.abc import Mapping


REQUIRED = {
    "appgallery_candidate_ready": (
        "ANDROID_UPLOAD_KEYSTORE_BASE64",
        "ANDROID_UPLOAD_KEYSTORE_PASSWORD",
        "ANDROID_UPLOAD_KEY_ALIAS",
        "ANDROID_UPLOAD_KEY_PASSWORD",
    ),
    "amo_ready": ("AMO_API_KEY", "AMO_API_SECRET"),
    "chrome_ready": (
        "CHROME_WEBSTORE_PUBLISHER_ID",
        "CHROME_WEBSTORE_EXTENSION_ID",
        "CHROME_WEBSTORE_CLIENT_ID",
        "CHROME_WEBSTORE_CLIENT_SECRET",
        "CHROME_WEBSTORE_REFRESH_TOKEN",
    ),
    "play_ready": (
        "ANDROID_UPLOAD_KEYSTORE_BASE64",
        "ANDROID_UPLOAD_KEYSTORE_PASSWORD",
        "ANDROID_UPLOAD_KEY_ALIAS",
        "ANDROID_UPLOAD_KEY_PASSWORD",
        "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON",
    ),
}


def evaluate_gates(env: Mapping[str, str]) -> dict[str, bool]:
    gates = {name: all(env.get(key) for key in required) for name, required in REQUIRED.items()}
    gates["amo_ready"] = gates["amo_ready"] and env.get("AMO_NETWORK_BLOCK_CLEARED") == "true"
    gates["non_chrome_release_gates_cleared"] = env.get("PDAO_NON_CHROME_RELEASE_GATES_CLEARED", "").lower() == "true"
    gates["chrome_ready"] = (
        gates["chrome_ready"]
        and env.get("PDAO_CHROME_STORE_PUBLISH", "").lower() == "true"
        and gates["non_chrome_release_gates_cleared"]
    )
    return gates


def missing_channels(gates: Mapping[str, bool]) -> list[str]:
    """Return channels that cannot publish automatically, excluding local builds."""
    return [
        name.removesuffix("_ready")
        for name, ready in gates.items()
        if name not in {"appgallery_candidate_ready", "non_chrome_release_gates_cleared"} and not ready
    ]


def main(output_path: str) -> None:
    gates = evaluate_gates(os.environ)
    missing = missing_channels(gates)
    with open(output_path, "a", encoding="utf-8") as output:
        for name, ready in gates.items():
            output.write(f"{name}={str(ready).lower()}\n")
        output.write("missing_channels=" + (", ".join(missing) if missing else "none") + "\n")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: release-store-gates.py <github-output-file>")
    main(sys.argv[1])
