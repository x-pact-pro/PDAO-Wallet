# PDAO Wallet publishing runbook

## Chrome Web Store

### Prepare the package

```bash
cd extension
test -f manifest.json
test -f popup.html
test -f popup.css
test -f icon-128.png
rm -f ../PDAO-Wallet-Chrome-0.3.0.zip
zip -9 -r ../PDAO-Wallet-Chrome-0.3.0.zip manifest.json popup.html popup.css icon-128.png README.md
unzip -t ../PDAO-Wallet-Chrome-0.3.0.zip
```

### First submission

1. Enable two-step verification on the publisher Google account.
2. Register the developer account and pay Google's one-time registration fee.
3. Open Chrome Web Store Developer Dashboard and select **New item**.
4. Upload `PDAO-Wallet-Chrome-0.3.0.zip`.
5. Set category to **Productivity** or **Finance**, language to English and the supported regions.
6. Use the single-purpose statement: `Open the verified PDAO Wallet Mainnet web application.`
7. Upload a 128×128 icon, 440×280 small promo tile, and at least one 1280×800 or 640×400 screenshot.
8. Enter `https://wallet.privatedao.org` as homepage and `https://privatedao.org` as support site.
9. In Privacy, disclose zero extension permissions and zero extension-side data collection. Link the hosted application's privacy policy.
10. Save draft, run the automated checks, then submit for review. The first item must be created manually; later versions may use Chrome Web Store API v2.

### Updates with API v2

1. Increment `version` in `manifest.json` and rebuild the ZIP.
2. Enable Chrome Web Store API in a Google Cloud project.
3. Obtain OAuth credentials with `https://www.googleapis.com/auth/chromewebstore`.
4. Upload to `POST https://chromewebstore.googleapis.com/upload/v2/publishers/PUBLISHER_ID/items/EXTENSION_ID:upload` with the ZIP as the request body.
5. Poll `:fetchStatus`, then call `:publish` and poll review status.

## F-Droid

The Android application is at `platforms/android` and has application ID
`org.privatedao.wallet.mobile`. It packages the React interface locally in a
WebView; native code applies `FLAG_SECURE`, routes the Auth0 callback, and
opens external HTTPS links in the system browser. The root `LICENSE` is MIT.

An unsigned Android release APK builds locally with:

```sh
npm ci
npm run build:android-ui
cd platforms/android
ANDROID_HOME=/usr/lib/android-sdk ./gradlew assembleRelease
```

F-Droid readiness is not established by this local build. The Gradle release
build passed, but the app has not yet been built through `fdroidserver` in an
isolated environment, and no device QA or maintainer review has occurred. The
official repository requires publicly accessible current source, FOSS code and
assets, a buildable source package, and metadata; reviewers also evaluate
privacy, service dependencies, and native value for apps that wrap websites.
The project source repository is currently private. The official F-Droid
inclusion policy permits WebView apps only when they provide native features
or enhancements and otherwise meet review requirements; inclusion is decided
by maintainers.

Before submission:

1. Make the source repository public and tag a release matching Android's
   `versionName` and `versionCode` (`1.0.0`, `1`).
2. Add F-Droid upstream listing metadata and screenshots, and document all
   third-party services and assets.
3. Add and validate a `fdroiddata` build recipe that runs the web UI build from
   the npm lockfile and then builds the Android package. Confirm that it works
   in the official isolated build environment.
4. Run `fdroid lint` and `fdroid build`, submit a merge request to `fdroiddata`,
   and address reviewer feedback.

F-Droid builds and signs the APK it distributes. The debug APK in the desktop
release folder is for local installation and is not a store submission. No
F-Droid listing or approval is claimed.
