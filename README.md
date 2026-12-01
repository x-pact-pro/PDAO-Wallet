# PrivateDAO Wallet

The canonical wallet source repository selected by the project owner. One React
and TypeScript application feeds the AWS Amplify web app, the separately
packaged Chrome Manifest V3 wallet app, and the Android Capacitor app.

Working checkout: `/home/x-pact/PDAO-Wallet-Unified`. The
[source map](docs/SOURCE-OF-TRUTH.md) and
[2026-11-21 reconciliation](docs/RECONCILIATION-2026-11-21.md) identify the
selected implementation, deployed versions and remaining provider gaps.

## Applications

- Web: AWS Amplify in `us-east-1`; deploys from this repository after the
  production domain and Auth0 callbacks are verified.
- Chrome: `npm run build:chrome` packages the app in `dist-chrome/` with its
  own extension origin, memory-only Auth0 session, and Chrome Identity PKCE
  callback. It does not inject a provider into other sites.
- Android: `android/` is the single Capacitor application, with minimum SDK 26
  and target SDK 35. The debug build is not a release-signed store artifact.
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
npm run android:sync
```

Build Android with `cd android && ./gradlew assembleDebug`. A debug APK is for
device verification; distribution requires release signing and store review.
F-Droid acceptance and Chrome Web Store publication are not claimed.

See `docs/RELEASE-READINESS.md` and `docs/SECURITY-REVIEW-2026-11-20.md` for
the current verified state and open release gates.
