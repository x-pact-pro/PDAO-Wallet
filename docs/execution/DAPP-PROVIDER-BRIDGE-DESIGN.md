# Third-Party dApp Provider Bridge

**Status: implementation on `codex/dapp-provider-bridge-current`; not published.** This is an initial EVM slice using EIP-6963 discovery and EIP-1193 requests. Solana Wallet Standard injection is not implemented.

## Implemented behavior

The “Add PDAO to active dApp” control requests optional scripting and specific public EVM RPC hosts, checks the active top-frame document, and injects only into that document. The extension worker derives origin, tab, and document from Chrome sender metadata. Connection approval is scoped to that tab/document; each native transfer requires a separate approval in the extension page.

Supported calls include `eth_accounts`, `eth_requestAccounts`, `eth_chainId`, `net_version`, and a bounded read-only EVM JSON-RPC allowlist for Ethereum, Base, Arbitrum, and Robinhood Chain. With an authenticated extension session, reads try the Wallet API's server-held Alchemy route first; public RPC is a read-only fallback when the user is signed out or the protected route is unavailable. The dApp page and content script never receive the Auth0 token. `eth_sendTransaction` is supported only for direct native transfers through `nativeSend.ts` review, `walletVault.ts` signing, and raw-transaction broadcast. Contract calls, custom fees, `personal_sign`, `eth_sign`, chain switching, raw signing/broadcast, and unknown methods fail closed. No key, phrase, passphrase, or decrypted signer is sent to the page or content script.

Approvals live in service-worker memory and expire after five minutes. If the service worker restarts, pending requests fail closed. The named dApps have not yet been tested; Pump.fun, Moonshot, and other contract-based workflows will need transaction-specific review support before they can sign through PDAO.

## Security and verification

Primary interface references: [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193) and [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963). Solana’s official MCP was consulted but did not provide the normative Wallet Standard details; this implementation does not advertise a Solana provider.

Focused tests in `platforms/chrome/dapp-protocol.test.mjs` cover sender origin/frame/document binding, queue isolation and cancellation, strict native-transfer shape, unsupported methods, chain/RPC mapping, Alchemy-first reads, token isolation, and public read fallback. Typecheck passes on the current-source feature worktree. Still required before release: Chrome build and manual installed-extension tests for provider coexistence, connection privacy, approved/rejected transfer, navigation, tab closure, and service-worker restart. Chrome Web Store publication remains a separate final release gate.
