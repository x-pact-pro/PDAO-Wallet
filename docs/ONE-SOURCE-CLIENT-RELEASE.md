# One-source PDAO Wallet releases

`x-pact-pro/PDAO-Wallet` is the single Git source for the product. The React
and TypeScript application in `src/` feeds the hosted web app, Linux browser
install, Chrome and Firefox extensions, and Capacitor Android wrapper.
`services/agent-exchange/` contains the Agent Exchange and PrivatePAY source
and history, with its own Node lockfile and Lambda package. It shares source
control and release commit with Wallet while retaining its own Virginia
Lambda/API deployment boundary.

## Release sequence

1. `PDAO Wallet CI` checks the exact commit, runs Wallet and Agent Exchange
   provider/security boundaries, and builds the web, Chrome MV3, Firefox MV3,
   Android, and Agent Exchange Lambda candidates.
2. The CI run generates one release version from `package.json` and its
   monotonically increasing GitHub run number. That version is written into
   both browser manifests and Android `versionName`/`versionCode`.
3. After required CI jobs succeed, the Wallet production workflow deploys the
   Wallet Lambda and web app. The Agent Exchange production workflow deploys
   its Lambda only when `services/agent-exchange/` changed. Both use the exact
   CI commit and preserve separate rollback snapshots.
4. `PDAO Wallet One-Source Client Release` starts only after the production
   deploy succeeds. It verifies the CI commit, shared version, package sizes,
   and SHA-256 digests, creates a tagged GitHub release, then submits the
   verified packages to configured official store channels.

The tagged release includes the web bundle and release manifest. Unsigned
Android packages are never published as user downloads.

## One source for application artwork

`scripts/artwork/private-dao-symbol.png` is the canonical wallet symbol.
`scripts/generate-wallet-icons.py` derives the PWA, web, Chrome, Firefox,
Android launcher, monochrome, and splash assets from that symbol during each
client build. The generated platform files are packaging outputs; artwork
changes belong in the canonical source image, followed by the same generated
release across platforms.

The generator uses the pinned dependency in `requirements-client-assets.txt`.
Local builds should install it once with
`python3 -m pip install -r requirements-client-assets.txt`; CI does this
before building the platform packages.

## Update behavior

- Web, installed browser PWA, and Linux users load the current hosted release
  from `https://pdaowallet.com`; the Virginia Amplify deployment updates this
  shared client.
- Chrome and Firefox users receive extension updates from their official
  stores after store processing or review.
- Android users receive updates from Google Play after the signed AAB is
  submitted to the configured track and accepted.

No distinct Linux codebase or manual per-platform source copy is used.
The web/PWA and Linux browser install refresh from the hosted release.
Android and browser extension binaries require their platform's signed
distribution channel; CI builds and submits them from the same source commit,
and the platform then delivers updates according to its review and user-update
settings.

## Store configuration

The automated store jobs are skipped until their complete credentials are
present as protected GitHub repository secrets. Chrome also requires the
repository variable `PDAO_CHROME_STORE_PUBLISH=true`; leave it unset until the
Chrome submission is the final release step and the Developer Dashboard's
rejection checklist has been resolved. Secret values must never be placed in
chat, a `.env` file, source code, artifacts, or release notes.

| Channel | Required repository secrets |
|---|---|
| Firefox AMO | `AMO_API_KEY`, `AMO_API_SECRET`, and repository variable `AMO_NETWORK_BLOCK_CLEARED=true` |
| Chrome Web Store | `CHROME_WEBSTORE_PUBLISHER_ID`, `CHROME_WEBSTORE_EXTENSION_ID`, `CHROME_WEBSTORE_CLIENT_ID`, `CHROME_WEBSTORE_CLIENT_SECRET`, `CHROME_WEBSTORE_REFRESH_TOKEN`, plus `PDAO_CHROME_STORE_PUBLISH=true` |
| Google Play | `ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEYSTORE_PASSWORD`, `ANDROID_UPLOAD_KEY_ALIAS`, `ANDROID_UPLOAD_KEY_PASSWORD`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` |

The Google Play service account must be linked to the Wallet app in Play
Console and have permission to submit releases. `PDAO_GOOGLE_PLAY_TRACK` is a
repository variable; when unset, the workflow targets `production`.

Example secure file configuration from a local terminal:

```sh
base64 -w0 /path/to/android-upload-key.jks \
  | gh secret set ANDROID_UPLOAD_KEYSTORE_BASE64 --repo x-pact-pro/PDAO-Wallet
gh secret set GOOGLE_PLAY_SERVICE_ACCOUNT_JSON --repo x-pact-pro/PDAO-Wallet \
  < /path/to/google-play-service-account.json
```

Set the remaining store secrets from their publisher dashboards using
`gh secret set <SECRET_NAME> --repo x-pact-pro/PDAO-Wallet` or the GitHub
repository Secrets settings page. Do not add store secrets as repository
variables.

Mozilla previously blocked the submission IP after repeated policy-violating
submissions. Keep `AMO_NETWORK_BLOCK_CLEARED` unset until Mozilla confirms that
the block is cleared through its official support process. The release
workflow deliberately skips AMO submission while this gate is unset; it does
not switch networks or use a proxy to get around the block.

## Verification and security

- Every release package is built from the same CI commit.
- The release gate rejects mismatched source commits, versions, sizes, or
  hashes.
- The Android signing key is decoded only to the ephemeral Actions runner and
  is excluded from artifacts and logs.
- Store submissions retain user-controlled transaction signing and do not
  introduce a Wallet server-side transaction signer.
- A store review, Play Console release state, and actual user-device update
  remain external evidence; a successful build alone does not prove them.
