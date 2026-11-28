#!/usr/bin/env python3
"""Accept Android SDK license prompts for the pinned CI SDK root."""

from __future__ import annotations

import argparse
import subprocess
import threading
import time


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--sdkmanager", required=True)
    parser.add_argument("--sdk-root", required=True)
    args = parser.parse_args()

    process = subprocess.Popen(
        [args.sdkmanager, f"--sdk_root={args.sdk_root}", "--licenses"],
        stdin=subprocess.PIPE,
    )

    def answer_prompts() -> None:
        assert process.stdin is not None
        try:
            while process.poll() is None:
                # Keep input pending while sdkmanager loads remote package
                # metadata. Its license prompt can arrive much later.
                process.stdin.write(b"y\n")
                process.stdin.flush()
                time.sleep(0.05)
        except (BrokenPipeError, OSError):
            pass

    responder = threading.Thread(target=answer_prompts, daemon=True)
    responder.start()
    result = process.wait()
    responder.join(timeout=1)
    return result


if __name__ == "__main__":
    raise SystemExit(main())
