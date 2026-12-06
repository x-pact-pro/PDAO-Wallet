#!/usr/bin/env python3
"""Create a Chrome Web Store ZIP without the development-only manifest key."""

from __future__ import annotations

import argparse
import json
import sys
import zipfile
from pathlib import Path


def package(source: Path, destination: Path) -> None:
    source = source.resolve()
    destination = destination.resolve()
    manifest_path = source / "manifest.json"
    if not source.is_dir() or not manifest_path.is_file():
        raise ValueError(f"Chrome build directory or manifest is missing: {source}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("manifest_version") != 3:
        raise ValueError("Expected a Manifest V3 Chrome extension.")
    if not isinstance(manifest.get("name"), str) or not isinstance(
        manifest.get("version"), str
    ):
        raise ValueError("The Chrome manifest must define name and version.")

    # Keep the pinned key in the source/dev build. The store manages the
    # production extension identity and must not receive this development key.
    manifest.pop("key", None)

    destination.parent.mkdir(parents=True, exist_ok=True)
    files = sorted(path for path in source.rglob("*") if path.is_file())
    if not files:
        raise ValueError(f"Chrome build directory is empty: {source}")

    with zipfile.ZipFile(destination, "w") as archive:
        for path in files:
            entry = zipfile.ZipInfo(path.relative_to(source).as_posix())
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            content = (
                f"{json.dumps(manifest, indent=2)}\n".encode("utf-8")
                if path == manifest_path
                else path.read_bytes()
            )
            archive.writestr(
                entry, content, zipfile.ZIP_DEFLATED, compresslevel=9
            )

    with zipfile.ZipFile(destination) as archive:
        bad_member = archive.testzip()
        if bad_member is not None:
            raise ValueError(f"ZIP integrity check failed at {bad_member}.")
        names = archive.namelist()
        if names.count("manifest.json") != 1:
            raise ValueError("ZIP must contain exactly one root manifest.json.")
        packaged_manifest = json.loads(archive.read("manifest.json"))
        if "key" in packaged_manifest:
            raise ValueError("The Chrome Web Store package still contains manifest.key.")
        if packaged_manifest.get("version") != manifest["version"]:
            raise ValueError("Packaged manifest version changed unexpectedly.")

    print(
        f"Created {destination} ({destination.stat().st_size} bytes); "
        f"Manifest V{manifest['manifest_version']} {manifest['version']}, "
        "development key omitted."
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", nargs="?", type=Path, default=Path("dist-chrome"))
    parser.add_argument(
        "destination",
        nargs="?",
        type=Path,
        default=Path("../release-artifacts/PDAO-Wallet-Chrome-1.0.1.zip"),
    )
    args = parser.parse_args()
    try:
        package(args.source, args.destination)
    except (OSError, ValueError, json.JSONDecodeError, zipfile.BadZipFile) as error:
        print(f"Chrome Web Store packaging failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
