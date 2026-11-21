# PDAO Wallet release and publishing guide

All three artifacts are built from the canonical `x-pact-pro/PDAO-Wallet`
repository. Release the same reviewed commit to each destination and record
the commit and artifact checksums.

## Chrome Web Store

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

## Android and F-Droid

The canonical Android project is `android/`, with application ID
`org.privatedao.wallet`, version `0.1.1` / version code `2`, min SDK `26`,
target SDK `35`, and compile SDK `36`.

```sh
npm ci
npm run android:sync
cd android
./gradlew assembleRelease
```

The current Gradle release build has no release signing configuration, so its
APK is unsigned. Do not distribute it as a signed release. For F-Droid, the
repository builds and signs from source after accepting the app; prepare
metadata and a reproducible `fdroiddata` recipe, make the source repository
public, and pass `fdroid lint`, isolated `fdroid build`, and maintainer review.
No F-Droid listing or acceptance is established yet.

For any other Android store, configure an organization-controlled release
keystore through protected signing infrastructure, keep it out of Git and
build artifacts, and verify the resulting signature and upgrade path. Treat
the existing debug APK as a device-test build only.

## AWS Amplify web app

The web SPA is built with `npm run build` and published to the canonical
Amplify app in `us-east-1` from the reviewed `main` commit. Auto-build is
disabled, so use the repository's documented manual Amplify release job only
after the branch is merged and the production Auth0 app/client settings are
confirmed. Verify the deployed commit and custom-domain TLS/DNS separately;
the current custom domain is not yet proven active.

## Evidence to attach to a release

- Reviewed source commit and passing CI run for web, extension, and Android.
- Checksums for the exact ZIP/APK submitted or distributed.
- Chrome profile sign-in and wallet-approval results.
- Android release signature and install/upgrade results, or F-Droid build and
  review state.
- Auth0 callback/origin verification, live Amplify commit, TLS and DNS status.
- Descope client policy and scoped-token acceptance/rejection evidence before
  claiming agent authorization is active.
