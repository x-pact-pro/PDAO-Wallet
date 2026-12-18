# PDAO Direct-Payment Fee Collection

This isolated package prepares public, direct-to-merchant checkout for the EVM networks already supported by PDAO Wallet. It is deliberately separate from Agent Exchange, MagicBlock PrivatePAY/x402, swaps, and generic wallet sends.

## Fee terms

- The merchant-entered amount is the merchant's principal.
- The buyer pays the principal plus a fixed 10% PDAO fee. The fee rounds up to the smallest asset unit, so no payment can bypass the fee through fractional rounding.
- The merchant and fee treasury receive their amounts in the same on-chain transaction. If either transfer fails, both transfers revert.
- ERC-20 payments are limited to the constructor's immutable token allowlist. The initial list is copied from the wallet's exact-address official-asset registry; unknown symbols, custom tokens, and unreviewed addresses cannot be charged through the router.
- The allowlist cannot be changed after deployment. To support another asset, verify it and deploy a new router version rather than adding an admin switch to a live router.
- The contract holds no funds after a successful payment, has no administrator, has no upgrade path, and has no fee-withdraw function. The fee treasury cannot alias an allowlisted token contract, and an ERC-20 merchant recipient cannot be the token contract itself.
- The buyer pays network gas separately to the chain. Gas is not PDAO revenue and cannot be collected by this contract.

## Networks

The EVM bytecode can be deployed independently to the wallet's five supported EVM chain IDs: Ethereum `1`, Base `8453`, Arbitrum `42161`, Robinhood Chain `4663`, and Arc `5042`. Every deployment reads the same public PDAO fee recipient from `config/fee-recipient.json`; deployment is blocked until its `evmFeeRecipient` value is set and manually confirmed. The package allowlists USDC, USDT, WETH and WBTC only where the wallet registry has an exact verified address; Robinhood Chain currently has no ERC-20 allowlist and therefore supports native currency only. No recipient is inferred from a Solana swap treasury.

The contract checks that allowlisted ERC-20 transfers debit the payer and credit both recipients by the exact reviewed amounts. It rejects tokens that charge an extra sender-side tax even when the merchant and treasury receive the nominal amounts. Token contracts remain external code, so a future asset must be checked against its issuer and live bytecode before it is added to a later deployment's list.

The EVM router does not handle Solana. The payment screen offers a separate Solana direct-checkout path under `src/DirectMerchantPayment.tsx` and `src/lib/directSolanaPaymentFlow.ts`. Before signing, it checks Solana Mainnet, the exact official USDC/USDT mint, source and destination token accounts, estimated network fee, and any rent for missing associated token accounts. It then builds one atomic SOL split or a classic SPL split using two `TransferChecked` instructions. It verifies the wallet signature over the exact reviewed message, saves the signed reference before the one-shot RPC submission, and recovers the same receipt without retrying payment. A shared browser lock prevents overlap with the normal send flow. Token-2022 remains disabled until its extensions and transfer-fee behavior can be inspected and represented in the review. No funded Solana checkout has been performed.

The EVM payment screen is wired for native currency on Ethereum, Base, Arbitrum, and Robinhood Chain. It checks the live router bytecode hash, treasury, fee rate, and constructor token list against a verified deployment receipt before preparing or recovering payment; it rechecks the router's `PaymentSettled` event before reporting success. Its network choices remain empty until verified chain receipts are added to `public/pdao-config.js`. The EVM screen also offers allowlisted ERC-20 checkout. It displays the exact principal, 10% fee, total, token, merchant and treasury; requests an exact allowance (resetting an existing nonzero allowance first where required); persists each approval/payment step; and verifies the approval or `PaymentSettled` receipt before reporting success. The router has passed 37 local contract tests, including boundary arithmetic, bad recipients, over/underpayment, replay, reentrancy, token tax/no-op/false-return behavior, treasury/token and merchant/token address collision rejection, bytecode matching and deployment-recovery integrity. Focused frontend tests cover amount parsing, exact calldata, allowance review/recovery, deployment gating, and settlement evidence. Network choices stay fail-closed until a deployed router and verified receipt are configured for that chain. No EVM router has been deployed and no public-chain payment has been made.

## Build and local tests

```sh
npm ci
npm test
npm run compile
npm audit
```

The contract tests use only a local simulated chain and mock tokens. The frontend tests use fixture RPC responses. They do not deploy a router or send a funded transaction to a public chain. The current development dependency audit reports 10 low npm findings and one medium OSV finding in `elliptic@6.6.1`; OSV lists no fixed version. Production dependencies have no audit findings.

## Public-chain deployment

Run one chain at a time after verifying the shared recipient and funding the deployment wallet with that chain's native gas token. Restore the owner-maintained `deployments/mainnet.json` registry first; the deploy script refuses to proceed if the registry is missing, unreadable, or invalid. Review the selected chain in that exact file and confirm that no `PdaoDirectPaymentRouter` is already deployed before continuing. Set the public treasury address once in `config/fee-recipient.json`; this file contains no secret:

```json
{
  "schema": "pdao-fee-recipient/v1",
  "evmFeeRecipient": "0x..."
}
```

The deployment script confirms the same value before every chain deployment, records it in each chain's receipt, and refuses a later deployment if the configured address differs from any existing chain receipt.

```sh
npm run deploy:evm -- --network base --confirm-mainnet 8453
```

The script prints the registry SHA-256 and requires a confirmation string bound to that hash and the selected chain before asking for any private key. It then asks for the Alchemy API key and deployment private key with terminal echo disabled. It never writes either value to disk or prints them. It refuses a chain mismatch, requires a second confirmation for the exact asset list, then prepares and signs the exact deployment transaction locally. Before broadcast, it writes and flushes a recovery receipt under the ignored `deployment-results/` directory with mode `0600` (directory mode `0700`). The receipt temporarily holds the signed transaction—not the private key—so an interrupted RPC call can only resume that same chain-bound deployment rather than create a duplicate. After on-chain bytecode and constructor values verify, the script removes the signed transaction from the receipt and leaves only deployment evidence. The deployment signer is an externally controlled account, not a “contract key”; the deployed router has no owner key.

If the RPC connection fails during submission or confirmation, the saved receipt prevents a new deployment. Retry verification without a signer:

```sh
npm run verify:evm -- --network base --confirm-mainnet 8453
```

This asks only for the Alchemy API key, checks the saved address against the compiled runtime template (while masking only Solidity's immutable byte ranges), then verifies the fee recipient and every allowlisted token on-chain before marking the receipt verified. If the exact signed transaction is not visible yet, add `--resume`; the script asks for its full transaction hash and rebroadcasts only those identical signed bytes. It never asks for the deployer key during recovery.

Do not run a mainnet deployment until the fee-recipient address has been independently checked for that chain. Do not place private keys in `.env`, source files, screenshots, chat, or the deployment receipt. Prefer a hardware wallet or a separately managed deployment signer where supported by the operator's tooling.

## Wallet integration gate

The payment screen must stay fail-closed until the deployment receipt for its exact chain is reviewed and the router address is added to the first-party runtime configuration. The signed review must show merchant principal, 10% fee, total, token/network, merchant address, PDAO recipient, expiry, and the gas estimate. Never reuse the router for PrivatePAY/x402 or Agent Exchange settlement.

The router intentionally has no key-based cryptographic approval path: the payer signs the exact on-chain transaction in their wallet. OpenZeppelin `Math`, `SafeERC20`, and `ReentrancyGuard` provide arithmetic and token-call protections. The official OpenZeppelin MCP generator did not cover this permissionless, fixed-configuration payment router; it returned an owner-controlled starter contract and suggested its `dev` package line. OpenZeppelin's release guidance identifies `latest` as audited and `dev` as final but unaudited; the package registry currently resolves those tags to 5.6.1 and 5.7.0 respectively. This package stays pinned to audited `@openzeppelin/contracts` 5.6.1 and the tested no-owner design.

## Later prediction-market launchpad

Keep the launchpad and its market contracts as a separate protocol layer. The payment router is for merchant checkout only; it must not hold market collateral or decide market outcomes. A later prediction-market design should define market creation permissions, collateral and outcome accounting, resolution sources, disputes, cancellations, and fee handling in its own contracts and review. The shared pieces can be the network registry, verified-token source, and wallet transaction-review UI; settlement state and funds stay isolated per protocol.
