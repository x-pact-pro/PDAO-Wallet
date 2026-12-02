#!/usr/bin/env python3
"""Validate a platform release bundle against its immutable source inventory."""

import hashlib
import json
import sys
from pathlib import Path


REQUIRED_ARTIFACTS = {
    "web.zip",
    "chrome-mv3.zip",
    "firefox-mv3.xpi",
    "android-release-unsigned.apk",
    "android-release-unsigned.aab",
}


def verify(root: Path, expected_commit: str, expected_version: str) -> dict:
    root = root.resolve()
    manifest_path = root / "release-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("commit") != expected_commit:
        raise ValueError("Candidate artifact source commit does not match the production release.")
    if manifest.get("releaseVersion") != expected_version:
        raise ValueError("Candidate artifact version does not match the canonical release version.")
    try:
        major, minor, patch = (int(part) for part in expected_version.split("."))
    except (ValueError, TypeError) as error:
        raise ValueError("Expected release version must use major.minor.patch.") from error
    expected_android_code = major * 100_000_000 + minor * 65_536 + patch
    try:
        recorded_android_code = int(manifest.get("androidVersionCode"))
    except (ValueError, TypeError) as error:
        raise ValueError("Android release versionCode is missing.") from error
    if recorded_android_code != expected_android_code:
        raise ValueError("Android versionCode does not match the shared release version.")

    inventory = manifest.get("artifacts")
    if not isinstance(inventory, list):
        raise ValueError("Candidate artifact inventory is missing.")
    names = set()
    for item in inventory:
        name = item.get("file")
        if not isinstance(name, str) or Path(name).name != name:
            raise ValueError("Candidate artifact inventory contains an invalid path.")
        if name in names:
            raise ValueError("Candidate artifact inventory contains a duplicate file.")
        names.add(name)
        artifact = root / name
        if not artifact.is_file() or artifact.stat().st_size != item.get("bytes"):
            raise ValueError(f"Candidate artifact size does not match its inventory: {name}")
        digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
        if digest != item.get("sha256"):
            raise ValueError(f"Candidate artifact digest does not match its inventory: {name}")
    if not REQUIRED_ARTIFACTS.issubset(names):
        raise ValueError("Candidate release is missing a required platform package.")
    return {
        "commit": expected_commit,
        "releaseVersion": expected_version,
        "artifactCount": len(inventory),
    }


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: verify-client-release.py <bundle-directory> <commit> <release-version>")
    try:
        print(json.dumps(verify(Path(sys.argv[1]), sys.argv[2], sys.argv[3]), sort_keys=True))
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise SystemExit(str(error))
