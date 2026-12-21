# Treasury balance observation

`GET /api/treasury/status` remains protected by the existing administrator token.
The previous implementation converted every USDC balance RPC failure into
`ATA_NOT_INITIALIZED`, and defaulted a missing SOL result to zero. A transient
provider failure could therefore appear to be a successful balance observation.

The endpoint now reads the treasury system account and canonical USDC account in
one `getMultipleAccounts` request with `finalized` commitment. Both balances share
the returned `balanceContext.slot`. Only an explicit null account in that complete,
successful response proves absence. Missing, malformed or failed reads return
HTTP 503 without invented balances or provider exception details.

The token account must belong to the classic SPL Token program, the configured
treasury and the configured USDC mint, with six decimals. Its exact u64 amount is
returned as `usdcBalanceBaseUnits` and `usdc.amount`. `uiAmountString` is derived
with integer arithmetic; the optional numeric display field is never used for
accounting. A frozen account still reports its observed balance but uses the
`FROZEN` status. Native lamports must be safe integers at the JSON boundary and
also have an exact string representation. Unsafe parsed numbers are rejected.

Recent history requests `finalized` commitment and a minimum context slot matching
the balance observation. Successful signatures are labeled `finalized`; failed
transactions remain `failed`. A history RPC failure, lagging node or malformed
history response preserves the independently verified balances, with
`historyStatus: "unavailable"` and `recentSignatures: null`. A successful empty
history is instead `historyStatus: "available"` with an empty array. Neither case
asserts that history and balances are from the same block, reconciles liabilities,
or authorizes a swap.

## Verification

The pre-fix regression reproduced HTTP 200 for a failed token RPC. Handler tests
now cover HTTP 503 instead, account absence versus an initialized zero balance,
frozen accounts, ownership/mint/decimal mismatches, missing/unsafe native balances,
malformed responses, exact u64 boundaries, finalized history and anonymous access.
They use deterministic RPC fixtures and make no ledger writes or funded payments.

Publisher contracts were checked through the Solana Developer MCP and Alchemy's
official `solana_getmultipleaccounts` tool. Solana documents response order,
commitment and context at
`https://solana.com/docs/rpc/http/getmultipleaccounts` and explicit null account
absence at `https://solana.com/docs/rpc/http/getaccountinfo`.

On 2026-12-21, a separate read-only Alchemy Mainnet observation at finalized slot
484063577 returned 10,550,467 lamports in the treasury and no canonical USDC
account. An owner-token-account scan at slot 484063104 returned no USDC accounts.
These observations are time-specific balances, not proof of available project
revenue or an executed conversion. No identity-provider setting changed.

The first live endpoint check exposed a separate provider limitation: the
configured Alchemy account read succeeded at finalized slot 484070633 while the
history call returned `-32016` (minimum context slot not reached). A regression
test covers this production response. History availability is now independent
of balance availability; no commitment level or minimum-slot requirement is
lowered to obtain a successful history result.
