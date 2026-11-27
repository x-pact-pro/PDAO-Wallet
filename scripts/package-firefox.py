"""Validate and package a Firefox extension build as an unsigned AMO candidate."""

import hashlib
from pathlib import Path
import importlib.util
import sys


ROOT = Path(__file__).resolve().parents[1]
RELEASE_MANIFEST = ROOT / "scripts" / "release-manifest.py"
SPEC = importlib.util.spec_from_file_location("release_manifest", RELEASE_MANIFEST)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("Could not load the release manifest validators")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def main(destination: Path) -> None:
    MODULE.check_firefox()
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        raise FileExistsError(f"Refusing to overwrite an existing extension package: {destination}")
    MODULE.package_directory(ROOT / "dist-firefox", destination)
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    print(f"Validated unsigned Firefox XPI: {destination}")
    print(f"Bytes: {destination.stat().st_size}")
    print(f"SHA-256: {digest}")
    print("Mozilla Add-ons signing is not included in this package step.")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: python3 scripts/package-firefox.py DESTINATION.xpi")
    main(Path(sys.argv[1]).expanduser().resolve())
