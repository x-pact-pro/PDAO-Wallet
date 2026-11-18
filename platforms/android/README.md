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

The repository has an MIT license at its root. The Android app is a WebView
container around the locally bundled wallet UI, with native screen protection,
an Auth0 return link, and an external-browser boundary. The complete upstream
source must be publicly accessible before an official F-Droid submission.

An F-Droid build must reproduce the UI bundle from the checked-in React source
and the pinned npm lockfile, then build the Android package from source. The
current Gradle `assembleRelease` task succeeds locally, but the F-Droid build
recipe has not yet been run in fdroidserver's isolated build environment. The
app also depends on external wallet, market, identity, and agent services; list
those dependencies clearly and expect F-Droid maintainers to review the app's
native value and privacy behavior. No F-Droid listing or approval is claimed.

F-Droid builds and signs the APK it distributes. Keep the `applicationId`
stable after the first listing; this project uses
`org.privatedao.wallet.mobile`.
