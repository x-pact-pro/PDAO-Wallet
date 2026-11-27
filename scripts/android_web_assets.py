"""Verify the WebView assets embedded in a Wallet APK or AAB."""

import json
import sys
from pathlib import Path
from zipfile import ZipFile


def check_android_assets(archive, prefix, expected):
    seen = set()
    for entry in archive.infolist():
        if not entry.filename.startswith(prefix) or entry.is_dir():
            continue
        name = entry.filename[len(prefix):]
        if name in seen:
            raise ValueError(f"Duplicate Android web asset: {name}")
        seen.add(name)
        if name in expected:
            if archive.read(entry) != expected[name].read_bytes():
                raise ValueError(f"Different Android web asset: {name}")
        elif name in {"cordova.js", "cordova_plugins.js"}:
            # Capacitor emits empty placeholders when there are no Cordova plugins.
            if archive.read(entry) != b"":
                raise ValueError(f"Expected an empty Capacitor script: {name}")
        else:
            raise ValueError(f"Unexpected Android web asset: {name}")
    missing = expected.keys() - seen
    if missing:
        raise ValueError(f"Missing Android web assets: {sorted(missing)}")


def check_auth0_public_assets(expected):
    config_path = expected.get("pdao-config.js")
    if config_path is None:
        raise ValueError("Android web build is missing pdao-config.js")
    config = config_path.read_bytes()
    if b"domain: 'auth.pdaowallet.com'" not in config:
        raise ValueError("Android web build does not use the production Auth0 custom domain")

    tenant = b"dev-xojmajo443e15z7n.us.auth0.com"
    for name, path in expected.items():
        if tenant in path.read_bytes():
            raise ValueError(f"Auth0 tenant hostname is embedded in Android web asset: {name}")


def check_debug_apk(apk, app_id, dist):
    expected = {p.relative_to(dist).as_posix(): p for p in dist.rglob("*") if p.is_file()}
    required = {"index.html", "pdao-config.js", "assets/private-dao-card-concept.webp",
                "assets/helius-privacy-icon.svg", ".well-known/aws/securityagent-domain-verification.json"}
    if not required <= expected.keys():
        raise ValueError(f"Web build is missing candidate assets: {sorted(required - expected.keys())}")
    check_auth0_public_assets(expected)
    icon = "assets/helius-privacy-icon.svg"
    if expected[icon].read_bytes() != (Path("public") / icon).read_bytes():
        raise ValueError("Bundled Helius Privacy icon differs from the reviewed asset")
    if len(list(dist.glob("assets/sprPrivateRead.worker-*.js"))) != 1:
        raise ValueError("Expected the private balance worker in the Android web build")
    with ZipFile(apk) as archive:
        if json.loads(archive.read("assets/capacitor.config.json"))["appId"] != app_id:
            raise ValueError("APK has the wrong Capacitor app ID")
        check_android_assets(archive, "assets/public/", expected)
    print(f"APK and Capacitor app ID {app_id}, {len(expected)} matching web assets")


if __name__ == "__main__":
    check_debug_apk(sys.argv[1], sys.argv[2], Path(sys.argv[3]))
