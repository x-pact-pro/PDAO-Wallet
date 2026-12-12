# Inbound WalletKit Contract Verification

## Publisher and pinned SDK

- Publisher: Reown, identified by the installed package metadata for `@reown/walletkit`.
- Package version checked: `1.7.0` (`npm ls @reown/walletkit --depth=0`).
- Publisher repository: `https://github.com/reown-com/reown-walletkit-js`, package directory `packages/walletkit`.
- The package README documents `Core.init`, passing the shared `core` into `WalletKit.init`, handling `session_proposal` and `session_request`, and the public `approveSession`, `rejectSession`, `respondSessionRequest`, and `disconnectSession` operations.
- The installed public declarations confirm the request/response shapes and that Core accepts a `storage` adapter and `customStoragePrefix`. They are under `node_modules/@reown/walletkit/dist/types/` and `node_modules/@walletconnect/types/dist/types/core/core.d.ts` for the pinned dependency graph.

## Official MCP coverage

The enabled WalletConnect MCP exposes user-wallet pairing, wallet status, portfolio, transfers and swaps. Its tool catalog does not expose Reown WalletKit SDK documentation, browser-wallet integration contracts, storage lifecycle guidance, or namespace negotiation references. Therefore it cannot verify the inbound wallet-side SDK contract required by this feature. No unrelated WalletConnect action was called to stand in for SDK documentation.

## Implementation boundary

The code uses only the named public SDK surface above. PDAO's behavior is intentionally narrower: EVM account/network reads and separately reviewed `personal_sign` or `eth_signTypedData_v4` requests. It does not grant transaction submission, approve Solana requests, inject `window.ethereum`, or claim an in-wallet DApp browser. Vault storage is encrypted and session approval remains opt-in.

## Release gate

This record verifies package identity and the public SDK method/type surface; it is not an official MCP contract. Repository policy (`AGENTS.md`, provider conformance gate) says a provider-dependent feature must not ship without a verified official MCP contract and requires the exact MCP gap to be recorded. Keep this feature out of production releases until Reown provides a WalletKit SDK contract through its official MCP or the repository owner explicitly changes that policy. Pairing, restart/lock restoration, request approval/rejection, and disconnect still require dApp/device end-to-end validation before release.
