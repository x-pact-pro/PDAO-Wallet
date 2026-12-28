# PDAO Wallet

[![PDAO Wallet CI](https://github.com/x-pact-pro/PDAO-Wallet/actions/workflows/ci.yml/badge.svg)](https://github.com/x-pact-pro/PDAO-Wallet/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/x-pact-pro/PDAO-Wallet?style=flat)](https://github.com/x-pact-pro/PDAO-Wallet/stargazers)

The canonical wallet source repository selected by the project owner. One React
and TypeScript application feeds the AWS Amplify web app, Linux browser install,
Chrome and Firefox extensions, and the Android Capacitor app.

The shared application source is `src/`; all client packages are built from the
same reviewed commit. See the [one-source release guide](docs/ONE-SOURCE-CLIENT-RELEASE.md),
the [source map](docs/SOURCE-OF-TRUTH.md), and the
[2026-11-21 reconciliation](docs/RECONCILIATION-2026-11-21.md) for the selected
implementation, historical deployment evidence, and provider gaps.

## Applications

- Web: AWS Amplify in `us-east-1`; deploys from this repository after the
  required Wallet CI jobs pass.
- Chrome: `npm run build:chrome` packages the app in `dist-chrome/` with its
  own extension origin, memory-only Auth0 session, and Chrome Identity PKCE
  callback. It does not inject a provider into other sites.
- Android: `android/` is the single Capacitor application, with minimum SDK 26
  and target SDK 36. Release signing is supplied only to the protected store
  release job.
- Agent Exchange and PrivatePAY remain owned by
  [`PrivateDAO-Agent-Exchange`](https://github.com/x-pact-pro/PrivateDAO-Agent-Exchange);
  this wallet calls its API and never duplicates x402 signing or settlement.

## Identity boundaries

- Auth0 is for human Google/email sign-in. Tokens remain in memory.
- Web3Auth creates or connects an embedded wallet only when the user chooses
  that option. MetaMask and other detected wallets are separate choices.
- Descope is reserved for machine-agent authorization. The current runtime
  flag remains disabled until scoped client authorization and live token
  acceptance/rejection are verified.
- Recovery phrases and private keys remain on the user's device.

## Development and verification

Requirements: Node.js 24.23.0 (Node 24 line), npm 10+, and JDK 17+ for Android.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run build:chrome
npm run build:firefox
npm run android:sync
```

All client icon sizes, including Android launcher/splash resources and browser
extension icons, are generated from `scripts/artwork/private-dao-symbol.png`
as part of these builds. Install the pinned image generator dependency first:

```sh
python3 -m pip install -r requirements-client-assets.txt
```

Build Android with `cd android && ./gradlew assembleDebug`. A debug APK is for
device verification; distribution requires release signing and store review.
F-Droid acceptance is not claimed.

See `docs/RELEASE-READINESS.md` and `docs/SECURITY-REVIEW-2026-11-20.md` for
the current verified state and open release gates.
