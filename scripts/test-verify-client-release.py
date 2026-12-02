#!/usr/bin/env python3
import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("verify-client-release.py")
SPEC = importlib.util.spec_from_file_location("verify_client_release", MODULE_PATH)
VERIFY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VERIFY)


class VerifyClientReleaseTests(unittest.TestCase):
    def bundle(self, root):
        artifacts = {}
        for name in VERIFY.REQUIRED_ARTIFACTS:
            data = f"fixture:{name}".encode()
            (root / name).write_bytes(data)
            artifacts[name] = {
                "file": name,
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
        (root / "release-manifest.json").write_text(json.dumps({
            "commit": "a" * 40,
            "releaseVersion": "1.0.2",
            "androidVersionCode": 100000002,
            "artifacts": list(artifacts.values()),
        }))

    def test_accepts_exact_commit_version_and_hashes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.bundle(root)
            result = VERIFY.verify(root, "a" * 40, "1.0.2")
            self.assertEqual(result["artifactCount"], len(VERIFY.REQUIRED_ARTIFACTS))

    def test_rejects_wrong_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.bundle(root)
            with self.assertRaisesRegex(ValueError, "source commit"):
                VERIFY.verify(root, "b" * 40, "1.0.2")

    def test_rejects_modified_artifact(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.bundle(root)
            (root / "web.zip").write_bytes(b"fixture:bad.zip")
            with self.assertRaisesRegex(ValueError, "digest"):
                VERIFY.verify(root, "a" * 40, "1.0.2")


if __name__ == "__main__":
    unittest.main()
