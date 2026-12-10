# EVM market and route backend

This backend adds provider-backed reads and route preparation for Ethereum
Mainnet, Base Mainnet, Arbitrum One, Robinhood Chain Mainnet, and Arc Mainnet
(chain IDs `1`, `8453`, `42161`, `4663`, and `5042`). Requests use the existing
Wallet HTTP API, Lambda, Auth0 JWT authorizer, and Wallet-owned Alchemy secret.
No additional credential or database is introduced.

## API

All routes require the existing Auth0 user JWT:

| Method and path | Purpose |
|---|---|
| `GET /v1/market/networks` | Report the five configured networks and current LI.FI route availability. |
| `POST /v1/market/assets` | Read native and ERC-20 balances and token metadata from Alchemy. |
| `POST /v1/market/prices` | Read up to 20 network-and-contract token prices, preferring Alchemy Prices API and using LI.FI as a bounded EVM display fallback. |
| `POST /v1/market/top-prices` | Read the fixed BTC, ETH, USDT, XRP, SOL, USDC and DOGE USD observations from Alchemy Prices API. Requires the existing wallet JWT; no wallet address is sent to Alchemy. |
| `POST /v1/market/transfers` | Read paged incoming/outgoing activity from Alchemy's indexed transfer API. |
| `POST /v1/trade/lifi/quote` | Return a validated LI.FI route and unsigned source transaction for wallet review. |
| `POST /v1/trade/lifi/status` | Verify LI.FI status against the submitted source transaction hash and selected chains. |

EVM asset request:

```json
{
  "chainId": 8453,
  "address": "0x0000000000000000000000000000000000000001",
  "includeZero": false
}
```

Pass a returned `nextPageKey` as `pageKey` to continue through ERC-20 balances.
Each page contains at most 30 balances. Balances are returned as exact base-unit
strings; formatted amounts are included only when token decimals are available.

Price request:

```json
{
  "chainId": 8453,
  "tokens": ["0x4200000000000000000000000000000000000006"]
}
```

Transfer request accepts `chainId`, `address`, optional `fromBlock` and
`toBlock`, optional `categories`, and a returned `cursor`. The default block
window is the latest 10,000 blocks; a request is capped at 500,000 blocks and
100 records per direction. Continue with `nextCursor` to page each direction.

Quote request:

```json
{
  "fromChainId": 1,
  "toChainId": 8453,
  "fromToken": "0x0000000000000000000000000000000000000000",
  "toToken": "0x0000000000000000000000000000000000000000",
  "fromAddress": "0x0000000000000000000000000000000000000001",
  "toAddress": "0x0000000000000000000000000000000000000001",
  "fromAmount": "1000000000000000",
  "slippage": 0.005
}
```

Provide exactly one of `fromAmount` or `toAmount`. The quote endpoint checks
both chains against LI.FI's live EVM Mainnet registry, resolves both token
addresses through LI.FI, rejects flagged or mismatched tokens, and verifies the
quote's chain IDs, wallet addresses, amount, minimum output, source transaction
target, calldata, native value, approval spender, requested slippage floor, and
presence of LI.FI's integrator-fee fields. It requests the configured 25 bps
integrator fee for `pdao-wallet`; the quote includes the provider's fee and gas
breakdown for the wallet to display. The API does not sign, broadcast, or retain
a transaction. The wallet must re-simulate the refreshed transaction, show the
user its exact input/output, fees and approval, and request signature from the
wallet before broadcast.

## Data and privacy boundaries

- The backend never stores an address, balance, transfer, price query, or
  transaction request in DynamoDB or logs. Reads are provider-indexed and
  performed on demand.
- Alchemy receives the selected public address for balances and activity.
  LI.FI price lookups receive only the network and token addresses, not the
  wallet address.
- LI.FI receives the selected source/destination chains, token addresses,
  amount, slippage, and public source/destination addresses to calculate a
  route.
- The same Alchemy key used for Solana RPC failover is read from the existing
  `JUPITER_TRADE_RPC_SECRET_ARN`. `ALCHEMY_API_KEY` is required. The shared
  secret may also contain the known Solana fields `HELIUS_API_KEY`,
  `SHYFT_API_KEY`, `AGENT_GATEWAY_SOLANA_RPC_PRIMARY`, and
  `AGENT_GATEWAY_SOLANA_WS_PRIMARY`. The EVM reader validates that shared
  allowlist, uses only Alchemy, and never sends or returns the Solana
  credentials. The Lambda caches the Alchemy key in memory for one minute and
  never returns or logs it. There is no second Alchemy credential.
- The LI.FI key is read from the existing Wallet-owned
  `LIFI_API_SECRET_ARN`. Its secret contains exactly `LIFI_API_KEY`, and the
  Lambda role can read only that configured secret ARN. Quotes include the
  configured 25 bps integrator fee; the API rejects a quote if LI.FI omits or
  changes that fee. The Virginia production Lambda is wired to this secret.
  On 3 December 2026, a read-only provider quote for 1 USDC from Ethereum to
  Base returned HTTP 200 with the 25 bps PDAO integrator share and LI.FI's
  separate provider fee in its fee split. This verifies the credential and
  provider request shape; the JWT-protected production Wallet route still
  needs an authenticated UI quote check.
- LI.FI's token endpoint supplies `priceUSD` but no source timestamp. Each
  returned price has `observedAt`, the time the Wallet API fetched it; the
  in-memory value is reused for at most 15 seconds. The response-level
  `capturedAt` records when that API response was assembled.
- `internal` transfers may be requested on Ethereum or Base. They are rejected
  on Robinhood Chain. The default activity categories are `external` and
  `erc20`.
- Prices are cached in Lambda memory for 15 seconds. Token metadata is cached
  in Lambda memory for up to six hours. Neither cache is durable.

The available toolset has no LI.FI-operated MCP server for quote/fee contract
verification. This integration follows LI.FI's publisher documentation for
the REST quote response and fee fields; this provider MCP coverage gap remains
recorded.

The six routes are deployed to the existing `pdao-wallet-beta-backend` stack
in `us-east-1`. They use the existing API and Lambda; no API, Lambda, database,
or secret was created. The live route configuration was verified to require
the existing JWT authorizer, and unauthenticated probes returned `401` for all
six routes. DynamoDB TTL remains disabled. These checks verify deployment and
the authentication boundary; they do not claim authenticated wallet reads,
signing, or a Mainnet transaction. The routes are active and JWT-protected, not
guest routes or a disabled EVM feature. The UI requires a completed sign-in and
a selected EVM wallet before it requests a quote. The current Auth0 Google
shared-key redirect/MFA defect blocks that sign-in path and must be resolved
with the PDAO-owned Google OAuth client described in `AUTH0_MAINNET_RUNBOOK.md`.

The existing LI.FI credential is configured in Virginia Secrets Manager as
`privatedao/wallet/lifi-api-key` and is already wired to the Lambda. Do not
create a duplicate secret. Remaining verification is an authenticated Mainnet
quote that confirms the provider accepts the key and returns the required fee.
The wallet must still simulate the quote, show the user the transaction and
fees, and obtain the user's wallet signature before broadcast.
