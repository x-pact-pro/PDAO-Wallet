# Direct-Payment Router Security Tests

Run from this directory:

```sh
npm ci
npm test
npm run compile
npm audit
npm audit --omit=dev
```

The local Hardhat suite covers:

- exact 10% fee rounding from 1 base unit through `uint256` maximum;
- zero recipient, zero amount, zero order ID, expired orders, exact deadline, duplicate orders, payer-scoped replay protection, and total overflow;
- predicted router self-address as fee recipient and router self-payment as merchant, preventing permanently locked native or token funds;
- exact native-asset value, merchant and treasury rejection, full rollback, and native-callback reentrancy;
- constructor-only ERC-20 allowlist validation, zero/code-free/duplicate/oversized lists, and rejection before calling an unlisted token;
- standard ERC-20 settlement and rollback for transfer-tax, false-returning, no-op, and callback-reentering token mocks;
- exact payer debit plus exact merchant/treasury balance deltas, including rejection of sender-paid tax tokens that otherwise credit both recipients the nominal amounts;
- rejection of payer-to-self and treasury-as-payer transfers so the reported gross merchant and platform amounts correspond to a real third-party payment;
- rejection when the fee treasury aliases an allowlisted token contract, and when an ERC-20 merchant destination aliases the token contract itself;
- no owner, withdrawal, upgrade, pause, or token-management entry point;
- deployment bytecode matching that masks only the compiler-recorded immutable ranges.
- deployment recovery binding the locally saved signed transaction to its chain, signer, predicted address, and exact constructor init code; the signed transaction is persisted with `0600` permissions before broadcast and is never regenerated during recovery.

The router uses OpenZeppelin `Math.mulDiv`, `SafeERC20`, and `ReentrancyGuard`. The ERC-20 allowlist is immutable per deployment and populated from the wallet's exact-address official-asset registry. The local tests use mock assets and do not sign or broadcast transactions.

Latest local run on 2026-12-18: **44 passing** (`npm test`), including exact payer and recipient deltas, sender-tax rejection, self-payment rejection, EVM treasury/token and merchant/token address collision rejection, and ERC-20 principal-plus-fee overflow rejection. `npm audit --omit=dev` reports **0 production dependency findings**. The full npm audit reports 10 low findings and no moderate, high, or critical findings; they are in the development toolchain. Compatible overrides pin the vulnerable transitive `cookie` and `diff` packages to `0.7.2` and `8.0.3`. OSV-Scanner reports one medium finding in development-only `elliptic@6.6.1` (GHSA-848j-6mx2-7j84) and lists no fixed version. CI requires zero production findings and rejects moderate or higher findings across the full contract toolchain.

The TokenOS Contract Audit heuristic scan of the updated router source on 2026-12-14 returned grade **A (100/100)** with **0 findings** (source hash `03a5826f245f1677`). This is a static heuristic, not a professional audit.

The current Mainnet router source was rescanned on 2026-12-19 with the TokenOS Contract Audit MCP. It returned grade **A (100/100)** with **0 findings** and source hash `95113b46efae082496fef09a5f2ade22b0b5984f522382575a25fc9b0e337119`, matching the local SHA-256 of `PdaoDirectPaymentRouter.sol`. The exact Main CI run `50462860958` also passed the `fee-collection-security` job.

Certora Prover run [`bf7c0003-eff8-4707-bfb3-33d1ff2c5ef2`](https://app.certora.com/orgs/z11ybrfrha/jobs/bf7c0003-eff8-4707-bfb3-33d1ff2c5ef2/report) completed with **No errors found by Prover** for this router source, compiled with Solidity 0.8.28, optimizer runs 200, and Paris EVM settings. It proves (1) the 10% ceiling fee formula for principals from 1 through 1,000,000 base units, (2) successful native payments cannot be replayed for the same payer and order ID, and (3) successful allowlisted-token payments cannot be replayed for the same payer and order ID. The fee formula was deliberately bounded because an earlier full-`uint256` theorem timed out; the Hardhat tests separately cover boundary and sampled full-width values. This scoped proof is not a complete contract audit and is not a proof of deployed release bytecode.

These checks do not replace an independent professional audit, do not prove behavior outside the stated properties, and do not establish a Mainnet deployment or funded settlement. No router address exists in the required `deployments/mainnet.json` registry because that registry is absent.
