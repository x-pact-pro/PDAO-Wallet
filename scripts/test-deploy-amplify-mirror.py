#!/usr/bin/env python3
"""Focused provenance and rollback tests for the Amplify release helper."""

from __future__ import annotations

import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("deploy-amplify-mirror.py")


class FakeAmplify:
    def start_job(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")


FAKE_AMPLIFY = FakeAmplify()
sys.modules["boto3"] = types.SimpleNamespace(client=lambda *args, **kwargs: FAKE_AMPLIFY)
SPEC = importlib.util.spec_from_file_location("deploy_amplify_mirror", SCRIPT)
assert SPEC and SPEC.loader
DEPLOY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DEPLOY)


class AmplifyReleaseProvenanceTests(unittest.TestCase):
    def test_accepts_only_the_expected_source_commit(self):
        commit = "a" * 40
        DEPLOY.assert_job_commit({"summary": {"commitId": commit}}, commit, "source release")

    def test_rejects_a_source_job_that_resolved_another_commit(self):
        with self.assertRaisesRegex(RuntimeError, "expected"):
            DEPLOY.assert_job_commit(
                {"summary": {"commitId": "b" * 40}},
                "a" * 40,
                "source release",
            )

    def test_rejects_a_source_job_without_commit_provenance(self):
        with self.assertRaisesRegex(RuntimeError, "missing"):
            DEPLOY.assert_job_commit({"summary": {}}, "a" * 40, "source release")

    def test_rollback_retries_the_exact_previous_successful_job(self):
        commit = "a" * 40
        previous = {"jobId": "142", "commitId": commit}
        response = {"jobSummary": {"jobId": "160", "commitId": commit}}
        with patch.object(DEPLOY.amplify, "start_job", return_value=response) as start_job:
            self.assertEqual(DEPLOY.retry_source_release(previous, commit), "160")
        start_job.assert_called_once_with(
            appId=DEPLOY.SOURCE_APP,
            branchName=DEPLOY.BRANCH,
            jobType="RETRY",
            jobId="142",
            jobReason="Rollback to verified Amplify job 142",
        )

    def test_rollback_refuses_metadata_for_a_different_commit(self):
        previous = {"jobId": "142", "commitId": "b" * 40}
        with self.assertRaisesRegex(RuntimeError, "does not match"):
            DEPLOY.retry_source_release(previous, "a" * 40)

    def test_rollback_retry_must_report_the_previous_commit(self):
        previous = {"jobId": "142", "commitId": "a" * 40}
        response = {"jobSummary": {"jobId": "160", "commitId": "b" * 40}}
        with patch.object(DEPLOY.amplify, "start_job", return_value=response):
            with self.assertRaisesRegex(RuntimeError, "rollback retry resolved commit"):
                DEPLOY.retry_source_release(previous, "a" * 40)


if __name__ == "__main__":
    unittest.main()
