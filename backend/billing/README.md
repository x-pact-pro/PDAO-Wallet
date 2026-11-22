# Candidate billing core — simulation only

These NEW modules implement local accounting for four founder-defined commercial
models. They create **no real paid access**, choose no vendor, publish no offers,
move no funds and expose no write HTTP/Lambda handler. All write operations require
`mode: 'simulation'`; the Dynamo adapter uses only `BILLING_SIM_V1#` keys.
The illustrative prices in `local-harness.cjs` are local fixtures, not commercial
config. Do not bundle or import that file into a published application.

## Installment 1: normal-entry read contract

The only currently appropriate normal published status is:

```js
const { unconfiguredBillingStatus } = require('./billing/contract.cjs')
// Within the existing owner's route, following its existing auth/CORS handling:
const status = unconfiguredBillingStatus()
// {schemaVersion:1, mode:'unconfigured', commercialStatus:'not_configured',
//  paidAccess:false, offers:[], access:[], asOf:'...ISO...'}
```

This is an authoritative absence of configured subscription offers. Do not fill
it with fixture offers, imply a payment has occurred, or disable existing guest
Ask solely because `paidAccess` is false. Any choice to change guest quota or
require a plan belongs to the normal backend owner and founder. The old Ask
rate limits are neither a published trial offer nor a paid entitlement.

`response.d.ts` defines the read-only shape shared with Anscombe. The accepted
follow-up integrates only the unconfigured read into the existing wallet handler
and normal Ask/Bots `AssistantPlans` entry. See `INTEGRATION.md` for exact paths,
the JWT route, scoped single-file packaging and verification. No package changes
or public simulation route are needed.
Future real offers and payment adapters require an explicit subsequent
implementation; flipping a flag does not activate this candidate commercially.

## Models and accounting

| Model | Candidate behavior |
|---|---|
| `bundle_prepaid` | At least two included features, each with exact units, sharing one paid-in-advance coverage period. |
| `individual_prepaid` | One included feature with exact units and a coverage period. |
| `pay_per_use` | One separately quoted and prepaid invocation. No automatic debit or recurring charge. |
| `free_trial` | Authenticated owner gets one quota-limited trial per offer ID; offer version changes and expiry never restart it. |

Prices and allowances are canonical integer USDC base-unit strings, six decimals.
Unit quantities are positive integers. Periods are exact seconds, not ambiguous
calendar months. Optional quota resets are anchored to the grant's start and
never extend its expiry. Unused quota does not accumulate across windows.
Allowance consumption is `units * unitPriceBaseUnits`; its cap covers the entire
grant and does not reset when feature units reset. Zero per-unit internal cost
is valid for included bundle units. Consumption does not collect another payment.
This allowance is **not a wallet balance, bot trading budget or signing authority**.
Calls do not accept a user-provided price, recipient, quota or trading budget.

## Server contract and trusted receipt boundary

```js
const principal = principalFromVerifiedAuthorizer(event, { issuer, audience })
const billing = createBillingService({
  mode: 'simulation', store, catalog, receiptVerifier, clock: Date.now,
})
await billing.createOrder(principal, { offerId, requestId })
await billing.getOrder(principal, { orderId })
await billing.reconcileOrder(principal, { orderId })
await billing.startTrial(principal, { offerId })
await billing.getStatus(principal)
await billing.consume(principal, {
  environment: 'simulation', grantId, usageId, feature, units, requestHash,
})
```

`principalFromVerifiedAuthorizer` accepts the verified API Gateway authorizer
claims, checks configured exact issuer/audience, expiry and human subject, and
brands the principal for this service. It is not a JWT signature verifier.
Never pass request JSON as an authorizer event. Owner keys hash issuer + subject;
wallet address, email, body-supplied owner and Auth0 display name are not identity.

The server-injected `receiptVerifier` has `environment: 'simulation'` and a
read-only `verify(order)` function. Its verified result must contain:

```js
{
  state: 'verified', environment: 'simulation', receiptId,
  orderId: order.id, ownerKey: order.ownerKey, offerDigest: order.offerDigest,
  ...order.payment, // exact asset, base units, network and recipient
  settledAt,       // integer UTC milliseconds, within original quote validity
}
```

`{state:'pending'}` or `{state:'failed'}` grants nothing. The service never accepts
a receipt or paid flag from the caller. The trusted receipt adapter, not the
browser, must establish final settlement and the verified account-to-order
binding. A real adapter is deliberately absent. A later real provider remains
the user's choice and must verify its own proof, amount/asset/recipient,
immutable order reference and owner binding.

Orders retain an immutable normalized offer snapshot. Grants start at verified
settlement time, even if reconciliation happens later. A quote lasts 15 minutes;
settlement must precede that deadline, but later recovery is allowed. A unique
receipt marker, account update and completed order commit atomically. Replaying
an order returns its original result without extending access or re-reading the
provider after completion.
Unsettled orders past their deadline read as `quote_expired`. Retrying order
creation with the same ID returns the original quote even when that offer was
subsequently repriced or removed.

Usage IDs are owner scoped and bound to grant, feature, units and a server-derived
SHA-256 request hash. Concurrent identical calls debit once. A changed binding
conflicts. New usage after expiry or beyond quota/allowance fails. Old usage
replay returns a historical result with `replayed:true`, including after expiry;
it is **not permission to invoke a model again**. The consuming backend must
return its saved response/pending state on replay and independently make its
provider invocation/result durable. This core does not transact with Bedrock.
Failures with unknown commit outcomes require retrying the same ID; do not mint
a new order or usage ID automatically, and do not automatically refund an
unknown provider outcome.

## DynamoDB and verification

`createDynamoBillingStore({client,table})` accepts an explicitly supplied
low-level DynamoDB client. It constructs no client, looks up no credentials,
creates no table and uses no default cloud endpoint. It is compatible with a
string `pk` table. The deployed wallet runtime must provide its existing
`@aws-sdk/client-dynamodb` dependency; test command constructors can be injected
through the optional `commands` argument. Strong reads and conditional revision updates use
`TransactWriteItemsCommand` for all-or-nothing updates. Request tokens assist
short retry deduplication; permanent receipt/order/usage records enforce
idempotency beyond DynamoDB's request-token window. Do not apply TTL deletion
to these records. There is no blind fallback to memory.

```bash
# Use the candidate's Node.js 26 toolchain.
node --test backend/billing/*.test.cjs
node backend/billing/local-harness.cjs
# Optional command-object check using the installed voice backend's SDK:
NODE_PATH=backend/voice/node_modules PDAO_BILLING_REAL_SDK=1 \
  node --test backend/billing/dynamo-store.test.cjs
```

The local harness uses synthetic authorizer claims and an in-memory receipt
adapter. `dispatchLocal` is an in-process route fixture, not a listener.
`simulateSettlement` is not a dispatchable/public route. It makes no network,
model, signing or payment call. Tests exercise concurrency, owner isolation,
four models, exact billing, reset boundaries, receipt replay and lost responses.
Dynamo tests use injected command constructors with a local transactional
fixture. The optional run uses actual SDK command objects against that same
fixture. Neither is AWS or DynamoDB Local integration evidence.

Initial bounded limits: 16 features per offer, 32 retained grants/trials per
account, 250 KB serialized Dynamo rows, 12 contention retries. Exhaustion fails
explicitly without deleting old receipts/trial markers. Archival, automatic
renewal, refunds/revocation, actual provider settlement, full AI invocation
idempotency, native store purchase/restore and production infrastructure remain
outside this candidate. No production payment or subscription activation is
claimed.

Verification on 2026-11-22 with Node.js 26.13.1: **26/26 focused tests passed**.
The four Dynamo adapter cases also passed with the installed real SDK command
classes and local transaction fixture. Scoped oxlint, strict declaration
typecheck and whitespace checks passed. The in-process CLI simulation completed.
No AWS/DynamoDB Local, payment provider, wallet signer or model was contacted.
