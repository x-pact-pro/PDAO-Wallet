# PDAO Keyring: unified accounts, portfolio, and trading architecture

## The architecture in one sentence

Use one locally controlled **keyring** as the recovery and account-generation
source, derive a bounded set of per-chain accounts from it after the user
unlocks the wallet, and combine their chain-verified balances in one portfolio
and one trading interface. The keyring has an internal wallet-group ID; it does
not pretend that a public address can reveal another address.

This matches the fast interaction model of a launch-market app: one asset
search, one amount entry, one quote/review flow, and one activity timeline.
Underneath that interface, each chain retains its own address, inventory
reader, transaction builder, signer, fee model, and finality check. The shared
experience is a product layer; it is not a shared key or an invented
cross-chain transaction.

## Product model

Present one **PDAO Wallet** portfolio, backed by an explicit account graph:

- A wallet group is the user's chosen way to organize accounts. It is not a
  blockchain address and does not imply that every address can be derived from
  every other address.
- An account is one public address controlled by a local key, a connected
  wallet, a hardware wallet, or a watch-only import.
- A network account is an account on one chain. The same EVM address is
  queried separately on Ethereum, Base, Arbitrum, Robinhood Chain, Arc, and
  every other enabled EVM network. Solana addresses are distinct from EVM
  addresses because they use a different key curve and derivation scheme.
- The portfolio is the union of the network accounts explicitly added to a
  wallet group. Balances are read from the chain or a chain-specific indexer;
  token prices, market listings, NFT services, and swap venues do not determine
  whether an owned balance exists.

```mermaid
flowchart LR
  U[User-controlled keys] -->|derive locally| G[Wallet group]
  E[External wallets] -->|accounts user authorizes| G
  W[Watch-only addresses] -->|explicit import| G
  G --> R[Address registry]
  R --> S[Solana inventory: Helius DAS + RPC verification]
  R --> V[EVM inventory: chain indexer + RPC]
  S --> P[Unified portfolio]
  V --> P
  P --> M[Optional price enrichment]
  P --> T[Network-specific trade adapters]
  T --> Q[Quote, validate, simulate, review]
  Q --> A[User signs with the selected network wallet]
  A --> F[Finality check and balance reconciliation]
  F --> P
```

## The one-address boundary

A single public address cannot reveal other addresses derived from the same
recovery phrase, prove that a different-chain address belongs to the same
person, or grant authority to spend from another wallet. Searching possible
derivation paths for an externally supplied address is neither reliable nor
safe.

So “discover every address from one address” is not a technically valid wallet
operation. The usable equivalent is “discover the accounts derived from one
unlocked keyring.” A public address by itself is only one account. PDAO can
give the user one portfolio view through these explicit paths:

1. **PDAO-created or restored wallet:** after local unlock, derive additional
   accounts on-device using the derivation profile that matches the imported
   wallet. For PDAO's current first accounts, preserve Solana
   `m/44'/501'/0'/0'` and EVM `m/44'/60'/0'/0/0`. For later accounts, use the
   profile's account index (`m/44'/501'/{i}'/0'` for the selected Solana
   profile and `m/44'/60'/0'/0/{i}` for the selected EVM profile) and verify
   that index zero reproduces the saved address before scanning. Query only
   derived public addresses. Store the
   derivation profile and path with each local account so a later transaction
   can be signed by the matching key. Scan a small bounded range, apply a
   documented unused-account gap, and offer “Scan more.” Never upload the
   recovery phrase, seed, or private keys.
2. **External wallet or watch-only address:** show only accounts the provider
   returns after permission, or addresses the user imports. To group another
   address, ask the user to connect that wallet and sign a fresh,
   domain-bound ownership challenge on that chain. Store the public proof and
   address link only if the user opts in. Do not infer or derive sibling
   accounts from the address.

Auth0 identifies the signed-in PDAO user; it is not a wallet key, ownership
proof, or permission to read a private wallet. Address grouping must remain
available locally and must not require an Auth0 session. A server may index
public data for an explicitly supplied address without learning the user's
seed.

Do not silently derive or sign from a seed phrase imported from another wallet
until the user selects a matching path profile and the first derived address
matches the imported address. Wallet vendors use different path conventions;
choosing the wrong one can make funds look missing or make the wallet sign
from an unexpected account.

## Address registry

Represent each account as a local record:

```ts
type WalletAccount = {
  accountId: string
  groupId: string
  source: 'pdao-local' | 'wallet-standard' | 'eip1193' | 'watch-only'
  family: 'solana' | 'evm'
  address: string
  derivationPath?: string // local wallets only; never a secret
  providerId?: string
  label: string
  networks: string[]
  signing: 'local' | 'external' | 'read-only'
  ownershipProof?: { chainId: string; verifiedAt: string; nonceId: string }
}
```

The account registry is the source for the portfolio and account picker. It
must deduplicate the same EVM address per family while retaining the set of
enabled networks. Solana keeps separate addresses and providers. A read-only
account can never enter a signing flow.

### Derivation and account linking

- EVM child accounts use the verified wallet profile's BIP-44 path and retain
  the child index. The same EVM public address is checked independently on
  each configured EVM chain.
- Solana child accounts use the verified wallet profile's SLIP-0010 Ed25519
  path and retain the full path. PDAO's selected profile must reproduce its
  current account zero before any additional account is shown. Existing
  external-wallet accounts are treated as opaque; do not assume their path or
  seed.
- Migration to multi-account local wallets requires a new encrypted-vault
  schema that stores account paths and account identifiers, plus signer
  changes that rederive the selected path and verify its public address before
  signing. Do not add extra visible addresses until signing, restore, export,
  and backup flows all preserve that mapping.
- External address linking uses one-time, expiring, replay-protected challenges
  containing the relying-party origin, account family, network, address,
  purpose, nonce, and expiry. Verify the chain-native signature before marking
  the link as proven. A link proves control of that address only; it does not
  expose other accounts owned by the same provider.

## Balance and token discovery

Inventory adapters return a uniform result while preserving source and
completeness details:

```ts
type InventorySnapshot = {
  network: string
  address: string
  observedAt: string
  chainHead?: string
  source: string
  complete: boolean
  continuation?: string
  assets: Array<{
    contractOrMint: string
    rawAmount: string
    decimals?: number
    name?: string
    symbol?: string
    image?: string
    spendable: boolean
  }>
}
```

- **Solana fungible assets:** use Helius DAS `getAssetsByOwner` with fungible
  inventory enabled and paginate every page. Use the `last_indexed_slot` and
  `total` values as source evidence. Validate mint, owner, token program,
  integer raw amount, and decimals. Verify or recover balances through classic
  SPL Token and Token-2022 account reads if DAS fails or returns malformed
  rows. Aggregate by `(owner, mint, token program)` without dropping valid
  rows when another row is bad. Use Helius metadata for names, symbols and
  artwork; missing artwork must never hide the balance.
- **Native Solana SOL:** read the confirmed balance from the configured
  Solana RPC path independently of token indexing.
- **EVM assets:** use the configured indexed token-balance API per network,
  validate the returned chain ID, contract address, raw balance and metadata,
  and use RPC reads for native assets and supported token fallbacks.
- **Locked and staked assets:** use a separate authoritative protocol adapter.
  Label them as locked or withdrawable; do not add them to spendable totals
  until their on-chain withdrawal state says they are available.
- **Prices:** enrich holdings after inventory. Missing or stale prices show as
  “unpriced”; they never filter out the token.

Cache metadata by `(network, contractOrMint)` for up to 24 hours with
source/provenance. Keep balance snapshots short-lived, refresh after a
confirmed transaction, and return per-account completeness rather than a
single all-or-nothing status. Never cache balances across accounts.

Implement inventory providers behind one interface, such as
`getInventory({ network, address, cursor })`. Its response carries verified
asset rows, source, slot/block, observation time, and completeness. An
independent metadata cache is keyed by network plus mint/contract. A separate
price adapter enriches the inventory later and may return “unpriced”; it must
not remove an asset from the list. Market discovery and swap quote providers
must not be used as the balance index.

The display must distinguish:

- verified zero balance;
- a positive balance with complete metadata;
- a positive balance missing metadata or price;
- an incomplete indexer response with validated partial rows;
- a provider/auth/network failure.

## Trading experience

Give the user a Pump.fun-like fast path—network, token search, buy/sell amount,
slippage, priority fee, quote preview, and transaction status—while retaining a
separate, explicit adapter for each chain:

- **Solana:** Solana-native venues and aggregators build the transaction.
  Preserve token-program and mint validation, account checks, fee/priority
  information, transaction simulation where supported, and wallet approval.
- **EVM:** use the supported route provider for the selected source chain.
  Validate chain IDs, token contracts, recipient, transaction target, calldata,
  quote expiry, slippage, gas estimate, and minimum received. For cross-chain
  routes, show both route legs and bridge/provider fees.
- **Other networks:** keep disabled only when the chain has no verified RPC,
  provider route, wallet signing method, or finality adapter. Name that missing
  dependency directly in the UI and operational status.

All routes share one review state machine:

`draft → quoted → validated → simulated (when supported) → user-approved → submitted → finalized → reconciled`

The server may fetch quotes, build unsigned transactions, validate provider
responses, submit a user-signed transaction when the flow requires a relay, and
verify finality. It must never sign user trades with a server-held key. A
cross-chain bridge is not atomic: show the source-chain confirmation, bridge
status, destination-chain execution, and recovery path as separate stages.

Refresh the portfolio from the confirmed transaction result. Do not declare a
trade complete from a provider's quote or submission response alone.

Use one front-end trade state machine and a chain adapter contract, such as
`getQuote`, `validateQuote`, `buildUnsignedTransaction`, `simulate`,
`requestUserSignature`, `submit`, and `confirm`. Unsupported methods return a
clear capability result; they must not fall through to another chain's signer
or silently switch networks. A selected keyring account signs only when its
derived public address matches the quote's payer and current network.

## Immediate production diagnosis

For Solana address `2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL`, a
server-side Helius `getAssetsByOwner` request using the configured production
credential returned five DAS rows, including fungible PDAO and JV1. This
proves those balances exist in the inventory source.

The production API Gateway reported 152 4xx responses for
`POST /v1/market/assets` in the observed 24-hour window; the Lambda reported
150 invocations in that window. Its JWT authorizer is configured with the
production Auth0 custom-domain issuer, the Wallet API audience, and the
`POST /v1/market/assets` route. The stage has no access-log destination, so the
available telemetry does not identify whether the Lambda rejects its verified
JWT context, the request validation rejects the body, or the provider returns
a 4xx such as throttling. Do not change Auth0 or weaken authorization based
only on aggregate 4xx metrics.

The local branch now adds fixed, credential-free Lambda reason codes for
authentication rejection, invalid Solana inventory requests, missing Helius
secret access, Helius throttling, upstream network failures, and invalid
upstream responses. These diagnostics are tested to exclude wallet addresses,
JWT data, and provider keys. They are **not in production yet**. After this
change is released, read the reason for `/v1/market/assets`, fix the owning
layer, and verify the same address through the authenticated production route.
If the API Gateway authorizer accounts for the remaining non-Lambda 4xx
responses, add stage access logs containing only request ID, route key,
response status, integration status and latency. Never log authorization
headers, JWT claims, wallet addresses, token amounts, query values, or provider
URLs containing keys. Keep log retention bounded.

## Delivery sequence and acceptance

1. Keep the current fix that preserves every provider-authorized external
   account and correctly clears “partial” when a full RPC fallback succeeds.
2. Add safe production failure telemetry and fix the exact reason for the
   current Solana DAS route errors.
3. Add local HD account records only alongside selected-path signing,
   account-zero compatibility checks, and restore-flow migration; ship account
   scanning as an explicit user action.
4. Validate the Solana and each EVM inventory adapter independently, including
   pagination, missing metadata, stale cache, provider failure, and full
   fallback reads.
5. Validate each trading adapter with real Mainnet quote/transaction
   simulation and wallet-signing review before enabling that network.
6. Confirm finality, actual fees, asset deltas, and refreshed balances after
   user-approved minimum-value Mainnet trades. Keep test fixtures clearly
   separated from this evidence.

## Official integration references

- Helius DAS `getAssetsByOwner`: https://www.helius.dev/docs/api-reference/das/getassetsbyowner
- Helius fungible token support: https://www.helius.dev/docs/das-api#fungible-tokens
- Solana Developer Documentation: https://solana.com/docs
- PDAO implementation: `src/lib/walletVault.ts`, `src/lib/externalWallets.ts`,
  `src/lib/portfolio.ts`, and `backend/wallet/evmMarket.cjs`.
