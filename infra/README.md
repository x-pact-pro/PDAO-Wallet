# PDAO agent gateway

This separate API Gateway in `us-east-1` is for agent identity and future
agent-only operations. It does not replace or proxy the Stockholm Agent
Exchange and does not handle user PrivatePAY settlement.

## Descope contract

The API uses API Gateway's native JWT authorizer with the Descope project
issuer and the exact API Gateway URL as its audience. The protected identity
route requires `agent.identity.read`. Its handler returns only the authenticated
agent subject, client ID, granted scopes, and token expiry. It never logs or
returns a bearer token.

The `GET /health` route is public and contains no account or configuration
details. All agent routes must use JWT authorization and route-specific scopes.
Do not add a permissive default route. The CloudFormation handler runtime is
Node.js 26; keep it aligned with the deployed Lambda runtime policy.

The Descope API Resource for this gateway has already been created. Its URI
must match the stack output `AgentApiUrl`, and it must include
`agent.identity.read`. Before enabling an agent client, verify its access
policy grants only the intended machine clients and use an AWS API
Gateway-compatible JWT template. The project issuer is
`https://api.descope.com/<project-id>`. Do not weaken the authorizer or accept
the Descope project ID as a substitute audience. A configured resource alone
does not prove client authorization or a working token flow.

## Deploy

```sh
aws cloudformation deploy \
  --template-file infra/template.yaml \
  --stack-name pdao-wallet-agent-gateway \
  --region us-east-1 \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides WalletOrigin=https://main.d1yr54h1b2l04l.amplifyapp.com
```

Before deploying, review a CloudFormation change set and confirm it updates
only the intended wallet gateway stack. After deployment, verify health,
rejection without a token, rejection with a wrong audience/scope, and
acceptance with a short-lived scoped Descope access token before displaying an
active security badge in the product. Do not create or deploy a second gateway
stack from the Agent Exchange repository.
