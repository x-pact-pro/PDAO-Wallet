# Inbound WalletKit Contract Verification

## Publisher and pinned SDK

- Publisher: Reown, identified by the installed package metadata for `@reown/walletkit`.
- Package version checked: `1.7.0` (`npm ls @reown/walletkit --depth=0`).
- Publisher repository: `https://github.com/reown-com/reown-walletkit-js`, package directory `packages/walletkit`.
- The package README documents `Core.init`, passing the shared `core` into `WalletKit.init`, handling `session_proposal` and `session_request`, and the public `approveSession`, `rejectSession`, `respondSessionRequest`, and `disconnectSession` operations.
- The installed public declarations confirm the request/response shapes and that Core accepts a `storage` adapter and `customStoragePrefix`. They are under `node_modules/@reown/walletkit/dist/types/` and `node_modules/@walletconnect/types/dist/types/core/core.d.ts` for the pinned dependency graph.

## Official MCP coverage

No separate Reown WalletKit documentation MCP is available in the configured tool catalog. The available WalletConnect MCP exposes user-wallet pairing, wallet status, portfolio, transfers and swaps, but not WalletKit SDK documentation, browser-wallet integration contracts, storage lifecycle guidance, or namespace negotiation references. It therefore cannot verify the inbound wallet-side SDK contract required by this feature. No unrelated WalletConnect action was called to stand in for SDK documentation.

Per the repository's official-integration instructions, the MCP gap is handled with the publisher's own documentation rather than treated as an absolute blocker. Reown's official migration page confirms that WalletKit documentation moved to WalletConnect Docs. The official WalletKit/Namespaces guide describes `wc:` pairing, `session_proposal`, validating required and optional namespaces, approving with the negotiated accounts/chains/methods/events, and receiving `session_request` events. The guide's worked example is Polkadot-specific; the EVM behavior here is corroborated against the pinned package README and installed TypeScript declarations. References: [WalletKit migration](https://docs.reown.com/advanced/walletkit-migration), [Namespaces guide](https://docs.reown.com/advanced/multichain/polkadot/namespaces-guide), and [Wallet SDK Web usage](https://docs.walletconnect.com/wallets/web/usage).

## EVM implementation boundary

This record covers the EVM request path only. Solana inbound WalletKit behavior and its documentation/MCP gap are recorded separately in [WALLETKIT-INBOUND-SOLANA-VERIFICATION.md](WALLETKIT-INBOUND-SOLANA-VERIFICATION.md). The EVM path remains EVM account/network reads and separately reviewed `personal_sign`, `eth_signTypedData_v4`, and `eth_sendTransaction` requests. It does not inject `window.ethereum` or claim an in-wallet DApp browser. Vault storage is encrypted and session approval remains opt-in.

## Release gate

This record verifies package identity and the public SDK method/type surface using Reown's official documentation fallback because the official MCP does not cover this task. The remaining material gap is that the public namespace example is Polkadot-oriented and does not replace a real EVM dApp/device end-to-end check. Validate pairing, restart/lock restoration, request approval/rejection, and disconnect on a supported browser/device before treating the EVM connection feature as release-ready. Refer to the Solana verification record for its separate gates.
