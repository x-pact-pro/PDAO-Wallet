# Solana Direct-Payment Split

No custom Solana program or program-signing key is required for a direct payment split. Build one transaction signed by the buyer that contains both transfers; Solana executes the transaction atomically, so a failed merchant or treasury transfer rolls back the whole payment.

The transaction builder is implemented in `src/lib/directSolanaPayment.ts`. It uses the configured PDAO Solana treasury, applies a 10% fee rounded up to the smallest unit, and verifies the payer's signature against the exact reviewed transaction message. Its focused suite is `src/lib/directSolanaPayment.test.ts`.

## Native SOL

1. Validate the merchant and the fee recipient as canonical public keys.
2. Compute the PDAO fee from the merchant principal using 10% rounded up in lamports.
3. Add two System Program transfers from the buyer: principal to the merchant and fee to the configured PDAO treasury.
4. Show both amounts, both recipients, total, network fee estimate, and expiry in the wallet review before signing. UI/RPC review, submit and recovery integration remains a release gate; the builder alone does not enable checkout.
5. Persist the unsigned purchase/order ID before signing and reuse it during recovery; never split this into separate sends.

## SPL assets

1. Fetch the mint from the selected Alchemy Solana Mainnet endpoint; derive and validate the payer, merchant and PDAO associated token accounts for that exact mint and token program.
2. For classic SPL assets, add two `TransferChecked` instructions in the same transaction, with the same mint and decimals. The current builder supports classic SPL only.
3. If an ATA needs creation, use an idempotent ATA instruction in the same transaction and disclose rent in the review.
4. Token-2022 transfer-fee mints need the official transfer-fee instruction and a fresh, exact fee quote. Until that adapter exists, reject them with a clear message rather than silently underpay either recipient.

The wallet must sign locally. Alchemy is the RPC/data source; it does not sign or custody user funds. Keep this direct public-payment flow separate from PrivatePAY's MagicBlock/x402 settlement and from swap/trade fees.
