# Solana app transaction approval review

This change covers SPL transfer display and approval binding in WalletConnect
and the Android in-app browser. It preserves Auth0 human sign-in and the existing
agent/backend identity configuration. It does not change the auth provider,
deployed program addresses, swap slippage policy, or payment settlement.

## Corrected behavior

- The immutable review records the original transaction wire encoding and
  required signers. A different transaction or signer cannot reuse that review.
- SPL Transfer and TransferChecked display exact integer amounts, the mint,
  destination token account and its verified on-chain owner. Unchecked transfers
  discover the mint and reread all relevant accounts together at a context at
  least as recent as the discovery read.
- Token account and mint decoders check the owning program, initialized state,
  option tags and account layout. Token-2022 extended accounts also require the
  correct account type and mint padding; multisig-sized data is not interpreted
  as a token account. Token-2022 extension effects are not presented as decoded.
- A new associated account is inferred only from a preceding creation instruction
  whose owner, mint, token program and derived address agree. Later duplicate
  idempotent creation instructions cannot hide a valid preceding creation.
- Direct SetAuthority instructions before and after transfers remain visible.
  Approve instructions identify the delegate and raw allowance. These are
  instruction-level descriptions, not a complete account of arbitrary CPI effects.
- An account closed earlier in the transaction cannot supply trusted pre-close
  owner, mint or decimal metadata for a later transfer. The review falls back to
  raw instruction details, including when the account is subsequently recreated.
- Immediately before signing, token metadata is refreshed. Changed details return
  to review. Unavailable or malformed metadata clears old recipient labels and
  uses explicit raw instruction details, with the existing acknowledgement flow.
  Optional display metadata does not replace mandatory transaction simulation.
- WalletConnect rechecks its current pending-request and active-session stores,
  expiry, granted account/method and the reviewed request parameters before
  signing, after signing, and before broadcast. Existing duplicate-submission
  recovery retains the original signature.
- Refreshed RPC context slots constrain submission preflight separately from the
  app's request digest, so advancing slots do not invalidate journal recovery.
- The Android browser verifies that signed transaction message bytes match the
  reviewed message before returning or broadcasting it. Both affected callers
  use the metadata context slot for simulation and submission preflight.

## Validation scope

Focused fixtures cover legacy/v0 parsing, address lookup tables, simulation
failure, checked and unchecked SPL transfers, decimal precision, malformed
Token-2022 layouts, recipient changes, stale/unavailable RPC reads, immutable
reviews, session expiry/deletion, changed pending requests, exact signed-message
comparison and WalletConnect submission recovery. They use synthetic accounts
and mocked RPC responses; they do not represent a funded Mainnet transaction.

The release must pass the repository typecheck, lint, provider conformance gate
and candidate CI/platform builds. Record the exact candidate commit and workflow
results in the release handoff. Shared parser code is also consumed by Chrome;
Chrome store publication remains a separate final release gate.

## Provider references and limits

Consulted the official Solana developer MCP via `list_sections`, documentation
search and `get_documentation` for SPL Token, Token-2022 and associated accounts.
Its returned section text did not fully expose the needed binary layout code.
The publisher's canonical implementation supplied that missing detail:

- https://github.com/solana-program/token/blob/main/interface/src/state.rs
- https://github.com/solana-program/token/blob/main/interface/src/instruction.rs
- https://github.com/solana-program/token-2022/blob/main/interface/src/extension/mod.rs
- https://github.com/solana-program/associated-token-account/blob/main/interface/src/address.rs

The WalletConnect MCP provides account operations, not the WalletKit request-store
SDK contract. The installed WalletKit public declarations supply
`getActiveSessions` and `getPendingSessionRequests`; dependencies and lockfile stay
at the reviewed baseline. The existing Solana SDK supplies message decoding,
address derivation, simulation and submission. No cryptographic primitive or
on-chain program is implemented or changed here.

RPC account state can change after review; simulations are point-in-time checks,
not execution guarantees. Arbitrary program effects and Token-2022 extensions
still require detailed review. This is a scoped application repair and test
record, not a Certora report or a certificate for the whole wallet.
