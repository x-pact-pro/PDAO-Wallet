#!/usr/bin/env python3
"""Inspect an isolated debug artifact. No adb, installation or network actions."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument("directory", type=Path)
parser.add_argument("--sdk", type=Path, default=Path("/home/x-pact/PrivateDAO-TOOLS/toolchains/android-sdk"))
args = parser.parse_args()
artifact = json.loads((args.directory / "artifact.json").read_text())
apk = Path(artifact["apk"])
aapt = args.sdk / "build-tools/35.0.0/aapt"
apksigner = args.sdk / "build-tools/35.0.0/apksigner"

def dump(*values):
    return subprocess.check_output([str(aapt), "dump", *values], text=True, stderr=subprocess.PIPE)

badging = dump("badging", str(apk))
manifest = dump("xmltree", str(apk), "AndroidManifest.xml")
network = dump("xmltree", str(apk), "res/xml/network_security_config.xml")
resources = dump("resources", str(apk))
assert "package: name='org.privatedao.wallet'" in badging
assert "application-debuggable" in badging
assert "PrivateDAO USB Voice QA" in badging
assert "org.privatedao.wallet" in manifest and "auth.pdaowallet.com" in manifest
assert "dev-xojmajo443e15z7n.us.auth0.com" not in manifest
assert "/capacitor/org.privatedao.wallet/callback" in manifest
assert "debug-overrides" not in network
assert re.search(r'includeSubdomains.*0x0\b', network)
assert len(re.findall(r'cleartextTrafficPermitted.*(?:0xffffffff|0x1\b)', network)) == 1
assert network.count("cleartextTrafficPermitted") == 3
assert "127.0.0.1" in network
assert "localhost" in network and '"system"' in network
xml_id = re.search(r"(0x[0-9a-f]+)\s+\S+:xml/network_security_config\b", resources).group(1)
ca_id = re.search(r"(0x[0-9a-f]+)\s+\S+:raw/pdao_usb_qa_ca\b", resources).group(1)
assert re.search(r"networkSecurityConfig[^\n]*" + xml_id, manifest)
assert ca_id in network
domains = network.split("E: domain-config")[1:]
assert len(domains) == 2
localhost = next(block for block in domains if '"localhost"' in block)
mwa = next(block for block in domains if '"127.0.0.1"' in block)
assert ca_id in localhost and ca_id not in mwa
assert re.search(r'cleartextTrafficPermitted.*0x0\b', localhost)
assert re.search(r'cleartextTrafficPermitted.*0xffffffff\b', mwa)
assert ca_id not in network.split("E: domain-config")[0]

with zipfile.ZipFile(apk) as package:
    ca = (args.directory / "certificates/ca.pem").read_bytes()
    assert package.read("res/raw/pdao_usb_qa_ca.pem") == ca
    config = package.read("assets/public/pdao-config.js").decode()
    assert 'origin: "https://localhost:9443"' in config
    assert "nativeClientId" in config and "nativeRedirectUri" in config
    assert "auth.pdaowallet.com/capacitor/org.privatedao.wallet/callback" in config
    assert "dev-xojmajo443e15z7n.us.auth0.com" not in config
    assert "https://voice.privatedao.org" not in config
    private_keys = [(args.directory / "certificates" / name).read_bytes()
                    for name in ("ca-key.pem", "server-key.pem")]
    for name in package.namelist():
        assert not name.endswith(("server-key.pem", "ca-key.pem", ".keystore", ".jks"))
        payload = package.read(name)
        assert b"dev-xojmajo443e15z7n.us.auth0.com" not in payload, \
            f"Auth0 tenant hostname entered APK: {name}"
        assert not any(key in payload for key in private_keys), "Generated private key entered APK"

subprocess.check_output([str(apksigner), "verify", str(apk)], stderr=subprocess.PIPE)
digest = hashlib.sha256(apk.read_bytes()).hexdigest()
assert digest == artifact["sha256"]
evidence = {
    "qualification": "USB voice QA snapshot, not the final merged release candidate or Jupiter ergonomics acceptance",
    "apk": str(apk), "sha256": digest, "debuggable": True,
    "package": "org.privatedao.wallet", "normalNativeAuth0Callback": True,
    "authTenantHostnameEmbedded": False,
    "qaOrigin": "https://localhost:9443",
    "trust": "Generated CA only for exact localhost; system anchors for other hosts; existing 127.0.0.1-only MWA cleartext allowance preserved",
    "publicCaSha256": hashlib.sha256(ca).hexdigest(),
    "generatedPrivateKeysInApk": False, "signatureVerified": True,
    "deviceActionsPerformed": False, "liveIdentityOrVoiceVerified": False,
}
(args.directory / "apk-inspection.json").write_text(json.dumps(evidence, indent=2) + "\n")
print(json.dumps(evidence, indent=2))
