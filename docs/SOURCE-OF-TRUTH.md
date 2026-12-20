# PDAO Wallet source of truth

## Current source and production baseline

The canonical repository is `x-pact-pro/PDAO-Wallet`, and `main` is the only
source of truth for reviewed Wallet, browser-extension, Android, and Agent
Exchange source. Resolve the currently deployed source SHA from the latest
successful `PDAO Wallet Amplify Production Release` workflow and its matching
`wallet-v*` release manifest. Do not copy a SHA or deployment-job number from
an older handoff into this current-state section.

The production site is `pdaowallet.com`, served by Amplify domain app
`d2iwf2bo6lci0r` in `us-east-1`; the workflow uploads the exact GitHub CI-verified
ZIP directly. Before changing production, it retains the latest successful
domain job's ZIP and current custom headers, and verifies that artifact against
both live hostnames. Recovery restores those retained bytes and headers without
rebuilding. The Git-linked app `d1yr54h1b2l04l` is not the rollback source.
See [Amplify release recovery](AMPLIFY-RELEASE-RECOVERY.md). The Wallet API Lambda
`pdao-wallet-beta-api` and Virginia Agent Exchange Lambda
`PrivateDAOAgentExchange-Virginia-Standby` have separate packages, IAM roles,
API gateways, deployment workflows, and rollback boundaries. Both use the
reviewed repository while remaining independently operated services.

The Wallet Lambda runs the pinned managed `nodejs24.x` runtime. Its live code
digest is checked against the content-addressed package during deployment; the
workflow log and AWS `CodeSha256` are the deployment evidence. No funded
Mainnet transaction is implied by build or deployment checks.

### Wallet diagnostics and current repair

- This release candidate routes Solana inventory, metadata, native SOL
  balance, and trade RPC through Alchemy. This repair also routes EVM trade
  reads, fee checks, simulations, receipts, and user-signed transaction
  submission through the protected Alchemy RPC. Wallet signing remains on the
  device or in the user's selected external wallet. Helius SPR remains a
  separately configured privacy feature; do not remove its secret until that
  feature and its Lambda environment are deliberately retired.
- Jupiter Swap API supplies Solana swap quotes and builds, including RTSE for
  Auto slippage; the protected Wallet API keeps the Jupiter key server-side.
  Alchemy remains the Solana RPC for balances, mint reads, simulation, receipts,
  and user-signed transaction submission. LI.FI
  supplies EVM route quotes. A read-only Alchemy build request returned
  unsigned instructions; no wallet signed or submitted a transaction.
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
platform artifacts and update channels. Authentication, signed transaction
execution, and public store review are distinct checks; a successful CI or
deployment alone does not prove them. Dated release observations below are
historical records, not current deployment evidence.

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
UI and Android implementation are already integrated here. The production
domain app receives the CI-verified artifact through the guarded Amplify release
workflow; it is not an independent source branch.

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
| Public merchant fee collection | `contracts/fee-collection/` | Separate per-chain EVM deployment using one shared public EVM fee-recipient configuration; deployments and checkout stay blocked until the recipient and verified receipts are present |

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
