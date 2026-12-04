# PDAO Wallet source of truth

## Current source and production baseline — 2026-12-04

The canonical repository is `x-pact-pro/PDAO-Wallet`. Production `main` was
`0993963c0a348d50e521226940c218200cf24fbd` (`wallet-v1.0.404`) at the start
of this consolidation. Candidate branch `codex/wallet-monorepo-20261204`
contains wallet repair commit `b719d4c` and imports the complete Agent
Exchange history at `services/agent-exchange/` from upstream commit
`392de1a4209fd9065033118b32214fa40585154f`. The candidate is not production
until CI, review, and the guarded release complete.

The Wallet Lambda `pdao-wallet-beta-api` and Virginia Agent Exchange Lambda
`PrivateDAOAgentExchange-Virginia-Standby` remain separately packaged services
on managed `nodejs24.x`. The Wallet build app `d1yr54h1b2l04l` and production
domain app `d2iwf2bo6lci0r` both serve the same application, with the latter
serving `pdaowallet.com`. One Git source does not require merging these runtime
or rollback boundaries.

The latest observed source app build was job `204` for commit `0993963`; the
production domain app's latest observed deployment was job `199`. No funded
Mainnet transaction is implied by build or deployment checks.

### Live wallet diagnostics

- The repair routes Solana inventory, token metadata, native SOL balance, and
  trade RPC through Alchemy. Helius is no longer an ordinary balance or trade
  provider. Helius SPR remains a separately configured optional privacy
  feature; its secret must not be removed until that feature is deliberately
  retired and its Lambda environment is updated.
- The Jupiter credential stored in Secrets Manager was checked without
  revealing it. A quote-only Mainnet request returned HTTP 200; no transaction
  was built or submitted. The guest frontend path still sent a keyless direct
  request and received HTTP 401. The current source repair removes that path,
  routes Jupiter requests through the JWT-protected Virginia API and gives
  signed-out users an Auth0 sign-in action. Verify the authenticated browser
  request after release; a quote check is not a funded swap or proof that
  Auth0 token issuance works.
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

See [the operations architecture](OPERATIONS-ARCHITECTURE.md) for service
ownership, inputs/outputs and provider routes, and
[the one-source client release runbook](ONE-SOURCE-CLIENT-RELEASE.md) for
platform artifacts and update channels. The candidate is not production until
its exact commit passes CI, guarded deployment, and live authenticated-path
checks.
The legacy dated paths and release observations below are historical records,
not current deployment evidence.

As of 2026-11-24 the development checkout is `~/PDAO-Live/Wallet-Core`.
It shares the Git database of `~/PDAO-Wallet-Unified`. `~/PDAO-Live/Wallet`
is the production reference checked against the hosted web files. Use the
[Core repair and build guide](wallet-core-repairs.md) for current work.
The [November 21 reconciliation](RECONCILIATION-2026-11-21.md) records the
earlier source and deployment map.

## Canonical ownership

`https://github.com/x-pact-pro/PDAO-Wallet` is the canonical repository for
Wallet and the Agent Exchange service. Web, browser extensions, Android and
the Agent Exchange Lambda are released from the same reviewed Git commit.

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
| Agent Exchange / PrivatePAY | `services/agent-exchange/` | Virginia API/Lambda, separately packaged and rolled back |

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
  credentials into the repository.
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

At the November 21 reconciliation, Agent Exchange remained a separate
repository and DNS also referenced a Stockholm Lambda. The December
consolidation imports Agent Exchange source history into this monorepo; it
does not move the deployed API/Lambda or change public DNS routing.

Source consolidation ends with one synchronized source and an evidence-based
handoff. Remaining authentication, funded execution, DNS and store-release
work requires subsequent owner-directed development; it must not trigger a
new replacement application.
