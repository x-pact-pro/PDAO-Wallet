# Identity and agent authorization

## Provider roles

- **Auth0** authenticates a person into the wallet on web and Android. Its browser token cache is memory-only. It does not receive wallet signing keys or recovery phrases.
- **Descope** is the selected identity and authorization provider for machine agents and agent-facing APIs. It is separate from human sign-in. The wallet surfaces Descope branding in the Bots workspace and links to the Resource Server documentation.
- **Persona** is an optional identity/business verification provider. It does not gate wallet creation, wallet connection, or ordinary payments.

## Current rollout state

The current web client is `PrivateDAO Wallet Atelier — Web`; the separate Android client is
`PrivateDAO Wallet Atelier — Android`. Both clients enable Google, Twitter,
and username/password sign-in. The wallet's production web origin is
`https://pdaowallet.com` (plus `www`). The wallet uses the standard
username/password Universal Login for its email action; the separate
passwordless email connection is not used by this client.

The Auth0-managed `auth.pdaowallet.com` domain is verified and its TLS
certificate is active. The browser and Android app use it, and the Virginia
Wallet API authorizer and Wallet Lambda were verified on that issuer. Google
sign-in still needs the PDAO-owned Google OAuth client configured directly on
the Auth0 Google connection; Auth0's shared Developer Keys currently send the
MFA step through the tenant hostname. See
[the production Auth0 runbook](AUTH0_MAINNET_RUNBOOK.md). Never put a client
secret in the public runtime file.

The connected Descope project is named `PrivateDAO` (`P3LeEm9CWaHUiGrt0hNS1Xglk2Mt`) and is the production project for agent identity, separate from wallet human sign-in. Do not add Descope to the wallet login flow. Verify its agent client and scoped-token policy against the Agent Exchange source before describing agent authorization as active. Runtime `descope.enabled` remains `false` in the human-wallet configuration.

A PDAO-owned HTTP API is deployed in AWS `us-east-1` at `https://nnnx1tvyqb.execute-api.us-east-1.amazonaws.com`. API Gateway has a native Descope JWT authorizer configured with issuer `https://api.descope.com/P3LeEm9CWaHUiGrt0hNS1Xglk2Mt`, the API URL as the exact audience, and a protected `GET /v1/agent/identity` route requiring `agent.identity.read`. The API's only allowed browser origin is now `https://pdaowallet.com`; this updates the stale Amplify-preview origin without changing authentication. Live evidence: `GET /health` returns 200; the protected identity route returns 401 without a bearer token. The Resource exists, but an approved client policy and valid scoped-token acceptance check are still pending. The UI should report **Resource created · client policy pending**.

The existing Stockholm Agent Exchange API owns its route contract. Public catalog and x402 payment flows retain their current behavior; wallet-signed x402 authorization remains separate from agent identity. Do not attach a mandatory Descope check to those user payment routes or change the Stockholm Lambda as part of this wallet release.

## Resource-server contract and rollout

The CloudFormation source is `infra/template.yaml`. API Gateway's native JWT authorizer checks the Descope issuer, signature, expiry, and audience; route-level `AuthorizationScopes` requires each route's permission. The identity route is a validation/introspection endpoint. The source now defines a separate bot-configuration API, but it does not authorize trading or paid job execution.

### Bot configuration boundary

The scoped bot-management routes are `GET /v1/bots`, `GET|PUT|DELETE /v1/bots/{botId}/settings`, and `GET|PUT|DELETE /v1/bots/{botId}/files/{fileName}` (JSON files only). Reads require `bots.config.read`; writes and deletes require `bots.config.write`. The Lambda repeats the scope check and partitions every DynamoDB row by the verified Descope `sub`, so one agent cannot address another agent's settings by changing a bot ID.

The store accepts only allowlisted policy/team-bot fields and small JSON configuration documents. It is not a bot-secret vault: credential fields and common secret-shaped values are rejected, but no content filter catches every possible secret. Never send API keys, signing keys, recovery phrases, or credentials in these requests. Existing wallet-side bot preferences and the encrypted local secret vault are unchanged; the wallet UI is not yet connected to these agent API routes. These routes do not trade or submit payments.

Bot and file collection reads return at most 200 entries per page. When a response includes `nextCursor`, pass it as the `cursor` query parameter on the next request. The server reconstructs the DynamoDB partition key from the authenticated agent subject and rejects cursors outside the requested bot/file prefix; a cursor is only a pagination marker, not an authorization token.

The source template requires `bots.config.read` and `bots.config.write`, but the production Descope Resource and machine-client policies still need those scopes configured. Until a scoped client token is accepted and tested, the bot endpoints must remain unavailable and the UI must not claim they are secured by Descope. The AWS stack change also remains pending until its reviewed change set is applied.

To activate authorized agents:

1. Keep the Resource URI exactly `https://nnnx1tvyqb.execute-api.us-east-1.amazonaws.com` and include `agent.identity.read`, `bots.config.read`, and `bots.config.write`.
2. Associate only approved agent clients with that Resource and grant bot scopes through explicit Descope policies. The project currently has no agentic clients; keep any client secret in AWS Secrets Manager and never ship it to the SPA, Chrome extension, or Android bundle.
3. Configure the Descope AWS API Gateway JWT template if required, then verify tokens use the gateway URI in `aud` and carry only the intended scope in `scope`.
4. Verify rejection for missing, expired, malformed, wrong-audience, and insufficient-scope tokens, and acceptance for an authorized short-lived bot-config token. Check `azp` where client restriction is required.
5. Never use a Descope bearer token as a substitute for a user's explicit wallet signature, a fresh x402 quote, payment authorization, or settlement receipt. Keep public catalog, trade execution, and PrivatePAY authorization on their existing separate paths.
6. Keep audit records free of bearer tokens, private keys, and recovery phrases. Only display “secured by Descope” for bot management after the API deployment and scoped-token acceptance/rejection checks pass. Do not enable Descope for human wallet sign-in.

The current SPA, extension, and Android app do not call the bot-management gateway. Any future client must use the same gateway audience and server-side policy; it cannot enforce authorization locally or embed a client secret. The existing Stockholm Agent Exchange and PrivatePAY routes retain their contracts and were not modified.

## Branding and provider disclosures

Use the provider name **Descope** with the linked official documentation in agent-security surfaces. Only display “secured by Descope” or “Powered by Descope” after the API Resource, scoped clients, and token acceptance/rejection checks are configured and verified. Until then, show **Resource created · client policy pending**. Keep Auth0 attribution tied only to enabled human sign-in.

## References

- [Descope Resources and OAuth resource servers](https://docs.descope.com/resources)
- [Descope session validation](https://docs.descope.com/sessions/validation)
- [Descope JWTs with AWS API Gateway](https://docs.descope.com/sessions/validation/jwt-authorizers/aws-jwt-authorizer)
- [Descope Agentic Identity Hub](https://docs.descope.com/agentic-identity-hub)
- [Descope Access Keys](https://docs.descope.com/access-keys)
