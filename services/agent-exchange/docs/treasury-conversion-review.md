# Treasury revenue reservations

Two executors must not allocate the same collected project revenue to separate
PDAO purchases. The reservation service binds each source to its completed job,
quote, payment record, service receipt and freshly verified finalized Solana
payment. It reconstructs exact accounting before allocating any source.

The existing administrative token protects both routes. Human login and agent
authorization are unchanged. Requests cannot supply an amount, mint, network,
treasury or recipient. Those values come from the reconciled server records and
deployment configuration.

## Administrative API

`POST /api/treasury/conversions` accepts exactly:

```json
{
  "idempotencyKey": "owner_batch_20261221_001",
  "sourceIds": ["rev_job_example"]
}
```

Use actual IDs from the administrative revenue ledger. The key must be 16–128
letters, digits, underscores or hyphens. A request has 1–14 distinct revenue IDs.
Sources must use distinct payments in the same receiving treasury, network and
settlement asset. Source order does not change the request's identity.

A new reservation returns HTTP 201 with `{ "replay": false, "batch": ... }`.
An identical retry returns HTTP 200 with the original batch and `replay: true`.
Read that record with `GET /api/treasury/conversions/<batch.id>`. Both routes
return 404 without the existing `x-pdao-admin-smoke` credential. Supply that
credential through the owner's existing secure environment; do not put it in
source, browser code, command history or this document.

The batch records exact input base units, configured PDAO output mint and treasury
destination, source/payment/receipt bindings and payment slots. Its initial state
is `reserved`, `execution` is `not_started`, and `signingAuthorized` is false.

## Atomicity and recovery

One DynamoDB transaction performs five conditional source checks and creates two
exclusive claims per source, plus the batch record. Fourteen sources use 99
actions. Changed source economics or payment bindings cancel the entire write.
Checks include meaningful absent quote attributes, preventing a newly added payer
or distribution field from escaping the snapshot comparison.

Claims cover both revenue ID and original network/payment signature. A competing
batch cannot consume a source or its backing payment again. Claims have no TTL;
an ambiguous response is never grounds to release them. If acknowledgement is
lost after commit, the service reads the same batch ID with a consistent read.
Retry the same key and body after a 503. Do not generate another key in response
to a timeout. A changed request under an existing key returns 409. A conflicting
source returns 409 without partial claims. Transaction contention, throttling,
or a cancellation with no conditional-failure evidence returns 503 so the caller
can retry the same key. The exception name alone does not prove a source conflict.
Future execution must retain these
same source and batch identities through signing, submission and reconciliation.

## Accounting and execution boundary

Only version-2 balanced direct-payment records with completed service receipts
are currently reservable. The amount is project revenue, excluding seller
principal, processing reserves and network fees. Exact integer strings are used
throughout, with a u64 bound on individual and combined settlement amounts.

Private-payment proceeds require a verified withdrawal to the public treasury
before a public swap. Legacy, listing/promotion and LI.FI fee records require
their own receipt reconciliation. They cannot be inferred from wallet balance or
counted as direct receipts. This change does not rewrite or delete those records.

Reservation is ledger allocation, not an escrow, spend authorization, current
balance proof, executed swap or PDAO settlement. The owner-selected local signer,
available-balance and outstanding-liability checks, fresh provider route review,
simulation, signed-transaction persistence and original receipt reconciliation
remain required before executing a conversion. No automated conversion or
custody transfer is enabled by these routes.

## Verification

Unit and handler tests cover exact large amounts, one lamport, external seller
isolation, parallel identical and competing requests, altered requests, stale
or invalid original evidence, source changes, storage failures, lost commit
acknowledgement, admin access and durable readback. The handler test uses a
finalized-payment fixture; it is not a funded Mainnet transaction.

The production storage adapter was also exercised against the official DynamoDB
Local distribution, version 3.3.2, on a loopback endpoint with dummy credentials.
All five scenarios passed: absent-field snapshots and large integers; competing
reservations; a newly added payer binding; lost commit acknowledgement; and the
maximum 99-action transaction. This tests real DynamoDB expression/transaction
handling locally, not production IAM or cloud availability.

Run the integration test with DynamoDB Local listening on port 18079:

```bash
node --test test/integration/treasury-dynamodb.mjs
```

`PDAO_DYNAMODB_LOCAL_ENDPOINT` may select another loopback HTTP port. The test
rejects remote endpoints, uses dummy credentials, creates uniquely named tables
and deletes them afterward. The normal service suite remains `npm test`.

AWS's publisher MCP documented atomic transactions and the 100-action ceiling.
The official DynamoDB Local setup page supplied the download and checksum; the
verified archive SHA-256 was
`7a94eb65f81aee270738751a4e5e3e6a7ad02a5d25194f55b83e08ec2ba6342b`.
Solana's publisher MCP supplied finalized transaction/status documentation.
Receipt verification uses the existing reviewed `verifyPayment` implementation.
This implementation review and local verification are not a Certora report or a
whole-wallet security certification.
