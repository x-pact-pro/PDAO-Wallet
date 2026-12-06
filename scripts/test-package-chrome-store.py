#!/usr/bin/env python3
"""Verify Chrome Web Store packaging strips only the development key."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from package_chrome_store import package


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="pdao-chrome-store-test-") as temporary:
        root = Path(temporary)
        source = root / "dist-chrome"
        source.mkdir()
        manifest = {
            "manifest_version": 3,
            "name": "PDAO Wallet",
            "version": "1.0.426",
            "key": "development-key",
            "permissions": ["storage"],
        }
        (source / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        (source / "index.html").write_text("<main>PDAO Wallet</main>", encoding="utf-8")
        assets = source / "assets"
        assets.mkdir()
        (assets / "app.js").write_text("console.log('wallet');", encoding="utf-8")

        output = root / "release" / "chrome-mv3.zip"
        package(source, output)

        with zipfile.ZipFile(output) as archive:
            assert archive.testzip() is None
            assert archive.namelist() == ["assets/app.js", "index.html", "manifest.json"]
            packaged_manifest = json.loads(archive.read("manifest.json"))
            assert "key" not in packaged_manifest
            assert packaged_manifest["version"] == "1.0.426"
            assert packaged_manifest["permissions"] == ["storage"]
            assert archive.read("assets/app.js") == b"console.log('wallet');"

        # Packaging must not mutate the development build used by Chrome.
        assert json.loads((source / "manifest.json").read_text(encoding="utf-8"))["key"] == "development-key"


if __name__ == "__main__":
    main()
