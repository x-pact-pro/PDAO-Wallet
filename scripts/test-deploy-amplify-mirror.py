#!/usr/bin/env python3
"""Focused provenance and rollback tests for the Amplify release helper."""

from __future__ import annotations

import importlib.util
import hashlib
import json
import sys
import tempfile
import types
import unittest
from zipfile import ZipFile
from pathlib import Path
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).with_name("deploy-amplify-mirror.py")


class FakeAmplify:
    def start_job(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")

    def create_deployment(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")

    def start_deployment(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")

    def update_app(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")


FAKE_AMPLIFY = FakeAmplify()
sys.modules["boto3"] = types.SimpleNamespace(client=lambda *args, **kwargs: FAKE_AMPLIFY)
SPEC = importlib.util.spec_from_file_location("deploy_amplify_mirror", SCRIPT)
assert SPEC and SPEC.loader
DEPLOY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DEPLOY)


class AmplifyReleaseProvenanceTests(unittest.TestCase):
    def test_production_headers_are_applied_from_the_verified_source_config(self):
        expected_headers, serialized = DEPLOY.production_custom_headers(Path("customHttp.yml"))
        self.assertTrue(serialized.lstrip().startswith("customHeaders:"))
        with patch.object(
            DEPLOY.amplify,
            "update_app",
            return_value={"app": {"customHeaders": json.dumps(expected_headers)}},
        ) as update_app:
            DEPLOY.apply_production_custom_headers(Path("customHttp.yml"))

        update_app.assert_called_once_with(appId=DEPLOY.DOMAIN_APP, customHeaders=serialized)
        self.assertEqual(DEPLOY.yaml.safe_load(serialized)["customHeaders"], expected_headers)

    def test_production_header_apply_rejects_amplify_response_without_saved_settings(self):
        with patch.object(DEPLOY.amplify, "update_app", return_value={"app": {}}):
            with self.assertRaisesRegex(RuntimeError, "did not return"):
                DEPLOY.apply_production_custom_headers(Path("customHttp.yml"))

    def test_public_help_header_gate_checks_all_four_documents_on_both_hosts(self):
        class Response:
            headers = {
                "X-Frame-Options": "SAMEORIGIN",
                "Content-Security-Policy": "object-src 'none'; frame-ancestors 'self'",
            }

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

        with (
            patch.object(DEPLOY, "urlopen", return_value=Response()) as open_url,
            patch.object(DEPLOY, "DOMAIN_HOSTS", ("https://pdaowallet.com", "https://www.pdaowallet.com")),
        ):
            DEPLOY.verify_public_help_headers("a" * 40)

        self.assertEqual(open_url.call_count, len(DEPLOY.DOMAIN_HOSTS) * len(DEPLOY.HELP_DOCUMENT_PATHS))

    def test_public_help_header_gate_fails_when_a_document_still_denies_frames(self):
        class Response:
            headers = {
                "X-Frame-Options": "DENY",
                "Content-Security-Policy": "frame-ancestors 'none'",
            }

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

        with (
            patch.object(DEPLOY, "urlopen", return_value=Response()),
            patch.object(DEPLOY, "DOMAIN_HOSTS", ("https://pdaowallet.com",)),
            patch.object(DEPLOY.time, "sleep"),
        ):
            with self.assertRaisesRegex(RuntimeError, "still blocking"):
                DEPLOY.verify_public_help_headers("a" * 40)

    def test_ci_web_zip_must_match_commit_manifest(self):
        commit = "a" * 40
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "web.zip"
            manifest_path = Path(directory) / "release-manifest.json"
            with ZipFile(archive_path, "w") as archive:
                archive.writestr("pdao-config.js", "window.PDAO_CONFIG = {};")
                archive.writestr("index.html", "<!doctype html>")
                for member_path, _ in DEPLOY.PUBLIC_DISCOVERY_FILES:
                    archive.writestr(member_path, '{"resource":"https://pdaowallet.com"}')
            digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
            manifest_path.write_text(json.dumps({
                "commit": commit,
                "artifacts": [{"file": "web.zip", "sha256": digest}],
            }))

            config_digest, index_digest, discovery_digests = DEPLOY.verify_candidate_archive(
                archive_path, manifest_path, commit,
            )

            self.assertEqual(config_digest, hashlib.sha256(b"window.PDAO_CONFIG = {};").hexdigest())
            self.assertEqual(index_digest, hashlib.sha256(b"<!doctype html>").hexdigest())
            self.assertEqual(
                discovery_digests,
                {public_path: hashlib.sha256(b'{"resource":"https://pdaowallet.com"}').hexdigest()
                 for _, public_path in DEPLOY.PUBLIC_DISCOVERY_FILES},
            )

    def test_ci_web_zip_must_include_every_agent_discovery_asset(self):
        commit = "a" * 40
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "web.zip"
            manifest_path = Path(directory) / "release-manifest.json"
            with ZipFile(archive_path, "w") as archive:
                archive.writestr("pdao-config.js", "window.PDAO_CONFIG = {};")
                archive.writestr("index.html", "<!doctype html>")
            manifest_path.write_text(json.dumps({
                "commit": commit,
                "artifacts": [{"file": "web.zip", "sha256": hashlib.sha256(archive_path.read_bytes()).hexdigest()}],
            }))
            with self.assertRaisesRegex(RuntimeError, "well-known"):
                DEPLOY.verify_candidate_archive(archive_path, manifest_path, commit)

    def test_public_verifier_rejects_spa_fallback_for_oauth_metadata(self):
        bodies = {
            "pdao-config.js": b"config",
            "index.html": b"index",
            ".well-known/poppy.json": b'{"version":"1"}',
            ".well-known/poppy-0.3.json": b'{"version":"0.3"}',
            ".well-known/oauth-protected-resource": b'{"resource":"https://pdaowallet.com"}',
        }
        expected_discovery = {
            path: hashlib.sha256(bodies[path]).hexdigest()
            for path in bodies if path.startswith(".well-known/")
        }

        class Response:
            def __init__(self, body, content_type):
                self.body = body
                self.headers = {"Content-Type": content_type}

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self):
                return self.body

        oauth_body = b"<!doctype html><title>wallet</title>"
        oauth_content_type = "text/html"

        def fake_urlopen(request, timeout=20):
            path = request.full_url.split("?", 1)[0].removeprefix("https://pdaowallet.com/")
            if path == ".well-known/oauth-protected-resource":
                return Response(oauth_body, oauth_content_type)
            return Response(bodies[path], "application/json" if path.startswith(".well-known/") else "text/plain")

        cases = (
            (b"<!doctype html><title>wallet</title>", "text/html", "unexpected release digest"),
            (bodies[".well-known/oauth-protected-resource"], "text/html", "text/html instead of application/json"),
        )
        for oauth_body, oauth_content_type, expected_error in cases:
            with self.subTest(expected_error=expected_error):
                with patch.object(DEPLOY, "urlopen", side_effect=fake_urlopen), patch.object(DEPLOY.time, "sleep"):
                    with self.assertRaisesRegex(RuntimeError, expected_error):
                        DEPLOY.verify_public_content(
                            hashlib.sha256(bodies["pdao-config.js"]).hexdigest(),
                            hashlib.sha256(bodies["index.html"]).hexdigest(),
                            expected_discovery,
                            "a" * 40,
                        )

    def test_candidate_manifest_rejects_a_different_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "web.zip"
            manifest_path = Path(directory) / "release-manifest.json"
            archive_path.write_bytes(b"candidate")
            manifest_path.write_text(json.dumps({"commit": "b" * 40, "artifacts": []}))
            with self.assertRaisesRegex(RuntimeError, "does not match"):
                DEPLOY.verify_candidate_archive(archive_path, manifest_path, "a" * 40)

    def test_production_zip_deploys_the_created_amplify_job(self):
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "web.zip"
            archive_path.write_bytes(b"verified web candidate")
            created = {"zipUploadUrl": "https://upload.example.invalid/presigned", "jobId": "205"}
            started = {"jobSummary": {"jobId": "205"}}
            response = Mock()
            response.status = 200
            response.__enter__ = Mock(return_value=response)
            response.__exit__ = Mock(return_value=False)
            with (
                patch.object(DEPLOY.amplify, "create_deployment", return_value=created) as create,
                patch.object(DEPLOY.amplify, "start_deployment", return_value=started) as start,
                patch.object(DEPLOY, "urlopen", return_value=response) as upload,
            ):
                self.assertEqual(
                    DEPLOY.deploy_verified_zip(archive_path, "CI release test"),
                    "205",
                )

            create.assert_called_once_with(appId=DEPLOY.DOMAIN_APP, branchName=DEPLOY.BRANCH)
            request = upload.call_args.args[0]
            self.assertEqual(request.method, "PUT")
            self.assertEqual(request.data, b"verified web candidate")
            self.assertEqual(request.headers["Content-type"], "application/zip")
            start.assert_called_once_with(
                appId=DEPLOY.DOMAIN_APP,
                branchName=DEPLOY.BRANCH,
                jobId="205",
            )

    def test_rollback_mirror_starts_from_the_verified_zip_without_unsupported_fields(self):
        started = {"jobSummary": {"jobId": "206"}}
        with patch.object(DEPLOY.amplify, "start_deployment", return_value=started) as start:
            self.assertEqual(
                DEPLOY.deploy_rollback_mirror("https://artifacts.example.invalid/verified.zip"),
                "206",
            )
        start.assert_called_once_with(
            appId=DEPLOY.DOMAIN_APP,
            branchName=DEPLOY.BRANCH,
            sourceUrl="https://artifacts.example.invalid/verified.zip",
            sourceUrlType="ZIP",
        )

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
