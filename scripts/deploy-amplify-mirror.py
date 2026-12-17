#!/usr/bin/env python3
"""Deploy the verified CI web ZIP to Virginia Amplify with a source-build rollback."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, urlopen
from zipfile import ZipFile

import boto3
import yaml


REGION = os.environ.get("AWS_DEFAULT_REGION", "us-east-1")
SOURCE_APP = "d1yr54h1b2l04l"
DOMAIN_APP = "d2iwf2bo6lci0r"
BRANCH = "main"
DOMAIN_HOSTS = ("https://pdaowallet.com", "https://www.pdaowallet.com")
HELP_DOCUMENT_PATHS = (
    "/support.html",
    "/privacy.html",
    "/terms.html",
    "/account-deletion.html",
)
POLL_SECONDS = 15
JOB_TIMEOUT_SECONDS = 30 * 60
PUBLIC_DISCOVERY_FILES = (
    (".well-known/poppy.json", ".well-known/poppy.json"),
    (".well-known/poppy-0.3.json", ".well-known/poppy-0.3.json"),
    (".well-known/oauth-protected-resource.json", ".well-known/oauth-protected-resource"),
)

amplify = boto3.client("amplify", region_name=REGION)


def source_config_digest(commit: str) -> tuple[str, bytes]:
    content = subprocess.check_output(
        ["git", "show", f"{commit}:public/pdao-config.js"],
        stderr=subprocess.DEVNULL,
    )
    digest = hashlib.sha256(content).hexdigest()
    if b"jupiterApi: true" not in content:
        raise RuntimeError(f"Commit {commit} does not enable the authenticated Jupiter API route.")
    return digest, content


def list_previous_release() -> dict:
    token = None
    jobs = []
    while True:
        request = {"appId": SOURCE_APP, "branchName": BRANCH, "maxResults": 50}
        if token:
            request["nextToken"] = token
        page = amplify.list_jobs(**request)
        jobs.extend(page.get("jobSummaries", []))
        token = page.get("nextToken")
        if not token:
            break
    for job in jobs:
        commit = job.get("commitId", "")
        # Amplify ListJobs summaries omit jobType. Successful jobs pinned to a
        # full commit are valid reproducible rollback sources; HEAD jobs are not.
        if (
            job.get("status") == "SUCCEED"
            and len(commit) == 40
            and all(char in "0123456789abcdefABCDEF" for char in commit)
        ):
            return job
    raise RuntimeError("No successful, commit-pinned Amplify release exists for rollback.")


def assert_job_commit(job: dict, expected_commit: str, purpose: str) -> None:
    summary = job.get("summary", job)
    actual_commit = summary.get("commitId", "")
    if not isinstance(actual_commit, str) or actual_commit.lower() != expected_commit.lower():
        raise RuntimeError(
            f"Amplify {purpose} resolved commit {actual_commit or 'missing'}, "
            f"expected {expected_commit}."
        )


def retry_source_release(previous: dict, expected_commit: str) -> str:
    previous_job_id = previous.get("jobId")
    if not previous_job_id:
        raise RuntimeError("The previous successful Amplify release has no job ID.")
    previous_commit = previous.get("commitId", "")
    if not isinstance(previous_commit, str) or previous_commit.lower() != expected_commit.lower():
        raise RuntimeError("The rollback source does not match the previous release commit.")
    response = amplify.start_job(
        appId=SOURCE_APP,
        branchName=BRANCH,
        jobType="RETRY",
        jobId=previous_job_id,
        jobReason=f"Rollback to verified Amplify job {previous_job_id}"[:255],
    )
    summary = response.get("jobSummary", {})
    job_id = summary.get("jobId")
    if not job_id:
        raise RuntimeError("Amplify did not return a rollback retry job ID.")
    assert_job_commit(summary, expected_commit, "rollback retry")
    print(f"Started rollback retry job {job_id} from verified job {previous_job_id}.")
    return job_id


def wait_for_job(app_id: str, job_id: str) -> dict:
    deadline = time.monotonic() + JOB_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        response = amplify.get_job(appId=app_id, branchName=BRANCH, jobId=job_id)
        job = response.get("job", {})
        summary = job.get("summary", {})
        status = summary.get("status")
        if status == "SUCCEED":
            print(f"Amplify job {job_id} succeeded.")
            return job
        if status in {"FAILED", "CANCELLED", "CANCELLING"}:
            raise RuntimeError(f"Amplify job {job_id} ended with status {status}.")
        time.sleep(POLL_SECONDS)
    raise TimeoutError(f"Amplify job {job_id} exceeded the release timeout.")


def build_artifact_url(job: dict) -> str:
    for step in job.get("steps", []):
        if step.get("stepName") == "BUILD" and step.get("artifactsUrl"):
            return step["artifactsUrl"]
    raise RuntimeError("Successful source build did not provide its ZIP artifact.")


def deploy_rollback_mirror(source_url: str) -> str:
    response = amplify.start_deployment(
        appId=DOMAIN_APP,
        branchName=BRANCH,
        sourceUrl=source_url,
        sourceUrlType="ZIP",
    )
    summary = response.get("jobSummary", {})
    job_id = summary.get("jobId")
    if not job_id:
        raise RuntimeError("Amplify did not return a mirror deployment job ID.")
    print(f"Started pdaowallet.com rollback deployment job {job_id}.")
    return job_id


def deploy_verified_zip(archive_path: Path, reason: str) -> str:
    print(f"Starting verified ZIP deployment: {reason[:255]}")
    response = amplify.create_deployment(appId=DOMAIN_APP, branchName=BRANCH)
    upload_url = response.get("zipUploadUrl")
    job_id = response.get("jobId")
    if not isinstance(upload_url, str) or not isinstance(job_id, str):
        raise RuntimeError("Amplify did not return a ZIP upload URL and deployment job ID.")

    request = Request(
        upload_url,
        data=archive_path.read_bytes(),
        headers={"Content-Type": "application/zip"},
        method="PUT",
    )
    with urlopen(request, timeout=180) as result:
        if not 200 <= result.status < 300:
            raise RuntimeError(f"Amplify ZIP upload returned HTTP {result.status}.")

    response = amplify.start_deployment(
        appId=DOMAIN_APP,
        branchName=BRANCH,
        jobId=job_id,
    )
    summary = response.get("jobSummary", {})
    if summary.get("jobId") != job_id:
        raise RuntimeError("Amplify started a different deployment than the uploaded ZIP.")
    print(f"Started pdaowallet.com deployment job {job_id} from the verified CI ZIP.")
    return job_id


def verify_candidate_archive(archive_path: Path, manifest_path: Path, commit: str) -> tuple[str, str, dict[str, str]]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("commit") != commit:
        raise RuntimeError("CI release manifest does not match the verified release commit.")
    expected_archive = next(
        (item for item in manifest.get("artifacts", []) if item.get("file") == archive_path.name),
        None,
    )
    archive_digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
    if not expected_archive or expected_archive.get("sha256") != archive_digest:
        raise RuntimeError("Web ZIP digest does not match the CI release manifest.")

    with ZipFile(archive_path) as archive:
        names = set(archive.namelist())
        required = {"pdao-config.js", "index.html", *(item[0] for item in PUBLIC_DISCOVERY_FILES)}
        missing = sorted(required - names)
        if missing:
            raise RuntimeError("Verified web ZIP is missing required release files: " + ", ".join(missing))
        config = archive.read("pdao-config.js")
        index = archive.read("index.html")
        discovery = {
            public_path: hashlib.sha256(archive.read(archive_path)).hexdigest()
            for archive_path, public_path in PUBLIC_DISCOVERY_FILES
        }
    return hashlib.sha256(config).hexdigest(), hashlib.sha256(index).hexdigest(), discovery


def verify_public_content(expected_config: str, expected_index: str, expected_discovery: dict[str, str], commit: str) -> None:
    last_error = "public config has not propagated"
    for attempt in range(1, 13):
        for host in DOMAIN_HOSTS:
            try:
                for path, expected in (
                    ("pdao-config.js", expected_config),
                    ("index.html", expected_index),
                    *expected_discovery.items(),
                ):
                    request = Request(
                        f"{host}/{path}?release={commit}",
                        headers={"Cache-Control": "no-cache"},
                    )
                    with urlopen(request, timeout=20) as response:
                        content = response.read()
                        content_type = response.headers.get("Content-Type", "")
                    actual = hashlib.sha256(content).hexdigest()
                    if actual != expected:
                        last_error = f"{host}/{path} served an unexpected release digest"
                        break
                    if path in expected_discovery and "application/json" not in content_type.lower():
                        last_error = f"{host}/{path} served {content_type or 'no Content-Type'} instead of application/json"
                        break
                else:
                    print(f"Verified {host} serves the exact CI entry page, public configuration, and Descope metadata.")
                    continue
                break
            except (URLError, TimeoutError) as error:
                last_error = f"{host} returned {type(error).__name__}"
                break
        else:
            return
        time.sleep(min(10, attempt))
    raise RuntimeError(f"Public release content verification failed: {last_error}.")


def production_custom_headers(config_path: Path = Path("customHttp.yml")) -> tuple[list[dict], str]:
    config_text = config_path.read_text(encoding="utf-8")
    document = yaml.safe_load(config_text)
    headers = document.get("customHeaders") if isinstance(document, dict) else None
    if not isinstance(headers, list) or not headers:
        raise RuntimeError("customHttp.yml must contain a non-empty customHeaders list.")
    for entry in headers:
        if not isinstance(entry, dict) or not isinstance(entry.get("pattern"), str):
            raise RuntimeError("Every custom header rule must have a string pattern.")
        values = entry.get("headers")
        if not isinstance(values, list) or any(
            not isinstance(item, dict)
            or not isinstance(item.get("key"), str)
            or not isinstance(item.get("value"), str)
            for item in values
        ):
            raise RuntimeError("Every custom header rule must contain key/value header entries.")

    configured = {
        item["key"].lower(): item["value"]
        for entry in headers
        for item in entry["headers"]
    }
    if configured.get("x-frame-options", "").upper() != "SAMEORIGIN":
        raise RuntimeError("Production headers must allow same-origin Help Center frames.")
    if "frame-ancestors 'self'" not in configured.get("content-security-policy", "").lower():
        raise RuntimeError("Production CSP must restrict frames to the same origin.")

    return headers, config_text


def apply_production_custom_headers(config_path: Path = Path("customHttp.yml")) -> None:
    expected_headers, serialized_headers = production_custom_headers(config_path)
    response = amplify.update_app(appId=DOMAIN_APP, customHeaders=serialized_headers)
    actual_headers = response.get("app", {}).get("customHeaders")
    if not isinstance(actual_headers, str):
        raise RuntimeError("Amplify did not return the domain app's saved custom headers.")
    try:
        saved_document = yaml.safe_load(actual_headers)
        if isinstance(saved_document, dict):
            saved_headers = saved_document.get("customHeaders")
        elif isinstance(saved_document, list):
            saved_headers = saved_document
        else:
            saved_headers = None
    except yaml.YAMLError as error:
        raise RuntimeError("Amplify returned custom headers in an unexpected format.") from error
    if saved_headers != expected_headers:
        raise RuntimeError("Amplify did not save the custom headers from the verified source config.")
    print("Saved the verified same-origin security headers to the production domain app.")


def verify_public_help_headers(commit: str) -> None:
    last_error = "Help Center security headers have not propagated"
    for attempt in range(1, 13):
        for host in DOMAIN_HOSTS:
            for path in HELP_DOCUMENT_PATHS:
                try:
                    request = Request(
                        f"{host}{path}?release={commit}",
                        headers={"Cache-Control": "no-cache"},
                    )
                    with urlopen(request, timeout=20) as response:
                        frame_options = response.headers.get("X-Frame-Options", "").strip().lower()
                        content_security_policy = response.headers.get("Content-Security-Policy", "").lower()
                    if frame_options != "sameorigin" or "frame-ancestors 'self'" not in content_security_policy:
                        last_error = f"{host}{path} is still blocking same-origin frames"
                        break
                except (URLError, TimeoutError) as error:
                    last_error = f"{host}{path} returned {type(error).__name__}"
                    break
            else:
                continue
            break
        else:
            print("Verified same-origin framing headers on all four Help Center documents and both production hosts.")
            return
        time.sleep(min(10, attempt))
    raise RuntimeError(f"Public Help Center header verification failed: {last_error}.")


def verify_public_config(expected_digest: str, commit: str) -> None:
    last_error = "public config has not propagated"
    for attempt in range(1, 13):
        for host in DOMAIN_HOSTS:
            try:
                request = Request(
                    f"{host}/pdao-config.js?release={commit}",
                    headers={"Cache-Control": "no-cache"},
                )
                with urlopen(request, timeout=20) as response:
                    content = response.read()
                if hashlib.sha256(content).hexdigest() != expected_digest:
                    last_error = f"{host} served an unexpected public config digest"
                    break
                print(f"Verified {host} serves the previous commit's public runtime configuration.")
            except (URLError, TimeoutError) as error:
                last_error = f"{host} returned {type(error).__name__}"
                break
        else:
            return
        time.sleep(min(10, attempt))
    raise RuntimeError(f"Public runtime configuration verification failed: {last_error}.")


def deploy_commit(commit: str, archive_path: Path, manifest_path: Path, reason: str) -> None:
    expected_config, expected_index, expected_discovery = verify_candidate_archive(archive_path, manifest_path, commit)
    apply_production_custom_headers()
    job_id = deploy_verified_zip(archive_path, reason)
    wait_for_job(DOMAIN_APP, job_id)
    verify_public_content(expected_config, expected_index, expected_discovery, commit)
    verify_public_help_headers(commit)


def rollback_to_previous_release(previous: dict, previous_commit: str) -> None:
    expected_digest, _ = source_config_digest(previous_commit)
    retry_job_id = retry_source_release(previous, previous_commit)
    source_job = wait_for_job(SOURCE_APP, retry_job_id)
    assert_job_commit(source_job, previous_commit, "rollback retry")
    mirror_job_id = deploy_rollback_mirror(
        build_artifact_url(source_job),
    )
    wait_for_job(DOMAIN_APP, mirror_job_id)
    # The previous Amplify source build was produced by the same repository
    # build pipeline; its deployed config is the rollback fingerprint.
    verify_public_config(expected_digest, previous_commit)
    print(f"Restored the production domain app from the successful source job for {previous_commit}.")


def main() -> int:
    commit = os.environ.get("RELEASE_SHA", "")
    if len(commit) != 40 or any(char not in "0123456789abcdefABCDEF" for char in commit):
        raise RuntimeError("RELEASE_SHA must be a full Git commit SHA.")
    current_branch_commit = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], text=True
    ).strip()
    if current_branch_commit != commit:
        raise RuntimeError("Checked out source does not match the verified release commit.")

    archive_path = Path(os.environ.get("PDAO_WEB_ZIP", ""))
    manifest_path = Path(os.environ.get("PDAO_RELEASE_MANIFEST", ""))
    if not archive_path.is_file() or not manifest_path.is_file():
        raise RuntimeError("PDAO_WEB_ZIP and PDAO_RELEASE_MANIFEST must point to the retained CI candidate.")

    previous = list_previous_release()
    previous_commit = previous["commitId"]
    print(f"Previous successful release is {previous.get('jobId')} at {previous_commit}.")
    try:
        deploy_commit(
            commit,
            archive_path,
            manifest_path,
            f"CI-verified PDAO Wallet release {commit}",
        )
    except Exception as error:
        print(
            f"::error::Release failed ({type(error).__name__}: {error}); restoring previous "
            f"commit {previous_commit} to the production domain app.",
            flush=True,
        )
        try:
            rollback_to_previous_release(previous, previous_commit)
        except Exception as rollback_error:
            print(
                f"::error::Automatic rollback also failed "
                f"({type(rollback_error).__name__}: {rollback_error}). "
                "Inspect both Amplify job histories before the next release.",
                flush=True,
            )
        raise error
    print(json.dumps({"releaseSha": commit, "previousSha": previous_commit, "status": "SUCCEED"}))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"Release failed: {type(exc).__name__}.", file=sys.stderr)
        raise
