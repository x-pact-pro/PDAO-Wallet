# Agent Exchange settlement repair — 20 December 2026

This review covers the Exchange's payment verification, seller accounting,
scheduled payout recovery, and job-bound PrivatePAY submission. It is a source
and deterministic-test review, not evidence of a funded Mainnet transfer or an
independent audit certificate.

## Review boundary

Production changes are limited to `src/handler.mjs`, `src/solana.mjs`,
`src/settlement.mjs`, `src/storage.mjs`, and the canonical-origin ordering in
`src/privatepay-status.mjs`. Their regression tests accompany the changes.
Current integration instructions point to `agents.pdaowallet.com`.

The release base is main commit
`5852d013238a432816f40af04f96ab2b0dbcbad2`. Human login remains on the existing
Auth0 configuration; agent authentication retains its existing configuration.
The pending Auth0-to-Descope migration is excluded at the owner's request.
No deployed contract addresses, provider credentials, fee rates, or identity
settings are changed by this repair.

## Corrected behavior

| Boundary | Behavior and evidence |
| --- | --- |
| Amount precision | External-seller USDC terms, fees, accounting and payouts carry integer base-unit strings. Comparisons use `BigInt`, including values above JavaScript's safe-integer range. Zero, excess precision and out-of-u64-range payouts are rejected. Existing decimal display fields remain compatible. |
| Worker overlap | A conditional database update requires the current, unexpired settlement lease before saving a signed payout. A stale worker cannot replace the newer worker's prepared transaction. |
| Ambiguous RPC result | The signed wire transaction, signature and blockhash lifetime are persisted before broadcast. Recovery reconciles the existing signature and can only resend the same bytes while valid. It never builds a second payout automatically. |
| Payout intent | Recovery verifies the saved signature, fee payer, token source, mint, destination, exact amount, decimals and settlement memo before contacting RPC. A valid signature on the wrong payout also fails. |
| Finality | Processed or confirmed observations remain pending, including observed errors. Finalized success is reconciled with transaction evidence; finalized failure is recorded. Expiry without a proven result requires review. |
| Signing buffers | Established TweetNaCl and Solana SDK interfaces handle signing. The signer owns its mutable secret buffer, which is cleared in `finally` immediately after signing, before post-sign RPC calls. Invalid key material and mismatched treasury ownership are rejected. |
| PrivatePAY jobs | Submitted payer and signed checkout terms must match the stored job before facilitator verification, settlement or service execution. Payer and local terms are saved whether or not the caller supplies an idempotency key. Previously validated legacy challenges remain usable. Deferred challenges are checked against the original local terms before storage; legacy pending jobs without those terms require recovery of the original record. |
| Public facilitator API | Supported `verify` and `settle` operations remain available. Matching signed terms are forwarded unchanged; provider HTTP 202 stays pending. Public responses retain metadata redaction. Settlement does not itself authorize fulfillment of a different Exchange job. |

The signing-buffer checks cover buffers owned by this implementation. JavaScript
strings, garbage collection and internal allocations made by dependencies do not
offer a whole-process memory-erasure guarantee. No production private keys are included in
the tests or release evidence; signing fixtures use synthetic keys.

## Validation

Using Node.js 24.23.0:

- Full Exchange suite: 299 tests, 298 passed, one existing optional test skipped,
  zero failures; patched elliptic implementation regression passed.
- All 17 settlement tests passed, including valid signatures for both seed and
  full-key inputs, base58 leading-zero handling, and ambiguous RPC failure.
- PrivatePAY lifecycle coverage includes keyed, unkeyed and legacy unkeyed
  jobs: valid payments execute once, while changed amounts or request payers
  are rejected before facilitator calls.
- Deferred-challenge tests reject changed amounts, payers, recipients, payment
  IDs and resources before exposing a signable intent. Missing legacy binding
  data retains the original checkout for recovery without starting a payment.
- Provider conformance gate, syntax checks and local smoke passed.
- CI must repeat the complete suite on the immutable integration commit before
  production deployment. The existing deployment workflow captures the current
  Lambda package/configuration and deploys only after the same-commit checks pass.

Tests cover normal settlement, provider pending responses, modified terms,
cross-payer submission, invalid signatures, wrong payout intent, lease overlap,
large atomic amounts, blockhash expiry and receipt redaction. RPC and provider
responses in these tests are fixtures; no customer funds were moved.

## Provider contract and remaining external evidence

The official x402 MCP documentation describes `/verify` and `/settle` accepting
payment payloads with payment requirements, with resource fulfillment owned by
the resource server:
https://x402.gitbook.io/x402/core-concepts/facilitator

The available MagicBlock MCP exposes SPL operations but no x402 settlement
documentation. Its official payments documentation returned HTTP 403 during
this review. This change preserves the existing MagicBlock wire contract and
does not infer a new provider API from that unavailable page.

The installed Solana SDK source documents the `Signer` interface and shows that
`Keypair.secretKey` returns a copy. The installed TweetNaCl documentation covers
its standard seed-to-keypair API. Regression tests verify interoperability by
checking complete Solana transaction signatures.

The previously obtained Certora result applies only to the separate EVM payment
router and its stated properties. It does not certify these JavaScript handlers.
The Certora Runs API access block remains unresolved; no backend audit report,
funded PrivatePAY settlement, or new contract deployment is claimed here.

Chrome Web Store publication remains the final gate after the non-Chrome repair
workstreams are verified.
