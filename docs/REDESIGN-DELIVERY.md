# Wallet redesign delivery

> Historical delivery record from the earlier redesign baseline. Its URLs,
> paths, and release evidence describe that snapshot only; use
> `RELEASE-READINESS.md`, `SOURCE-OF-TRUTH.md`, and `PUBLISHING.md` for the
> current consolidated release state.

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
- The welcome screen loads before the wallet workspace. The workspace, markets,
  trading, and wallet SDK code split into on-demand bundles; blockchain SDKs
  load only when a wallet action needs them. The former monolithic entry bundle
  was about 1.25 MB raw; the optimized entry bundle is about 199 KB raw.

## Verification performed

- `npm run typecheck` — passed with Node 26.
- `npm test` — 7 files and 43 tests passed.
- `npm run build` — passed; optimized entry bundle is about 199 KB raw
  (~63 KB gzip), with wallet and feature bundles loaded on demand.
- `npm run build:chrome` — passed.
- `npm run build:android-ui` — passed.
- `./gradlew assembleDebug --offline` — passed with Gradle 8.13 and Android
  SDK Platform 35. APK signature verified with `apksigner`; package metadata
  verified with `aapt`.
- `./gradlew assembleRelease` — passed after allowing Gradle to fetch the
  missing Android Lint dependency. It produced `app-release-unsigned.apk`;
  this is not a user-installable signed release. F-Droid builds and signs its
  own APK from reviewed source.
- Added upstream Android listing text, changelog, icon, and a phone screenshot
  under `fastlane/metadata/android/en-US/`.
- Captured desktop and 390 × 844 mobile welcome-screen screenshots in
  headless Chrome. No Android emulator or device was connected, so native
  runtime and interactive sign-in remain unverified.
- Headless Chrome verified the welcome-to-portfolio transition with no page
  exceptions. Live deployment HTML and its 199 KB entry bundle were fetched;
  the bundle contains the new welcome and lazy-loading UI.
- `git diff --check` — passed.

## Distribution status

Web release: optimized startup commit `0be60a6` is on `main`. Amplify job 115
completed BUILD, DEPLOY, and VERIFY successfully. `https://wallet.privatedao.org/`
returned HTTP 200 and serves the optimized welcome bundle.

Local artifacts are in `~/Desktop/PDAO-WALLET-RELEASE/`:

- `PDAO-Wallet-Chrome.zip` — unpacked-install package, not a Chrome Web Store
  listing. Authenticated login and wallet flows still need a loaded-extension
  profile for end-to-end verification.
- `PDAO-Wallet-Android-debug-optimized.apk` — debug-signed install package,
  not release signed. Interactive Android behavior needs device or emulator
  verification.

F-Droid submission is not complete. The source repository is private; the
project already has an MIT license. The Gradle release task passes, but the
fdroidserver isolated build recipe, Android device QA, and maintainer review
remain. F-Droid also evaluates third-party services and native value for apps
that wrap websites. The debug APK is a device-testing artifact, not an F-Droid
submission.
