# Exact project revenue accounting

The completed-job path previously recorded only platform and PrivatePAY fees as
treasury revenue. A first-party service with no platform fee therefore recorded
zero revenue. Its private-payment equivalent omitted the service price. The
same path treated every asset as six-decimal USDC, rejecting small SOL amounts.

`src/revenue.mjs` now records the quote's exact atomic values, using six decimals
for USDC and nine for SOL. First-party revenue includes the service price and
quoted platform/PrivatePAY fees. External-seller revenue includes only the
platform and PrivatePAY fees; seller principal and the processing reserve are
separate. Network fees are recorded in lamports and never added to revenue.
Numeric compatibility fields are for display; the `*BaseUnits` string fields
are authoritative for accounting.

The conservation check is:

```
buyer amount = seller principal + project revenue + processing reserve
```

An inconsistent row is marked `needs_reconciliation` and is excluded from exact
totals. The existing admin-only `/api/revenue` response adds `accounting` totals
grouped by receiving treasury, settlement network and mint. Legacy rows are
counted separately; they are not silently converted or rewritten. The target
network of a purchased analysis service is not its payment network.

PrivatePAY's public `PRIVATEPAY` asset marker is resolved to the internal USDC
quote only on its private-payment path. Public receipt redaction is unchanged.
No provider verification, settlement, signer, authentication or price policy
is changed. All new rows remain in the existing private Revenue collection.

Conditional writes use the job's existing revenue ID. Identical retries return
the stored row; changed economic or payment identity fields cannot overwrite it.
A storage failure is not reported as a recorded credit.

## Validation

Three regressions were reproduced against the pre-change main handler:

- A 0.01 USDC first-party service recorded `0` instead of `10000` atomic units.
- A 0.1 USDC private service plus 0.05 fee recorded `50000` instead of `150000`.
- A one-lamport SOL amount failed conversion through the six-decimal path.

Unit coverage includes those cases, seller principal isolation, processing
reserves, quote-bound fees, half-up fee rounding, the u64 boundary, values above
JavaScript's safe integer range, malformed/excess-precision amounts, free/covered
services, concurrent retries, conflicting replays, storage errors and separate
asset totals. Handler integration exercises quote → verified-payment fixture →
service execution → revenue persistence → replay, plus the admin access boundary
and free service path. Existing PrivatePAY lifecycle tests check redaction.

## Conversion boundary

This is the receiving ledger required by project-revenue conversion. It does
not authorize a treasury signature, prove available funds, reserve a conversion
batch, buy PDAO or attest a funded settlement. A conversion executor must reconcile
the actual received funds and outstanding liabilities, reserve each revenue
source once, use the owner's selected local signer, and record the original
provider/on-chain receipt through ambiguous retries. Legacy receipts and LI.FI
fee-wallet configuration require reconciliation before contributing amounts.
