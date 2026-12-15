# PDAO Wallet infrastructure

This directory contains the wallet-owned CloudFormation source for the agent
identity gateway and the wallet backend stacks. The stack templates under
`infra/stacks/` were reconciled against the deployed Virginia templates on
2026-11-21. Downloaded AI and vault Lambda handlers match their referenced
source after the renderer's final-newline normalization. The identity handler
matches `template.yaml`. This source-reconciliation task did not update a stack;
see `../docs/RECONCILIATION-2026-11-21.md` for the observed deployment state.

Lambda source is maintained once under `backend/`. Render a deployable
CloudFormation JSON template from a stack template and its referenced source:

```sh
node scripts/render-cloudformation.mjs \
  infra/stacks/pdao-wallet-ai-backend.template.json \
  /tmp/pdao-wallet-ai-backend.rendered.json
```

Repeat for `pdao-wallet-source-archiver` and `pdao-wallet-beta-backend`.
Review the rendered template and CloudFormation change set before any stack
update. Preserve the existing physical names, IAM policy boundaries, API
routes, DynamoDB retention settings, and runtime environment configuration.

The wallet backend uses a content-addressed S3 artifact so a code update is
visible to CloudFormation. Build it with:

```sh
node scripts/package-wallet-backend.mjs /tmp/pdao-wallet-api.zip
```

Upload the archive to `pdao-wallet-prod` under the printed `s3Key`, then pass
that key as `WalletFunctionCodeS3Key` in the reviewed change set. Keep the
bucket private and enable server-side encryption.

The Wallet API already has a JWT authorizer managed outside this stack:
`pdao-wallet-auth0-jwt` (`u6xyq5`). Keep protected routes bound to that
authorizer while updating the Lambda stack. Do not create a duplicate
authorizer as part of unrelated API work. If the Auth0 custom domain changes,
update and verify the authorizer issuer and the backend token issuer together.

The Wallet HTTP API `$default` stage writes access diagnostics to
`/aws/apigateway/pdao-wallet-api-access`, retained for 14 days. Its format is
limited to the request ID, fixed route key, response status, integration status,
and integration latency. Never add client IPs, request paths with parameters,
headers, JWT claims, wallet addresses, request bodies, or provider URLs. An
empty integration status on a 4xx indicates the request did not reach the
Lambda integration; inspect the Auth0 token issuer/audience and API Gateway JWT
authorizer configuration without logging or copying the token.

Provider credentials are owned by the Wallet account and referenced by ARN;
the stack grants the Wallet Lambda `GetSecretValue` only for each configured
provider secret. The LI.FI parameter accepts both the legacy
`privatedao/wallet/` path and the Wallet-owned `pdao-wallet/` path while the
runtime migrates; use the current Wallet-owned secret ARN for new deployments.
Do not put credential values in template parameters. The API Gateway v2 stage
uses the exact CloudWatch log-group ARN returned by the live stage (without a
trailing `:*`); keep its log format limited to the fields listed above.

## Wallet backend stack ownership

| Stack | Template | Lambda source | Live function |
|---|---|---|---|
| `pdao-wallet-security-source-archiver` | `stacks/pdao-wallet-source-archiver.template.json` | `../backend/source-archiver/index.cjs` | `pdao-wallet-source-archiver` |
| `pdao-wallet-ai-backend` | `stacks/pdao-wallet-ai-backend.template.json` | `../backend/ai/handler.cjs` | `pdao-wallet-ai-analysis` |
| `pdao-wallet-beta-backend` | `stacks/pdao-wallet-beta-backend.template.json` | `../backend/wallet/handler.cjs` | `pdao-wallet-beta-api` |

These templates retain their deployed stack/resource names. Do not create a
second stack from them. The stateful beta DynamoDB table must retain its
deletion and replacement policies.

## Agent identity gateway

This separate API Gateway in `us-east-1` is for agent identity and bot
configuration only. It does not replace or proxy the Stockholm Agent Exchange,
execute trades, or handle user PrivatePAY settlement.

## Descope contract

The API uses API Gateway's native JWT authorizer with the Descope project
issuer and the exact API Gateway URL as its audience. The identity route
requires `agent.identity.read`. Bot configuration routes require
`bots.config.read` or `bots.config.write`; the Lambda checks the scope again
before accessing data. Bot routes also require the exact `azp` client ID
configured as `BotConfigClientId`, matching the client-specific Descope
Permit policy. DynamoDB records are partitioned by the authenticated
Descope subject, encrypted at rest, protected by point-in-time recovery and
deletion protection, and retained if the stack is removed.

The bot API accepts only validated settings and JSON configuration files up to
32 KiB. Its field allowlist excludes credential fields and rejects common
secret-shaped values, but no content filter can identify every possible secret.
Never put API keys, bot signing secrets, private keys, recovery phrases, or
vault contents in this store; the wallet's encrypted local vault remains separate.
Collection reads return up to 200 entries with a `nextCursor` when more data is
available; send that value as the next request's `cursor` query parameter. The
server binds the continuation key to the authenticated subject and route prefix.
The `$default` API Gateway stage caps the gateway at 20 requests per second with
a burst limit of 40 to bound storage and Lambda consumption.
The current Bots UI still saves its preferences locally and is not yet a client
of these remote routes.

The `GET /health` route is public and contains no account or configuration
details. All agent routes must use JWT authorization and route-specific scopes.
Do not add a permissive default route. The CloudFormation handler runtime is
Node.js 24; keep it aligned with the deployed Lambda runtime policy.

The Descope API Resource for this gateway has already been created. Its URI
must match the stack output `AgentApiUrl`. The verified Production Resource is
version 3 and contains `agent.identity.read`, `bots.config.read`, and
`bots.config.write`. On 15 December 2026, the confidential Inbound App named
`PDAO Wallet` was restricted to only `bots.config.read` and
`bots.config.write`. A client-specific Permit rule now grants exactly those
scopes to that app on this API Resource. The Gateway continues to deny user
access, and unmatched clients/scopes remain denied by the project's default
policy behavior. Its `profile` and `email` mappings are identity claims, not
bot API scopes.

Keep the Inbound client secret on a trusted server; never run Client
Credentials from the browser or ship the secret to an app. The app's OAuth
`client_credentials` grant is enabled, but a local token request was blocked
at Descope's Cloudflare edge with HTTP 403 `error code: 1010` before an OAuth
response, both from the workstation and from one temporary AWS Lambda in
`us-east-1`. The client secret is stored in AWS Secrets Manager as
`pdao-wallet/descope/inbound/pdaowallet-client`, but no workload role is
authorized to read it yet. The probe function and role were removed. The
deployed Lambda has no trusted token consumer, and the Bots UI still stores
preferences locally. Live checks on 15 December returned 200 for `/health`
and 401 for unauthenticated `/v1/agent/identity` and `/v1/bots`. Authorized
positive and negative scoped-token checks remain unverified; do not report
remote bot settings as available until Descope resolves the edge rejection,
a trusted consumer obtains a bot-only token, and the complete scope boundary
passes.
Use an API Gateway-compatible JWT template; do not weaken the authorizer or
accept the project ID as a substitute audience.
The project issuer is
`https://api.descope.com/<project-id>`. Do not weaken the authorizer or accept
the Descope project ID as a substitute audience. A configured resource alone
does not prove client authorization or a working token flow.

Live verification on 14 December 2026 found CloudFormation stack
`pdao-wallet-agent-gateway` in `UPDATE_COMPLETE`. Public `/health` returned
200, while identity and bot list/read/write/delete routes returned 401 without
a token (6/6 unauthenticated boundary checks passed). This verifies rejection
without credentials only; it does not verify an authorized client. Do not
enable the product's Descope state or report remote bot settings as available
until a bot-only Inbound App policy exists and valid-scope positive/negative
tests pass.

## Deploy

```sh
aws cloudformation deploy \
  --template-file infra/template.yaml \
  --stack-name pdao-wallet-agent-gateway \
  --region us-east-1 \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides WalletOrigin=https://pdaowallet.com BotConfigClientId=<PDAO-Wallet-Inbound-client-ID>
```

Before deploying, review a CloudFormation change set and confirm it updates
only the intended wallet gateway stack. After deployment, verify health,
rejection without a token, rejection with a wrong audience/scope, and
acceptance with a short-lived scoped Descope access token before displaying an
active security badge in the product. Do not create or deploy a second gateway
stack from the Agent Exchange repository.
