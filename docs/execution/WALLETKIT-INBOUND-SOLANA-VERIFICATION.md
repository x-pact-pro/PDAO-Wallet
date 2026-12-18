# Inbound WalletKit Solana Verification

## Publisher and pinned SDK

- Publisher: Reown, identified by the installed `@reown/walletkit` package metadata.
- WalletKit version: `1.7.0`; WalletConnect Sign Client and utilities: `2.26.1` in the locked dependency graph.
- Installed public API: `WalletKit.init`, session proposal approval/rejection, request response, and disconnect APIs, as recorded in [WALLETKIT-INBOUND-EVM-VERIFICATION.md](WALLETKIT-INBOUND-EVM-VERIFICATION.md).
- Official Solana chain integration guide: [WalletConnect Solana](https://docs.walletconnect.com/wallets/chains/solana), checked 2026-12-18. The guide documents the Solana signing request inputs and response shapes, including the `signature` result for sign-and-send and the signed transaction result for sign-transaction.

## Official MCP coverage and material gap

- The configured WalletConnect MCP exposes user-wallet pairing, status, portfolio, transfers, and swaps. It does not document Reown WalletKit's inbound dApp request contract or provide a local dApp-to-PDAO WalletKit conformance harness.
- The Solana Developer MCP covers Solana APIs and transaction behavior, not WalletConnect namespace negotiation or WalletKit response schemas.
- Following the repository's official-integration rule, the publisher's WalletConnect documentation and the pinned SDK's public declarations are used for this contract. No user-wallet MCP transaction was sent as a substitute for protocol conformance.
- There is no real external dApp/device round-trip evidence in this PR. It remains a release gate after merge.

## Supported inbound methods and guardrails

The Solana namespace advertises only the methods handled by the UI:

- `solana_getAccounts` and `solana_requestAccounts` return only the session-approved Solana Mainnet account.
- `solana_signMessage` returns a Base58 signature only after displaying the decoded message. Canonical legacy and v0 transaction messages are rejected from this signing route to prevent transaction signatures being disguised as login messages.
- `solana_signTransaction` simulates, reviews, signs, verifies the request binding, and returns the signed transaction without broadcasting.
- `solana_signAndSendTransaction` requires fresh unsigned and signature-verified simulations, preserves a durable request/signature record, submits only the same locally signed bytes on an ambiguous retry, and returns `{ signature }`.

Solana legacy and v0 transactions are supported. Unknown or sensitive instructions require explicit acknowledgement, unresolved lookup tables are rejected, and the visible native SOL transfer summary includes its recipient. Requests for other Solana methods, chains, or transaction versions are not advertised or approved.

## Verification and remaining release gate

The implementation is covered by focused WalletKit, Solana transaction-review, replay, disconnect-during-broadcast, message/transaction parsing, and response-shape checks. Local tests, typecheck, and lint do not establish a real dApp/device exchange or funded Mainnet settlement. Before describing inbound Solana WalletConnect as release-ready, complete a real dApp flow for account sharing, sign-in message, non-broadcast signing, sign-and-send, user rejection, disconnect during send, and signature-status recovery on a supported browser/device. No funded transaction or production deployment is represented by this record.
