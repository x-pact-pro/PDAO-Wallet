#!/usr/bin/env python3
"""Focused provenance and rollback tests for the Amplify release helper."""

from __future__ import annotations

import importlib.util
import io
import os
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
    def get_app(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")

    def list_jobs(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")

    def get_job(self, **kwargs):
        raise AssertionError("Amplify calls must be mocked in these tests.")

    def stop_job(self, **kwargs):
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
sys.modules[SPEC.name] = DEPLOY
SPEC.loader.exec_module(DEPLOY)


class AmplifyReleaseProvenanceTests(unittest.TestCase):
    def test_production_headers_are_applied_from_the_verified_source_config(self):
        expected_headers, serialized = DEPLOY.production_custom_headers(Path("customHttp.yml"))
        self.assertEqual(
            expected_headers[0],
            {
                "pattern": "api/supply/*.txt",
                "headers": [
                    {"key": "Content-Type", "value": "text/plain; charset=utf-8"},
                ],
            },
        )
        self.assertTrue(serialized.lstrip().startswith("customHeaders:"))
        with patch.object(
            DEPLOY.amplify,
            "update_app",
            return_value={"app": {"customHeaders": json.dumps(expected_headers)}},
        ) as update_app:
            DEPLOY.apply_production_custom_headers(Path("customHttp.yml"))

        update_app.assert_called_once_with(appId=DEPLOY.DOMAIN_APP, customHeaders=serialized)
        self.assertEqual(DEPLOY.yaml.safe_load(serialized)["customHeaders"], expected_headers)

    def test_production_headers_require_utf8_plain_text_for_supply_files(self):
        config = """\
customHeaders:
  - pattern: '**/*'
    headers:
      - key: 'X-Frame-Options'
        value: 'SAMEORIGIN'
      - key: 'Content-Security-Policy'
        value: "frame-ancestors 'self'"
"""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "customHttp.yml"
            path.write_text(config, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "supply endpoints"):
                DEPLOY.production_custom_headers(path)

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



class RetainedDomainRollbackTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.archive = self.root / "prior.zip"
        with ZipFile(self.archive, "w") as archive:
            archive.writestr("pdao-config.js", "config")
            archive.writestr("index.html", '<script type="module" src="/assets/entry.js"></script><link rel="stylesheet" href="/assets/app.css"><link rel="stylesheet" href="/wallet-intro.css">')
            archive.writestr("assets/entry.js", "prior entry bytes")
            archive.writestr("assets/app.css", "prior css bytes")
            archive.writestr("wallet-intro.css", "prior intro bytes")
            for member, _ in DEPLOY.PUBLIC_DISCOVERY_FILES:
                archive.writestr(member, '{"resource":"https://pdaowallet.com"}')
        self.zip_bytes = self.archive.read_bytes()
        self.headers = Path("customHttp.yml").read_text()
        self.previous = DEPLOY.RollbackRelease(
            "324", self.archive, hashlib.sha256(self.zip_bytes).hexdigest(),
            self.headers, DEPLOY.archive_fingerprints(self.archive),
        )
        self.job = {"jobId": "324", "status": "SUCCEED", "startTime": 2}

    def response(self, body, content_type="application/json"):
        response = io.BytesIO(body)
        response.headers = {"Content-Type": content_type, "X-Frame-Options": "SAMEORIGIN",
                            "Content-Security-Policy": "frame-ancestors 'self'"}
        response.status = 200
        return response

    def public_response(self, request, **kwargs):
        if isinstance(request, str):
            self.assertEqual(request, "https://artifacts.example.invalid/prior.zip")
            return self.response(self.zip_bytes, "application/zip")
        from urllib.parse import urlparse
        path = urlparse(request.full_url).path.lstrip("/")
        if "/" + path in DEPLOY.HELP_DOCUMENT_PATHS:
            return self.response(b"help", "text/html")
        mapping = {public: member for member, public in DEPLOY.PUBLIC_DISCOVERY_FILES}
        with ZipFile(self.archive) as archive:
            return self.response(archive.read(mapping.get(path, path)))

    def capture_patches(self):
        return (
            patch.object(DEPLOY.amplify, "list_jobs", return_value={"jobSummaries": [self.job]}),
            patch.object(DEPLOY.amplify, "get_app", return_value={"app": {"appId": DEPLOY.DOMAIN_APP, "customHeaders": self.headers}}),
            patch.object(DEPLOY.amplify, "get_job", return_value={"job": {
                "summary": self.job, "steps": [{"stepName": "DEPLOY", "status": "SUCCEED",
                    "artifactsUrl": "https://artifacts.example.invalid/prior.zip"}],
            }}),
            patch.object(DEPLOY, "urlopen", side_effect=self.public_response),
        )

    def test_manual_domain_history_is_paginated_and_ordered_without_commit_id(self):
        pages = [{"jobSummaries": [{**self.job, "jobId": "200", "startTime": 1}], "nextToken": "next"},
                 {"jobSummaries": [self.job, {"jobId": "325", "status": "FAILED", "startTime": 3}]}]
        with patch.object(DEPLOY.amplify, "list_jobs", side_effect=pages) as listed:
            self.assertEqual(DEPLOY.list_previous_release(), self.job)
        self.assertTrue(all(call.kwargs["appId"] == DEPLOY.DOMAIN_APP for call in listed.call_args_list))
        self.assertEqual(listed.call_args.kwargs["nextToken"], "next")

    def test_active_domain_job_blocks_baseline_capture(self):
        for status in DEPLOY.ACTIVE_JOB_STATES:
            with self.subTest(status=status), patch.object(DEPLOY.amplify, "list_jobs", return_value={
                "jobSummaries": [self.job, {"jobId": "325", "status": status}],
            }):
                with self.assertRaisesRegex(RuntimeError, "active"):
                    DEPLOY.list_previous_release()

    def test_missing_successful_baseline_is_not_bootstrapped_from_source_app(self):
        with patch.object(DEPLOY.amplify, "list_jobs", return_value={"jobSummaries": []}):
            with self.assertRaisesRegex(RuntimeError, "No complete"):
                DEPLOY.list_previous_release()

    def test_snapshot_downloads_and_verifies_both_live_hosts_and_boot_assets(self):
        listed, app, job, opened = self.capture_patches()
        with listed as list_jobs, app, job, opened as open_url:
            snapshot = DEPLOY.capture_previous_release(self.root / "retained.zip")
        self.assertEqual(snapshot.archive_path.read_bytes(), self.zip_bytes)
        self.assertEqual(snapshot.archive_digest, self.previous.archive_digest)
        self.assertEqual(snapshot.custom_headers, self.headers)
        self.assertEqual(snapshot.job_id, "324")
        urls = [c.args[0].full_url for c in open_url.call_args_list if not isinstance(c.args[0], str)]
        for host in DEPLOY.DOMAIN_HOSTS:
            self.assertIn(host + "/assets/entry.js?release=baseline-324", urls)
            self.assertIn(host + "/assets/app.css?release=baseline-324", urls)
            self.assertIn(host + "/wallet-intro.css?release=baseline-324", urls)
        self.assertEqual(list_jobs.call_count, 2)

    def test_unavailable_domain_artifact_does_not_fall_back_to_older_build(self):
        listed, app, job, opened = self.capture_patches()
        with listed, app, job as get_job, opened:
            get_job.return_value["job"]["steps"] = []
            with self.assertRaisesRegex(RuntimeError, "no downloadable"):
                DEPLOY.capture_previous_release(self.root / "retained.zip")

    def test_corrupt_retained_zip_blocks_the_release(self):
        listed, app, job, opened = self.capture_patches()
        self.zip_bytes = b"not a ZIP"
        from zipfile import BadZipFile
        with listed, app, job, opened:
            with self.assertRaises(BadZipFile):
                DEPLOY.capture_previous_release(self.root / "retained.zip")

    def test_live_unhashed_boot_asset_mismatch_rejects_stale_baseline(self):
        listed, app, job, opened = self.capture_patches()
        original = self.public_response
        def response(request, **kwargs):
            if not isinstance(request, str) and "/wallet-intro.css?" in request.full_url:
                return self.response(b"different live release")
            return original(request, **kwargs)
        with listed, app, job, opened as open_url, patch.object(DEPLOY.time, "sleep"):
            open_url.side_effect = response
            with self.assertRaisesRegex(RuntimeError, "unexpected release digest"):
                DEPLOY.capture_previous_release(self.root / "retained.zip")

    def test_baseline_change_during_capture_is_detected(self):
        for change in ("job", "headers"):
            listed, app, job, opened = self.capture_patches()
            with self.subTest(change=change), listed as list_jobs, app as get_app, job, opened:
                if change == "job":
                    list_jobs.side_effect = [{"jobSummaries": [self.job]},
                                            {"jobSummaries": [{**self.job, "jobId": "325"}]}]
                else:
                    get_app.side_effect = [{"app": {"appId": DEPLOY.DOMAIN_APP, "customHeaders": h}}
                                          for h in (self.headers, "changed")]
                with self.assertRaisesRegex(RuntimeError, "changed while"):
                    DEPLOY.capture_previous_release(self.root / (change + ".zip"))

    def test_candidate_start_response_loss_keeps_known_job_for_recovery(self):
        attempt = DEPLOY.DeploymentAttempt()
        with (patch.object(DEPLOY.amplify, "create_deployment", return_value={"jobId": "325", "zipUploadUrl": "https://upload.example.invalid"}),
              patch.object(DEPLOY, "urlopen", return_value=self.response(b"")),
              patch.object(DEPLOY.amplify, "start_deployment", side_effect=TimeoutError)):
            with self.assertRaises(TimeoutError):
                DEPLOY.deploy_verified_zip(self.archive, "candidate", attempt)
        self.assertEqual(attempt.job_id, "325")
        self.assertTrue(attempt.start_requested)

    def test_rollback_waits_until_candidate_cannot_overwrite_recovery(self):
        attempt = DEPLOY.DeploymentAttempt(True, "325", True)
        states = [{"job": {"summary": {"jobId": "325", "status": status}}}
                  for status in ("RUNNING", "CANCELLING", "CANCELLED")]
        with (patch.object(DEPLOY.amplify, "get_job", side_effect=states) as get_job,
              patch.object(DEPLOY.amplify, "stop_job") as stop_job,
              patch.object(DEPLOY.time, "sleep")):
            DEPLOY.stop_candidate_deployment(attempt)
        self.assertEqual(get_job.call_count, 3)
        stop_job.assert_called_once_with(appId=DEPLOY.DOMAIN_APP, branchName="main", jobId="325")

    def test_unknown_candidate_state_prevents_competing_rollback(self):
        with (patch.object(DEPLOY.amplify, "get_job", return_value={"job": {"summary": {"jobId": "325", "status": "UNKNOWN"}}}),
              patch.object(DEPLOY, "restore_custom_headers") as restore):
            with self.assertRaisesRegex(RuntimeError, "terminal job"):
                DEPLOY.rollback_to_previous_release(self.previous, DEPLOY.DeploymentAttempt(True, "325", True))
        restore.assert_not_called()

    def test_failed_zip_upload_cancels_created_or_pending_job_before_recovery(self):
        for initial in ("CREATED", "PENDING"):
            states = [{"job": {"summary": {"jobId": "325", "status": status}}}
                      for status in (initial, "CANCELLED")]
            with (self.subTest(status=initial), patch.object(DEPLOY.amplify, "get_job", side_effect=states),
                  patch.object(DEPLOY.amplify, "stop_job") as stop_job,
                  patch.object(DEPLOY.time, "sleep")):
                DEPLOY.stop_candidate_deployment(DEPLOY.DeploymentAttempt(True, "325", False))
            stop_job.assert_called_once()

    def test_terminal_transition_racing_stop_error_still_allows_recovery(self):
        for terminal in ("SUCCEED", "FAILED", "CANCELLED"):
            states = [{"job": {"summary": {"jobId": "325", "status": status}}}
                      for status in ("RUNNING", terminal)]
            with (self.subTest(status=terminal), patch.object(DEPLOY.amplify, "get_job", side_effect=states),
                  patch.object(DEPLOY.amplify, "stop_job", side_effect=RuntimeError("already terminal")) as stop_job,
                  patch.object(DEPLOY.time, "sleep")):
                DEPLOY.stop_candidate_deployment(DEPLOY.DeploymentAttempt(True, "325", True))
            stop_job.assert_called_once()

    def test_transient_stop_failure_retries_after_reconciling_active_job(self):
        states = [{"job": {"summary": {"jobId": "325", "status": status}}}
                  for status in ("RUNNING", "RUNNING", "RUNNING", "CANCELLED")]
        with (patch.object(DEPLOY.amplify, "get_job", side_effect=states),
              patch.object(DEPLOY.amplify, "stop_job", side_effect=[TimeoutError("network"), {}]) as stop_job,
              patch.object(DEPLOY.time, "sleep") as delay):
            DEPLOY.stop_candidate_deployment(DEPLOY.DeploymentAttempt(True, "325", True))
        self.assertEqual(stop_job.call_count, 2)
        delay.assert_any_call(DEPLOY.POLL_SECONDS)

    def test_definitive_stop_rejection_does_not_loop_on_active_job(self):
        with (patch.object(DEPLOY.amplify, "get_job", return_value={"job": {"summary": {"jobId": "325", "status": "CREATED"}}}),
              patch.object(DEPLOY.amplify, "stop_job", side_effect=RuntimeError("access rejected")) as stop_job,
              patch.object(DEPLOY.time, "sleep") as delay):
            with self.assertRaisesRegex(RuntimeError, "rejected the stop"):
                DEPLOY.stop_candidate_deployment(DEPLOY.DeploymentAttempt(True, "325", False))
        stop_job.assert_called_once()
        delay.assert_not_called()

    def test_candidate_stop_timeout_blocks_rollback_mutations(self):
        with (patch.object(DEPLOY.amplify, "get_job", return_value={"job": {"summary": {"jobId": "325", "status": "RUNNING"}}}),
              patch.object(DEPLOY.amplify, "stop_job"),
              patch.object(DEPLOY.time, "monotonic", side_effect=[0, 0, 301]),
              patch.object(DEPLOY.time, "sleep"),
              patch.object(DEPLOY, "restore_custom_headers") as restore):
            with self.assertRaisesRegex(TimeoutError, "competing rollback"):
                DEPLOY.rollback_to_previous_release(self.previous, DEPLOY.DeploymentAttempt(True, "325", True))
        restore.assert_not_called()

    def test_rollback_uses_retained_bytes_and_headers_then_full_public_verification(self):
        events = []
        with (patch.object(DEPLOY, "stop_candidate_deployment", side_effect=lambda _: events.append("terminal")),
              patch.object(DEPLOY, "restore_custom_headers", side_effect=lambda h: events.append(("headers", h))),
              patch.object(DEPLOY, "deploy_verified_zip", side_effect=lambda p, _, attempt: events.append(("zip", p.read_bytes())) or "326"),
              patch.object(DEPLOY, "wait_for_job", side_effect=lambda *_: events.append("wait")),
              patch.object(DEPLOY, "verify_public_content") as verify,
              patch.object(DEPLOY, "verify_public_help_headers") as help_headers):
            DEPLOY.rollback_to_previous_release(self.previous, DEPLOY.DeploymentAttempt(True, "325", True))
        self.assertEqual(events, ["terminal", ("headers", self.headers), ("zip", self.zip_bytes), "wait"])
        verify.assert_called_once_with(*self.previous.fingerprints, "rollback-326")
        help_headers.assert_called_once_with("rollback-326")

    def test_lost_recovery_start_response_follows_same_job_without_resubmitting(self):
        def lost_start(path, reason, attempt):
            attempt.job_id = "326"
            attempt.start_requested = True
            raise TimeoutError("response lost after start")
        with (patch.object(DEPLOY, "stop_candidate_deployment"),
              patch.object(DEPLOY, "restore_custom_headers"),
              patch.object(DEPLOY, "deploy_verified_zip", side_effect=lost_start) as deploy,
              patch.object(DEPLOY, "wait_for_job") as wait,
              patch.object(DEPLOY, "verify_public_content") as verify,
              patch.object(DEPLOY, "verify_public_help_headers")):
            DEPLOY.rollback_to_previous_release(self.previous, DEPLOY.DeploymentAttempt(True, "325", True))
        deploy.assert_called_once()
        wait.assert_called_once_with(DEPLOY.DOMAIN_APP, "326")
        verify.assert_called_once_with(*self.previous.fingerprints, "rollback-326")

    def test_definitive_restore_start_rejection_cancels_created_job_without_waiting(self):
        rejected = RuntimeError("BadRequestException")
        rejected.response = {"ResponseMetadata": {"HTTPStatusCode": 400}}
        def rejected_start(path, reason, attempt):
            attempt.job_id = "326"
            attempt.start_requested = True
            raise rejected
        stopped = []
        with (patch.object(DEPLOY, "stop_candidate_deployment", side_effect=lambda a: stopped.append(a.job_id)),
              patch.object(DEPLOY, "restore_custom_headers"),
              patch.object(DEPLOY, "deploy_verified_zip", side_effect=rejected_start),
              patch.object(DEPLOY, "wait_for_job") as wait):
            with self.assertRaisesRegex(RuntimeError, "BadRequestException"):
                DEPLOY.rollback_to_previous_release(self.previous, DEPLOY.DeploymentAttempt(True, "325", True))
        self.assertEqual(stopped, ["325", "326"])
        wait.assert_not_called()

    def test_aws_error_classification_keeps_definitive_rejections_separate(self):
        for status in (400, 401, 403, 404, 429, 500, 503):
            error = RuntimeError("service response")
            error.response = {"ResponseMetadata": {"HTTPStatusCode": status}}
            self.assertEqual(DEPLOY.ambiguous_aws_response(error), status >= 500)
            self.assertEqual(DEPLOY.ambiguous_aws_response(error, throttling=True), status >= 500 or status == 429)
        base = type("HTTPClientError", (Exception,), {"__module__": "botocore.exceptions"})
        transport = type("ReadTimeoutError", (base,), {"__module__": "botocore.exceptions"})
        self.assertTrue(DEPLOY.ambiguous_aws_response(transport()))
        self.assertFalse(DEPLOY.ambiguous_aws_response(RuntimeError("unknown")))

    def test_sdk_transport_subclasses_and_incomplete_reads_remain_ambiguous(self):
        connection = type("ConnectionError", (Exception,), {"__module__": "botocore.exceptions"})
        http = type("HTTPClientError", (Exception,), {"__module__": "botocore.exceptions"})
        for name, base in (("SSLError", connection), ("ProxyConnectionError", connection),
                           ("ResponseStreamingError", http), ("ConnectionClosedError", http),
                           ("IncompleteReadError", Exception)):
            error = type(name, (base,), {"__module__": "botocore.exceptions"})()
            with self.subTest(name=name):
                self.assertTrue(DEPLOY.ambiguous_aws_response(error))
        credentials = type("NoCredentialsError", (Exception,), {"__module__": "botocore.exceptions"})
        self.assertFalse(DEPLOY.ambiguous_aws_response(credentials()))

    def test_stop_retries_amplify_throttling_even_with_http_400(self):
        throttled = RuntimeError("throttle")
        throttled.response = {"Error": {"Code": "ThrottlingException"}, "ResponseMetadata": {"HTTPStatusCode": 400}}
        self.assertTrue(DEPLOY.ambiguous_aws_response(throttled, throttling=True))
        self.assertFalse(DEPLOY.ambiguous_aws_response(throttled))
        states = [{"job": {"summary": {"jobId": "325", "status": status}}}
                  for status in ("RUNNING", "RUNNING", "RUNNING", "CANCELLED")]
        with (patch.object(DEPLOY.amplify, "get_job", side_effect=states),
              patch.object(DEPLOY.amplify, "stop_job", side_effect=[throttled, {}]) as stop_job,
              patch.object(DEPLOY.time, "sleep")):
            DEPLOY.stop_candidate_deployment(DEPLOY.DeploymentAttempt(True, "325", True))
        self.assertEqual(stop_job.call_count, 2)

    def test_recovery_timeout_stops_the_known_recovery_job(self):
        stopped = []
        def started(path, reason, attempt):
            attempt.job_id = "326"
            attempt.start_requested = True
            return "326"
        with (patch.object(DEPLOY, "stop_candidate_deployment", side_effect=lambda a: stopped.append(a.job_id)),
              patch.object(DEPLOY, "restore_custom_headers"),
              patch.object(DEPLOY, "deploy_verified_zip", side_effect=started),
              patch.object(DEPLOY, "wait_for_job", side_effect=DEPLOY.PhaseDeadlineExceeded),
              patch.object(DEPLOY, "verify_public_content") as verify):
            with self.assertRaises(DEPLOY.PhaseDeadlineExceeded):
                DEPLOY.rollback_to_previous_release(self.previous, DEPLOY.DeploymentAttempt(True, "325", True))
        self.assertEqual(stopped, ["325", "326"])
        verify.assert_not_called()

    def test_lost_create_response_cannot_change_headers_or_start_a_job(self):
        manifest = self.root / "release-manifest.json"
        manifest.write_text(json.dumps({"commit": "a" * 40, "artifacts": [
            {"file": self.archive.name, "sha256": self.previous.archive_digest},
        ]}))
        attempt = DEPLOY.DeploymentAttempt()
        with (patch.object(DEPLOY.amplify, "create_deployment", side_effect=TimeoutError("create response lost")),
              patch.object(DEPLOY.amplify, "start_deployment") as start,
              patch.object(DEPLOY, "apply_production_custom_headers") as headers):
            with self.assertRaisesRegex(TimeoutError, "create response lost"):
                DEPLOY.deploy_commit("a" * 40, self.archive, manifest, "candidate", attempt)
        self.assertTrue(attempt.create_requested)
        self.assertFalse(attempt.headers_requested)
        self.assertFalse(attempt.start_requested)
        headers.assert_not_called()
        start.assert_not_called()

    def test_candidate_changes_headers_only_after_upload_succeeds(self):
        events = []
        attempt = DEPLOY.DeploymentAttempt()
        def uploaded(*args, **kwargs):
            events.append("uploaded")
            return self.response(b"")
        def started(**kwargs):
            events.append("started")
            return {"jobSummary": {"jobId": "325"}}
        with (patch.object(DEPLOY.amplify, "create_deployment", return_value={"jobId": "325", "zipUploadUrl": "https://upload.example.invalid"}),
              patch.object(DEPLOY, "urlopen", side_effect=uploaded),
              patch.object(DEPLOY.amplify, "start_deployment", side_effect=started)):
            DEPLOY.deploy_verified_zip(self.archive, "candidate", attempt, before_start=lambda: events.append("headers"))
        self.assertEqual(events, ["uploaded", "headers", "started"])

    def test_phase_deadline_interrupts_http_retry_handling_and_is_cleared(self):
        previous = object()
        with (patch.object(DEPLOY.signal, "signal", return_value=previous) as handler,
              patch.object(DEPLOY.signal, "setitimer") as timer):
            with self.assertRaises(DEPLOY.PhaseDeadlineExceeded):
                with DEPLOY.phase_budget(30):
                    callback = handler.call_args.args[1]
                    with patch.object(DEPLOY, "urlopen", side_effect=lambda *_args, **_kwargs: callback()):
                        DEPLOY.verify_public_content(*self.previous.fingerprints, "deadline-test")
        timer.assert_any_call(DEPLOY.signal.ITIMER_REAL, 30)
        self.assertEqual(timer.call_args.args, (DEPLOY.signal.ITIMER_REAL, 0))
        self.assertEqual(handler.call_args.args, (DEPLOY.signal.SIGALRM, previous))

    def test_web_recovery_has_its_own_job_and_bounded_credential_window(self):
        workflow = DEPLOY.yaml.safe_load(Path(".github/workflows/amplify-production-release.yml").read_text())
        web = workflow["jobs"]["web"]
        self.assertEqual(web["needs"], "deploy")
        steps = web["steps"]
        self.assertLess(sum(step["timeout-minutes"] for step in steps), web["timeout-minutes"])
        budget = (DEPLOY.PREFLIGHT_BUDGET_SECONDS + DEPLOY.CANDIDATE_BUDGET_SECONDS
                  + DEPLOY.RECOVERY_BUDGET_SECONDS + DEPLOY.CLEANUP_BUDGET_SECONDS)
        self.assertLess(budget, steps[-1]["timeout-minutes"] * 60)
        credentials = next(s for s in steps if s.get("uses", "").startswith("aws-actions/configure-aws-credentials"))
        self.assertLess(steps[-1]["timeout-minutes"] * 60, credentials["with"]["role-duration-seconds"])

    def test_relative_and_same_origin_root_boot_assets_are_checked(self):
        parser = DEPLOY.EntryAssets()
        parser.feed('<script src="./pdao-config.js"></script><link rel="stylesheet" href="https://pdaowallet.com/wallet-intro.css?v=3"><script src="https://external.example/sdk.js"></script>')
        self.assertEqual(parser.paths, {"pdao-config.js": "pdao-config.js", "wallet-intro.css": "wallet-intro.css"})

    def test_modified_retained_artifact_is_never_deployed(self):
        self.archive.write_bytes(b"corrupted after snapshot")
        with patch.object(DEPLOY, "restore_custom_headers") as restore:
            with self.assertRaisesRegex(RuntimeError, "changed after"):
                DEPLOY.rollback_to_previous_release(self.previous, DEPLOY.DeploymentAttempt())
        restore.assert_not_called()

    def test_restore_headers_accepts_aws_normalization_but_rejects_different_config(self):
        parsed = DEPLOY.yaml.safe_load(self.headers)["customHeaders"]
        with patch.object(DEPLOY.amplify, "update_app", return_value={"app": {"customHeaders": json.dumps(parsed)}}):
            DEPLOY.restore_custom_headers(self.headers)
        with patch.object(DEPLOY.amplify, "update_app", return_value={"app": {"customHeaders": "[]"}}):
            with self.assertRaisesRegex(RuntimeError, "did not restore"):
                DEPLOY.restore_custom_headers(self.headers)

    def test_main_input_failure_never_changes_production_or_invokes_rollback(self):
        manifest = self.root / "release-manifest.json"
        manifest.write_text(json.dumps({"commit": "b" * 40}))
        with (patch.dict(os.environ, {"RELEASE_SHA": "a" * 40, "PDAO_WEB_ZIP": str(self.archive), "PDAO_RELEASE_MANIFEST": str(manifest)}),
              patch.object(DEPLOY.subprocess, "check_output", return_value="a" * 40),
              patch.object(DEPLOY, "capture_previous_release") as capture,
              patch.object(DEPLOY, "rollback_to_previous_release") as rollback):
            with self.assertRaisesRegex(RuntimeError, "does not match"):
                DEPLOY.main()
        capture.assert_not_called()
        rollback.assert_not_called()

    def test_main_failed_mutation_recovers_but_still_reports_release_failure(self):
        manifest = self.root / "release-manifest.json"
        manifest.write_text(json.dumps({"commit": "a" * 40, "artifacts": [
            {"file": self.archive.name, "sha256": self.previous.archive_digest},
        ]}))
        def failed_deploy(commit, archive, manifest, reason, attempt):
            attempt.headers_requested = True
            raise TimeoutError("injected mutation failure")
        with (patch.dict(os.environ, {"RELEASE_SHA": "a" * 40, "PDAO_WEB_ZIP": str(self.archive), "PDAO_RELEASE_MANIFEST": str(manifest)}),
              patch.object(DEPLOY.subprocess, "check_output", return_value="a" * 40),
              patch.object(DEPLOY, "capture_previous_release", return_value=self.previous),
              patch.object(DEPLOY, "deploy_commit", side_effect=failed_deploy),
              patch.object(DEPLOY, "rollback_to_previous_release") as rollback):
            with self.assertRaisesRegex(TimeoutError, "injected"):
                DEPLOY.main()
        self.assertEqual(rollback.call_count, 1)
        self.assertEqual(rollback.call_args.args[0], self.previous)

    def test_duplicate_archive_members_are_rejected(self):
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with ZipFile(self.archive, "a") as archive:
                archive.writestr("index.html", "ambiguous entry")
        with self.assertRaisesRegex(RuntimeError, "duplicate"):
            DEPLOY.archive_fingerprints(self.archive)


if __name__ == "__main__":
    unittest.main()
