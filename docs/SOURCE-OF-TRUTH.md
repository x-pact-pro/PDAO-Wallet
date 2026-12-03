# PDAO Wallet source of truth

## Current release control — 2026-12-03

The canonical checkout is `x-pact-pro/PDAO-Wallet`, branch `main`, at deployed
baseline `0677c0cbd63d07a18d289f8ac4f5ae7ed9e212c3`. The local workspace is
`/home/x-pact/Desktop/PDAO Wallet/PDAO-Production-Workspace-2026-12-02/PDAO-Wallet`.
At the start of the current repair, local `main` matched `origin/main` and was
clean. The guarded release workflow deployed that reviewed commit to the
Virginia Wallet Lambda and both Amplify apps; the one-source client workflow
created release `wallet-v1.0.387`. Platform packages are built from the same
source and carry a SHA-256 manifest.

The Wallet Lambda `pdao-wallet-beta-api` runs `nodejs24.x`. The Amplify source
app `d1yr54h1b2l04l` and custom-domain mirror `d2iwf2bo6lci0r` completed the
guarded release. The mirror workflow verified runtime config on the apex and
`www.pdaowallet.com`.

Firefox `1.0.1` candidate material passed validator checks but has not been
published. Android APK/AAB candidates are unsigned, and Chrome store
publication is pending publisher credentials. Funded Mainnet execution has not
been established by these deployment checks.

### Live wallet diagnostics

- The live wallet browser session was signed out. Its Solana inventory path
  used public RPC endpoints that returned HTTP 403, leaving the watch-address
  token inventory incomplete. Full Helius inventory remains on the protected
  Wallet API and requires an Auth0 access token.
- The Jupiter credential stored in Secrets Manager was checked without
  revealing it. A quote-only Mainnet request returned HTTP 200; no transaction
  was built or submitted. The guest frontend path still sent a keyless direct
  request and received HTTP 401. The current source repair removes that path,
  sends configured Jupiter requests through the JWT-protected Virginia API,
  and gives signed-out users a Google sign-in action. Verify the authenticated
  browser request after release; do not treat this quote check as a funded
  swap or proof that Auth0 token issuance works.
- Authenticated portfolio requests on the current browser session reached the
  Virginia Lambda but were rejected before provider access because the API
  Gateway `aud` claim arrived as a multiply JSON-encoded array. The shared
  verified-authorizer adapter now decodes a bounded number of JSON-string
  layers, then still requires an exact match for the configured Wallet API
  audience. This restores the protected Helius/Alchemy/Jupiter/LI.FI route
  boundary; it does not grant paid access or change who signs transactions.
- PrivatePAY x402 checkout validation is separate from public swaps and wallet
  sends. Its transaction-inspection policy is not a trading policy. Do not
  change the x402 validator without the required Agent Exchange canonical-state
  document and current provider contract.

See [the one-source client release runbook](ONE-SOURCE-CLIENT-RELEASE.md) for
automatic deployment order, platform update channels, and missing store
credentials. The source change described above is not production until its
commit-specific CI, guarded deployment and live authenticated-path check pass.
The legacy dated paths and release observations below are historical records,
not current deployment evidence.

As of 2026-11-24 the development checkout is `~/PDAO-Live/Wallet-Core`.
It shares the Git database of `~/PDAO-Wallet-Unified`. `~/PDAO-Live/Wallet`
is the production reference checked against the hosted web files. Use the
[Core repair and build guide](wallet-core-repairs.md) for current work.
The [November 21 reconciliation](RECONCILIATION-2026-11-21.md) records the
earlier source and deployment map.

## Canonical ownership

`https://github.com/x-pact-pro/PDAO-Wallet` is the only intended canonical
repository for the wallet. The web app, Chrome extension, and Android app are
separate release artifacts built from this same repository and commit.

`PDAO-Wallet-Experience` is historical integration/design source. Its reviewed
UI and Android implementation are already integrated here. The d1 and d2
Amplify deployments served identical assets at inspection, from d1 job 122 and
d2 job 125. d2 remains a manual mirror without a repository connection.

Continue subsequent wallet work in this checkout; fetch GitHub and inspect
local changes first. Completing a task does not start another wallet project,
design variant or replacement repository. The shared application is `src/`,
and the actual public runtime configuration is `public/pdao-config.js`.

| Surface | Source in this repository | Release destination |
|---|---|---|
| Web SPA | React/Vite root app | AWS Amplify in `us-east-1`; custom domain and Route 53/authoritative DNS require separate validation |
| Chrome extension | `platforms/chrome/` manifest and `scripts/build-chrome.mjs` | `dist-chrome/`; publish as a separate extension package |
| Android | `android/` Capacitor project | Signed Android artifact, separate from web and extension |
| Agent Exchange / PrivatePAY | `https://github.com/x-pact-pro/PrivateDAO-Agent-Exchange` | Existing AWS API/Lambda deployment; wallet consumes its API |

## Identity and wallet boundaries

- Auth0 is for human identity and session login.
- Web3Auth embedded wallet creation is a separate user-selected wallet action;
  it must not trigger a second Auth0 prompt after social login.
- MetaMask and other discovered wallet providers are explicit wallet-connect
  choices. A wallet connection is not an Auth0 identity session.
- Descope is for service/agent authorization at the backend gateway. No
  Descope service credential or agent token belongs in a client bundle.
- Alchemy RPC configuration is public client configuration; API secrets and
  any signing material must remain server-side or on the user's device as
  appropriate.

## Runtime and deployment rules

- The same reviewed Git commit must be recorded for each platform artifact.
- Do not copy `.env`, private keys, recovery phrases, keystores, or cloud
  credentials between repositories.
- A successful build does not establish live DNS, production Auth0 callbacks,
  Descope token policy, funded settlement, exchange-region cutover, or store
  publication.
- Do not delete archived source copies until remotes and uncommitted work have
  been reviewed. This branch removes duplicate implementations from the
  canonical repository but preserves the originals outside the checkout.
- Seller portal/Marketplace listing material is outside the wallet product
  navigation and release scope.

## Reconciliation record

The November 21 GitHub baseline was
`c8c2b660a20b868ce6fa4401af7a08b7bb0115d9`, including the merged Experience
integration and Android-origin correction. Four existing uncommitted Trade
lines were recovered from an older checkout. The reconciliation report and
local final handoff identify the verified source, checks and cleanup.

Agent Exchange remains separate. Public DNS currently invokes Stockholm
Lambda version 390; Virginia invokes version 10 and matches the dedicated
Exchange main application source. Do not embed another Exchange repository here.
The recovered Trade change is not part of the inspected Amplify baseline.

Source consolidation ends with one synchronized source and an evidence-based
handoff. Remaining authentication, funded execution, DNS and store-release
work requires subsequent owner-directed development; it must not trigger a
new replacement application.
