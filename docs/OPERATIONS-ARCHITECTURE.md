# PDAO Wallet operations architecture

**Canonical Git source:** `x-pact-pro/PDAO-Wallet`

**Production branch:** `main`

**Production region:** AWS `us-east-1` (Virginia)

**Production web:** `pdaowallet.com`, deployed from the CI-verified `main`
artifact by the guarded Amplify production workflow. Resolve the current
commit from the latest successful workflow run and its matching release
manifest; keep changing commit hashes and Amplify job numbers out of this
architecture document.

## One repository, separate runtime boundaries

Keep the Wallet backend small by organizing it around four product jobs:
portfolio reads, trade quotes/status, encrypted backup, and the separately
deployed Agent Exchange/PrivatePAY service. The Wallet API prepares provider
data and unsigned transactions; wallet software reviews and signs them locally.
It must never become a key custodian, a generic upstream proxy, or the owner of
payment settlement.

The Wallet API Lambda is a thin route adapter over focused modules. Alchemy
credentials are loaded by one shared provider-secret module for EVM and Solana
reads, EVM trade preflight, and submission of locally signed EVM transactions.
The old `JUPITER_TRADE_RPC_SECRET_ARN` setting remains accepted while
`ALCHEMY_RPC_SECRET_ARN` is the clearer preferred name. The known shared
secret fields are allowlisted, but only `ALCHEMY_API_KEY` is used by these
authenticated network paths. Browser RPC URLs are public configuration, not
Alchemy keys. Alchemy Prices API supplies address-based EVM and Solana prices;
Jupiter Swap API supplies Solana swap quotes and builds with RTSE. Alchemy
supplies Solana RPC, simulation and broadcast. LI.FI supplies EVM
route quotes. Jupiter supplements Solana token discovery and prices when a new
token is not indexed by Alchemy. Neither service signs a user transaction.
Helius remains scoped to the independent SPR privacy route.

```text
PDAO-Wallet/
├── src/                         Shared Wallet UI and client logic
├── backend/wallet/              Wallet API routes and domain handlers
│   └── providerSecrets.cjs      Shared, bounded Alchemy credential reader
├── backend/ai/                  Separate assistant API runtime
├── infra/stacks/                Wallet API Gateway and Lambda definitions
├── platforms/{chrome,firefox}/  Browser packaging manifests
├── android/                     Capacitor Android wrapper
└── services/agent-exchange/     Agent Exchange + PrivatePAY API/Lambda
```

The Wallet and Agent Exchange share one commit and review history. They retain
separate package locks, API Gateways, Lambda functions, IAM roles, deployment
workflows, runtime configuration, and rollback snapshots. A single Git source
does not combine their credentials, transaction policies, or production
failure domains.

Avoid one Lambda per API route and avoid one oversized handler for all products.
Routes should stay grouped by product job. Each provider adapter accepts a
validated request and returns a narrow result; storage is used only where the
product requires durable state. Deployment changes must preserve the existing
public route contract until all supported client versions have rolled forward.

| Component | Source and input | Output | Production boundary |
|---|---|---|---|
| Wallet web, PWA, Linux browser install | `src/`, `public/`, root `package.json`; `public/pdao-config.js` contains public origins and chain configuration | Vite `dist/` | Amplify app `d2iwf2bo6lci0r`, `pdaowallet.com` |
| Wallet browser add-ons | Shared `src/` plus `platforms/chrome/` and `platforms/firefox/` manifests | Chrome MV3 and Firefox XPI | Official stores; CI builds only unless publisher credentials/review are complete |
| Wallet Android | Shared `src/`, `android/`, Capacitor configuration | Debug APK for QA and release APK/AAB candidates | Android signing and store submission require protected publisher credentials |
| Wallet server API | `backend/wallet/`, `backend/ai/`, `infra/stacks/pdao-wallet-beta-backend.template.json` | Content-addressed Lambda package | API Gateway `rhp4rjefsk`, Lambda `pdao-wallet-beta-api` |
| Agent Exchange and PrivatePAY | `services/agent-exchange/`, its `package-lock.json`, provider contract and runbooks | Independent Lambda deployment ZIP | API Gateway `waljabkv3a`, Virginia Lambda `PrivateDAOAgentExchange-Virginia-Standby` |
| Agent identity | Wallet agent gateway source and Descope project configuration | Short-lived agent authorization | Descope project `PrivateDAO`; gateway `nnnx1tvyqb`; separate from human login |

## Request and credential flow

| Flow | Inputs | Output | Credential/key custody |
|---|---|---|---|
| Human login | Wallet web/native Auth0 client, Auth0 custom issuer `https://auth.pdaowallet.com/`, enabled Auth0 connections | Auth0 access token for the Wallet API audience | Auth0. Google is an Auth0 social connection; the Wallet does not call Google Cloud APIs for sign-in. |
| Agent identity | Agent client request to the Descope-backed gateway | Scoped agent identity response | Descope service credentials remain in AWS; never in browser bundles |
| Wallet portfolio | Public wallet addresses + authenticated API request | Native balances, token amounts, metadata and prices | Alchemy key stays in Secrets Manager; addresses are public input |
| Solana trade quote/execute support | Reviewed quote plus user wallet public key | Jupiter Swap API order/build; Jupiter RTSE for Auto slippage; locally assembled unsigned transaction for wallet review/signing and Alchemy RPC for simulation/broadcast | Jupiter and Alchemy keys are server-side; user signing remains in the wallet |
| EVM quote/status | Chain/token/amount and authenticated API request | LI.FI route/status plus protected Alchemy RPC reads and signed-transaction submission | LI.FI and Alchemy keys are server-side; user signing remains in the wallet |
| PrivatePAY x402 | Merchant/resource/amount and wallet-signed provider challenge or payment payload | Readiness, quote/challenge, verification and settlement receipt | Agent Exchange secrets and MagicBlock provider state stay server-side; the client wallet signs each requested transaction |
| External wallet connection | User-selected MetaMask, WalletConnect, or supported provider | Connected public address and provider-signed request | Signing stays with the selected user-controlled wallet |
| Embedded wallet | Explicit Web3Auth creation/login flow | User-controlled embedded wallet session | Web3Auth client configuration; never substitute Auth0 login for wallet creation |

## Provider routing

| Provider | Current responsibility | Configuration location |
|---|---|---|
| Alchemy | Primary authenticated EVM and Solana token prices by network and contract/mint address; EVM balances, ERC-20 metadata and chain RPC; Solana DAS inventory/metadata, read/simulation RPC, and signed transaction submission. The wallet verifies Jupiter lookup tables, simulates, reviews, and signs Solana swaps locally before submission through Alchemy RPC. | `ALCHEMY_API_KEY` in Secrets Manager; never expose the key through client RPC URLs |
| Jupiter | Solana swap quotes and unsigned build instructions, including provider RTSE for Auto slippage; Solana token-name search and recent-pool discovery; exact-mint metadata enrichment when Alchemy DAS omits descriptive fields; and a fresh display-price fallback for newly listed mints absent from Alchemy Prices. Jupiter metadata can fill name, symbol and image only; mint, token program, decimals and balance stay tied to the validated Alchemy/on-chain record. | Server-side API secret reference |
| LI.FI | EVM and cross-chain quote/status routes and the verified route token list. It supplies a display-price fallback only when Alchemy has no price for a requested token. Quotes are independent of Alchemy's RPC and balance reads. | Server-side API secret reference |
| Pump.fun | Direct on-chain quote and transaction construction for selected SOL-paired bonding-curve tokens before migration. The current wallet builder is pinned to Pump v2 and rejects a buy that crosses the remaining curve supply; migrated tokens must use a routed pool swap. This does not discover every pre-pool launch. | Pump program state through configured Solana RPC; no provider API key |
| Solana Tracker | Recommended indexed launch-feed and research source for new, graduating and graduated Solana tokens, with token metadata, pool data and risk fields. Its `/tokens/multi/all` feed spans Pump.fun, letsbonk.fun and Jupiter Studio; the current Jupiter recent feed is pool-based and does not replace pre-pool launch indexing. Not yet connected to the Wallet API. | Requires a server-side `x-api-key`; the documented free tier is limited, so cache and rate-limit before enabling a public launch feed |
| CoinGecko | General market-watch prices and broad asset display, not wallet inventory or trade execution | Public market-data origin |
| Arc | EVM-compatible chain configuration and wallet transactions | Public chain configuration; gas is chain-specific |
| MagicBlock | PrivatePAY's reviewed private SPL settlement rail | Agent Exchange configuration and provider-backed Lambda secrets |
| Helius | SPR privacy feature and its distinct read gateway only; not used for ordinary Solana balance, metadata, or trade reads | Dedicated SPR secret reference; do not delete until SPR has been explicitly retired |
| Shyft | No longer selected as a Solana read or trade fallback in the Wallet repair | No client-side key or new secret required |
| Coinbase | Optional read-only exchange account import, not required to connect or trade a self-custody wallet | Existing OAuth secret reference; no Coinbase API key is needed for wallet trading |
| Auth0 / Descope | Human login / agent authorization, respectively | Provider-managed tenants; separate client and server identities |

### Source and trust boundaries

- For balances, use owner-scoped Alchemy inventory or on-chain RPC results. Never infer holdings from a market index, symbol search, or DEX feed.
- For Solana display metadata, prefer Alchemy DAS; query Jupiter by exact mint only to fill missing name, symbol, or image. A provider's `verified` or risk label is informational and is not proof that a token is safe or an official stablecoin.
- For Solana swaps, use the protected Wallet API to request Jupiter Swap API `/order` previews and `/build` instructions. Auto mode requests Jupiter RTSE and validates the returned slippage in the build; manual mode sends the user's exact tolerance. Verify every returned address lookup table against the active on-chain table, assemble and inspect the unsigned transaction locally, then simulate through Alchemy before wallet signing. Submit the signed transaction once through the protected Alchemy Solana RPC and reconcile the saved signature if the response is uncertain. Keep the selected input/output mint, route, price protection, maximum debit and minimum receipt visible.
- For supported EVM and cross-chain routes, use LI.FI quotes and the protected Alchemy EVM RPC for chain reads and signed transaction submission. PrivatePAY private-balance login and shielded settlement remain on the MagicBlock/x402-specific endpoints; Alchemy is not a replacement for that provider contract.
- For bonding-curve trade state, read and simulate the Pump program transaction against the selected mint and current chain state. For launch discovery before a pool exists, use a launch indexer such as Solana Tracker or operate an indexed on-chain feed; don't treat a recent-pool list as a complete launch stream.
- The current Pump code uses v2 instructions. Pump's official SDK package now publishes v3 builders and a post-completion buy path, but v3 is not wired into this wallet. Keep the current conservative route until v3 accounts, quote math, simulation and finalized receipt attribution are independently ported and verified.

The API keys, OAuth secrets, signing keys and private wallet material are never
documented by value here. Secret names/ARN references in infrastructure are
operational pointers, not secret values. Do not copy them into source, logs,
GitHub variables, or browser configuration.

## Validation and release

`PDAO Wallet CI` validates the Wallet and Agent Exchange packages from the same
commit. It pins Node.js `24.23.0`; AWS managed Lambda runtime remains
`nodejs24.x`. The Agent Exchange production workflow runs only when
`services/agent-exchange/` changes and snapshots its existing Lambda/API state
for rollback. The Wallet workflow retains its own Lambda and Amplify rollback
path.

Production tracks the reviewed `main` commit above. The web and public
configuration were verified from that exact CI package; Wallet Lambda uses
the verified content-addressed package. Firefox listing, signed Android
distribution, Chrome publishing, Huawei AppGallery, and iOS distribution still
require their platform-specific packaging and publisher access; a local build
is not a store release. The source tree has no iOS project today.

The production contracts registry referenced in the project instructions
(`deployments/mainnet.json`) is absent from this workspace. Do not invent or
change deployed contract addresses while reconstructing it.

For Android device QA, build with `PDAO_ANDROID_QA_INSTALL=true` to give the
debug APK the isolated package ID `com.pdaowallet.qa`. Normal debug and
release builds use `com.pdaowallet`. The application ID changed from the
historical `org.privatedao.wallet`; Android treats it as a separate app, so
this package cannot update an installation under the old ID in place.

## Wallet API contract inventory

`infra/stacks/pdao-wallet-beta-backend.template.json` is the deployable route
and authorizer source. `backend/wallet/handler.cjs` dispatches Lambda requests,
while the route modules validate and shape provider inputs and outputs. All
routes below use the Auth0 JWT authorizer unless marked public. Provider
secrets are resolved server-side from Secrets Manager and must never enter a
response.

| Method and route | Handler responsibility | Inputs accepted | Output and boundary |
|---|---|---|---|
| `POST /v1/market/assets` | `evmMarket.cjs` | bounded list of supported chains and public wallet addresses | native/token holdings, chain/account read diagnostics, provider provenance |
| `POST /v1/market/prices` | `evmMarket.cjs` | supported chain/token identifiers | Alchemy-first priced token metadata with bounded LI.FI EVM display fallback; no signing data |
| `POST /v1/market/top-prices` | `evmMarket.cjs` | fixed allowlisted top-asset symbols | Alchemy price observations; JWT required and no wallet address sent |
| `POST /v1/market/transfers` | `evmMarket.cjs` | supported chain and public address with bounded range | indexed transfer summaries; no private key or transaction signing |
| `GET /v1/market/networks` | `evmMarket.cjs` | no body | supported LI.FI network metadata |
| `POST /v1/trade/lifi/quote` | `evmMarket.cjs` | source/destination chains, token contracts, amounts and user wallet | reviewed route estimate/transaction request; wallet must review and sign locally |
| `POST /v1/trade/lifi/status` | `evmMarket.cjs` | provider transaction ID and exact route chain context | execution status only |
| `POST /v1/trade/evm-rpc` | `evmTradeRpc.cjs` | authenticated, bounded JSON-RPC calls for allowlisted Alchemy EVM networks and methods | EVM reads, fee estimates, simulations, receipts, and already-signed raw transaction submission; the server never signs |
| `POST /v1/trade/jupiter` | `jupiterApi.cjs` | bounded Jupiter order/build request or token search/recent request; public wallet key only for build | provider quote or unsigned build instructions; client verifies tables, assembles, simulates, reviews and signs |
| `POST /v1/trade/solana-rpc` | `jupiterRpc.cjs` | allowlisted read/simulation methods and one already-signed wallet transaction | Alchemy read/simulation result or one signed submission; the proxy never signs |
| `POST /v1/spr/{method}` | `sprGateway.cjs` | method-specific, bounded privacy-read request | SPR privacy read result; independent of portfolio/trade RPC |
| `POST /v1/cards/early-access` | wallet handler | validated application request | acknowledgement; does not process card data |
| `GET /v1/cards/early-access` | wallet handler | authenticated account | account application status |
| `GET /v1/billing/status` | billing handler | authenticated account | current entitlement/readiness status |
| `POST /v1/exchange/coinbase/authorizations` | Coinbase OAuth router | authenticated OAuth start request | short-lived authorization attempt and provider redirect |
| `GET /v1/exchange/coinbase/authorizations/{attemptId}` | Coinbase OAuth router | authenticated attempt ID | sanitized attempt status |
| `POST /v1/exchange/coinbase/authorizations/{attemptId}/complete` | Coinbase OAuth router | authenticated attempt ID and OAuth completion data | bounded read-only account snapshot |
| `POST /v1/exchange/coinbase/authorizations/{attemptId}/cancel` | Coinbase OAuth router | authenticated attempt ID | cancellation acknowledgement |
| `GET /v1/exchange/coinbase/launch` and `/callback` | Coinbase OAuth router | OAuth state/code or cancellation result | browser return page; public only because the provider redirects here |
| `POST /v1/early-access` | wallet handler | validated public request | acknowledgement; rate-limited by the handler |
| `POST /v1/vaults`, `GET /v1/vaults/{vaultId}` | wallet vault handler | authenticated account and vault operation | account-scoped vault metadata |
| `POST /v1/ai/analysis` | `backend/ai/handler.cjs` through `pdao-wallet-ai-analysis` | authenticated bounded task/prompt, optional public research topic and conversation history | grounded assistant answer with source list where requested; never a wallet-signing payload |
| `POST /v1/ai/ask` | same AI Lambda; public quota-limited consumer route | bounded message, response language, optional public topic, non-authoritative wallet summary | answer with `executable: false`; the gateway supplies source IP for quotas and caller input is treated as untrusted |

The deployed API inventory must be reconciled against this template before
retiring routes. The Wallet Lambda is a shared handler package, not one
function per route; removing a route from the template can affect shipped web,
extension, and Android clients together.

At the time of this reconciliation, the live API Gateway `rhp4rjefsk` has
17 Wallet routes, plus the two AI routes above. The optional Coinbase OAuth
secret parameter is empty, so its six template routes are intentionally absent
from production. The AI API Gateway integration is live and points to
`pdao-wallet-ai-analysis`, but `infra/stacks/pdao-wallet-ai-backend.template.json`
currently describes only that Lambda and its log group; the AI route and
integration resources are not represented in that checked-in template. This
is known infrastructure drift and must be imported or moved under a reviewed
CloudFormation owner before treating the API as fully declarative.

## Agent Exchange and PrivatePAY boundary

`services/agent-exchange/src/handler.mjs` is the service entry point and the
runtime `/openapi.json` describes its HTTP contract. The integrated service
keeps its own package lockfile, Lambda package builder, API Gateway, storage
adapters, and payout runtime configuration. Its public API includes
health/service discovery, marketplace registration and listing, agent
invocation/jobs, signed checkout, and PrivatePAY x402 status/verify/settle
flows. State-changing payment paths validate the merchant/request binding and
provider proof before settlement; the Wallet client presents exact terms and
collects the wallet signature.

`services/agent-exchange/provider-conformance.json` is the provider-contract
allowlist and source hook, not a credential store.
`services/agent-exchange/infra/iam/agent-exchange-github-oidc-policy.json`
defines the deployable AWS action/resource scope; the adjacent trust JSON pins
the only GitHub repository/environment allowed to assume the deployment role.
Wallet Auth0 audience tokens are not machine identity. Descope agent
authorization remains a separate identity plane; human session tokens and
agent credentials are not copied between services.

## Wallet backend simplification record

- EVM market reads and Solana trade RPC previously had separate copies of the
  same Alchemy Secrets Manager lookup and disagreed about the allowed keys in
  their shared secret. `backend/wallet/providerSecrets.cjs` now owns that read,
  validates the known secret-key allowlist, caches the Alchemy key for one
  minute, and supports the preferred `ALCHEMY_RPC_SECRET_ARN` with the current
  `JUPITER_TRADE_RPC_SECRET_ARN` as a compatibility fallback.
- The API and response contracts are unchanged. Solana's ordinary asset
  inventory and trade RPC remain on Alchemy; Helius is not consulted for those
  routes. SPR retains its separate Helius-backed privacy route.
- Vault, card, and read-only exchange ownership now use the same bounded,
  exact-issuer/audience adapter for API Gateway's verified JWT claims. The API
  Gateway remains the signature verifier; the adapter only normalizes its
  verified claim shape and derives the account subject.
- Next cleanup should split the large `evmMarket.cjs` by domain while retaining
  the same routes and response schema: portfolio (EVM/Solana balances and
  metadata), market pricing, activity, and LI.FI quote/status. Keep that work
  incremental and deploy only after route-parity CI; do not turn the Wallet
  API into a collection of provider-specific Lambdas.

## Credential migration inventory

Compare source and deployed Lambda variables by secret ARN reference only:

- `JUPITER_TRADE_RPC_SECRET_ARN`: Alchemy Solana/EVM read-RPC key. The old
  variable name remains for compatibility with the Solana RPC handler; the
  secret payload contract is `ALCHEMY_API_KEY`.
- `JUPITER_API_SECRET_ARN`: server-only Jupiter Swap API and token-search/recent-pool metadata key.
- `LIFI_API_SECRET_ARN`: LI.FI quote/status API key.
- `HELIUS_SPR_SECRET_ARN`: optional privacy-only SPR key; not ordinary balance,
  metadata, SOL, or transaction RPC.
- `COINBASE_OAUTH_SECRET_ARN`: optional read-only exchange import OAuth
  registration, unrelated to wallet trading; the live parameter is empty and
  the production routes are absent.
- `privatedao/wallet/1inch-api` and `privatedao/wallet/gmgn-api`: reserved
  provider secrets with no current Wallet Lambda environment references. The
  current Wallet does not use 1inch for swaps or GMGN API credentials for
  trading; Jupiter handles Solana swap builds and LI.FI handles EVM route quotes.

Agent Exchange owns its independent MagicBlock, treasury, model, storage, and
settlement settings. Move only credentials that the selected runtime still
uses. Do not delete optional payment or privacy provider state merely because
it is not part of portfolio reads; first prove its routes and clients are
removed or provide a replacement contract.
