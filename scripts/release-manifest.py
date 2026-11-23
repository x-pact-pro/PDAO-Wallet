"""Package a CI candidate and inventory its immutable checkout."""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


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


def check_android_assets(artifact, prefix, web_files):
    with ZipFile(artifact) as archive:
        for path in web_files:
            member = prefix + path.relative_to("dist").as_posix()
            if archive.read(member) != path.read_bytes():
                raise ValueError(f"{artifact.name} contains different web bytes: {member}")


def check_chrome():
    root = Path("dist-chrome")
    if (root / "_redirects").exists():
        raise ValueError("Chrome package contains the web-only _redirects file")
    web_redirects = Path("dist/_redirects")
    if not web_redirects.is_file() or web_redirects.read_bytes() != Path("public/_redirects").read_bytes():
        raise ValueError("Web build must preserve public/_redirects")
    manifest = json.loads((root / "manifest.json").read_bytes())
    source = json.loads(Path("platforms/chrome/manifest.json").read_bytes())
    if manifest != source or manifest.get("manifest_version") != 3:
        raise ValueError("Chrome package must contain the reviewed MV3 manifest")
    if (root / "pdao-config.js").read_bytes() != Path("dist/pdao-config.js").read_bytes():
        raise ValueError("Chrome package contains a different public runtime config")
    local_files = ["index.html", "pdao-config.js", manifest["background"]["service_worker"]]
    local_files.extend(manifest.get("icons", {}).values())
    for content_script in manifest.get("content_scripts", []):
        local_files.extend(content_script.get("js", []))
        local_files.extend(content_script.get("css", []))
    for name in local_files:
        file = (root / name).resolve()
        if not file.is_relative_to(root.resolve()) or not file.is_file():
            raise ValueError(f"Missing or non-local Chrome package file: {name}")


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def main(output):
    sha = git("rev-parse", "HEAD")
    output.mkdir(mode=0o700)
    web_files = package_directory(Path("dist"), output / "web.zip")
    check_chrome()
    package_directory(Path("dist-chrome"), output / "chrome-mv3.zip")

    android_files = {
        "android-release-unsigned.apk": ("apk/release/app-release-unsigned.apk", "assets/public/"),
        "android-release-unsigned.aab": ("bundle/release/app-release.aab", "base/assets/public/"),
    }
    for name, (relative, prefix) in android_files.items():
        artifact = Path("android/app/build/outputs") / relative
        check_android_assets(artifact, prefix, web_files)
        shutil.copyfile(artifact, output / name)

    # Inventory committed paths only. Reviewer access to source is managed separately.
    scope = git(
        "ls-tree", "-r", "--name-only", sha, "--",
        "src/", "public/", "platforms/chrome/", "android/", "backend/", "infra/",
        "scripts/", ".github/workflows/ci.yml", "docs/candidate-review-scope.md",
        "LICENSE", "index.html", "capacitor.config.ts", "package.json", "package-lock.json",
        "vite.config.ts", "vite.config.js", "vite.config.d.ts", "vitest.config.ts",
        "tsconfig.json", "tsconfig.app.json", "tsconfig.node.json",
    )
    paths = scope.splitlines()
    (output / "source-files.txt").write_text(scope + "\n", encoding="utf-8")
    shutil.copyfile("docs/candidate-review-scope.md", output / "candidate-review-scope.md")
    inventory = {
        "commit": sha,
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
