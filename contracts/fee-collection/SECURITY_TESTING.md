# Direct-Payment Router Security Tests

Run from this directory:

```sh
npm ci
npm test
npm run compile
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
- no owner, withdrawal, upgrade, pause, or token-management entry point;
- deployment bytecode matching that masks only the compiler-recorded immutable ranges.
- deployment recovery binding the locally saved signed transaction to its chain, signer, predicted address, and exact constructor init code; the signed transaction is persisted with `0600` permissions before broadcast and is never regenerated during recovery.

The router uses OpenZeppelin `Math.mulDiv`, `SafeERC20`, and `ReentrancyGuard`. The ERC-20 allowlist is immutable per deployment and populated from the wallet's exact-address official-asset registry. The local tests use mock assets and do not sign or broadcast transactions.

Latest local run: **34 passing** (`npm test`), followed by a successful `npm run compile`. This includes exact payer and recipient deltas, sender-tax rejection, self-payment rejection, and ERC-20 principal-plus-fee overflow rejection. `npm audit --omit=dev` previously reported **0 production dependency findings**. The full development-tool dependency tree previously reported 14 low-severity findings; no moderate, high, or critical findings were reported. CI requires zero production findings and rejects moderate or higher findings across the full contract toolchain.

The TokenOS Contract Audit heuristic scan of the updated router source on 2026-12-14 returned grade **A (100/100)** with **0 findings** (source hash `03a5826f245f1677`). This is a static heuristic, not a professional audit. No Certora proof has been run for the release bytecode; keep formal verification open until a reviewed CVL specification is proved against the exact release bytecode.
