#!/usr/bin/env python3
"""Run one clean, repository-scoped GitHub Actions runner container per job."""

from __future__ import annotations

import os
import signal
import subprocess
import tempfile
import time
from pathlib import Path


REPOSITORY = "x-pact-pro/PDAO-Wallet"
REPOSITORY_URL = "https://github.com/x-pact-pro/PDAO-Wallet"
RUNNER_IMAGE = "pdao-wallet-ephemeral-runner:2026-11-28"
RUNNER_NAME = "pdao-wallet-ephemeral"
RUNNER_LABEL = "pdao-wallet-ci"
CONTAINER_NAME = "pdao-wallet-ephemeral-runner"
stopping = False


def stop(_signum: int, _frame: object) -> None:
    global stopping
    stopping = True
    subprocess.run(
        ["docker", "stop", "--time", "10", CONTAINER_NAME],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )


def registration_token() -> str:
    result = subprocess.run(
        [
            "gh",
            "api",
            "--method",
            "POST",
            f"repos/{REPOSITORY}/actions/runners/registration-token",
            "--jq",
            ".token",
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    token = result.stdout.strip()
    if not token or "\n" in token:
        raise RuntimeError("GitHub did not return a usable runner registration token")
    return token


def run_one_job() -> None:
    subprocess.run(
        ["docker", "rm", "--force", CONTAINER_NAME],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    token = registration_token()
    env_file_path: Path | None = None
    try:
        runtime_dir = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
        with tempfile.NamedTemporaryFile(
            mode="w", prefix="pdao-runner-", suffix=".env", dir=runtime_dir, delete=False
        ) as env_file:
            os.chmod(env_file.name, 0o600)
            env_file.write(f"RUNNER_TOKEN={token}\n")
            env_file_path = Path(env_file.name)
        token = ""

        command = [
            "docker",
            "create",
            "--init",
            "--name",
            CONTAINER_NAME,
            "--security-opt=no-new-privileges",
            "--cap-drop=ALL",
            "--pids-limit=2048",
            "--memory=7g",
            "--env-file",
            str(env_file_path),
            "--env",
            f"PDAO_REPOSITORY_URL={REPOSITORY_URL}",
            "--env",
            f"RUNNER_NAME={RUNNER_NAME}",
            "--env",
            f"RUNNER_LABELS={RUNNER_LABEL}",
            RUNNER_IMAGE,
        ]
        subprocess.run(command, check=True, capture_output=True, text=True)
        env_file_path.unlink(missing_ok=True)
        subprocess.run(["docker", "start", "--attach", CONTAINER_NAME], check=False)
        inspect = subprocess.run(
            ["docker", "inspect", "--format", "{{.State.ExitCode}}", CONTAINER_NAME],
            check=True,
            capture_output=True,
            text=True,
        )
        return_code = int(inspect.stdout.strip())
        if return_code != 0 and not stopping:
            print(f"Ephemeral runner exited with status {return_code}; registering a clean runner.")
    finally:
        token = ""
        if env_file_path is not None:
            env_file_path.unlink(missing_ok=True)
        subprocess.run(
            ["docker", "rm", "--force", CONTAINER_NAME],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )


def main() -> None:
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    while not stopping:
        try:
            run_one_job()
        except subprocess.CalledProcessError as error:
            print(f"Runner setup failed with exit status {error.returncode}; retrying in 30 seconds.")
            time.sleep(30)
        except Exception as error:
            print(f"Runner setup failed ({type(error).__name__}); retrying in 30 seconds.")
            time.sleep(30)
        if not stopping:
            time.sleep(3)


if __name__ == "__main__":
    main()
