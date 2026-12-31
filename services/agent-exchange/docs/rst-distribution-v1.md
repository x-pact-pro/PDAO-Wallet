# RST programmable distribution adapter v1

PDAO Wallet and Relational State Transformation (RST) share a strict integration boundary:

1. RST defines a financial transformation rule, calculates recipient allocations and verifies conservation.
2. PDAO Wallet displays the exact rule and deterministic execution plan, then signs a short-lived authorization message bound to the payer, rule hash, plan hash, nonce and expiry.
3. Agent Exchange verifies the Ed25519 signature and issues an RST authorization receipt.
4. PrivatePAY may prepare settlement only when its official provider contract supports the exact requested shape.

The initial contract is a two-recipient Solana Mainnet USDC distribution using 10,000 allocation units. The first recipient uses `scale: 8000`; the second uses `complement`, producing an exact 80/20 plan whose recipient amounts conserve the input amount.

## Public routes

- `GET /api/rst/distributions/status`
- `POST /api/rst/distributions/preview`
- `POST /api/rst/distributions/authorize`
- `POST /api/rst/distributions/prepare`

The preview and authorization routes never sign a transaction, broadcast a transaction or move funds. The current official PrivatePAY provider surface exposes one recipient per private transfer. Consequently, an RST rule requesting `atomic: true` with multiple recipients is authorization-ready but settlement-gated with `RST_ATOMIC_PROVIDER_UNAVAILABLE`; the adapter never represents sequential transfers as atomic.

## Test rule

The machine-readable fixture is [rst-distribution-80-20.json](../test/fixtures/rst-distribution-80-20.json). Replace the payer and recipient addresses with the intended participants before requesting a preview. The USDC mint and rule semantics must remain unchanged for v1.

