# Candidate billing core — simulation only

These NEW modules implement local accounting for four founder-defined commercial
models. They create **no real paid access**, choose no vendor, publish no offers,
move no funds and expose no published write route. All write operations require
`mode: 'simulation'`; the Dynamo adapter uses only `BILLING_SIM_V1#` keys.
The illustrative prices in `local-harness.cjs` are local fixtures, not commercial
config. Do not bundle or import that file into a published application.

## Run the localhost wallet simulator

From the wallet root with Node.js 24.23.0 and the installed lockfile dependencies, run

```sh
PDAO_BILLING_SIMULATION=1 node scripts/billing-simulation.mjs
```

Open `http://127.0.0.1:5174`, choose **Explore privately without sign-in**, open
**Ask PDAO** or **Bots → Policy**, then open **Plans and usage**. The panel says
**Local billing SIMULATION**. Choose test account A or B. Select an offer to
preview its exact test USDC price, period, included units, allowance and reset.
Click **Confirm test checkout** or **Activate test trial** to record that choice.
Use a unit from the resulting allowance to exercise accounting. The local test
unit debits the server ledger without sending a prompt to a model.

| Test offer | Test USDC | Coverage | Included units |
|---|---:|---:|---|
| Bundled prepaid | 1 | 3,600 seconds | 10 Ask and 10 Bots |
| Individual prepaid | 0.5 | 3,600 seconds | 5 Ask per 60 seconds, capped by 0.0001 USDC of included allowance at 0.00001 USDC per unit |
| Pay per use | 0.01 | 3,600 seconds | 1 Ask |
| Free trial quota | 0 | 180 seconds | 2 Ask per 60 seconds, one activation per test account |

The server holds the ledger in memory. Reload the tab or switch between Ask and
Bots to see the same account's balances. Switch test accounts to see separate
grants. **Refresh test ledger** re-reads server time and balances. Open panels
also re-read at a quota reset or expiry. **Retry saved test action** reuses the
original operation ID after a lost response. Restarting the launcher clears
both accounts and invalidates its issued sessions.

Both personas are selectable by the local operator. The process generates a
temporary signing key, verifies each test session's signature, issuer, audience
and expiry, and takes the owner solely from its verified principal. Tokens
live in browser memory. Tab storage holds the selected test account and any
unacknowledged action ID and binding. Checkout and usage accept only the
specified operation fields. The local receipt adapter takes its immutable
binding and settlement time from server records. Tests and grants never enter
the production authorizer, AI quota, trading budget or wallet balance.

Only the launcher registers the HTTP middleware. It uses the frontend's same
loopback port and checks the exact origin, host and peer. Production builds
and normal Vite development do not enable it. Signed-in Auth0 users retain the
published read-only plans view even on this launcher.

For a repeatable browser check, start a fresh simulator and run the following
from a second terminal with Python Playwright and Chromium installed. The
check drives the actual Ask and Bots panels and blocks non-loopback page requests.

```sh
PDAO_CHROMIUM=/usr/bin/google-chrome python3 scripts/test-billing-simulation-ui.py
```

Set `PDAO_BILLING_WAIT_EXPIRY=1` for the timed trial check. The 2026-11-22
Chromium run exercised both panels, all four offers, owner switching, reload,
lost checkout and use acknowledgements, the 60-second reset and the
180-second expiry. The production web build retained the unpublished pricing
view and excluded the simulator even with the launch flag in the environment.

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
# Use the wallet's Node.js 24.23.0 toolchain.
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
