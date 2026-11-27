# Isolated Android USB voice QA

This builds a **debug QA artifact**, using the same application ID and existing
native Auth0 configuration. It does not activate the normal release, create an
identity, install a certificate on the phone, deploy a service or invoke a model.
No helper in this directory runs adb.

## Build and inspect

Use the installed Node.js 24.10.0, JDK 21 and Android SDK. The build helper snapshots
the current source into a private `/tmp/pdao-voice-usb-qa-*` directory and uses
the installed lockfile dependencies and offline Gradle cache. It never edits
shared `dist`, Android assets, Gradle files, MainActivity or runtime config.

```sh
PATH=/home/x-pact/PrivateDAO-TOOLS/bin:$PATH \
  PDAO_VOICE_ANDROID_USB_QA=1 node scripts/voice-usb-qa/build.mjs
python3 scripts/voice-usb-qa/inspect-apk.py /tmp/pdao-voice-usb-qa-PRINTED-DIRECTORY
```

The directory contains the APK, exact source hashes, build log, artifact
metadata and **AFTER-TOUR-COMMANDS.txt**. Private CA and TLS leaf keys stay in
`certificates/` with restricted permissions. Only the public CA enters
`app/src/debug/res/raw/`. The generated certificates expire after two days;
rebuild to rotate them. Never publish this directory or copy its private keys.

The debug resource overlay trusts that CA for **localhost only**, without
subdomains or a broad `debug-overrides`/user-CA rule. Other hosts use Android
system anchors. This QA overlay preserves the ordinary source's existing
**127.0.0.1-only** mobile-wallet-adapter cleartext exception. It adds no cleartext
host; voice at localhost:9443 requires TLS. Use this artifact for voice QA, not
evidence that all wallet-provider transports were qualified. No SSL-error bypass
or WebView trust-all code is introduced.

The JS origin exception additionally requires all of:

- explicit `voice-usb-qa` build mode;
- the isolated configuration's `PDAO_VOICE_USB_QA=enabled` compile constant;
- the native Android platform and page origin `https://localhost`;
- the exact voice origin `https://localhost:9443`.

The ordinary release stays pinned to `https://voice.privatedao.org`. Runtime
config alone cannot opt a production build into this exception. The normal
Vite config is not modified by this helper. A staging init script rejects
release Gradle tasks. APK inspection also requires the production Auth0
custom-domain callback and rejects the tenant hostname in the packaged
manifest or runtime configuration.

## After the user tour

Do not install or run reverse-port commands while the user is demonstrating
the phone. The prepared commands intentionally contain a `SERIAL` placeholder.
No uninstall, data wipe or broad network change is included.

1. Start the existing **real** gateway launcher with
   `PDAO_VOICE_ANDROID_USB_QA=1 node scripts/dev-voice.mjs`. Its separate owner
   enables exact native `https://localhost` alongside the ordinary localhost
   web QA origin. Real Auth0 verification, quota and AWS provider access remain.
2. Start `PDAO_VOICE_ANDROID_USB_QA=1 node scripts/voice-usb-qa/proxy.mjs
   /tmp/pdao-voice-usb-qa-PRINTED-DIRECTORY/certificates`.
3. After the tour, select the authorized USB device and run the prepared
   `adb -s SERIAL reverse tcp:9443 tcp:9443` and `install -r` commands.
   A signing mismatch must stop the update; do not uninstall a wallet to bypass it.
4. Open the packaged app normally. The user completes its existing native Auth0
   flow and explicitly selects Talk. Do not export/paste a token, mint a fixture
   JWT, or register a user through a helper. Native API audience verification
   still happens in the real gateway.
5. Verify both spoken turns, interruption and Stop on-device. The packaged
   localhost overlay is only TLS wiring; it is not identity, permission, provider
   availability or audio acceptance evidence.

The HTTPS proxy listens **only on host 127.0.0.1:9443** and forwards only exact
ticket and voice paths to the real gateway on **127.0.0.1:8787**. Android traffic
is TLS. The host-only proxy/gateway hop uses the gateway's existing local HTTP
listener. Origin, bearer and one-time WebSocket protocols are preserved; no
request/header/body logs are written. The proxy accepts no alternate host or
remote upstream. Android's trust configuration is host scoped; the JS and proxy
checks provide the exact port restriction.

After QA, remove only the reverse mapping (`adb -s SERIAL reverse --remove
tcp:9443`), stop the two host services and remove the private staging directory
when its evidence is no longer needed. Return to the standard artifact through
the normal owner's installation procedure.

## Focused checks and limitations

```sh
node --test scripts/voice-usb-qa/*.test.mjs
./node_modules/.bin/vitest run src/lib/voiceUsbQa.test.ts src/AssistantVoice.test.tsx
```

The TLS test uses fresh certificates and a loopback-only synthetic transport
fixture. It rejects absent trust, wrong host and wrong origin, preserves identity
headers, and returns binary PCM unchanged. It does not authenticate a real user
or call Nova. APK inspection checks the effective compiled manifest/resources,
same native callback, generated public CA, no generated private keys, QA config
and debug APK signature. A real phone's clock, microphone permission, Auth0
callback, TLS acceptance, reverse mapping and signed-in Nova conversation require
the separate post-tour acceptance.
