# PDAO Wallet & PDAO Utility Token

## Product Whitepaper · Version 0.2 · 20 December 2026

**Self-custody for everyday digital assets. A clear, useful role for PDAO across the services people use.**

> **Product overview:** PDAO is the common treasury-settlement utility for PDAO Wallet. Treasury-bound revenues across supported networks—including commissions, profits, service proceeds, gas-related charges and payments—are collected in each network’s native currency, converted into PDAO, and transferred to the wallet treasury. PDAO also supports direct Solana payments and eligibility-based service benefits. This paper does not promise token appreciation, yield, revenue distributions to holders, or universal fee waivers.

## Executive overview

PDAO Wallet brings self-custody, payments, asset discovery, swaps, cross-network access, and agent-powered services into one customer experience. PDAO gives the ecosystem a shared treasury-settlement layer: treasury-bound revenues from supported networks are received in each network’s native currency, converted into PDAO, and transferred to the wallet treasury. Customers can also use PDAO in supported Solana payment flows, while eligible holders can receive access credits and service discounts under published program rules.

PDAO is the shared utility token for this ecosystem. It connects treasury settlement with supported wallet payments, holder access, service credits, and discounts, bringing the token into practical product and business flows.

## The product

PDAO Wallet is designed around user-controlled keys and explicit transaction approval. The wallet helps users manage supported networks and assets, make transfers, review token information, and access connected Web3 services. Swaps, bridges, agent services, and private-payment experiences may use different infrastructure providers; the provider and settlement path are presented according to the selected service.

The wallet does not take custody of customer assets merely because a customer uses a product feature. Payments and swaps follow the wallet’s transaction review and the selected service’s terms.

## PDAO utility in the product

### 1. Direct payment choice

PDAO is available as an optional asset in the wallet’s direct Solana payment flow. A customer can select the configured PDAO mint, choose a recipient, review the amount and disclosed platform fee, and approve the transfer from their wallet. SOL, USDC, and USDT remain available in that flow. The configured PDAO mint is:

`9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump`

This gives PDAO a visible, practical use inside the wallet instead of relying on a statement of utility alone. The customer controls the asset, amount, recipient, and signature.

### 2. Holder access, credits, and discounts

PDAO holders can qualify for Agent Exchange benefits when the service’s published eligibility checks are active. The current configured program uses a seven-day balance-history qualification and three tiers:

| Tier | Qualifying balance value | Monthly service credit | Eligible first-party service discount | PrivatePAY fee discount | Seller-listing discount |
| --- | ---: | ---: | ---: | ---: | ---: |
| Access | $25 | $1 | 5% | 5% | 25% |
| Plus | $100 | $5 | 10% | 10% | 50% |
| Pro | $250 | $15 | 15% | 15% | 100% |

Credits and discounts are subject to the live program’s service limits, usage caps, expiry, and exclusions. They do not stack. The current policy excludes high-cost, premium, and third-party seller services from first-party service credits and discounts. A fixed 2026 promotional access window has ended; future free-access or early-access offers require a separately published active offer.

### 3. Optional PDAO fee benefits for PrivatePAY

PrivatePAY is a separate MagicBlock-powered service. Its provider charge and any PDAO holder benefit are distinct line items and receipts. When the optional PDAO benefit is selected, the product requires a separate wallet-approved PDAO fee transaction and verifies its finalized receipt. The configured PDAO fee split is 50% burn and 50% treasury, subject to the active service configuration. Ordinary Agent Exchange services do not require PDAO.

## Tokenization and ecosystem design

PDAO is the common settlement asset for value payable to the PDAO Wallet treasury. Across supported networks, treasury-bound revenue—including commissions, profits, service proceeds, gas-related charges, and other payments due to the treasury—is collected in that network’s native currency, converted into PDAO, and transferred to the treasury. This gives PDAO a consistent settlement role across the wallet’s network ecosystem.

PDAO also connects an on-chain asset with useful customer experiences. Its role is defined by the service using it, the applicable network, and the published eligibility rules:

- Customers can use PDAO in supported wallet payment flows and eligible holder-benefit programs.
- Each service describes its network, recipient, terms, and applicable costs before the customer approves an action.
- Treasury settlement and holder programs are distinct: treasury proceeds belong to the wallet treasury and are not distributed to token holders. Holder access, credits, and discounts follow their own qualification rules and receipts.

The wallet is built around user control: customers retain their signing keys and approve their own transactions. Token use, service eligibility, and payment terms are presented in the context of the selected product experience.

## Treasury and service separation

PDAO Wallet services can involve independent providers and payment systems. The wallet keeps these boundaries explicit:

- Wallet transfers and swaps are approved by the user in the connected wallet.
- Agent Exchange service payments follow their quote and receipt rules.
- PrivatePAY/x402 is a distinct provider rail; its provider payment and PDAO benefits are not the same transaction.
- Treasury-bound commissions, profits, service proceeds, gas-related charges, and payments are collected in the applicable network’s native currency, converted into PDAO, and transferred to the wallet treasury.
- A direct merchant payment, an EVM fee router, a swap platform fee, network gas paid to validators, and an agent-service fee are different economic flows and must be reported separately. Only value payable to the PDAO Wallet treasury is included in its treasury-settlement utility.

This separation keeps fees legible and preserves accurate receipts for each service.

## Security and operational principles

- **Self-custody:** Customers retain control of their signing keys and approve wallet transactions.
- **Clear review:** Amounts, recipients, fees, network costs, and transaction details are shown before approval.
- **Verified assets:** Token addresses are checked by network and exact contract or mint; ticker text alone is not proof.
- **Service integrity:** Payment details, asset identifiers, destinations, and service terms remain tied to the selected experience.
- **Customer approval:** Transaction details, recipients, and applicable costs are shown before a customer signs.
- **Independent review:** Payment components use focused tests, dependency review, and appropriate security assessment.

## Product context

PDAO utility includes treasury settlement of wallet revenues into PDAO, supported payment choices, and published holder-benefit rules. Holder-benefit pages show qualification and exclusions before a customer uses a benefit. Treasury settlement is an allocation to the wallet treasury; it is not a claim that treasury proceeds are paid out to holders.

Direct merchant payments, swaps, bridges, agent services, PrivatePAY, and network costs each follow their own product terms and receipts.

## Risks and important limits

Digital assets can be volatile, illiquid, or unavailable on a chosen route. Blockchain transactions can be irreversible, and network fees can change. Providers, bridges, liquidity, and application availability can change independently. Holding PDAO does not guarantee access to every service, a discount on every transaction, an early-access allocation, or any financial return. Program terms can change and must be checked in the product before use.

This whitepaper describes PDAO’s product utility. It is not investment advice, an offer to sell a security, a promise of profit, or a guarantee of financial return. Use only the exact mint and network shown by PDAO Wallet, and review every transaction before signing.
