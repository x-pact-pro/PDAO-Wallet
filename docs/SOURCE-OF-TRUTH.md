# PDAO Wallet source of truth

## Canonical ownership

`https://github.com/x-pact-pro/PDAO-Wallet` is the only intended canonical
repository for the wallet. The web app, Chrome extension, and Android app are
separate release artifacts built from this same repository and commit.

`PDAO-Wallet-Experience` is an integration/design source only. Its reviewed UI
and Android implementation are being reconciled here; it is not a second
release source. The deployment currently visible at
`https://main.d2iwf2bo6lci0r.amplifyapp.com/` is not evidence that this branch
has been deployed.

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

This branch is an unmerged source consolidation. Before merging or deploying,
review its CI results and confirm production Auth0 settings, Agent Exchange
region/DNS ownership, Descope client policy, and signed extension/Android
release evidence. The Experience source's previous claim to be canonical is
superseded by this document after the consolidation is reviewed and merged.
