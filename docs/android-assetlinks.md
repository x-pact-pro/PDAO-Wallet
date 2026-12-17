# Android release Digital Asset Links

`scripts/android-assetlinks.mjs` optionally adds the Android association to the
built web artifact. `amplify.yml` runs it immediately after the existing web
build and explicitly includes `.well-known/assetlinks.json` in its artifacts.
Neither `package.json` nor the native application is changed by this integration.

The current Android application ID is `com.pdaowallet`. Its MWA identity
in `NativeMobileWallet.java` uses the project-owned origin `https://pdaowallet.com`,
so the required hosted location is:

```text
https://pdaowallet.com/.well-known/assetlinks.json
```

The hosted file returned HTTP 404 on 2026-12-17. No verified Solana dApp Store
release-signer fingerprint is available in this workspace. The new identity
origin therefore still needs a Digital Asset Links statement for the exact
Solana dApp Store signing certificate before MWA identity verification can be
considered complete. Do not substitute the Play upload key or a different
store's signer. Creating a local JSON file does not verify an installed app's
identity.

## Explicit release metadata

Both environment variables are required when generating an association:

| Variable | Value |
| --- | --- |
| `PDAO_ANDROID_RELEASE_CERT_SOURCE` | `release-apk` or `play-app-signing` |
| `PDAO_ANDROID_RELEASE_CERT_SHA256` | SHA-256 certificate fingerprint; 64 hexadecimal characters or 32 colon-separated byte pairs. Multiple reviewed fingerprints may be comma-separated. |

These are public certificate metadata, never a keystore, password, private key,
APK content hash or wallet key. With both variables unset/empty, the script
returns `not-configured` without modifying any output; ordinary nonrelease
builds retain their existing behavior. A partially configured run fails before
writing. Debug/upload-key source labels, malformed values and obvious
repeated-byte placeholders are rejected. No fallback fingerprint is bundled.

For a directly distributed **signed release APK**, the release owner can obtain
certificate metadata using the official SDK's verification command:

```bash
apksigner verify --verbose --print-certs /path/to/signed-release.apk
```

Use its **signer certificate SHA-256 digest**, not the APK's file checksum.
The owner must establish that this is the reviewed release artifact and signer.
This integration does not run that command, inspect an APK or open signing
material; a filename containing “release” alone does not establish provenance.

For **Play App Signing**, use the SHA-256 of the **app signing key certificate**
from Play Console's App signing page, including applicable rotated certificates.
The upload key normally differs from the key on users' installed APKs. Do not
substitute a local upload certificate or development signing-report result.

The source label is the release owner's declaration, not cryptographic proof.
A digest alone cannot establish whether it belongs to a debug, release or
Play-distributed app; the emitter validates syntax and explicit source selection.
It never discovers a signer automatically or claims the supplied metadata was
independently authenticated.

## Commands and build order

After the owner has placed the reviewed public digest in
`REVIEWED_RELEASE_CERT_SHA256`, a local release web build is:

```bash
npm run build
PDAO_ANDROID_RELEASE_CERT_SOURCE=release-apk \
PDAO_ANDROID_RELEASE_CERT_SHA256="$REVIEWED_RELEASE_CERT_SHA256" \
  node scripts/android-assetlinks.mjs
```

Use `play-app-signing` instead when the digest comes from that source. For
Amplify, the release owner supplies the same two explicit build variables;
the checked-in build step invokes the emitter. This task does not configure
Amplify, publish artifacts or access a signing account.

Output is `dist/.well-known/assetlinks.json`. An existing built directory can be
selected with `--dist-dir`, including isolated fixture output. Run this step
**before** Capacitor copies web assets, before packaging ZIP/APK/AAB artifacts,
and before `scripts/release-manifest.py` inventories their hashes. A subsequent
web rebuild replaces `dist`, so emit again before copying or packaging. Do not
add a file to an already packaged release and retain its old inventory.

The emitter requires a built directory with `index.html`. It touches only the
Digital Asset Links output, not `public/`, `manifest.json`, `site.webmanifest`,
the Android manifest, runtime config or unrelated `.well-known` files. A
`release-manifest.json` already inside the selected output prevents mutations.

## Merge and failure behavior

The generated statement has only `delegate_permission/common.handle_all_urls`,
an `android_app` target, the pinned application ID and explicit release
certificate fingerprints. New fingerprints are normalized to uppercase
colon-separated bytes and deduplicated.

If an existing statement for that package/relation already contains a requested
certificate, it is retained as-is. Missing certificates are appended in a
**separate statement**. Existing statements and their original text, relations,
certificate spelling/order, includes and extension fields are preserved.
Running with already-covered certificates changes no bytes. No external include
URLs are fetched.

Malformed JSON/non-array statements, filesystem collisions and symlinked
`.well-known`/assetlinks targets fail without replacing the existing file.
Writes use a temporary file and rename. Build operations should own their output
directory exclusively; this is not a concurrent artifact editor.

## Verification and remaining release work

Run the focused tests with the repository's Node 24:

```bash
node --test scripts/test-android-assetlinks.mjs
node node_modules/oxlint/bin/oxlint \
  scripts/android-assetlinks.mjs scripts/test-android-assetlinks.mjs
```

The suite runs actual Vite fixture builds in temporary directories, then invokes
the emitter CLI against their `dist` output. It checks clean defaults, explicit
release/Play metadata, rotation, invalid configuration, existing statement
preservation, package/relation matching, idempotence, malformed-file protection,
release inventory protection, symlink refusal, unchanged source/web manifests
and Amplify command/artifact wiring. Synthetic fixture fingerprints never enter
the real application's `public` or `dist` directories. The focused suite is
invoked directly; `npm test` wiring was deliberately outside this task.

Release completion still requires the actual approved installed-app signer,
publication at the exact native identity origin, HTTP 200 with JSON content
type and no redirect/SPA rewrite, and a fresh wallet authorization check on the
real device. File presence, an SDK signature check and Phantom authorization
are distinct evidence. Native intent/App Links configuration and handset
integration belong to their separate owner.

## Official references reviewed

Checked 2026-11-22. Android currently pins
`com.solanamobile:mobile-wallet-adapter-clientlib:2.1.0`; upstream tag `v2.1.0`
resolves to `63a86ce37860a3bef3d97c2250c1b22c5256908f`. Its native identity
specification checks the calling package and signing certificate against the
`identity` URI's Digital Asset Links. Current Android documentation supplies
the relation/schema and distinguishes Play app signing from upload/local keys.

- [Pinned MWA identity specification](https://github.com/solana-mobile/mobile-wallet-adapter/blob/63a86ce37860a3bef3d97c2250c1b22c5256908f/spec/spec.md#dapp-identity-verification)
- [Android website associations and certificate fingerprints](https://developer.android.com/training/app-links/configure-assetlinks)
- [Official apksigner verify and certificate output](https://developer.android.com/tools/apksigner)
- [Amplify build commands and artifacts](https://docs.aws.amazon.com/amplify/latest/userguide/yml-specification-syntax.html)
- [Vite JavaScript build API used by fixture tests](https://vite.dev/guide/api-javascript.html#build)
