#!/usr/bin/env bash
set -euo pipefail

apk=android/app/build/outputs/apk/debug/app-debug.apk
package=com.pdaowallet
if [[ "${PDAO_ANDROID_QA_INSTALL:-false}" == true ]]; then
  package=com.pdaowallet.qa
fi
activity=com.pdaowallet.MainActivity

case "${1:-}" in
  check)
    apk="${2:-$apk}"
    node scripts/spr-prover/verify.mjs "${3:-dist}"
    analyzer="$ANDROID_HOME/cmdline-tools/latest/bin/apkanalyzer"
    test "$("$analyzer" manifest application-id "$apk")" = "$package"
    permissions="$("$analyzer" manifest permissions "$apk")"
    for permission in android.permission.RECORD_AUDIO android.permission.MODIFY_AUDIO_SETTINGS android.permission.DUMP; do
      if grep -Fxq "$permission" <<<"$permissions"; then
        echo "APK unexpectedly requests unnecessary permission $permission" >&2
        exit 1
      fi
    done
    if ! "$analyzer" manifest print "$apk" | python3 -c '
import sys
import xml.etree.ElementTree as ET

android = "{http://schemas.android.com/apk/res/android}"
root = ET.parse(sys.stdin).getroot()
for intent in root.findall("./queries/intent"):
    actions = {node.get(android + "name") for node in intent.findall("action")}
    data = intent.find("data")
    if ("android.intent.action.VIEW" in actions and data is not None
            and data.get(android + "scheme") == "solanadappstore"
            and data.get(android + "host") == "details"):
        raise SystemExit(0)
print("APK is missing the Solana dApp Store package-visibility query", file=sys.stderr)
raise SystemExit(1)
'; then
      exit 1
    fi
    python3 scripts/android_web_assets.py "$apk" com.pdaowallet "${3:-dist}"
    ;;
  run)
    # The dummy interface has only an unroutable IPv6 /128 for the emulator's
    # localhost modem. Reject real network adapters and any default egress route.
    interfaces="$(ip -o link show | awk -F ': ' '{ print $2 }' | paste -sd , -)"
    if [[ "$interfaces" != "lo,pdao-local" ]] || [[ -n "$(ip route show default; ip -6 route show default)" ]]; then
      echo 'Android smoke requires the isolated loopback and unroutable dummy interface only' >&2
      exit 1
    fi
    getent ahostsv6 ::1 >/dev/null || { echo 'IPv6 loopback unavailable inside isolated emulator namespace' >&2; exit 1; }
    export PATH="$ANDROID_HOME/platform-tools:$PATH"
    export ANDROID_SERIAL=emulator-5554
    emulator_log="$RUNNER_TEMP/pdao-candidate-emulator.log"
    adb start-server
    "$ANDROID_HOME/emulator/emulator" -avd pdao-candidate -port 5554 -no-window \
      -no-snapshot -no-boot-anim -no-audio -gpu swiftshader -accel on -cores 4 -memory 4096 \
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
          | grep -Ei 'com\.pdaowallet|org\.privatedao\.wallet|webview.*sandboxed_process' | tail -20 >&2 || true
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
    # sys.boot_completed may precede SystemUI readiness on a cold API 36 VM.
    # Keep the production smoke strict while allowing the emulator to stabilize.
    adb shell settings put global window_animation_scale 0
    adb shell settings put global transition_animation_scale 0
    adb shell settings put global animator_duration_scale 0
    sleep 15
    adb shell input keyevent KEYCODE_WAKEUP
    adb shell wm dismiss-keyguard
    adb install "$apk"
    adb shell pm path "$package" | grep -q '^package:'
    adb logcat -b crash -c
    adb shell am force-stop "$package"
    adb shell input keyevent KEYCODE_WAKEUP
    adb shell wm dismiss-keyguard
    launch="$(adb shell am start -W -S -n "$package/$activity")"
    printf '%s\n' "$launch"
    grep -q 'Status: ok' <<<"$launch"
    focus_deadline=$((SECONDS + 60))
    until timeout 5 adb shell dumpsys window displays 2>/dev/null | grep -E 'mCurrentFocus=' | grep -Fq "$package"; do
      (( SECONDS < focus_deadline )) || {
        echo 'Wallet activity did not obtain the Android focused window after launch' >&2
        timeout 5 adb shell dumpsys window displays 2>/dev/null | grep -E 'mCurrentFocus=' >&2 || true
        exit 1
      }
      sleep 1
    done
    wallet_pid="$(adb shell pidof "$package" | tr -d '\r')"
    [[ "$wallet_pid" =~ ^[0-9]+$ ]]
    echo "Cold launch wallet PID $wallet_pid"
    node scripts/android-candidate-smoke.mjs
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
