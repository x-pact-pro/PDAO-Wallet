# PDAO Wallet Extension — Developer Preview v0.4.0

**Do not market or publish as a production signing wallet.** This extension currently opens the hosted wallet and injects a **namespaced, read-only** EIP-1193-like provider (`window.pdaoEthereum`) into HTTPS sites and localhost. It does **not** expose `window.ethereum`, impersonate other wallets, return accounts, or sign transactions. All account/signing requests fail closed.

## Security boundaries
- `inpage.js`: page-world provider, no secrets.
- `content.js`: same-origin message bridge to extension; no secrets.
- `background.js`: verifies sender origin against the declared origin; returns Base chain identification and rejects unapproved account/signing methods.
- No key material or mnemonic is stored in the extension. No host-side Auth0 secrets are present.
- `content_scripts` runs on all HTTPS pages and local development origins. This is a broad website access surface **and must be disclosed** to users and Chrome Web Store reviewers, even though `permissions` is empty.

## Next production milestones
1. Separate extension encrypted vault and unlocking lifecycle, with Argon2id/secure KDF, versioned encrypted storage, session expiration and backup/recovery verification. Never copy mnemonic from the web app automatically.
2. Dapp connection request UI showing verified requesting origin and explicit account/chain permissions, with per-origin persistent grants, revoke and session invalidation.
3. Approval UI for each signature/transaction with parsed calldata, destination, amount, network, simulation, allowance risk and reject/timeout; block blind signing by default.
4. EVM chain-specific provider routing (Ethereum, Base, Robinhood) and Solana Wallet Standard integration, no fake network balances.
5. Automated malicious-site, cross-origin spoofing, replay, concurrent request, tab lifecycle, RPC poisoning and phishing tests; third-party wallet audit.
6. Real user-authorized low-value Mainnet send/swap E2E receipts and Chrome Web Store policy review.

## Local test
Chrome > Extensions > Developer mode > Load unpacked > select `extension/`. In an HTTPS test page's console run `await window.pdaoEthereum.request({method:'eth_chainId'})` and verify `0x2105`. `eth_requestAccounts` must reject. Do not import a funded seed into the preview.
