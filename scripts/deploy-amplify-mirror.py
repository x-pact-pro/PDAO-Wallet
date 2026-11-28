#!/usr/bin/env python3
"""Deploy a verified wallet commit to both Virginia Amplify apps with rollback."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

import boto3


REGION = os.environ.get("AWS_DEFAULT_REGION", "us-east-1")
SOURCE_APP = "d1yr54h1b2l04l"
DOMAIN_APP = "d2iwf2bo6lci0r"
BRANCH = "main"
DOMAIN_HOSTS = ("https://pdaowallet.com", "https://www.pdaowallet.com")
POLL_SECONDS = 15
JOB_TIMEOUT_SECONDS = 30 * 60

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


def start_source_release(commit: str, reason: str) -> str:
    response = amplify.start_job(
        appId=SOURCE_APP,
        branchName=BRANCH,
        jobType="RELEASE",
        commitId=commit,
        commitMessage=reason[:255],
        jobReason=reason[:255],
    )
    summary = response.get("jobSummary", {})
    job_id = summary.get("jobId")
    if not job_id:
        raise RuntimeError("Amplify did not return a source release job ID.")
    print(f"Started source Amplify job {job_id}; checking its resolved source commit.")
    return job_id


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


def deploy_mirror(source_url: str) -> str:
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
    print(f"Started pdaowallet.com mirror deployment job {job_id}.")
    return job_id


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
                actual = hashlib.sha256(content).hexdigest()
                if actual == expected_digest:
                    print(f"Verified {host} serves the commit-pinned public runtime configuration.")
                    continue
                last_error = f"{host} served an unexpected public config digest"
                break
            except (URLError, TimeoutError) as error:
                last_error = f"{host} returned {type(error).__name__}"
                break
        else:
            return
        time.sleep(min(10, attempt))
    raise RuntimeError(f"Public runtime configuration verification failed: {last_error}.")


def deploy_commit(commit: str, reason: str) -> None:
    expected_digest, _ = source_config_digest(commit)
    source_job_id = start_source_release(commit, reason)
    source_job = wait_for_job(SOURCE_APP, source_job_id)
    assert_job_commit(source_job, commit, "source release")
    mirror_job_id = deploy_mirror(build_artifact_url(source_job))
    wait_for_job(DOMAIN_APP, mirror_job_id)
    verify_public_config(expected_digest, commit)


def rollback_to_previous_release(previous: dict, previous_commit: str) -> None:
    expected_digest, _ = source_config_digest(previous_commit)
    retry_job_id = retry_source_release(previous, previous_commit)
    source_job = wait_for_job(SOURCE_APP, retry_job_id)
    assert_job_commit(source_job, previous_commit, "rollback retry")
    mirror_job_id = deploy_mirror(build_artifact_url(source_job))
    wait_for_job(DOMAIN_APP, mirror_job_id)
    verify_public_config(expected_digest, previous_commit)
    print(f"Restored both Amplify apps from the successful source job for {previous_commit}.")


def main() -> int:
    commit = os.environ.get("RELEASE_SHA", "")
    if len(commit) != 40 or any(char not in "0123456789abcdefABCDEF" for char in commit):
        raise RuntimeError("RELEASE_SHA must be a full Git commit SHA.")
    current_branch_commit = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], text=True
    ).strip()
    if current_branch_commit != commit:
        raise RuntimeError("Checked out source does not match the verified release commit.")

    previous = list_previous_release()
    previous_commit = previous["commitId"]
    print(f"Previous successful release is {previous.get('jobId')} at {previous_commit}.")
    try:
        deploy_commit(commit, f"CI-verified PDAO Wallet release {commit}")
    except Exception as error:
        print(
            f"::error::Release failed ({type(error).__name__}); restoring previous "
            f"commit {previous_commit} to both Amplify apps.",
            flush=True,
        )
        try:
            rollback_to_previous_release(previous, previous_commit)
        except Exception as rollback_error:
            print(
                f"::error::Automatic rollback also failed ({type(rollback_error).__name__}). "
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
