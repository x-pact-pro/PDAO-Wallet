# EIP-712 approval consistency

The approval must display the fields and values encoded by the local Ethers
signer. A JSON property absent from an EIP-712 struct is not signed. Showing
such a property as a nonce, deadline, recipient, or amount would misrepresent
the approval even when the signature implementation itself is correct.

## Change

- The shared snapshot uses `TypedDataEncoder.getPayload` to validate and
  normalize the actual signed domain, schema, nested structs, arrays, and
  values. The displayed JSON and signer arguments come from that snapshot.
- The declared primary type must equal the encoder's root type. A supplied
  domain schema must describe the fields actually encoded by the signer.
- Snapshots are detached and recursively frozen. Integers are normalized
  without conversion through floating point. Ethers rejects unsafe numeric
  input and out-of-range values.
- WalletConnect approval re-reads the live session and pending request before
  and after signing. Expired/removed sessions, expired/removed requests,
  revoked accounts/methods, changed chains, and changed signed messages cannot
  receive the signature. Lookup is by the original topic and request ID.
- The resulting signature must recover the selected account for the reviewed
  message using Ethers `verifyTypedData`.
- The native browser signs its displayed snapshot and compares the current
  request before and after the asynchronous signer.

Auth0 human sign-in, Descope backend/agent identity, provider configuration,
dependency versions, and deployment addresses are unchanged. This change adds
no approval checkbox, transaction limit, or mandatory nonce/deadline to valid
EIP-712 messages. Existing per-surface request size limits are retained.

## Provider sources and capability gap

The connected official WalletConnect MCP exposes wallet actions, not WalletKit
inbound request-store or EIP-712 implementation documentation. Its action tools
were not used to send funds. The public Reown usage page was unavailable during
this check. The published, installed WalletKit 1.7.0 and WalletConnect types
2.26.0 provide the `getActiveSessions`, `getPendingSessionRequests`, session
namespace and pending-request expiry contracts used here.

- EIP-712: <https://eips.ethereum.org/EIPS/eip-712>
- Ethers 6.17.0 encoder and verification API:
  <https://docs.ethers.org/v6/api/hashing/>
- Published Ethers implementation: `ethers/src.ts/hash/typed-data.ts`,
  `TypedDataEncoder.getPayload`, `hash`, and `verifyTypedData`.

The standard makes domain fields optional and does not itself supply replay
protection. The application consuming a signature owns its nonce/expiry and
one-use semantics. This review does not claim that a field named `nonce` proves
one-use authorization, or that a valid signature proves an app's trustworthiness.

## Validation and limits

Focused tests cover canonical display, unsigned extra fields at multiple
depths, large exact integers, invalid integers, domain mismatch, primary type
mismatch, input mutation, immutable snapshots, valid SDK signing, wrong signer,
and each request/session revocation both before and during an awaited signer.
The native and WalletConnect surfaces share the same encoder snapshot.

This is an application integration review and functional signing verification.
It does not assess cryptographic primitives, certify a third-party contract,
prove Mainnet trade execution, or constitute a Certora audit. Chrome store
publication remains gated on the full non-Chrome release program.
