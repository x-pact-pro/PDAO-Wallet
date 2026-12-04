# Billing candidate integration — 2026-11-22

Normal Ask and Bots now expose an explicit, authenticated **read-only** account
status check inside the existing “Plans and usage” disclosure. There is no
published commercial catalog, checkout, plan activation or paid gate. Guest
requests and the existing AI quota/authorization implementation are unchanged.

The subsequent opt-in local wallet simulator adds a separate development entry
to this same disclosure. Its launcher, test identities, ledger scope, offer
terms and repeatable browser check are documented in `README.md`. All published
status and Lambda packaging contracts below still apply.

## Normal entry and identity

- Guests can read the four model descriptions without signing in, requesting a
  token or calling billing. Auth0 loading also exposes no account actions.
- Signed-in users click **Check account status**. No read runs on mount, opening
  the disclosure, account changes or return from an Auth0 callback.
- The client requests an Auth0 access token for
  `https://wallet.privatedao.org/api` and sends a GET only to the pinned wallet
  API origin, with `cache: no-store`, `redirect: error`, and no cookies or
  body/query owner. The whole read is bounded to 12 seconds and 16 KiB.
- SDK consent/login errors or HTTP 401/403 display a separate **Authorize account
  status** action. Only its click invokes the existing App/SDK sign-in flow.
  Its verified transaction state returns to `ask` or `bots`. Ordinary Google/
  email sign-in still returns to `overview`; Cards still returns to `cards`.
  Existing native/extension callback verification and transaction guards remain.
- No pricing configuration means no claimed subscription after callback.
  Another explicit status check is available; nothing is purchased or enabled.
- Account changes create a fresh session. Pending work is aborted on cleanup;
  generation checks reject late results. Cancel, retry and errors do not retain
  a previous account status. Tokens and status are not persisted.

The only currently accepted published response is:

```json
{
  "schemaVersion": 1,
  "mode": "unconfigured",
  "commercialStatus": "not_configured",
  "paidAccess": false,
  "offers": [],
  "access": [],
  "asOf": "<server ISO timestamp>"
}
```

The browser rejects simulated, paid, populated or malformed status. The UI no
longer accepts arbitrary offer, allowance or checkout-link props. Network errors
and missing deployed routes display “Account status is unavailable”; they are
not recast as a verified empty account. Normal Ask and Bots keep working.

## Server, packaging and CI

`GET /v1/billing/status` is added to the existing wallet Lambda/API integration
with the same JWT authorizer as Vault and Cards. The handler takes its principal
only from verified gateway claims, checks exact issuer, wallet audience, expiry
and human subject, and returns the unconfigured contract with `no-store`.
API Gateway can expose the verified `aud` array as a nested JSON-encoded claim.
The adapter decodes at most eight bounded serialization layers and still
requires an exact match for the configured Wallet API audience; malformed or
over-bound values remain ineligible.
For this route, `BILLING_HUMAN_CLIENT_IDS` contains the public Wallet web and
native Auth0 clients. The handler requires a matching `azp` or `client_id`.
When both claims occur they must agree. If Auth0 supplies `sub_profile` it
must identify a `user`. A delegated `act` claim is ineligible for this
direct account read. The packaging test compares the configured clients with
the IDs shipped in `public/pdao-config.js`.
Bearer text, body fields, fake paid flags and simulation environment variables
cannot grant access. There are no billing write routes or database calls.

The single-file renderer permits exactly `backend/billing/contract.cjs` as a
sibling import for the wallet entry. Other sibling paths, symlink escapes,
computed requires and unapproved runtime dependencies fail packaging. The
simulation service, harness and Dynamo store do not enter the Lambda artifact.
Existing Coinbase modules and the separate AI renderer remain supported.

CI now runs `backend/billing/*.test.cjs`, its Dynamo fixture again with installed
SDK command constructors, and billing lint. Existing client/backend Vitest and
wallet boundary jobs also cover the new status and authorization tests.
No package, lockfile, AI handler, pricing, IAM permission or database schema
change was necessary. The added API route is source only; nothing was deployed.

## Exact changed paths for review

| Area | Paths |
|---|---|
| Frozen core plus documentation | `backend/billing/{contract,service,dynamo-store,local-harness}.cjs`, `backend/billing/{service,dynamo-store}.test.cjs`, `backend/billing/response.d.ts`, `backend/billing/{README,INTEGRATION}.md` |
| Normal wallet route and fixtures | `backend/wallet/handler.cjs`, `backend/wallet/handler.test.ts`, `backend/wallet/billingPackaging.test.ts` |
| Plan UI and explicit read | `src/AssistantPlans.tsx`, `src/AssistantPlans.css`, `src/AssistantPlans.test.tsx`, `src/lib/assistantBilling.ts`, `src/lib/assistantBilling.test.ts` |
| Authorized sign-in seam | `src/App.tsx` only `startHumanSignIn`, Ask/Bots callback props and existing plan mounts; `src/lib/signInDestination.ts`; `scripts/test-auth-callback.mjs`; `scripts/test-auth-plan-entry.mjs` |
| Deployment source and CI | `infra/stacks/pdao-wallet-beta-backend.template.json`, `scripts/lib/bundle-wallet-backend.mjs`, `.github/workflows/ci.yml` |

The only change within the previously frozen core implementation is accepting
verified gateway audiences represented as a space-separated string as well as
an array or a single string, matching existing wallet authorizer handling.
Other shared App/mobile/import/style hunks belong to their respective owners.
Anscombe confirmed the plan ownership and was informed of the exact App seam.

## Verification and remaining limits

Local Node.js 26.13.1 checks:

- 112/112 focused Vitest cases passed: billing client, plan rendering, all wallet
  backend suites and the actual packaged public Ask regression. The real
  rendered wallet Lambda is executed in a VM with external/DB calls forbidden.
- 26/26 billing core tests passed, covering exact offers, owner/issuer isolation,
  concurrent grants/usage, quota/reset/expiry, receipt bindings and lost-response
  recovery. The 4 Dynamo cases also passed with real SDK command classes against
  the local transactional fixture.
- `npm run typecheck`, `npm run lint`, scoped backend billing lint, strict
  declaration typecheck, in-process local simulation and whitespace checks passed.
- Full `npm test` passed: all boundary scripts, 11 native/SDK callback cases,
  the actual App sign-in seam fixture, 37 PrivatePAY cases and 149/149 backend
  Vitest cases. Two optional tests requiring `PRIVATEPAY_EXCHANGE_SOURCE` were
  skipped; this billing change did not run the separate Exchange integration.
  The final packaging suite also verifies the template and client use the same
  wallet API audience.

No real Auth0 login, AWS/DynamoDB Local access, provider payment, model invocation
or wallet signing was performed. Synthetic authorizer events model the gateway
boundary; they do not test hosted JWT verification. Current hosted route and
consent availability still require a later authorized release/acceptance.

The billing core remains simulation only. A real trusted receipt adapter,
commercial terms, provider settlement, durable AI invocation/result integration,
renewal/refund/revocation and native store purchase/restore are not activated.
The user's provider choice remains open. Nothing here grants live paid access
or changes native distribution policy.

No browser or Android archive was built or modified for this work. Franklin
confirmed the existing immutable `bae258c` acceptance archive predates billing;
the parent must include these changes in a subsequent private CI candidate for
packaged web/MV3/native acceptance. Old archive evidence remains untouched.
No commits, pushes, deployments or live charges were made by this task.
