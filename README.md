# PDAO Wallet ($PDAO)

[![PDAO Wallet CI](https://github.com/x-pact-pro/PDAO-Wallet/actions/workflows/ci.yml/badge.svg)](https://github.com/x-pact-pro/PDAO-Wallet/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/x-pact-pro/PDAO-Wallet?style=flat)](https://github.com/x-pact-pro/PDAO-Wallet/stargazers)
[![Website](https://img.shields.io/badge/Website-pdaowallet.com-8B1E3F)](https://pdaowallet.com)
[![Chrome Web Store](https://img.shields.io/badge/Chrome-Web%20Store-4285F4)](https://chromewebstore.google.com/detail/ckjgdmmkajjebofnmjmpfjlibkhpfdgh)
[![Microsoft Edge](https://img.shields.io/badge/Edge-Add--ons-0078D7)](https://microsoftedge.microsoft.com/addons/detail/gafiammlmmbcaaloihgpgbgiblhiogom)
[![JetBrains](https://img.shields.io/badge/JetBrains-Marketplace-000000)](https://plugins.jetbrains.com/plugin/38066-pdao-wallet)
[![MCP](https://img.shields.io/badge/MCP-Agent%20Exchange-111111)](https://agents.pdaowallet.com/mcp)

**PDAO Wallet** is the primary brand for a self-custody multi-chain wallet and Prediction Market Launchpad. The live product title is **PDAO Wallet | Multi-Chain Self-Custody & Prediction Market Launchpad**. Canonical product home: **[https://pdaowallet.com](https://pdaowallet.com)**.

PrivateDAO is a separate organization product at [https://privatedao.org](https://privatedao.org), titled **PrivateDAO | Private decisions. Verifiable outcomes.** PrivateDAO Agent Exchange is the agent marketplace at [https://agents.pdaowallet.com](https://agents.pdaowallet.com), titled **PrivateDAO Agent Exchange | Discover. Execute. Verify.**

This repository is the selected wallet source. One React and TypeScript application feeds the web app, Linux browser install, Chrome and Firefox extensions, and the Android Capacitor app. The static discovery hub lives in [`docs/`](docs/index.html) and is ready for GitHub Pages and Cloudflare Pages (`docs.pdaowallet.com`).

## Canonical links

| Surface | URL |
| --- | --- |
| Product | [https://pdaowallet.com](https://pdaowallet.com) |
| Prediction Market Launchpad | [https://pdaowallet.com/prediction-markets](https://pdaowallet.com/prediction-markets) |
| Whitepaper | [https://pdaowallet.com/pdao-wallet-whitepaper.html](https://pdaowallet.com/pdao-wallet-whitepaper.html) |
| Whitepaper short route | [https://pdaowallet.com/whitepaper](https://pdaowallet.com/whitepaper) |
| Token utility | [https://pdaowallet.com/pdao-token.html](https://pdaowallet.com/pdao-token.html) |
| AI discovery (`llms.txt`) | [https://pdaowallet.com/llms.txt](https://pdaowallet.com/llms.txt) |
| Full knowledge base | [https://pdaowallet.com/llms-full.txt](https://pdaowallet.com/llms-full.txt) |
| Entity metadata | [https://pdaowallet.com/about.json](https://pdaowallet.com/about.json) |
| Tokenomics | [https://pdaowallet.com/tokenomics.json](https://pdaowallet.com/tokenomics.json) |
| PrivateDAO | [https://privatedao.org](https://privatedao.org) |
| Agent Exchange | [https://agents.pdaowallet.com](https://agents.pdaowallet.com) |
| MCP (live Streamable HTTP) | [https://agents.pdaowallet.com/mcp](https://agents.pdaowallet.com/mcp) |
| MCP registry alias | [https://agents.privatedao.org/mcp](https://agents.privatedao.org/mcp) |
| OpenAPI | [https://agents.pdaowallet.com/openapi.json](https://agents.pdaowallet.com/openapi.json) |
| Official X | [@PDAOGold](https://x.com/PDAOGold) |
| Founder X | [@GoldenFahd](https://x.com/GoldenFahd) |
| Superteam | [Private-dao-1](https://superteam.fun/earn/t/Private-dao-1) |
| GitHub | [x-pact-pro/PDAO-Wallet](https://github.com/x-pact-pro/PDAO-Wallet) |

## Live distribution

| Channel | Identifier / link |
| --- | --- |
| Google Chrome Web Store | [`ckjgdmmkajjebofnmjmpfjlibkhpfdgh`](https://chromewebstore.google.com/detail/ckjgdmmkajjebofnmjmpfjlibkhpfdgh) |
| Microsoft Edge Add-ons | [`gafiammlmmbcaaloihgpgbgiblhiogom`](https://microsoftedge.microsoft.com/addons/detail/gafiammlmmbcaaloihgpgbgiblhiogom) |
| Solana Mobile Seeker | `v1.0.777` · `solanadappstore://details?id=com.pdaowallet` |
| Huawei AppGallery | Live listing |
| JetBrains Marketplace | [plugin/38066-pdao-wallet](https://plugins.jetbrains.com/plugin/38066-pdao-wallet) |

## $PDAO tokenomics

Solana Token-2022 mint: [`9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump`](https://solscan.io/token/9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump)  
Jupiter listing: [jup.ag/tokens/9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump](https://jup.ag/tokens/9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump)  
Jupiter Verified · immutable metadata (`updateAuthority: null`) · TGE `2026-06-23`  
On-chain Token-2022 metadata currently reports name `PrivateDAO`, symbol `PDAO`, mint authority disabled, freeze authority disabled.

| Field | Official published figure |
| --- | --- |
| Max supply | `1,000,000,000` |
| Total supply | `958,972,305.484242` |
| Burned on-chain | `41,027,694.515758` |
| Dev allocation | `3%` (`30,000,000`) locked 6 months on Streamflow Finance |
| Streamflow contract | [`3s5gg6upQXd4USTUQKdrWPBexEa2sZwzoD4P3HLA4tUK`](https://app.streamflow.finance/contract/solana/mainnet/3s5gg6upQXd4USTUQKdrWPBexEa2sZwzoD4P3HLA4tUK) |
| Circulating supply | `928,972,305.484242` |

Live supply APIs (plain text):

- Total: [https://api.pdaowallet.com/api/supply/total.txt](https://api.pdaowallet.com/api/supply/total.txt) · [https://pdaowallet.com/api/supply/total.txt](https://pdaowallet.com/api/supply/total.txt)
- Circulating: [https://api.pdaowallet.com/api/supply/circulating.txt](https://api.pdaowallet.com/api/supply/circulating.txt) · [https://pdaowallet.com/api/supply/circulating.txt](https://pdaowallet.com/api/supply/circulating.txt)

Explorers: [Solscan](https://solscan.io/token/9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump) · [holders](https://solscan.io/token/9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump#holders) · [Solana Explorer](https://explorer.solana.com/address/9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump)

Primary pool: Pump.fun AMM (PDAO/USDC) `9Gu3KNFBebvixneEG6JcJVB2Y8YT9HWhE9coRUtBqTfd`

On-chain `getTokenSupply` is the live mint reading. Official published APIs remain the figures above until those endpoints are updated.

## Utility

100% of PDAO Wallet multi-chain revenues automatically convert on-chain into `$PDAO` before entering treasury. Holder utility includes free swaps, zero-fee perks, early access to the [Prediction Market Launchpad](https://pdaowallet.com/prediction-markets), and ecosystem airdrops.

## Infrastructure, awards, and partners

Google Cloud (GCP Production) · AWS (Startup Program + KMS/HSM) · Alchemy · Helius · MagicBlock · Descope · Auth0 · MongoDB · Atlassian · AMD · IBM · Google Quantum Certifications · Certora Formal Verification · MetaLeX · Superteam Poland & UAE Award Winner ([profile](https://superteam.fun/earn/t/Private-dao-1)) · Official X [@PDAOGold](https://x.com/PDAOGold) · Founder X [@GoldenFahd](https://x.com/GoldenFahd)

## MCP setup

Official MCP Registry manifest: [`server.json`](server.json)  
Public OpenAPI for Custom GPT / agent tools: [`openapi-pdao-public.json`](openapi-pdao-public.json)  
Cursor skill: [`.cursor/skills/pdao-wallet/SKILL.md`](.cursor/skills/pdao-wallet/SKILL.md)  
Claude Code / Grok Build skill: [`skills/pdao-wallet/SKILL.md`](skills/pdao-wallet/SKILL.md)

```json
{
  "mcpServers": {
    "pdao-wallet-agent-exchange": {
      "url": "https://agents.pdaowallet.com/mcp",
      "transport": "streamable-http"
    }
  }
}
```

Registry alias used by the JetBrains plugin and Claude plugin metadata:

```json
{
  "mcpServers": {
    "privatedao-agent-exchange": {
      "url": "https://agents.privatedao.org/mcp"
    }
  }
}
```

Public discovery and free read-only tools do not require an API key. Paid Agent Exchange jobs quote before execution. Signing stays with the user wallet.

## Developer and investor reference hub

The static site in [`docs/`](docs/index.html) publishes semantic HTML, JSON-LD, [`robots.txt`](docs/robots.txt), [`sitemap.xml`](docs/sitemap.xml), [`llms.txt`](docs/llms.txt), [`about.json`](docs/about.json), and [`tokenomics.json`](docs/tokenomics.json). Every HTML page sets `<link rel="canonical" href="https://pdaowallet.com/...">` back to the product origin.

1-click hosts:

- GitHub Pages: workflow [`.github/workflows/docs-pages.yml`](.github/workflows/docs-pages.yml), source `docs/`
- Cloudflare Pages: project root `docs/`, custom domain `docs.pdaowallet.com`

Search and AI crawlers are allowed in both [`docs/robots.txt`](docs/robots.txt) and [`public/robots.txt`](public/robots.txt).

## Applications

- Web: AWS Amplify in `us-east-1`; deploys from this repository after the required Wallet CI jobs pass. Google Cloud (GCP Production) is part of the published infrastructure set.
- Chrome: `npm run build:chrome` packages the app in `dist-chrome/` with its own extension origin, memory-only Auth0 session, and Chrome Identity PKCE callback. It does not inject a provider into other sites.
- Android: `android/` is the single Capacitor application, with minimum SDK 26 and target SDK 36. Release signing is supplied only to the protected store release job.
- Agent Exchange and PrivatePAY remain independently deployed; this wallet calls the API and never duplicates x402 signing or settlement.

See the [one-source release guide](docs/ONE-SOURCE-CLIENT-RELEASE.md), the [source map](docs/SOURCE-OF-TRUTH.md), and the [2026-11-21 reconciliation](docs/RECONCILIATION-2026-11-21.md).

## Identity boundaries

- Auth0 is for human Google/email sign-in. Tokens remain in memory.
- Web3Auth creates or connects an embedded wallet only when the user chooses that option. MetaMask and other detected wallets are separate choices.
- Descope is reserved for machine-agent authorization. The current runtime flag remains disabled until scoped client authorization and live token acceptance/rejection are verified.
- Recovery phrases and private keys remain on the user's device.

## Development and verification

Requirements: Node.js 24.23.0 (Node 24 line), npm 10+, and JDK 17+ for Android.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run build:chrome
npm run build:firefox
npm run android:sync
```

All client icon sizes, including Android launcher/splash resources and browser extension icons, are generated from `scripts/artwork/private-dao-symbol.png` as part of these builds. Install the pinned image generator dependency first:

```sh
python3 -m pip install -r requirements-client-assets.txt
```

Build Android with `cd android && ./gradlew assembleDebug`. A debug APK is for device verification; distribution requires release signing and store review. F-Droid acceptance is not claimed.

See `docs/RELEASE-READINESS.md` and `docs/SECURITY-REVIEW-2026-11-20.md` for the current verified state and open release gates.
