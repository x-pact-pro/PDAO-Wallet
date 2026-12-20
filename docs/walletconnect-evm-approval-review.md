# WalletConnect EVM approval review

## Scope

The shared WalletConnect EVM review, approval screen and local submission path.
Auth0 human login and the existing Descope agent integration remain unchanged.
This change does not publish a browser-store update or change network support.

## Repairs

- Copy request fields and nested access lists before asynchronous RPC reads.
  Freeze the resulting review, transaction envelope, access lists, fee fields
  and optional token metadata so approval and signing use the same snapshot.
- Bind the displayed review to the selected account, network and current app
  request digest. Suppress stale review details and disable their approval.
- Re-read WalletKit's active session and pending request at approval, after
  network revalidation and after local signing, before broadcasting. Reject
  expired/deleted requests, expired sessions, removed account/method permissions
  and changed transaction terms.
- Decode standard token `transfer`, `transferFrom` and `approve` calldata.
  ERC-721 shares the latter two selectors: use ERC-165 detection, including its
  invalid-interface check and 30,000 gas cap, to show NFT IDs instead of amounts
  or allowances. Unknown metadata retains a neutral raw-argument description.
  Only shared selectors require this probe; the standard fungible `transfer`
  method retains its amount display. Failed, malformed or inconsistent interface
  replies remain unknown even when `decimals()` succeeds.
  Show token contract, recipient/sender or spender and exact raw arguments
  separately from native value and maximum native fee/debit. ERC-20-compatible
  metadata supplies decimal amounts and unlimited-allowance labels.
- Format all uint8 ERC-20 decimal values using integer/string arithmetic.
  Native Arc USDC value and gas retain 18-decimal JSON-RPC units; the ERC-20
  interface has its own metadata. A pending local six-decimal native display
  was corrected before release.
- Keep the existing approval action; no new acknowledgement checkbox, provider
  switch, slippage cap or subscription gate is introduced.
- Retain the original signed reference after a lost submission response. A
  repeated request returns that reference instead of signing/broadcasting again.

## Verification

Focused tests cover concurrent input mutation, immutable nested review data,
request/account/network binding, session/request expiry and permission removal,
live-request invalidation before signing and before broadcast, original-hash
recovery after response loss, optional token metadata, integer formatting and
rendered recipient/allowance details. They use local fixtures and ephemeral test
wallets; they do not broadcast funded Mainnet transactions.

Run:

```sh
npx vitest run src/lib/walletConnectTransaction.test.ts
npm run typecheck
npm run lint
node scripts/test-dapp-provider.mjs
```

Local verification on 2026-12-20 passed 147 tests across six affected suites,
TypeScript, lint and the provider bridge checks. A subsequent 70-test transaction
suite covers the ERC-721 collision fix, fungible transfers on mixed-interface
contracts and failed/malformed metadata fallback.
A browser fixture rendered the
actual review component at 360px and 1440px: no horizontal overflow, with the
approval controls reachable by scrolling the dialog. This is a component check,
not an authenticated end-to-end WalletConnect transaction.

Full release CI must run on the exact isolated candidate. The working checkout
contains unrelated repairs and a paused auth migration, so it is not the release
input. Record the reviewed commit and production evidence in RELEASE-READINESS.

## Provider references and limits

- WalletConnect's connected MCP exposes wallet operations, not WalletKit SDK
  development documentation. The implementation uses the installed published
  `@reown/walletkit` / `@walletconnect/types` APIs: `getActiveSessions`,
  `getPendingSessionRequests`, session `expiry` and optional request
  `expiryTimestamp`. The pinned lockfile remains unchanged.
- ERC-20 method and optional uint8 decimals contract:
  https://eips.ethereum.org/EIPS/eip-20
- ERC-721 and ERC-165 interface detection:
  https://eips.ethereum.org/EIPS/eip-721
  https://eips.ethereum.org/EIPS/eip-165
- ethers transaction construction/serialization:
  https://docs.ethers.org/v6/api/transaction/
- Circle's official MCP search supplied ERC-20 USDC examples, but did not answer
  Arc native precision. Arc's official documentation gives the distinction:
  https://docs.arc.io/arc/references/evm-differences.md

Selector decoding describes standard ABI arguments; it does not establish a
contract's implementation, full asset effects, or safety. Optional token metadata
is read at review time and the exact encoded base-unit amount remains visible.
Gas estimation and existing nonce/chain/balance checks remain in place. This is
scoped implementation/test evidence, not a Certora certificate or a complete
wallet/backend audit. Solana review and EIP-712 changes are separate workstreams.
