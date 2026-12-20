# Message approvals and connected-app identity

This change closes gaps in ordinary EVM and Solana message approvals on the
WalletConnect and Android browser surfaces. Android previously truncated
readable and base64 message previews to 800 characters. Ordinary message
signing also lacked the before/after request checks already used by transaction
and typed-data signing.

## Review and signing

- Render the complete message. Invalid UTF-8 and formatting/control characters,
  including a BOM, use a complete encoded view so signed bytes do not disappear
  from the review. Readable combining marks remain readable.
- Keep an immutable hex snapshot and give the signer a fresh byte array. Verify
  its returned signature against the reviewed bytes and selected account using
  Ethers or the existing Noble Ed25519 library. Clear temporary byte arrays and
  withhold signatures when the request expires during an awaited signer.
- Android preserves the native bridge's top-level-origin and timeout checks,
  and checks cancellation before and after signing. Its Solana message path
  uses the existing WalletConnect parser to route transaction-shaped messages
  to transaction review rather than signing them as opaque messages.
- WalletConnect pins the topic, request ID, chain, method, account, request
  parameters, peer public key, app name, and website metadata. Re-read the SDK's
  session and pending-request stores at signing and broadcast boundaries.
  Changed or expired requests and revoked account/method grants cannot sign.
- Connection approval checks the pending proposal, expiry, peer, and requested
  permissions after asynchronous wallet-session checks.

## Provider verification

The app now displays WalletConnect's Verify result. `UNKNOWN` means no origin
attestation and remains supported without an extra approval checkbox.
`VALID` requires the provider's origin to match the peer's website origin.
`INVALID` and the provider's scam signal are shown and rejected under the
owner-requested mismatched-origin/scam protection. An app-provided URL is
never presented as a verified origin merely because it is present.

WalletConnect MCP provides wallet actions but no inbound Verify/request-store
documentation. The public documentation page returned HTTP 403. The official
WalletConnect repository and the installed SignClient 2.26.1 source map agree
on Verify semantics: link mode and unknown verification carry no attested
origin, while a resolved origin is compared to `new URL(metadata.url).origin`.
WalletKit 1.7.0 supplies the pending request/proposal and active session APIs.

- Official source: <https://github.com/WalletConnect/walletconnect-monorepo/blob/master/packages/sign-client/src/controllers/engine.ts>
- Installed publisher source: `@walletconnect/sign-client/dist/index.js.map`,
  `getVerifyContext`; `@reown/walletkit` types and client store methods.
- Solana official MCP: `list_sections`, then `Solana_Documentation_Search` for
  exact-message/public-key signature verification and Wallet Standard signing.
  The current SDK documentation requires verification against the actual
  signed message and selected wallet account.

## Validation and limits

Negative cases cover hidden bytes, long messages, mutation, wrong returned
account/message, expiry during signing, changed peer/origin, revoked namespace
permissions, changed topic/ID/method/chain/parameters, missing requests, and
changed connection proposals. Positive cases retain unknown-origin/link-mode
requests and both namespace forms.

These checks validate application request binding and established-library
interoperability. They do not assess cryptographic primitives or certify a
third-party app. Authentication providers, treasury addresses and dependencies
are unchanged. Funded execution and store publication need their separate
evidence; Chrome publication remains the final program gate.
