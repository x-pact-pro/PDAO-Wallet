# RST programmable distribution adapter v1

PDAO Wallet and Relational State Transformation (RST) share a strict integration boundary:

1. RST defines a financial transformation rule, calculates recipient allocations and verifies conservation.
2. PDAO Wallet displays the exact rule and deterministic execution plan, then signs a short-lived authorization message bound to the payer, rule hash, plan hash, nonce and expiry.
3. Agent Exchange verifies the Ed25519 signature and issues an RST authorization receipt.
4. PrivatePAY prepares one wallet-signed Solana transaction containing every recipient transfer and verifies the finalized transaction before issuing the settlement receipt.

The initial contract is a two-recipient Solana Mainnet USDC distribution using 10,000 allocation units. The first recipient uses `scale: 8000`; the second uses `complement`, producing an exact 80/20 plan whose recipient amounts conserve the input amount.

## Public routes

- `GET /api/rst/distributions/status`
- `POST /api/rst/distributions/preview`
- `POST /api/rst/distributions/authorize`
- `POST /api/rst/distributions/prepare`
- `POST /api/rst/distributions/execute-batch`
- `GET /api/rst/distributions/batches/{idempotencyKey}`

The preview and authorization routes never sign a transaction, broadcast a transaction or move funds. A `public_atomic` rule creates one Solana transaction with every idempotent ATA creation and `transferChecked` instruction plus a receipt-binding memo. The payer signs locally. The provider journals the exact signed transaction before broadcast, never rebuilds it after an ambiguous response, and marks the batch settled only when finalized RPC evidence contains every authorised transfer in the same successful transaction.

`public_atomic` is visible on Solana. A rule requesting `private` settlement remains fail-closed until an official Mainnet private batch provider is active. Sequential private transfers are never represented as atomic.

## Test rule

The machine-readable fixture is [rst-distribution-80-20.json](../test/fixtures/rst-distribution-80-20.json). Replace the payer and recipient addresses with the intended participants before requesting a preview. The USDC mint and rule semantics must remain unchanged for v1.

