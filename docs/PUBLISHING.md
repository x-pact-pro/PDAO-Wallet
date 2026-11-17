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

The current repository is a React web application and Chrome companion, not a reproducible Android application. F-Droid cannot accept it until the Android source exists in a public repository.

### Required engineering work

1. Create a native Android wrapper with a unique application ID such as `org.privatedao.wallet`.
2. Add native passkey/WebAuthn support, verified HTTPS App Links for `wallet.privatedao.org`, secure screen flags for secret views and an external-browser boundary for third-party sites.
3. Provide a FLOSS-only build flavor with no Google Play Services, Firebase, proprietary analytics or closed-source SDKs.
4. Commit Gradle wrapper, lock dependency versions and ensure `./gradlew assembleFdroidRelease` succeeds from a clean checkout.
5. Publish the complete source, MIT/Apache-compatible license, privacy policy, changelog and tagged release in a public repository.
6. Produce a reproducible APK and compare the clean rebuild with `diffoscope`.

### F-Droid submission

1. Fork `fdroid/fdroiddata` on GitLab.
2. Run `fdroid import` against the public source repository.
3. Create `metadata/org.privatedao.wallet.yml` with license, source, issue tracker, website, categories and a pinned build block.
4. Run `fdroid lint org.privatedao.wallet` and `fdroid build -v -l org.privatedao.wallet`.
5. Submit a merge request to `fdroiddata`, address scanner/reproducibility feedback, and tag every future release.

Do not submit a WebView-only shell: F-Droid expects meaningful native value and a fully reproducible FLOSS build.
