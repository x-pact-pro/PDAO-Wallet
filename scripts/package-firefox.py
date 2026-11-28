"""Validate and package a Firefox extension build as an unsigned AMO candidate."""

import hashlib
from pathlib import Path
import importlib.util
import sys


ROOT = Path(__file__).resolve().parents[1]
RELEASE_MANIFEST = ROOT / "scripts" / "release-manifest.py"
MAX_FIREFOX_SCRIPT_BYTES = 4_000_000
SPEC = importlib.util.spec_from_file_location("release_manifest", RELEASE_MANIFEST)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("Could not load the release manifest validators")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def main(destination: Path) -> None:
    MODULE.check_firefox()
    build_directory = ROOT / "dist-firefox"
    oversized_scripts = [
        (path, path.stat().st_size)
        for path in build_directory.rglob("*.js")
        if path.stat().st_size > MAX_FIREFOX_SCRIPT_BYTES
    ]
    if oversized_scripts:
        details = ", ".join(f"{path.relative_to(build_directory)} ({size} bytes)"
                            for path, size in oversized_scripts)
        raise SystemExit(
            f"Firefox JavaScript chunks must be at most {MAX_FIREFOX_SCRIPT_BYTES} bytes: {details}"
        )
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        raise FileExistsError(f"Refusing to overwrite an existing extension package: {destination}")
    MODULE.package_directory(build_directory, destination)
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    print(f"Validated unsigned Firefox XPI: {destination}")
    print(f"Bytes: {destination.stat().st_size}")
    print(f"SHA-256: {digest}")
    print("Mozilla Add-ons signing is not included in this package step.")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: python3 scripts/package-firefox.py DESTINATION.xpi")
    main(Path(sys.argv[1]).expanduser().resolve())
