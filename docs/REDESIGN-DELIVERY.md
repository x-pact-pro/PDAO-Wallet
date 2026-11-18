# Wallet redesign delivery

Source baseline: fresh clone of `x-pact-pro/PDAO-Wallet`, starting at
`8ff693d`. The changes in this delivery are based on that checkout.

## Design direction

Midnight navy #090f1c, blue slate #23354d, champagne #c9b786,
platinum #edf0f5, muted steel #a4afbf, market mint #70e5cf. The welcome
screen uses a quiet three-step introduction with keyboard navigation and
reduced-motion support. Wallet tasks use generous spacing; market information
uses tighter, readable rows with live sourced prices and clear unavailable
states.

## Implemented

- Updated portfolio, payment, market, service, bot, navigation, and welcome
  interfaces for desktop and mobile.
- Market cards use live CoinGecko data; removed fabricated price movement and
  irrelevant hard-coded treasury addresses.
- Wallet vault values are encrypted locally with PBKDF2 and AES-GCM; the
  passphrase remains in memory and local storage contains ciphertext only.
- Replaced inaccurate backup and autonomous trading claims with disclosures
  that match the implemented behavior.
- Added privacy and terms disclosure surfaces.
- Added a Chrome MV3 package and a separate Android WebView application.
- Registered the Chrome extension and Android callback/origins in the existing
  Auth0 SPA application. The main wallet SPA's Auth0 setting and pinned API/RPC
  endpoints were not changed.
- Android debug APK built against API 35 and signed with the standard debug
  key. Chrome package and APK are available in the local release folder noted
  in the delivery handoff.

## Verification performed

- `npm run typecheck` — passed with Node 26.
- `npm test` — 7 files and 43 tests passed.
- `npm run build` — passed; Vite reports a large JavaScript chunk (~1.25 MB,
  ~411 KB gzip), which is a follow-up performance improvement.
- `npm run build:chrome` — passed.
- `npm run build:android-ui` — passed.
- `./gradlew assembleDebug --offline` — passed with Gradle 8.13 and Android
  SDK Platform 35. APK signature verified with `apksigner`; package metadata
  verified with `aapt`.
- Captured desktop and 390 × 844 mobile welcome-screen screenshots in
  headless Chrome. No Android emulator or device was connected, so native
  runtime and interactive sign-in remain unverified.
- `git diff --check` — passed.

## Distribution status

Web release: commit `c702c71` was pushed to `main`. Amplify job 114 completed
BUILD, DEPLOY, and VERIFY successfully; `https://wallet.privatedao.org/`
returned HTTP 200 and rendered the new welcome screen in headless Chrome.

Local artifacts are in `~/Desktop/PDAO-WALLET-RELEASE/`:

- `PDAO-Wallet-Chrome.zip` — unpacked-install package, not a Chrome Web Store
  listing. Authenticated login and wallet flows still need a loaded-extension
  profile for end-to-end verification.
- `PDAO-Wallet-Android-debug.apk` — debug-signed install package, not release
  signed. Interactive Android behavior needs device or emulator verification.

F-Droid release still requires a public source repository, an appropriate
project license, release signing, dependency/license review, reproducible build
metadata, device QA, and F-Droid review. The source repository is private, and
this work does not make it public or claim F-Droid approval/listing.
