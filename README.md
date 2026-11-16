# PDAO Wallet — Dual-Mode Mainnet Beta

Production-oriented beta source for PDAO Wallet. It separates Auth0 identity from blockchain custody.

## Security boundary

| Layer | Responsibility | Does not receive |
|---|---|---|
| Auth0 | Registration, Google/social login, passkeys, sessions, account recovery authentication | Mnemonic, private key, recovery secret |
| Browser vault | Local BIP-39 generation, AES-GCM encryption, local signing | Auth0 password or social credentials |
| AWS Amplify | Static web delivery over HTTPS | Plaintext wallet secrets |
| Mainnet RPC | Balance reads and signed transaction broadcast | Mnemonic or encryption key |

Account-linked recovery requires both the correct Auth0 identity and the user's separate recovery secret plus encrypted backup. Auth0 login alone cannot decrypt a wallet. Independent wallets require no Auth0 account.

## Run locally

```bash
npm ci
npm run dev
```

`public/runtime-config.js` contains public identifiers and endpoints only. Never add an Auth0 client secret to a browser app.

Set the current SPA Client ID in `public/runtime-config.js`, then set `auth0Enabled: true`. The previously supplied `AA7B5GNSIJiqY1gnzVbTrMIZcK3VYzbc` was tested against the supplied tenant on 2026-11-16 and Auth0 returned `invalid_request: Unknown client`, so it is intentionally not presented as active in this release.

## Auth0 dashboard configuration

Use a **Single Page Application**, not WS-Fed/SAML.

- Token endpoint authentication method: `None`
- Application type: `Single Page Application`
- Allowed callback URLs:
  - `http://localhost:5173/callback`
  - `https://<amplify-domain>/callback`
  - `https://wallet.privatedao.org/callback`
- Allowed logout URLs:
  - `http://localhost:5173`
  - `https://<amplify-domain>`
  - `https://wallet.privatedao.org`
- Allowed web origins: the same origins without `/callback`
- Grant type: Authorization Code
- Rotation: not required because the beta keeps the Auth0 session token in memory and does not request refresh tokens

Enable Google and X connections and attach them to this application. Enable passkeys in Universal Login. The browser uses Authorization Code + PKCE via the official Auth0 SPA SDK.

## Mainnet behavior

- Ethereum and Solana addresses are derived locally from a BIP-39 phrase.
- Ethereum and Solana balances are fetched from configured Mainnet RPC endpoints.
- Send flow creates, signs and broadcasts real Mainnet transactions only after explicit confirmation.
- RPC failure is shown as unavailable; the app never invents a balance or confirmation.
- Cross-network swaps and x402 settlement are identified as handoffs until their production providers return verifiable quotes and receipts.

## Build

```bash
npm ci
npm test
npm run build
```

Deploy the contents of `dist/` to AWS Amplify Hosting. The `_redirects` file preserves SPA callback routing.

## Chrome extension

See `extension/README.md`. The extension is a minimal companion that opens the verified hosted wallet. Keeping signing inside the audited hosted build avoids silently creating a second vault implementation during beta.

## F-Droid

The web beta is not itself an F-Droid package. Publish a reproducible Android client from a dedicated Android repository after security review. Do not wrap the site and describe the wrapper as a native audited wallet.
