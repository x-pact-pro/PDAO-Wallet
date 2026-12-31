# Local vault signing review

Review date: 2026-12-20. Scope: `src/lib/walletVault.ts` and its vault and
encrypted WalletConnect-storage regression tests.

## Behavior repaired

- A signing request owns its data before asynchronous unlock or derivation.
  Solana messages, legacy/v0 wire transactions, and provider signer metadata
  cannot be replaced through the caller's original object during that wait.
  EVM transaction fields, nested authorizations and blob bytes are copied
  through ethers normalization; message bytes and EIP-712 payloads are copied
  before accessing the vault. Address resolution uses ethers.
- Wallet records are snapshotted for each operation. Locking one wallet, locking
  all wallets, idle expiry and page exit invalidate an operation's session
  generation. Unlocking again does not authorize completion of an older request.
  The same rule applies to asynchronous secret export and restored connection
  data. Re-authenticating the same wallet without an intervening lock or expiry
  preserves pending work; a newly derived CryptoKey is not itself a revocation.
- Solana uses the existing `@noble/ed25519` signing implementation and the
  Solana SDK's message serialization and `addSignature` APIs. The vault owns
  the seed buffer and clears it on success or failure. Import validates the
  standard 64-byte seed/public-key pair with the same library. This avoids
  creating additional SDK Keypair instances whose `secretKey` getter returns
  a copy rather than access to the internal seed.
- PrivatePAY balance login signs the original reviewed challenge and rechecks
  its expiry after unlock. It does not accept a replacement challenge while
  opening the wallet.

## Verification

The focused run passed **33/33 tests**:

```sh
./node_modules/.bin/vitest run src/lib/walletVault.test.ts src/lib/encryptedWalletConnectStorage.test.ts
npm run typecheck
./node_modules/.bin/oxlint src/lib/walletVault.ts src/lib/walletVault.test.ts src/lib/encryptedWalletConnectStorage.test.ts
```

Regression cases include mutable Buffer messages on both chains; changed EVM
recipient, amount, chain, nonce, calldata, access-list entries and EIP-7702
authorization; nested EIP-712/domain mutation; replacement Solana prepared
transactions; preserved co-signatures for legacy and v0; mismatched imported
public-key suffix; locking during initial unlock, signing and connection
restore; and clearing the owned seed on success, injected signing failure,
and a lock followed by a fresh unlock, including idle expiry with a delayed
background timer. Concurrent same-wallet re-authentication is tested separately
for Solana signing, EVM signing and connection restoration. Signature interoperability is checked
using the Solana SDK, noble verification and ethers recovery with generated
test-only keys. No transaction is broadcast by these tests.

The noble test wrapper delegates to its original implementation except for
the explicit failure/cancellation cases. The production signer is unmodified
library code, not a custom cryptographic implementation.

## Provider references and limits

Consulted the Solana Developer MCP catalogue and transaction-signing search.
The returned documentation did not specify the installed compatibility SDK's
exact `addSignature` and Keypair-buffer semantics; those were checked in
`@solana/web3.js` 3.2.1's published `lib/index.esm.js` and exercised by tests.
ethers 6.17.0 `copyRequest`, `authorizationify`, `resolveAddress` and wallet
signing source define EVM normalization. MDN's official MCP documents the
`structuredClone` semantics used for EIP-712 data.

This review covers the handoff into the local signer and completion after
unlock. It does not replace the separate review-to-sign transaction binding,
simulation, WalletConnect-origin validation or receipt-recovery checks in
callers. No authentication provider, network, fee policy, slippage limit,
contract address, encrypted vault format, or provider checkout semantics is
changed here.

Clearing vault-owned mutable buffers is best effort. JavaScript strings,
library temporaries, WebCrypto internals and garbage collection are outside
the vault's zeroization control. This is not a claim of complete memory
erasure or a third-party audit certificate. Full source CI and release
workflow results must be associated with the reviewed commit before release.
