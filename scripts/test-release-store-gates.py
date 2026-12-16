#!/usr/bin/env python3
"""Regression tests for explicit, closed-by-default marketplace submission gates."""

import importlib.util
import re
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

MODULE_PATH = Path(__file__).with_name("release-store-gates.py")
SPEC = importlib.util.spec_from_file_location("release_store_gates", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
WORKFLOW = Path(__file__).parents[1] / ".github/workflows/client-release.yml"


class ReleaseStoreGateTests(unittest.TestCase):
    def complete_secrets(self):
        return {
            "AMO_API_KEY": "configured",
            "AMO_API_SECRET": "configured",
            "AMO_NETWORK_BLOCK_CLEARED": "true",
            "CHROME_WEBSTORE_PUBLISHER_ID": "configured",
            "CHROME_WEBSTORE_EXTENSION_ID": "configured",
            "CHROME_WEBSTORE_CLIENT_ID": "configured",
            "CHROME_WEBSTORE_CLIENT_SECRET": "configured",
            "CHROME_WEBSTORE_REFRESH_TOKEN": "configured",
            "ANDROID_UPLOAD_KEYSTORE_BASE64": "configured",
            "ANDROID_UPLOAD_KEYSTORE_PASSWORD": "configured",
            "ANDROID_UPLOAD_KEY_ALIAS": "configured",
            "ANDROID_UPLOAD_KEY_PASSWORD": "configured",
            "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": "configured",
        }

    def test_chrome_stays_closed_when_secrets_exist_without_manual_opt_in(self):
        gates = MODULE.evaluate_gates(self.complete_secrets())
        self.assertTrue(gates["appgallery_candidate_ready"])
        self.assertTrue(gates["amo_ready"])
        self.assertTrue(gates["play_ready"])
        self.assertFalse(gates["chrome_ready"])

    def test_chrome_opens_only_with_explicit_true_variable(self):
        env = self.complete_secrets()
        env["PDAO_CHROME_STORE_PUBLISH"] = "true"
        env["PDAO_NON_CHROME_RELEASE_GATES_CLEARED"] = "true"
        self.assertTrue(MODULE.evaluate_gates(env)["chrome_ready"])
        env["PDAO_CHROME_STORE_PUBLISH"] = "false"
        self.assertFalse(MODULE.evaluate_gates(env)["chrome_ready"])

    def test_chrome_waits_for_non_chrome_release_gate_clearance(self):
        env = self.complete_secrets()
        env["PDAO_CHROME_STORE_PUBLISH"] = "true"
        self.assertFalse(MODULE.evaluate_gates(env)["chrome_ready"])
        self.assertEqual(MODULE.missing_channels(MODULE.evaluate_gates(env)), ["chrome"])
        env["PDAO_NON_CHROME_RELEASE_GATES_CLEARED"] = "true"
        self.assertTrue(MODULE.evaluate_gates(env)["chrome_ready"])

    def test_chrome_job_waits_for_all_non_chrome_release_jobs(self):
        workflow = WORKFLOW.read_text(encoding="utf-8")
        match = re.search(r"(?ms)^  publish_chrome:\n(.*?)(?=^  [a-z0-9_-]+:\n|\Z)", workflow)
        self.assertIsNotNone(match)
        chrome_job = match.group(1)
        self.assertIn(
            "needs: [prepare, build_appgallery_candidate, web_release, publish_firefox, publish_google_play]",
            chrome_job,
        )
        self.assertIn("needs.prepare.outputs.chrome_ready == 'true'", chrome_job)
        self.assertIn("needs.build_appgallery_candidate.result == 'success'", chrome_job)
        self.assertIn("needs.web_release.result == 'success'", chrome_job)
        self.assertIn("needs.publish_firefox.result == 'success'", chrome_job)
        self.assertIn("needs.publish_google_play.result == 'success'", chrome_job)

    def test_missing_store_secrets_keep_each_gate_closed(self):
        gates = MODULE.evaluate_gates({"PDAO_CHROME_STORE_PUBLISH": "true"})
        self.assertFalse(gates["appgallery_candidate_ready"])
        self.assertFalse(gates["amo_ready"])
        self.assertFalse(gates["chrome_ready"])
        self.assertFalse(gates["play_ready"])

    def test_appgallery_candidate_uses_signing_material_without_enabling_store_submission(self):
        env = {
            "ANDROID_UPLOAD_KEYSTORE_BASE64": "configured",
            "ANDROID_UPLOAD_KEYSTORE_PASSWORD": "configured",
            "ANDROID_UPLOAD_KEY_ALIAS": "configured",
            "ANDROID_UPLOAD_KEY_PASSWORD": "configured",
        }
        gates = MODULE.evaluate_gates(env)
        self.assertTrue(gates["appgallery_candidate_ready"])
        self.assertFalse(gates["play_ready"])
        self.assertFalse(gates["chrome_ready"])
        self.assertEqual(MODULE.missing_channels(gates), ["amo", "chrome", "play"])

    def test_amo_stays_closed_until_mozilla_network_block_is_cleared(self):
        env = self.complete_secrets()
        env["AMO_NETWORK_BLOCK_CLEARED"] = "false"
        self.assertFalse(MODULE.evaluate_gates(env)["amo_ready"])


if __name__ == "__main__":
    unittest.main()
