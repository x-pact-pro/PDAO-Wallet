#!/usr/bin/env python3
"""Deploy a verified CI ZIP, retaining the actual domain release for rollback."""

from __future__ import annotations

import hashlib
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from contextlib import contextmanager
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import URLError
from urllib.parse import unquote, urljoin, urlsplit
from urllib.request import Request, urlopen
from zipfile import ZipFile

import boto3
import yaml


REGION = os.environ.get("AWS_DEFAULT_REGION", "us-east-1")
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
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
ACTIVE_JOB_STATES = {"CREATED", "PENDING", "PROVISIONING", "RUNNING", "CANCELLING"}
PREFLIGHT_BUDGET_SECONDS = 10 * 60
CANDIDATE_BUDGET_SECONDS = 35 * 60
RECOVERY_BUDGET_SECONDS = 40 * 60
CLEANUP_BUDGET_SECONDS = 5 * 60
PUBLIC_DISCOVERY_FILES = (
    (".well-known/poppy.json", ".well-known/poppy.json"),
    (".well-known/poppy-0.3.json", ".well-known/poppy-0.3.json"),
    (".well-known/oauth-protected-resource.json", ".well-known/oauth-protected-resource"),
)

amplify = boto3.client("amplify", region_name=REGION)


@dataclass(frozen=True)
class RollbackRelease:
    job_id: str
    archive_path: Path
    archive_digest: str
    custom_headers: str
    fingerprints: tuple[str, str, dict[str, str]]


@dataclass
class DeploymentAttempt:
    # Set before each request: a lost response does not prove no mutation.
    headers_requested: bool = False
    job_id: str | None = None
    start_requested: bool = False
    create_requested: bool = False


class PhaseDeadlineExceeded(RuntimeError):
    pass


@contextmanager
def phase_budget(seconds: int):
    """Bound whole phases, including SDK retries and repeated HTTP reads (Linux CI)."""
    def expired(*_):
        raise PhaseDeadlineExceeded("Deployment phase exhausted its wall-clock budget.")
    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def list_previous_release() -> dict:
    token = None
    jobs = []
    while True:
        request = {"appId": DOMAIN_APP, "branchName": BRANCH, "maxResults": 50}
        if token:
            request["nextToken"] = token
        page = amplify.list_jobs(**request)
        jobs.extend(page.get("jobSummaries", []))
        token = page.get("nextToken")
        if not token:
            break
    if any(job.get("status") in ACTIVE_JOB_STATES for job in jobs):
        raise RuntimeError("Another domain deployment is active; refusing to race it.")
    successful = [job for job in jobs if job.get("status") == "SUCCEED"]
    if not successful or any(not job.get("startTime") or not job.get("jobId") for job in successful):
        raise RuntimeError("No complete successful domain release exists for rollback.")
    # Manual domain jobs need not have a commitId. Never substitute source-app history.
    return max(successful, key=lambda job: job["startTime"])


def current_custom_headers() -> str:
    app = amplify.get_app(appId=DOMAIN_APP).get("app", {})
    headers = app.get("customHeaders", "")
    if app.get("appId") != DOMAIN_APP or not isinstance(headers, str):
        raise RuntimeError("Cannot retain the domain app's current custom headers.")
    return headers


def capture_previous_release(archive_path: Path) -> RollbackRelease:
    previous = list_previous_release()
    job_id = previous["jobId"]
    headers = current_custom_headers()
    job = amplify.get_job(appId=DOMAIN_APP, branchName=BRANCH, jobId=job_id).get("job", {})
    if job.get("summary", {}).get("jobId") != job_id or job.get("summary", {}).get("status") != "SUCCEED":
        raise RuntimeError("The rollback domain job is no longer a successful release.")
    artifact_url = next((step.get("artifactsUrl") for step in job.get("steps", [])
                         if step.get("stepName") == "DEPLOY" and step.get("status") == "SUCCEED"), None)
    if not isinstance(artifact_url, str) or not artifact_url.startswith("https://"):
        raise RuntimeError("The successful domain deployment has no downloadable ZIP artifact.")
    # Retain the bytes before production changes; do not depend on a signed URL
    # still working during recovery. Never log that URL.
    total = 0
    with urlopen(artifact_url, timeout=180) as response, archive_path.open("xb") as output:
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > MAX_ARCHIVE_BYTES:
                raise RuntimeError("The retained domain artifact exceeds the ZIP size limit.")
            output.write(chunk)
    fingerprints = archive_fingerprints(archive_path)
    verify_public_content(*fingerprints, f"baseline-{job_id}")
    verify_public_help_headers(f"baseline-{job_id}")
    if list_previous_release()["jobId"] != job_id or current_custom_headers() != headers:
        raise RuntimeError("The domain release changed while preparing rollback; retry from the new baseline.")
    digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
    print(json.dumps({"previousDomainJob": job_id, "previousWebSha256": digest}))
    return RollbackRelease(job_id, archive_path, digest, headers, fingerprints)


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


def deploy_verified_zip(archive_path: Path, reason: str, attempt: DeploymentAttempt | None = None, before_start=None) -> str:
    print(f"Starting verified ZIP deployment: {reason[:255]}")
    if attempt is not None:
        attempt.create_requested = True
    response = amplify.create_deployment(appId=DOMAIN_APP, branchName=BRANCH)
    upload_url = response.get("zipUploadUrl")
    job_id = response.get("jobId")
    if not isinstance(upload_url, str) or not isinstance(job_id, str):
        raise RuntimeError("Amplify did not return a ZIP upload URL and deployment job ID.")
    if attempt is not None:
        attempt.job_id = job_id

    request = Request(
        upload_url,
        data=archive_path.read_bytes(),
        headers={"Content-Type": "application/zip"},
        method="PUT",
    )
    with urlopen(request, timeout=180) as result:
        if not 200 <= result.status < 300:
            raise RuntimeError(f"Amplify ZIP upload returned HTTP {result.status}.")

    # Prepare the ZIP before changing headers: a lost CreateDeployment response
    # leaves production untouched and must not launch a competing recovery job.
    if before_start is not None:
        before_start()
    if attempt is not None:
        attempt.start_requested = True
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

    return archive_fingerprints(archive_path)


class EntryAssets(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.paths: dict[str, str] = {}

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        path = attributes.get("src") if tag == "script" else attributes.get("href")
        if tag == "link" and not {"stylesheet", "modulepreload"}.intersection((attributes.get("rel") or "").split()):
            return
        if tag in {"script", "link"} and path:
            parsed = urlsplit(urljoin(DOMAIN_HOSTS[0] + "/", path))
            if parsed.scheme == "https" and parsed.netloc in {urlsplit(host).netloc for host in DOMAIN_HOSTS}:
                public_path = parsed.path.lstrip("/")
                self.paths[public_path] = unquote(public_path)


def archive_fingerprints(archive_path: Path) -> tuple[str, str, dict[str, str]]:
    with ZipFile(archive_path) as archive:
        names = set(archive.namelist())
        if len(names) != len(archive.namelist()):
            raise RuntimeError("Release ZIP contains ambiguous duplicate paths.")
        if sum(item.file_size for item in archive.infolist()) > MAX_ARCHIVE_BYTES:
            raise RuntimeError("Expanded release ZIP exceeds the size limit.")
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
        entry_assets = EntryAssets()
        entry_assets.feed(index.decode("utf-8"))
        for public_path, member in sorted(entry_assets.paths.items()):
            if member not in names:
                raise RuntimeError("Release ZIP is missing an entry asset: " + member)
            discovery[public_path] = hashlib.sha256(archive.read(member)).hexdigest()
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
                    if path in {item[1] for item in PUBLIC_DISCOVERY_FILES} and "application/json" not in content_type.lower():
                        last_error = f"{host}/{path} served {content_type or 'no Content-Type'} instead of application/json"
                        break
                else:
                    print(f"Verified {host} serves the retained entry, boot assets, public configuration, and discovery metadata.")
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
    supply_headers = next(
        (entry["headers"] for entry in headers if entry["pattern"] == "api/supply/*.txt"),
        None,
    )
    if not supply_headers or not any(
        item["key"].lower() == "content-type"
        and item["value"].lower() == "text/plain; charset=utf-8"
        for item in supply_headers
    ):
        raise RuntimeError("Production supply endpoints must declare UTF-8 plain-text responses.")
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


def deploy_commit(commit: str, archive_path: Path, manifest_path: Path, reason: str, attempt: DeploymentAttempt) -> None:
    expected_config, expected_index, expected_discovery = verify_candidate_archive(archive_path, manifest_path, commit)
    def apply_headers():
        attempt.headers_requested = True
        apply_production_custom_headers()
    job_id = deploy_verified_zip(archive_path, reason, attempt, before_start=apply_headers)
    wait_for_job(DOMAIN_APP, job_id)
    verify_public_content(expected_config, expected_index, expected_discovery, commit)
    verify_public_help_headers(commit)


def ambiguous_aws_response(error: Exception, *, throttling: bool = False) -> bool:
    """Retry transport/5xx failures, never reinterpret a definitive 4xx rejection."""
    response = getattr(error, "response", {})
    status = response.get("ResponseMetadata", {}).get("HTTPStatusCode") if isinstance(response, dict) else None
    code = response.get("Error", {}).get("Code") if isinstance(response, dict) else None
    if throttling and code in {
        "Throttling", "ThrottlingException", "ThrottledException",
        "RequestThrottledException", "RequestLimitExceeded", "TooManyRequestsException",
        "LimitExceededException", "SlowDown",
    }:
        return True
    if isinstance(status, int):
        return status >= 500 or (throttling and status == 429)
    if isinstance(error, (TimeoutError, ConnectionError, URLError)):
        return True
    # Match SDK base classes, including subclasses such as SSLError,
    # ProxyConnectionError and ResponseStreamingError. IncompleteReadError
    # separately inherits BotoCoreError. Avoid treating validation/credential
    # errors (other BotoCoreError subclasses) as an accepted start request.
    return any(base.__module__ == "botocore.exceptions" and base.__name__ in {
        "ConnectionError", "HTTPClientError", "IncompleteReadError",
    } for base in type(error).__mro__)


def domain_job_status(job_id: str) -> str:
    summary = amplify.get_job(appId=DOMAIN_APP, branchName=BRANCH, jobId=job_id).get("job", {}).get("summary", {})
    if summary.get("jobId") != job_id:
        raise RuntimeError("Cannot confirm the deployment's status before rollback.")
    status = summary.get("status")
    if status not in ACTIVE_JOB_STATES | {"SUCCEED", "FAILED", "CANCELLED"}:
        raise RuntimeError("Unknown candidate deployment state; rollback requires a terminal job.")
    return status


def stop_candidate_deployment(attempt: DeploymentAttempt) -> None:
    if not attempt.job_id:
        if not attempt.start_requested:
            return
        raise RuntimeError("Cannot establish which candidate deployment must stop before rollback.")
    deadline = time.monotonic() + 5 * 60
    stop_requested = False
    while time.monotonic() < deadline:
        status = domain_job_status(attempt.job_id)
        if status in {"SUCCEED", "FAILED", "CANCELLED"}:
            return
        if not stop_requested and status != "CANCELLING":
            try:
                amplify.stop_job(appId=DOMAIN_APP, branchName=BRANCH, jobId=attempt.job_id)
                stop_requested = True
            except PhaseDeadlineExceeded:
                raise
            except Exception as error:
                # Completion may race StopJob, or its successful response may
                # be lost. Reconcile the known job before deciding recovery is unsafe.
                reconciled = domain_job_status(attempt.job_id)
                if reconciled in {"SUCCEED", "FAILED", "CANCELLED"}:
                    return
                if reconciled == "CANCELLING":
                    stop_requested = True
                elif not ambiguous_aws_response(error, throttling=True):
                    raise RuntimeError("AWS rejected the stop request and the deployment is still active.") from error
                # A transient error with an active job is retried after the
                # polling delay, under the same overall cancellation deadline.
        time.sleep(POLL_SECONDS)
    raise TimeoutError("Candidate deployment has not stopped; refusing a competing rollback.")


def restore_custom_headers(serialized: str) -> None:
    response = amplify.update_app(appId=DOMAIN_APP, customHeaders=serialized)
    actual = response.get("app", {}).get("customHeaders")
    def normalized(value):
        document = yaml.safe_load(value)
        return document.get("customHeaders") if isinstance(document, dict) else document
    if not isinstance(actual, str) or normalized(actual) != normalized(serialized):
        raise RuntimeError("Amplify did not restore the retained custom headers.")


def rollback_to_previous_release(previous: RollbackRelease, attempt: DeploymentAttempt) -> None:
    recovery = DeploymentAttempt()
    try:
        with phase_budget(RECOVERY_BUDGET_SECONDS):
            stop_candidate_deployment(attempt)
            if hashlib.sha256(previous.archive_path.read_bytes()).hexdigest() != previous.archive_digest:
                raise RuntimeError("Retained rollback ZIP changed after baseline verification.")
            restore_custom_headers(previous.custom_headers)
            try:
                job_id = deploy_verified_zip(previous.archive_path, f"Restore domain job {previous.job_id}", recovery)
            except PhaseDeadlineExceeded:
                raise
            except Exception as error:
                if not recovery.start_requested or not recovery.job_id or not ambiguous_aws_response(error):
                    raise
                # No second StartDeployment: follow the uploaded job whose
                # start response was lost, and still require all public checks.
                job_id = recovery.job_id
            wait_for_job(DOMAIN_APP, job_id)
            verify_public_content(*previous.fingerprints, f"rollback-{job_id}")
            verify_public_help_headers(f"rollback-{job_id}")
    except Exception:
        print(f"Recovery deployment job: {recovery.job_id or 'creation unacknowledged'}.", flush=True)
        with phase_budget(CLEANUP_BUDGET_SECONDS):
            stop_candidate_deployment(recovery)
        raise
    print(f"Restored the exact ZIP and custom headers retained from domain job {previous.job_id}.")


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

    # Reject bad inputs before touching cloud settings or invoking rollback.
    verify_candidate_archive(archive_path, manifest_path, commit)
    production_custom_headers()
    with tempfile.TemporaryDirectory(prefix="pdao-amplify-rollback-") as directory:
        with phase_budget(PREFLIGHT_BUDGET_SECONDS):
            previous = capture_previous_release(Path(directory) / "web.zip")
        attempt = DeploymentAttempt()
        try:
            with phase_budget(CANDIDATE_BUDGET_SECONDS):
                deploy_commit(commit, archive_path, manifest_path, f"CI-verified PDAO Wallet release {commit}", attempt)
        except Exception as error:
            print(
                f"::error::Release failed ({type(error).__name__}); "
                f"recovery baseline is domain job {previous.job_id}.",
                flush=True,
            )
            if attempt.headers_requested:
                try:
                    rollback_to_previous_release(previous, attempt)
                except Exception as rollback_error:
                    print(
                        f"::error::Automatic rollback failed ({type(rollback_error).__name__}). "
                        f"Inspect domain jobs {attempt.job_id} and {previous.job_id} before the next release.",
                        flush=True,
                    )
                    raise RuntimeError("Release and automatic recovery failed; manual recovery is required.") from rollback_error
            else:
                with phase_budget(CLEANUP_BUDGET_SECONDS):
                    stop_candidate_deployment(attempt)
                if attempt.create_requested and not attempt.job_id:
                    print("::error::Deployment creation was not acknowledged. Production was not changed; inspect domain history before retrying.")
            raise
        print(json.dumps({"releaseSha": commit, "previousDomainJob": previous.job_id,
                          "previousWebSha256": previous.archive_digest, "status": "SUCCEED"}))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"Release failed: {type(exc).__name__}.", file=sys.stderr)
        raise
