# Third-Party dApp Provider Bridge

**Status:** implementation is on `codex/dapp-provider-bridge-current`; it is not yet part of a published Chrome package.

## Supported behavior

The extension adds PDAO to the active top-level dApp tab after the user explicitly enables it. The provider supports EIP-6963 discovery, bounded EIP-1193 reads, Wallet Standard discovery for Solana, per-tab connection approval, Solana message signing, reviewed Solana legacy/v0 transaction signing, and separately reviewed native EVM transfers. Unsupported signing methods, contract calls, chain switching, and unsupported networks fail closed.

The worker derives origin, tab, and document identity from Chrome sender metadata. Requests expire after five minutes and are scoped to the active document. Navigation and tab closure revoke connections and pending approvals. The page and content script receive neither Auth0 tokens nor decrypted wallet material. Solana transactions with address lookup tables are not signable until every referenced table is loaded and decoded for review; unknown or incompletely explained instructions require explicit acknowledgement.

## RPC and signing boundaries

Authenticated EVM reads use `POST /v1/trade/evm-rpc`, which resolves the Alchemy key on the server. The extension requests the optional API host permission only after the user selects “Add PDAO to active dApp.” A read-only public RPC fallback is retained for signed-out sessions or API transport failures. It cannot broadcast transactions. Native EVM transfers use PDAO’s existing fee, signing, pending-transfer, and receipt flow. Solana signatures are returned to the dApp; PDAO does not broadcast them.

## Verification and release gates

Focused tests cover request validation, sender/document scoping, queue expiry/cancellation, Wallet Standard requests, signed-message and signed-transaction matching, RPC allowlists, and the authenticated Alchemy route. Before release, build the Chrome package and manually verify provider coexistence, connection privacy, approved/rejected requests, navigation, tab closure, and service-worker restart. The named dApps (Pump.fun, Moonshot, and similar contract workflows) still need owner-device testing. Chrome Web Store submission remains the final release gate.
