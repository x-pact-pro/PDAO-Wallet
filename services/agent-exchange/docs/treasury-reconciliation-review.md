# Legacy treasury revenue reconciliation

Historical revenue rows lack the exact accounting introduced in PR #188. They
must not enter conversion batches based on an old displayed amount or a current
wallet balance. This repair reconstructs one existing row from its original
completed job, quote, payment claim, service receipt and a fresh finalized
Solana payment read using the existing `verifyPayment` implementation.

The administrator may preview with `POST /api/treasury/revenue/preview`, then
apply with `POST /api/treasury/revenue/reconcile`. Both accept only
`{"sourceId":"rev_job_example"}` and use the existing `x-pdao-admin-smoke`
credential. Unauthorized requests return 404 without fetching payment evidence.
Supply the credential through the established secure environment, never in
source or command history. The caller cannot choose amounts, recipient, fees,
mint or payment signature.

Preview returns the reconstructed record without changing storage. Apply
re-verifies the source and atomically replaces that same revenue row while
retaining its complete original value in an immutable reconciliation journal.
The deterministic journal ID is derived from the source ID. Identical retries
return the original reconciled record even after a lost acknowledgement.
Reconciliation does not add another revenue row or reserve/transfer funds.

The transaction checks the job, quote, payment and receipt snapshots. The
legacy-row snapshot condition is attached to the revenue Put itself; no two
transaction actions target the same item. The journal must not already exist,
and source/payment allocation claims must be absent. Meaningful absent legacy
and quote fields are checked too. A concurrent economics or identity change
aborts both writes. Conditional conflicts return 409; transient storage errors
return 503 and require retrying the same source ID. No automatic batch scanner
or live backfill is enabled by deployment.

Only unversioned direct-payment rows with complete evidence qualify. Private
proceeds, missing original bindings, unsupported versions, unbalanced accounting
and invalid/nonfinalized evidence remain unchanged. Historical external-seller
fees must be explicit in the original quote; today's defaults are not applied.
Seller principal, processing reserves and gas are isolated from project income.
The transaction's slot and exact network fee must come from finalized evidence.
This does not prove current spendable balance or resolve outstanding liabilities.

Tests cover preview isolation, exact large amounts, SOL precision, seller
liabilities, concurrent retries, missing/mismatched bindings, private proceeds,
source changes after verification, prior allocation, lost acknowledgement and
non-atomic storage failures. Handler tests use finalized-payment fixtures, not
funded transactions. DynamoDB Local integration exercises the actual production
transaction adapter, conditional replacement and journal recovery.

Provider contracts consulted: official Solana MCP for finalized transaction
evidence and AWS Knowledge MCP's TransactWriteItems documentation for atomicity,
conditional Put and the prohibition against multiple actions on one item.
Neither these tests nor this implementation review are a Certora certificate.
