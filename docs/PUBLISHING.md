# PDAO Wallet release and publishing guide

The automated release sequence is documented in
[ONE-SOURCE-CLIENT-RELEASE.md](ONE-SOURCE-CLIENT-RELEASE.md). It builds all
platform packages from the same reviewed commit, verifies their release
version and digests, deploys the Wallet Lambda and Virginia Amplify apps, then
submits the store packages when protected store credentials are configured.
Use the following manual commands only for local review and recovery.

## Chrome Web Store local review

The current extension source is `platforms/chrome/`; the build output is
`dist-chrome/`. Package that output only; do not use older website-wrapper
packaging examples.

```sh
npm ci
npm run typecheck
npm run build:chrome
cd dist-chrome
zip -9 -r ../PDAO-Wallet-Chrome-1.0.0.zip .
unzip -t ../PDAO-Wallet-Chrome-1.0.0.zip
```

The manifest uses MV3, the `identity` permission, locally packaged application
code, and the PDAO icons. The extension ID is pinned in the manifest. Verify
that the Chrome Web Store accepts the package and preserves this ID before
relying on the corresponding Auth0 callback. The Auth0 SPA client selection
and its exact callback/origin entries remain a release check; never use
wildcards.

Before submission, test installation, update, sign-in, sign-out, wallet import
and creation, and transaction review in a real Chrome profile. Confirm the
store listing describes the identity permission and every network service
accurately. Prepare the required store screenshots and promo artwork; the
public wallet domain and support URL must be verified before listing them.
Submit through the Chrome Web Store Developer Dashboard and track Google's
review result. A successful local package build is not publication approval.

## Android local build and F-Droid

The canonical Android project is `android/`, with application ID
`org.privatedao.wallet`, version and versionCode resolved from the shared
release version, min SDK `26`, target SDK `36`, and compile SDK `36`.

```sh
npm ci
npm run android:sync
cd android
./gradlew :app:assembleRelease :app:bundleRelease
```

The Gradle release build produces an unsigned APK and AAB. For F-Droid, the
repository builds and signs from source after accepting the app; prepare
metadata and a reproducible `fdroiddata` recipe, make the source repository
public, and pass `fdroid lint`, isolated `fdroid build`, and maintainer review.
No F-Droid listing or acceptance is established yet.

For any other Android store, configure an organization-controlled release
keystore through protected signing infrastructure, keep it out of Git and
build artifacts, and verify the resulting signature and upgrade path. Treat
the existing debug APK as a device-test build only.

## AWS Amplify web app

The web SPA is built with `npm run build` and published to the two Virginia
Amplify apps by `amplify-production-release.yml`. Auto-build remains disabled
so the release workflow controls ordering with the content-addressed Wallet
Lambda. Verify each production run before treating a failed deploy as live.

## Evidence to attach to a release

- Reviewed source commit and passing CI run for web, extension, and Android.
- Checksums for the exact ZIP/APK submitted or distributed.
- Chrome profile sign-in and wallet-approval results.
- Android release signature and install/upgrade results, or F-Droid build and
  review state.
- Auth0 callback/origin verification, live Amplify commit, TLS and DNS status.
- Descope client policy and scoped-token acceptance/rejection evidence before
  claiming agent authorization is active.
