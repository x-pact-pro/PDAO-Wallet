# PDAO Wallet Android — Trusted Web Activity starter

This is an Android project for the **existing** https://wallet.privatedao.org consumer wallet. It does not embed the wallet in an insecure WebView or copy its private keys into an Android process. A TWA uses a supported browser and requires Digital Asset Links verification for full-screen trusted display.

## Build prerequisites
- Android Studio with Android SDK 35, JDK 17, and Gradle 8.11.1 or a compatible installed Gradle.
- Open the `android/` directory as an Android Studio project and sync Gradle. If a Gradle wrapper is required, generate it locally with `gradle wrapper --gradle-version 8.11.1`.
- Build debug APK with `./gradlew assembleDebug` from `android/`; this source repository does not contain a built APK or AAB.
- Build signed release AAB using Android Studio > Build > Generate Signed Bundle / APK. Never commit signing keys or keystore passwords.

## Production domain verification — required before release
1. Create a release signing key and record the SHA-256 certificate fingerprint.
2. Serve `https://wallet.privatedao.org/.well-known/assetlinks.json` with the package `org.privatedao.wallet` and **your actual release certificate SHA-256**. Do not publish a placeholder fingerprint. Example:
   `[{"relation":["delegate_permission/common.handle_all_urls"],"target":{"namespace":"android_app","package_name":"org.privatedao.wallet","sha256_cert_fingerprints":["YOUR_REAL_SHA256_FINGERPRINT"]}}]`
3. Validate the HTTPS assetlinks response and TWA trust in Chrome on a physical Android device.
4. Test Google/email authentication, Phantom/WalletConnect availability in the chosen browser, wallet import/create, receive, token balances, signing, transaction simulation, broadcast, settlement receipts, Ask PDAO, and PrivatePAY. A TWA **does not automatically inherit injected browser wallet providers**.
5. Complete privacy disclosures, Data Safety, app screenshots, crash monitoring, and security review.

## F-Droid
F-Droid inclusion requires reproducible, fully open-source builds and compliant dependencies. This Android project is a starting point, not an approved F-Droid listing. Validate third-party SDKs, signing/reproducibility and F-Droid anti-features with maintainers.

## Chrome extension
The separate `extension/` directory is a developer preview. It has no approved signing path and must not be advertised as a full wallet until origin-bound permissions, encrypted key storage and signing review are implemented and tested.
