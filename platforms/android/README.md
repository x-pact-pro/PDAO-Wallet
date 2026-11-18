# Android wallet application

This is a locally packaged Android WebView application, separate from the
existing TWA starter. Its React UI is built into the APK; it does not use the
production website as its app content. Android serves the packaged assets from
`https://appassets.androidplatform.net` through a strict local asset handler.
External HTTPS links open in the system browser. File/content access,
mixed-content loading, third-party cookies, backups, and screenshots are
disabled. There is no JavaScript bridge exposing wallet keys or native storage.

## Build

Requirements: Node 26, JDK 17+, Android SDK Platform 35, and the checked-in
Gradle 8.13 wrapper. From the repository root:

```sh
npm ci
npm run typecheck
npm test
npm run build:android-ui
cd platforms/android
./gradlew assembleDebug
```

The debug APK is written to
`app/build/outputs/apk/debug/app-debug.apk`. A debug build is for local
installation and review; it is not a release-signed or F-Droid-ready package.

The Auth0 application has the exact callback
`org.privatedao.wallet.mobile://auth/callback` and origin
`https://appassets.androidplatform.net` registered. Tokens are memory-only.
Interactive sign-in, transaction review/signing, and other device behavior
still require verification on a physical Android device or emulator.

## F-Droid release status

This repository is private and currently has no declared project license.
F-Droid distribution requires a public source repository, an appropriate
license, release signing, dependency/license review, reproducible build
metadata, device QA, and F-Droid's own inclusion review. None of those steps is
implied by producing the debug APK. Do not describe this project as listed or
approved by F-Droid until its review and publication are complete.
