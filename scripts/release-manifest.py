"""Package a CI candidate and inventory its immutable checkout."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from android_web_assets import check_android_assets
from package_chrome_store import package as package_chrome_store


def package_directory(source, destination):
    files = sorted(path for path in source.rglob("*") if path.is_file())
    if not files:
        raise ValueError(f"Empty build output: {source}")
    with ZipFile(destination, "w") as archive:
        for path in files:
            entry = ZipInfo(path.relative_to(source).as_posix())
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, path.read_bytes(), ZIP_DEFLATED, compresslevel=9)
    return files


def check_chrome():
    root = Path("dist-chrome")
    if (root / "_redirects").exists():
        raise ValueError("Chrome package contains the web-only _redirects file")
    web_redirects = Path("dist/_redirects")
    if not web_redirects.is_file() or web_redirects.read_bytes() != Path("public/_redirects").read_bytes():
        raise ValueError("Web build must preserve public/_redirects")
    manifest = json.loads((root / "manifest.json").read_bytes())
    source = json.loads(Path("platforms/chrome/manifest.json").read_bytes())
    source["version"] = manifest.get("version")
    expected_version = os.environ.get("PDAO_RELEASE_VERSION") or json.loads(Path("package.json").read_bytes())["version"]
    if manifest != source or manifest.get("manifest_version") != 3 or manifest.get("version") != expected_version:
        raise ValueError("Chrome package must contain the reviewed MV3 manifest")
    if (root / "pdao-config.js").read_bytes() != Path("dist/pdao-config.js").read_bytes():
        raise ValueError("Chrome package contains a different public runtime config")
    check_privacy_wasm_assets(root)
    local_files = ["index.html", "pdao-config.js", manifest["background"]["service_worker"]]
    local_files.extend(manifest.get("icons", {}).values())
    for content_script in manifest.get("content_scripts", []):
        local_files.extend(content_script.get("js", []))
        local_files.extend(content_script.get("css", []))
    for name in local_files:
        file = (root / name).resolve()
        if not file.is_relative_to(root.resolve()) or not file.is_file():
            raise ValueError(f"Missing or non-local Chrome package file: {name}")


def check_firefox():
    root = Path("dist-firefox")
    if (root / "_redirects").exists():
        raise ValueError("Firefox package contains the web-only _redirects file")
    manifest = json.loads((root / "manifest.json").read_bytes())
    source = json.loads(Path("platforms/firefox/manifest.json").read_bytes())
    source["version"] = manifest.get("version")
    expected_version = os.environ.get("PDAO_RELEASE_VERSION") or json.loads(Path("package.json").read_bytes())["version"]
    if manifest != source or manifest.get("manifest_version") != 3 or manifest.get("version") != expected_version:
        raise ValueError("Firefox package must contain the reviewed MV3 manifest")
    if manifest.get("browser_specific_settings", {}).get("gecko", {}).get("id") != "pdaowallet-firefox-v2@pdaowallet.com":
        raise ValueError("Firefox package must keep the established PDAO Wallet add-on ID")
    if (manifest.get("background", {}).get("scripts") != ["open-wallet.js", "dapp-background.mjs"]
            or manifest.get("background", {}).get("type") != "module"):
        raise ValueError("Firefox package must load its local auth and dApp background modules")
    if "service_worker" in manifest.get("background", {}):
        raise ValueError("Firefox MV3 package cannot depend on a background service worker")
    if "key" in manifest:
        raise ValueError("Firefox package must not inherit the Chrome signing key")
    gecko = manifest.get("browser_specific_settings", {}).get("gecko", {})
    if gecko.get("strict_min_version") != "154.0":
        raise ValueError("Firefox package requires Firefox 154 or later for its isolated WASM sandbox and data-collection declarations")
    gecko_android = manifest.get("browser_specific_settings", {}).get("gecko_android", {})
    if gecko_android.get("strict_min_version") != "154.0":
        raise ValueError("Firefox Android package must explicitly support Firefox for Android 154 or later")
    if not {"authenticationInfo", "financialAndPaymentInfo", "personallyIdentifyingInfo"}.issubset(
        set(gecko.get("data_collection_permissions", {}).get("required", []))
    ):
        raise ValueError("Firefox package must disclose authentication, financial, and identity data use")
    if (root / "pdao-config.js").read_bytes() != Path("dist/pdao-config.js").read_bytes():
        raise ValueError("Firefox package contains a different public runtime config")
    check_privacy_wasm_assets(root)
    local_files = ["index.html", "pdao-config.js", *manifest["background"]["scripts"]]
    provider_files = {
        "dapp-background.mjs": "open-wallet.js",
        "dapp-protocol.mjs": "dapp-protocol.mjs",
        "dapp-provider-content.js": "dapp-provider-content.js",
        "dapp-provider-main.js": "dapp-provider-main.js",
    }
    for packaged, shared in provider_files.items():
        if (root / packaged).read_bytes() != (Path("platforms/chrome") / shared).read_bytes():
            raise ValueError(f"Firefox provider differs from the reviewed shared implementation: {packaged}")
    local_files.extend(provider_files)
    local_files.extend(manifest.get("icons", {}).values())
    local_files.extend(manifest.get("sandbox", {}).get("pages", []))
    for content_script in manifest.get("content_scripts", []):
        local_files.extend(content_script.get("js", []))
        local_files.extend(content_script.get("css", []))
    for name in local_files:
        file = (root / name).resolve()
        if not file.is_relative_to(root.resolve()) or not file.is_file():
            raise ValueError(f"Missing or non-local Firefox package file: {name}")
    for removed_file in ["service-worker.js", "site.webmanifest", "_redirects"]:
        if (root / removed_file).exists():
            raise ValueError(f"Firefox package contains a web-only file: {removed_file}")


def check_privacy_wasm_assets(root):
    expected = {
        "light_wasm_hasher_bg.wasm": (1_990_996, "f845fad50c34b4630e72521712335c309f760c10bdf91db49016ee310b25d5f0"),
        "hasher_wasm_simd_bg.wasm": (1_282_379, "e4fd61543f3d35a5f913d65bbb181fafee833415b8c0cfa8c4390314ee8df431"),
    }
    for name, (size, digest) in expected.items():
        path = root / "assets" / name
        if not path.is_file():
            raise ValueError(f"Missing privacy prover WASM asset: {path}")
        data = path.read_bytes()
        if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"Privacy prover WASM asset does not match its pin: {path}")


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def main(output):
    sha = git("rev-parse", "HEAD")
    output.mkdir(mode=0o700)
    web_files = package_directory(Path("dist"), output / "web.zip")
    check_chrome()
    package_chrome_store(Path("dist-chrome"), output / "chrome-mv3.zip")
    check_firefox()
    package_directory(Path("dist-firefox"), output / "firefox-mv3.xpi")

    android_files = {
        "android-release-unsigned.apk": ("apk/release/app-release-unsigned.apk", "assets/public/"),
        "android-release-unsigned.aab": ("bundle/release/app-release.aab", "base/assets/public/"),
    }
    expected = {path.relative_to("dist").as_posix(): path for path in web_files}
    for name, (relative, prefix) in android_files.items():
        artifact = Path("android/app/build/outputs") / relative
        with ZipFile(artifact) as archive:
            check_android_assets(archive, prefix, expected)
        shutil.copyfile(artifact, output / name)

    # Inventory committed paths only. Reviewer access to source is managed separately.
    scope = git(
        "ls-tree", "-r", "--name-only", sha, "--",
        "src/", "public/", "platforms/chrome/", "platforms/firefox/", "android/", "backend/", "infra/",
        "scripts/", ".github/workflows/ci.yml", "docs/candidate-review-scope.md",
        ".github/workflows/client-release.yml", ".github/workflows/firefox-amo-candidate.yml",
        "LICENSE", ".nvmrc", "amplify.yml", "customHttp.yml",
        "index.html", "capacitor.config.ts", "package.json", "package-lock.json",
        "requirements-client-assets.txt",
        "vite.config.ts", "vite.config.js", "vite.config.d.ts", "vitest.config.ts",
        "tsconfig.json", "tsconfig.app.json", "tsconfig.node.json",
    )
    paths = scope.splitlines()
    (output / "source-files.txt").write_text(scope + "\n", encoding="utf-8")
    shutil.copyfile("docs/candidate-review-scope.md", output / "candidate-review-scope.md")
    inventory = {
        "commit": sha,
        "releaseVersion": os.environ.get("PDAO_RELEASE_VERSION") or json.loads(Path("package.json").read_bytes())["version"],
        "androidVersionCode": int(os.environ["PDAO_ANDROID_VERSION_CODE"])
        if os.environ.get("PDAO_ANDROID_VERSION_CODE")
        else None,
        "sourceFileCount": len(paths),
        "artifacts": [
            {
                "file": file.name,
                "bytes": file.stat().st_size,
                "sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
            }
            for file in sorted(output.iterdir())
        ],
    }
    (output / "release-manifest.json").write_text(
        json.dumps(inventory, indent=2) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    main(Path(sys.argv[1]))
