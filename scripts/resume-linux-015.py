"""Resume a known draft using existing, signature-verified exact CI bytes."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

REPOSITORY = "x-pact-pro/PDAO-Wallet"
RELEASE_ID = 491080858
SOURCE = "c0664753a88a027b747a9475d7b8eb78da6c5883"
TAG = "v0.1.5-beta.1"


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True, timeout=180)


def main():
    assert os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("RELEASE_SHA") == SOURCE
    root = Path(sys.argv[1]).resolve()
    assert root.is_relative_to(Path(os.environ["RUNNER_TEMP"]).resolve())
    proof = json.loads(Path(".github/release-evidence/linux-0.1.5-signatures.json").read_text())
    assert proof["source"] == SOURCE and proof["tag"] == TAG
    for name, record in proof["signatures"].items():
        assert Path(name).name == name and name.endswith(".sig.json")
        (root / name).write_text(record)
    for name, digest in proof["digests"].items():
        if name == "SHA256SUMS":
            continue
        assert Path(name).name == name
        assert hashlib.sha256((root / name).read_bytes()).hexdigest() == digest
    names = sorted(name for name in proof["digests"] if name != "SHA256SUMS")
    assert len(names) == 6
    (root / "SHA256SUMS").write_text("".join(f"{proof['digests'][name]}  {name}\n" for name in names))
    assert hashlib.sha256((root / "SHA256SUMS").read_bytes()).hexdigest() == proof["digests"]["SHA256SUMS"]
    # This is verification with the embedded public key. No signing key is
    # provided to this workflow, and no package is rebuilt or modified.
    subprocess.run(["node", "-e", """
      const fs = require('node:fs'); const path = require('node:path');
      const { verifySignedArtifact } = require('./desktop/electron/linux-update-signature.cjs');
      const { appImagePublicKey } = require('./desktop/electron/linux-updater.cjs');
      (async () => { for (const name of fs.readdirSync(process.argv[1]).filter(n => /\\.(AppImage|deb)$/.test(n))) {
        await verifySignedArtifact({ filePath: path.join(process.argv[1], name), publicKey: appImagePublicKey(),
          signatureRecord: JSON.parse(fs.readFileSync(path.join(process.argv[1], name + '.sig.json'), 'utf8')) });
      } })().catch(error => { console.error(error.message); process.exitCode = 1 });
    """, str(root)], check=True, timeout=60)
    endpoint = f"repos/{REPOSITORY}/releases/{RELEASE_ID}"
    release = json.loads(gh("api", endpoint))
    assert release["id"] == RELEASE_ID and release["tag_name"] == TAG
    assert release["target_commitish"] == SOURCE and release["prerelease"]
    assets = {asset["name"]: asset for asset in release["assets"]}
    assert set(assets) <= set(proof["digests"])
    assert len(assets) == len(release["assets"])
    missing = []
    for name, digest in proof["digests"].items():
        asset = assets.get(name)
        if asset is None:
            missing.append(str(root / name))
        else:
            # An existing completed asset is never replaced. Incomplete uploads
            # require separate recovery, not a destructive clobber.
            assert asset["state"] == "uploaded" and asset["digest"] == "sha256:" + digest
    if missing:
        assert release["draft"], "Missing assets on a published release"
        gh("release", "upload", TAG, "-R", REPOSITORY, *missing)
    release = json.loads(gh("api", endpoint))
    assert len(release["assets"]) == 7
    for asset in release["assets"]:
        assert asset["state"] == "uploaded"
        assert asset["digest"] == "sha256:" + proof["digests"][asset["name"]]
    if release["draft"]:
        gh("api", "--method", "PATCH", endpoint, "-F", "draft=false")
    (root / "channel").mkdir(exist_ok=True)
    app = root / "PDAO-Wallet-Linux-0.1.5-beta.1-x64.AppImage"
    subprocess.run(["node", "desktop/electron/linux-update-feed.cjs", str(app), str(root / "channel/beta-linux.yml")], check=True, timeout=60)
    # The established helper independently verifies the completed release,
    # checks the version watermark, and publishes/readbacks the beta channel.
    subprocess.run(["node", "desktop/electron/publish-linux-beta.cjs", str(root)], check=True, timeout=180)
    report = {"status": "passed", "releaseId": RELEASE_ID, "tag": TAG, "source": SOURCE,
              "ciRun": 50785045169, "digests": proof["digests"], "signatureVerification": True,
              "rebuilt": False, "signingKeyUsed": False, "channelVerified": True}
    (root / "publication.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
