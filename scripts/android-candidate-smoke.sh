#!/usr/bin/env bash
set -euo pipefail

apk=android/app/build/outputs/apk/debug/app-debug.apk
package=org.privatedao.wallet

case "${1:-}" in
  check)
    apk="${2:-$apk}"
    node scripts/spr-prover/verify.mjs "${3:-dist}"
    analyzer="$ANDROID_HOME/cmdline-tools/latest/bin/apkanalyzer"
    test "$("$analyzer" manifest application-id "$apk")" = "$package"
    permissions="$("$analyzer" manifest permissions "$apk")"
    for permission in android.permission.RECORD_AUDIO android.permission.MODIFY_AUDIO_SETTINGS; do
      if ! grep -Fxq "$permission" <<<"$permissions"; then
        echo "APK is missing WebView microphone permission $permission" >&2
        exit 1
      fi
    done
    python3 - "$apk" "$package" "${3:-dist}" <<'PY'
import json
import sys
from pathlib import Path
from zipfile import ZipFile

apk, app_id, dist = sys.argv[1:]
dist = Path(dist)
prefix = "assets/public/"
expected = {path.relative_to(dist).as_posix(): path for path in dist.rglob("*") if path.is_file()}
required = {"index.html", "pdao-config.js", "assets/private-dao-card-concept.webp",
            "assets/helius-privacy-icon.svg",
            ".well-known/aws/securityagent-domain-verification.json"}
if not required <= expected.keys():
    raise SystemExit(f"Web build is missing candidate assets: {sorted(required - expected.keys())}")
if expected["assets/helius-privacy-icon.svg"].read_bytes() != Path("public/assets/helius-privacy-icon.svg").read_bytes():
    raise SystemExit("Bundled Helius Privacy icon differs from the reviewed asset")
if len(list(dist.glob("assets/sprPrivateRead.worker-*.js"))) != 1:
    raise SystemExit("Expected the private balance worker in the Android web build")
with ZipFile(apk) as archive:
    if json.loads(archive.read("assets/capacitor.config.json"))["appId"] != app_id:
        raise SystemExit("APK has the wrong Capacitor app ID")
    entries = [item.filename.removeprefix(prefix) for item in archive.infolist()
               if item.filename.startswith(prefix) and not item.is_dir()]
    # Capacitor writes two empty compatibility scripts when there are no Cordova plugins.
    generated = {"cordova.js", "cordova_plugins.js"} - expected.keys()
    extras = set(entries) - expected.keys()
    if len(entries) != len(set(entries)) or expected.keys() - set(entries) or extras - generated:
        raise SystemExit(f"APK asset inventory differs: missing={sorted(expected.keys() - set(entries))}, "
                         f"extra={sorted(set(entries) - expected.keys())}, entries={len(entries)}")
    if any(archive.read(prefix + name) != b"" for name in extras):
        raise SystemExit("Expected empty Capacitor Cordova compatibility scripts")
    for name, path in expected.items():
        if archive.read(prefix + name) != path.read_bytes():
            raise SystemExit(f"APK carries different candidate bytes for {name}")
print(f"APK and Capacitor app ID {app_id}, {len(expected)} matching web assets")
PY
    ;;
  run)
    # Refuse to launch the app anywhere that has an interface besides loopback.
    if [[ "$(ip -o link show | awk -F ': ' '{ print $2 }')" != lo ]]; then
      echo 'Android smoke requires a loopback-only network namespace' >&2
      exit 1
    fi
    export PATH="$ANDROID_HOME/platform-tools:$PATH"
    export ANDROID_SERIAL=emulator-5554
    emulator_log="$RUNNER_TEMP/pdao-candidate-emulator.log"
    adb start-server
    "$ANDROID_HOME/emulator/emulator" -avd pdao-candidate -port 5554 -no-window \
      -no-snapshot -no-boot-anim -no-audio -gpu swiftshader -accel on -cores 2 -memory 2048 \
      >"$emulator_log" 2>&1 &
    emulator_pid=$!
    cleanup() {
      result=$?
      if (( result != 0 )); then
        tail -60 "$emulator_log" >&2
        timeout 5 adb logcat -d -t 120 -b crash >&2 || true
        echo 'Wallet process and Android lifecycle evidence at smoke failure:' >&2
        timeout 5 adb shell pidof "$package" >&2 || true
        timeout 5 adb logcat -b events -d -s am_crash am_anr am_kill am_proc_died lmk_kill_occurred \
          | grep -Ei 'org\.privatedao\.wallet|webview.*sandboxed_process' | tail -20 >&2 || true
        timeout 5 adb logcat -b main -d -s chromium:E \
          | grep -Ei 'renderer process|RenderProcessGone|crash' | tail -12 >&2 || true
      fi
      kill "$emulator_pid" 2>/dev/null || true
      timeout 5 adb kill-server || true
    }
    trap cleanup EXIT

    deadline=$((SECONDS + 240))
    until [[ "$(timeout 3 adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]]; do
      kill -0 "$emulator_pid" 2>/dev/null || { echo 'Android emulator stopped before boot' >&2; exit 1; }
      (( SECONDS < deadline )) || { echo 'Android emulator boot timed out' >&2; exit 1; }
      sleep 2
    done
    adb shell cmd connectivity airplane-mode enable
    adb shell svc wifi disable
    adb shell svc data disable
    test "$(adb shell settings get global airplane_mode_on | tr -d '\r')" = 1
    adb shell input keyevent KEYCODE_WAKEUP
    adb shell wm dismiss-keyguard
    adb install "$apk"
    adb shell pm path "$package" | grep -q '^package:'
    adb logcat -b crash -c
    launch="$(adb shell am start -W -n "$package/.MainActivity")"
    printf '%s\n' "$launch"
    grep -q 'Status: ok' <<<"$launch"
    wallet_pid="$(adb shell pidof "$package" | tr -d '\r')"
    [[ "$wallet_pid" =~ ^[0-9]+$ ]]
    echo "Cold launch wallet PID $wallet_pid"
    PDAO_OFFLINE_EMULATOR_RECOVERY=1 node scripts/android-candidate-smoke.mjs
    test "$(adb shell pidof "$package" | tr -d '\r')" = "$wallet_pid"
    lifecycle="$(adb logcat -b events -d -s am_crash am_anr am_kill am_proc_died)"
    if grep -F ",$wallet_pid,$package," <<<"$lifecycle"; then
      echo 'Android reported a wallet process failure during the smoke' >&2
      exit 1
    fi
    renderer="$(adb logcat --pid="$wallet_pid" -b main -d -s chromium:E)"
    if grep -Ei 'renderer process.*(crash|killed|gone)|RenderProcessGone' <<<"$renderer"; then
      echo 'Android reported a lost wallet renderer during the smoke' >&2
      exit 1
    fi
    crash_log="$(adb logcat -b crash -d)"
    if grep -Fq "$package" <<<"$crash_log"; then
      printf '%s\n' "$crash_log" >&2
      exit 1
    fi
    ;;
  *) echo "Usage: bash $0 check [APK [WEB_DIST]] | run" >&2; exit 2 ;;
esac
