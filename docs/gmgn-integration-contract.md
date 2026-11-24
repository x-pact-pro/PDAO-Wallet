# GMGN token import and provider-account boundary

Reviewed 2026-11-22 in the canonical wallet. The useful integration implemented
here is a **pure token-identity parser**. It does not authenticate with GMGN,
resolve user URLs, obtain market data, choose a venue or execute a trade.

## Import contract for PumpTradeDesk

```ts
type LaunchTokenIdentity = {
  mint: string
  source: 'mint' | 'gmgn' | 'pump'
}

parseLaunchTokenInput(input: unknown): LaunchTokenIdentity | null
```

The synchronous export is in `src/lib/launchTokenInput.ts`. Pass the input on the
user's explicit Get quote action, display the normalized mint, and send only
that mint to the independently selected trade adapter. The `source` field
records where the identity was parsed; it is not a venue selection.

Accepted formats at this checkpoint:

| Input | Evidence / behavior |
| --- | --- |
| Manual Solana address | Canonical base58 encoding of exactly 32 bytes. This proves format, not that the address is a mint or is tradable. |
| `https://pump.fun/coin/<mint>` | Official first-party coin URLs independently indexed by the frontend owner; exact examples linked below. |
| `https://gmgn.ai/sol/token/<referral>_<mint>` | Exact token-page form in GMGN's official referral guide. Only the explicit mint is retained; the referral is discarded. |
| `https://www.gmgn.cc/kline/sol/<mint>` | Solana chart URL explicitly published by GMGN's chart integration guide. |

Tracking query parameters and fragments do not determine the mint. Credentials,
lookalike hosts, non-HTTPS URLs, nondefault ports, backslashes, encoded/path
traversal tricks, wrong chains, wallet-address pages and additional path segments
are rejected. Input length is bounded. No source URL, referral, action, fee or
authorization survives in the result.

Bare `gmgn.ai/sol/token/<mint>` returned HTTP 403 to this reader, and the reviewed
official repository supplied no plain-path example. It is not enabled solely by
assuming the referral prefix is optional. Moonshot/Fomo name/index routes and
short links also have no verified by-mint contract in this review; they return
null. Users can paste the actual mint manually. No token is inferred from its
ticker, display name, numeric ID or a query parameter.

Official format evidence:

- GMGN [referral guide](https://docs.gmgn.ai/index/referral-link) publishes
  `https://gmgn.ai/sol/token/7rpqjHdf_ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82`
  as its token-page example. Some HTML text extractors omit its code block;
  the exact URL was verified in the retrieved first-party HTML.
- GMGN [chart integration guide](https://docs.gmgn.ai/index/cooperation-api-integrate-gmgn-price-chart)
  explicitly documents `www.gmgn.cc/kline/sol/<token CA>`.
- First-party Pump examples supplied by the frontend owner's independent index
  check: [example one](https://pump.fun/coin/D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump)
  and [example two](https://pump.fun/coin/DCg3LSgyxrf6NFE9X6TXuJJhNycB2sbyhTyTg6zbpump).
  Direct Pump homepage access returned 403 in this worker's environment.
  Index/route evidence is not a trade or token-safety assessment.

The fixture suite is `src/lib/launchTokenInput.test.ts`; it covers explicit
identity extraction, canonical byte length, ambiguity/lookalike rejection,
referral/query removal, unchanged venue semantics and absence of URL fetching.
Run `node node_modules/vitest/vitest.mjs run src/lib/launchTokenInput.test.ts`.
No actual quote, account or trading API was invoked by these tests.

## Current official GMGN API contract

The old [Solana trading integration article](https://docs.gmgn.ai/index/cooperation-api-integrate-gmgn-solana-trading-api)
now points to GMGN OpenAPI and `gmgn.ai/ai`; it no longer supplies the historical
`/defi/router/v1/sol/tx/...` contract. This does not prove those old endpoints
have ceased operating, but they cannot be treated as the current supported
unsigned-transaction interface from the reviewed documentation.

The current [Agent API guide](https://docs.gmgn.ai/index/gmgn-agent-api) describes
GMGN-hosted wallets and API-key enrollment. The official docs link the
`GMGNAI/gmgn-skills` repository. Its inspected commit is
`3a8cd516d640dd6d5322b9890ff819f860b61280`:

| Operation | Pinned client evidence | Authentication |
| --- | --- | --- |
| Token information | `GET /v1/token/info`, `OpenApiClient.ts:386` | `X-APIKEY`, timestamp, UUID client ID |
| Quote | `GET /v1/trade/quote`, `OpenApiClient.ts:547` | Same basic API authentication; no request-signing key |
| Swap | `POST /v1/trade/swap`, `OpenApiClient.ts:561` | API authentication plus `X-Signature` |
| Order status | `GET /v1/trade/query_order`, `OpenApiClient.ts:569` | Signed authentication |
| Wallet holdings | `GET /v1/user/wallet_holdings`, `getWalletHoldings()` | Signed authentication, despite broader guide shorthand about query-only access |

The fixed SDK host is `https://openapi.gmgn.ai` (`src/config.ts:73`).
`src/commands/swap.ts:12` requires `from_address` to match the API-key binding;
multi-wallet trading likewise requires bound accounts. A public wallet address
or Phantom connection alone does not prove GMGN account authorization.

The API signing key is a **separate registered request-authentication key**, not
the Solana/EVM blockchain private key or wallet recovery phrase. `signer.ts`
supports Ed25519 and RSA-PSS/SHA-256 and signs the method-independent contract
message built from subpath, sorted encoded query, serialized body and timestamp.
Source comments specify a five-second timestamp tolerance and seven-second
replay window; these were inspected, not tested against the provider. The
official SDK avoids automatic retry for signed POST mutations. None of this
source was installed, executed or copied into a wallet key-import flow.

Official source links:

- [OpenApiClient at the inspected commit](https://github.com/GMGNAI/gmgn-skills/blob/3a8cd516d640dd6d5322b9890ff819f860b61280/src/client/OpenApiClient.ts)
- [Request signer](https://github.com/GMGNAI/gmgn-skills/blob/3a8cd516d640dd6d5322b9890ff819f860b61280/src/client/signer.ts)
- [Swap command / account binding](https://github.com/GMGNAI/gmgn-skills/blob/3a8cd516d640dd6d5322b9890ff819f860b61280/src/commands/swap.ts)
- [Host configuration](https://github.com/GMGNAI/gmgn-skills/blob/3a8cd516d640dd6d5322b9890ff819f860b61280/src/config.ts)

## Documentation drift and remaining integration evidence

Older guide/README sections still describe IP whitelisting. The official
[v1.2.8 announcement, discussion 116](https://github.com/GMGNAI/gmgn-skills/discussions/116)
explicitly removes mandatory fixed-IP binding for OpenAPI trading. **Do not
impose a mandatory fixed-IP restriction from the older text.** The guide also
describes IPv4-only access; that transport statement was not live-tested here.
No network-interface configuration or egress-IP lookup was performed.

A separate [Binance Agentic Wallet tutorial](https://docs.gmgn.ai/index/agentic-wallet-login-tutorial)
describes its own account eligibility, pairing and provider-wallet workflow.
It does not establish a generic Phantom/MWA-to-GMGN trading connection.

No existing authorized GMGN account integration was found in the inspected
canonical source, and no registered GMGN connector was available. This is not
a claim that the customer has no GMGN account elsewhere. No credential store
was searched, no personal account was queried, and no key or enrollment was
requested. The official repository's demo key is expressly for testing and was
not used or packaged as production access.

No provider trading adapter is activated on this evidence. A customer-authorized
hosted-account integration remains possible, but needs a confirmed account
binding, its current permission/plan contract and a server-owned credential
reference that never imports blockchain wallet keys. A partner self-custody
route would instead require the actual official public or confidential partner
contract, permitted response fixtures and an unsigned-transaction inspection
path. Neither is inferred from the historical router article.

Before either trading integration is represented as working, acceptance must
cover exact customer/account binding; allowed chain/token/amount/slippage/fee
controls; authentication and replay rejection; quote versus mutation separation;
safe retry/status recovery without duplicate orders; source-bound transaction
inspection if local signing is offered; and separately authorized end-to-end
execution/receipts. Fixtures, published API documentation, parsed token identity
and successful funding/settlement are different evidence.

Scope performed: official public documentation/source reads and offline parser
tests only. No GMGN authentication request, quote, trade, signing, payment,
account enrollment, private-key import or deployment occurred.
