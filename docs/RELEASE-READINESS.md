# PDAO Wallet release readiness

This report distinguishes implementation and build evidence from production
operation. No claim below treats configuration alone as proof of a live
transaction, settlement, or autonomous trading system.

## Source consolidation

The intended single source is `x-pact-pro/PDAO-Wallet`. The web SPA, Chrome
extension (`platforms/chrome/`), and Capacitor Android app (`android/`) are
maintained and released separately from one reviewed repository commit.
`PDAO-Wallet-Experience` is an integration source, not a second product source.

## Readiness matrix

| Area | Evidence in this branch | Remaining release evidence |
|---|---|---|
| Web UI and shared configuration | Experience UI and runtime configuration are integrated in the wallet source | Production build and live Amplify commit verification |
| Human sign-in | Auth0 browser/native/Chrome callback paths are implemented and boundary tests pass | Confirm production tenant/app callbacks, authorized origins, social connections, and one-provider-login UX |
| Embedded and external wallets | Web3Auth and wallet-provider flows are implemented separately from Auth0 | Verify project/client configuration and browser/device connect, reject, disconnect, and recovery cases |
| Alchemy | Client RPC configuration is integrated | Successful read checks for intended chains with outage/fallback behavior |
| Agent Exchange | Client integration targets the exchange API | Confirm the approved Virginia/Stockholm production route and health through the public hostname |
| Descope agents | Gateway integration/configuration is present | Scoped service client/policy, positive and negative token tests, and audit evidence; never expose service tokens to clients |
| Human trading | Solana SOL/USDC Jupiter Swap V2 uses an inspected, simulated transaction; only the Metis router is accepted and the order is reinspected before signing | Verify production Jupiter API access and route support, then complete a user-approved funded Mainnet swap and confirm its chain receipt |
| Transfers and networks | Native SOL and ETH transfers are implemented; portfolio reads are configured for Solana and Ethereum | Add/verify the remaining intended network transfer and token routes; current trading is not cross-chain |
| Autonomous trading | The Bots UI contains policy/profile controls; it does not independently sign or execute trades | No live agent signer or automated trading evidence. Requires scoped agent client/policy, strict limits, revocation, monitoring, and a capped canary |
| PrivatePAY / fees | x402/client checkout path exists; no fee collection is proved by UI presence | Funded, user-approved settlement and idempotent receipt on supported rail; configure and verify service/affiliate fee destination and accounting |
| Chrome extension | Separate MV3 package is built from canonical wallet source | Install/update checks, callback allowlist verification, store review, and artifact checksum |
| Android | Capacitor Android module targets the requested API level family | Release signing, reproducible build, upgrade/install test, F-Droid metadata review, and artifact checksum |
| Domain and TLS | Amplify/Route53 configuration is not established by repository files | Verify authoritative DNS, ACM validation, HTTPS hostname, and exact deployed commit |

`npm audit --omit=dev` reports 19 transitive issues (6 low, 13 moderate),
including an elliptic cryptography advisory in the current Web3Auth dependency
tree. The audit's configured critical-only CI threshold passes, but this is
still an open dependency review item; do not apply a forced Web3Auth downgrade.

The supplied Auth0 console capture shows the tenant marked Production. However,
the browser runtime's client ID does not match `AUTH0_CLIENT_ID` in the supplied
`auth0.env`, and the checked-in tenant export names `PDAO Wallet` while the
requested application is `Wallet Atelier`. Reconcile the intended application
ID and callback configuration before release; no Auth0 changes were made.
The Descope frontend feature flag is false; the gateway resource exists, but a
client policy and scoped token proof are missing. Agent authorization is not
enabled. The Jupiter API key is not configured in the client; the live
unauthenticated probe returned HTTP 200 but no executable transaction because
the disposable test wallet was unfunded. Provider production access remains
unverified, and no Jupiter key should be embedded in a browser or extension.

## Identity separation

Auth0 authenticates people. Web3Auth creates/recovers an embedded wallet only
through an explicit wallet action. MetaMask and other providers connect through
wallet protocols. Descope authorizes machine clients at backend APIs. These
systems have distinct audiences and credentials; none substitutes for another.

## Decision

The consolidation branch has passing static checks and focused boundary tests
at the time of this report. Production readiness is not established until the
remaining evidence above is verified. In particular, do not describe
autonomous funded trading, fees, or settlement as active based only on UI or
provider configuration.

## Local verification for this branch

- `npm run typecheck`, `npm test` (including Jupiter instruction-boundary
  cases), and `npm run lint`: passed.
- `npm run build` and `npm run build:chrome`: passed. Both report large
  JavaScript chunks above 500 kB; reduce the bundle before a polished release.
- Chrome MV3 manifest validation: passed; it has only the `identity`
  permission and no host permissions or content scripts.
- `npm run android:sync`: passed with the current transaction-inspection code.
- Local `:app:assembleDebug` and GitHub's Android debug workflow: passed with
  JDK 21. The APK was installed over the existing package on the attached
  Samsung SM-A235F; the same debug signing certificate was verified, and the
  app opened to the expected start screen without an AndroidRuntime crash.
  Package `org.privatedao.wallet`, version `0.1.1`, min SDK 26, target SDK 35,
  compile SDK 36. This is a debug-signed APK, not an F-Droid/store release.
- `npm audit --omit=dev --audit-level=critical`: command passed its critical
  threshold; the 19 low/moderate transitive findings above remain documented.
