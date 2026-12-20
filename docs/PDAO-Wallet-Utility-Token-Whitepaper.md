# PDAO Wallet & PDAO Utility Token

## Product Whitepaper · Version 0.1 · 20 December 2026

**Self-custody for everyday digital assets. A clear, useful role for PDAO across the services people use.**

> **Publication status:** Commercial product draft. Live features and approved expansion are distinguished below. Fees, benefits, supported routes, and availability are controlled by the relevant product terms and on-chain execution. This paper does not promise token appreciation, yield, profit, revenue share, or universal fee waivers.

## Executive overview

PDAO Wallet brings self-custody, payments, asset discovery, swaps, cross-network access, and agent-powered services into one customer experience. The PDAO token gives that ecosystem a shared utility layer: customers can use it in supported Solana payment flows, and eligible holders can receive access credits and service discounts under published program rules.

The product direction is to make PDAO the preferred settlement and benefits asset across more PDAO services. That expansion will be introduced service by service, with each payment route showing its accepted asset, conversion quote, network cost, and final recipient before the customer approves. Where a service or network does not yet support PDAO settlement, its existing payment and gas asset remains available.

## The product

PDAO Wallet is designed around user-controlled keys and explicit transaction approval. The wallet helps users manage supported networks and assets, make transfers, review token information, and access connected Web3 services. Swaps, bridges, agent services, and private-payment experiences may use different infrastructure providers; the provider and settlement path are presented according to the selected service.

The wallet does not take custody of customer assets merely because a customer uses a product feature. A payment or swap remains subject to the wallet’s transaction review and the relevant network, provider, liquidity, and service terms.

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

PrivatePAY is a separate MagicBlock-powered service. Its provider charge and any PDAO holder benefit are distinct. When the optional PDAO benefit is selected, the product requires a separate wallet-approved PDAO fee transaction and verifies its finalized receipt. The configured PDAO fee split is 50% burn and 50% treasury, subject to the active service configuration. This does not convert the provider’s USDC charge into PDAO and does not make PDAO a requirement for ordinary Agent Exchange services.

## Settlement and network costs

The intended commercial model is to make PDAO the preferred settlement asset for eligible PDAO Wallet fees, subscriptions, and service expenses, while preserving simple payment choices for customers. A phased settlement expansion is approved for implementation:

1. Add PDAO settlement to each eligible first-party service, starting on the network where the configured mint exists.
2. For services that accept another asset, offer an explicit quote-first conversion route where a supported liquidity provider can execute it.
3. Expand to additional networks only after a verified PDAO representation, bridge or conversion route, treasury destination, and recovery process exist for that network.
4. Consider gas sponsorship separately for each network. Native SOL, ETH, or other chain gas is still required today unless a supported sponsored-gas route is explicitly available.

**Automatic conversion is not yet enabled across all services or supported networks.** Current Agent Exchange paid services commonly settle in USDC, and the wallet’s direct payment flow transfers the asset selected by the customer. The EVM direct-payment router is a separate candidate and remains disabled until its authoritative deployment registry, formal review, and verified deployment receipts are in place. No service should imply that every collected amount is automatically converted into PDAO until that route is implemented, tested, enabled, and supported by on-chain receipts.

When conversion is introduced, the customer-facing quote should identify the input asset and amount, estimated PDAO output, exchange route, price impact or slippage limit, service and provider fees, network costs, expiry, and destination. Treasury automation must use bounded, auditable permissions and must never expose a customer’s private key or silently change a customer-approved transaction.

## Treasury and service separation

PDAO Wallet services can involve independent providers and settlement systems. The wallet keeps these boundaries explicit:

- Wallet transfers and swaps are approved by the user in the connected wallet.
- Agent Exchange service settlement follows its quote and receipt rules.
- PrivatePAY/x402 is a distinct provider rail; its provider payment and PDAO benefits are not the same transaction.
- A direct merchant payment, an EVM fee router, a swap platform fee, network gas, and an agent-service fee are different economic flows and must be reported separately.

This separation keeps fees legible, preserves accurate receipts, and makes later PDAO settlement integrations independently testable.

## Security and operational principles

- **Self-custody:** Customers retain control of their signing keys and approve wallet transactions.
- **Quote before execution:** Amounts, recipients, fees, network costs, routes, and expiry are shown before approval.
- **Verified assets:** Token addresses are checked by network and exact contract or mint; ticker text alone is not proof.
- **Fail closed:** A route stays unavailable until its provider, asset, fee, treasury, and settlement evidence pass release checks.
- **No silent conversion:** A conversion must be quoted and authorized; treasury-side automation can only operate on funds already owned by the project and within explicitly approved limits.
- **Independent review:** Contracts and settlement code require focused tests, dependency review, and formal verification where applicable before deployment.

## Rollout and evidence

PDAO utility is being expanded through verifiable product releases, not by treating planned features as live. Each new settlement route should publish its supported networks and assets, fee schedule, recipient, provider, conversion behavior, transaction or receipt evidence, and recovery method. Token-holder benefits should link to the current policy and show whether a user qualifies before a paid action is submitted.

The next settlement milestone is a reviewed, immutable EVM direct-payment router for explicitly supported merchant payments. The candidate contract is intentionally separate from swaps, bridges, agent trading, and PrivatePAY. It does not collect network gas, custody user assets, or convert fees into PDAO. Its deployment remains gated on the authoritative mainnet address registry and a successful Certora Prover review of the exact source and bytecode.

## Risks and important limits

Digital assets can be volatile, illiquid, or unavailable on a chosen route. Blockchain transactions can be irreversible, and network fees can change. Providers, bridges, liquidity, and application availability can change independently. Holding PDAO does not guarantee access to every service, a discount on every transaction, an early-access allocation, or any financial return. Program terms can change and must be checked in the product before use.

This whitepaper describes product utility and an implementation direction. It is not investment advice, an offer to sell a security, a promise of profit, or a guarantee that any future feature will launch. Use only the exact mint and network shown by PDAO Wallet, and review every transaction before signing.

## Arabic commercial summary

يربط PDAO استخدام التوكن بخدمات واضحة داخل منظومة المحفظة: الدفع المباشر على سولانا، ومزايا وصول وائتمانات وخصومات لحاملي التوكن وفق شروط معلنة. والهدف التجاري هو توسيع PDAO تدريجيًا ليصبح أصل التسوية المفضل لرسوم وخدمات PDAO المؤهلة، مع عرض أي تحويل وسعر ورسوم وغاز بوضوح قبل الموافقة.

الاستخدام المباشر ومزايا الحامل متاحان ضمن مساراتهما وشروطهما الحالية. أما التحويل التلقائي لكل الرسوم إلى PDAO عبر جميع الخدمات والشبكات، ودفع غاز الشبكات بالتوكن، فليسا مفعّلين حاليًا على مستوى المنتج كله؛ وسيُعلَن عن كل مسار بعد بنائه واختباره ومراجعته وإثبات تسويته. لا تمثل المزايا وعدًا بارتفاع السعر أو العائد أو الإعفاء الشامل من الرسوم.
