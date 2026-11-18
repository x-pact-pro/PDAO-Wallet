# PDAO Wallet — Product Specification v2.0
# Last updated: 2026-11-18

## Vision
Multi-chain self-custody wallet + AI trading assistant + Agent Exchange marketplace
+ PrivatePAY x402 + Trading Bots team platform

## Navigation Structure (Sidebar desktop / Bottom bar mobile)

```
PDAO Wallet
├── 💼 Portfolio        ← multi-chain assets, swap widget
├── 🤝 Exchange         ← Agent Exchange marketplace (24 services)
├── ⚡ Payments         ← PrivatePAY x402 | PDAO Card | P2P Fiat
├── 🤖 Bots             ← AI trading bots + team bots + browser
├── 📊 Markets          ← prices, trending, watchlist
└── 💬 Ask PDAO         ← AI assistant with quota system
```

## Section Specs

### 1. Portfolio
- Display all wallet assets across chains WITHOUT switching network
- Solana: SOL + SPL tokens (USDC, memes) with pool tags (Axiom/PumpSwap/Pump.fun)
- EVM: ETH/ERC-20 on Ethereum, Base, Robinhood Chain, BNB, Arbitrum
- Asset cards: bonding curve indicator, % change, visual excitement
- Main page quick-swap widget (same chain)
- Cross-chain via DeFi DApp section (user-initiated)
- Treasury addresses shown as "PDAO Treasury":
  - Solana:  2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL
  - EVM:     0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F
  - TON:     UQB9qxjVaT3Mvlp_v610OTjhvNsKyh9aCzK2obIjLlT1Yywy
  - NEAR:    117ec9c9cabb51edde976afff3791741f33c2f1c721dc8835a1b8aea145d3047

### 2. Agent Exchange
- Grid of 24 services (existing catalog from agents.privatedao.org)
- Each service card: name, description, networks, price in USDC
- Payment selector: [ Wallet ] [ PrivatePAY x402 ]
- Wallet option: direct USDC from connected wallet
- PrivatePAY option: routes through x402 settlement
- Special badge: "PDAO eligible" during promotion window

### 3. Payments (3 branches)

#### 3a. PrivatePAY x402 (LIVE)
- UI inspired by MagicBlock One (see screenshots)
- Header: Wallet selector (dropdown if multiple wallets/accounts)
- Tabs: Payment | Swap | Shield | Request
- Payment card:
  - You send: [token selector] [amount]
  - Recipient: [address or domain]
  - Send to: [Wallet | Shielded balance]
  - Shielded transfer toggle (1 split across 3-30 sec)
  - Advanced: Memo, Exact out, Gasless sponsor
  - Shielded Balance sidebar (USDC amount)
- Coming soon banner: Base, Robinhood, Ethereum, Tempo, BNB

#### 3b. PDAO Card (COMING SOON)
- Visual card mockup
- Registration form: name, email, wallet address, network preference
- CTA: "Join waitlist"

#### 3c. P2P Fiat ↔ Crypto (COMING SOON)
- Teaser screen
- Coming soon badge

### 4. Trading Bots

#### Mandatory disclosure (first visit, requires sign-in):
"PDAO bots execute trades using YOUR keys stored in YOUR cloud storage.
We NEVER store your private keys. You must enable Google Backup or
Microsoft/cloud equivalent to use this feature.
By proceeding you confirm you have enabled cloud backup."
[Accept & Continue]

#### Bot configuration:
- Bot name (default: "PDAO Bot")
- Chain selector
- Strategy: DCA / Grid / Momentum / Copy Trade
- Policy vault (key-value pairs the user defines):
  - Max order size (USD)
  - Daily limit (USD)
  - Token allowlist
  - Slippage BPS
  - Stop loss %
  - Take profit %
  - Auto-approve threshold
- Key storage: encrypted in Google Drive / OneDrive / IPFS (user's choice)
  - Key NEVER sent to PDAO servers

#### Team Bots:
- Hierarchy builder (like image 3)
- Leader bot + N sub-bots
- Each bot has scoped responsibility
- Use Agent Exchange services + PrivatePAY as bot capabilities

#### Internal Browser:
- Embeds popular trading apps (Pump.fun, GMGN, Moonshot, etc.)
- Bot opens the page, USER connects wallet themselves
- After connection, user assigns policy to bot
- Supported apps: Pump.fun, GMGN, Moonshot, Axiom, BullX

#### Pricing:
- 1 bot: $X/month
- 3 bots: $Y/month
- 10 bots + team: $Z/month
- External notifications (Telegram/AWS Lambda): premium tier

### 5. Markets
- Trending / Volume / Watchlist (existing)
- Multi-chain: add Solana tokens (DeFiLlama API)

### 6. Ask PDAO

#### Quota system:
- Free: 5 questions OR 5 continuous minutes per 3 hours
- Topic lock: ONLY crypto + PDAO services + security certifications
- After quota: 30-min cooldown
  - Cooldown mode: answers ONLY PDAO-specific questions, no general chat
- Premium: buy quota packages (100/300/unlimited questions)
- Premium+: Telegram notifications, external AWS Lambda alerts

#### AI persona:
- Name: PDAO (user can rename their trading assistant separately)
- Personality: knowledgeable, friendly, promotional, security-conscious
- Answers: trading strategies, PDAO service recommendations, certifications

## Business Model

### Revenue streams:
1. Gas/transfer fees on all transactions (basis points)
2. Swap fees (0.1-0.3% on Jupiter/DEX swaps through PDAO)
3. Bridge fees (when PDAO provides cross-chain)
4. Trading bot subscriptions (tiered pricing)
5. AI quota packages (ask PDAO premium)
6. External notification premium
7. Agent Exchange service commissions

### Fee collection addresses:
- Solana:  2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL
- EVM:     0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F
- TON:     UQB9qxjVaT3Mvlp_v610OTjhvNsKyh9aCzK2obIjLlT1Yywy
- NEAR:    117ec9c9cabb51edde976afff3791741f33c2f1c721dc8835a1b8aea145d3047
