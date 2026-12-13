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

The connected Descope project is named `PDAO Wallet` (`P3LeEm9CWaHUiGrt0hNS1Xglk2Mt`) and is the production project for agent identity, separate from wallet human sign-in. Do not add Descope to the wallet login flow. Runtime `descope.enabled` remains `false` in the human-wallet configuration.

A PDAO-owned HTTP API is deployed in AWS `us-east-1` at `https://nnnx1tvyqb.execute-api.us-east-1.amazonaws.com`. API Gateway has a native Descope JWT authorizer configured with issuer `https://api.descope.com/P3LeEm9CWaHUiGrt0hNS1Xglk2Mt`, the API URL as the exact audience, and a protected `GET /v1/agent/identity` route requiring `agent.identity.read`. The API's only allowed browser origin is `https://pdaowallet.com`. Live evidence: `GET /health` returns 200; protected routes return 401 without a bearer token. The production Resource is version 3 and defines `agent.identity.read`, `bots.config.read`, and `bots.config.write`; there are no Inbound Apps or policy rules, and this session's Descope identity has no write operations. No scoped bot token has been accepted or rejected in an end-to-end policy test. The UI should report **Resource scopes configured · client policy pending**.

The existing Stockholm Agent Exchange API owns its route contract. Public catalog and x402 payment flows retain their current behavior; wallet-signed x402 authorization remains separate from agent identity. Do not attach a mandatory Descope check to those user payment routes or change the Stockholm Lambda as part of this wallet release.

## Resource-server contract and rollout

The CloudFormation source is `infra/template.yaml`. API Gateway's native JWT authorizer checks the Descope issuer, signature, expiry, and audience; route-level `AuthorizationScopes` requires each route's permission. The identity route is a validation/introspection endpoint. The source now defines a separate bot-configuration API, but it does not authorize trading or paid job execution.

### Bot configuration boundary

The scoped bot-management routes are `GET /v1/bots`, `GET|PUT|DELETE /v1/bots/{botId}/settings`, and `GET|PUT|DELETE /v1/bots/{botId}/files/{fileName}` (JSON files only). Reads require `bots.config.read`; writes and deletes require `bots.config.write`. The Lambda repeats the scope check and partitions every DynamoDB row by the verified Descope `sub`, so one agent cannot address another agent's settings by changing a bot ID.

For machine agents, register a confidential Descope Inbound App that uses the Client Credentials grant, associate it with this API Resource, and grant only the bot-config scopes through an explicit policy. Use a distinct Inbound App per agent because the client-credentials subject identifies the client application, and the gateway partitions configuration by verified `sub`. Store each client secret in AWS Secrets Manager and request short-lived Resource-bound tokens from the agent's trusted backend. Never put client credentials or a Management Key in the SPA, browser extension, or mobile package. The Descope Client SDK initialization guide is for public client apps and does not apply to this confidential service flow; human sign-in remains Auth0.

The store accepts only allowlisted policy/team-bot fields and small JSON configuration documents. It is not a bot-secret vault: credential fields and common secret-shaped values are rejected, but no content filter catches every possible secret. Never send API keys, signing keys, recovery phrases, or credentials in these requests. Existing wallet-side bot preferences and the encrypted local secret vault are unchanged; the wallet UI is not yet connected to these agent API routes. These routes do not trade or submit payments.

Bot and file collection reads return at most 200 entries per page. When a response includes `nextCursor`, pass it as the `cursor` query parameter on the next request. The server reconstructs the DynamoDB partition key from the authenticated agent subject and rejects cursors outside the requested bot/file prefix; a cursor is only a pagination marker, not an authorization token.

The `pdao-wallet-agent-gateway` AWS stack and `/v1/bots` routes are deployed. The production Descope Resource is version 3 and includes `agent.identity.read`, `bots.config.read`, and `bots.config.write`, but currently has no Inbound Apps or policy rules. This session's Descope identity has zero allowed operations in `connect_write` and `access_control_write`, so it cannot create the client or policy. Until an authorized administrator configures a dedicated server-side client for only the bot scopes and positive and negative scoped-token tests pass, bot management must remain unavailable and the UI must not claim it is secured by Descope. This boundary covers bot files/settings only; trading, marketplace execution, wallet signing, payments, and MagicBlock PrivatePAY remain outside it.

To activate authorized agents:

1. Keep the Resource URI exactly `https://nnnx1tvyqb.execute-api.us-east-1.amazonaws.com`; its current version 3 already contains `agent.identity.read`, `bots.config.read`, and `bots.config.write`.
2. Associate only approved confidential Inbound Apps with that Resource and grant bot scopes through explicit Descope policies. The project currently has no agent Inbound Apps; keep each client secret in AWS Secrets Manager and never ship it to the SPA, Chrome extension, or Android bundle.
3. Configure the Descope AWS API Gateway JWT template if required, then verify tokens use the gateway URI in `aud` and carry only the intended scope in `scope`.
4. Verify rejection for missing, expired, malformed, wrong-audience, and insufficient-scope tokens, and acceptance for an authorized short-lived bot-config token. Check `azp` where client restriction is required.
5. Never use a Descope bearer token as a substitute for a user's explicit wallet signature, a fresh x402 quote, payment authorization, or settlement receipt. Keep public catalog, trade execution, and PrivatePAY authorization on their existing separate paths.
6. Keep audit records free of bearer tokens, private keys, and recovery phrases. Only display “secured by Descope” for bot management after the API deployment and scoped-token acceptance/rejection checks pass. Do not enable Descope for human wallet sign-in.

The current SPA, extension, and Android app do not call the bot-management gateway. Any future client must use the same gateway audience and server-side policy; it cannot enforce authorization locally or embed a client secret. The existing Stockholm Agent Exchange and PrivatePAY routes retain their contracts and were not modified.

## Branding and provider disclosures

Use the provider name **Descope** with the linked official documentation in agent-security surfaces. Only display “secured by Descope” or “Powered by Descope” after the API Resource, scoped clients, and token acceptance/rejection checks are configured and verified. Until then, show **Resource created · client policy pending**. Keep Auth0 attribution tied only to enabled human sign-in.

## References

- [Descope Resources and OAuth resource servers](https://docs.descope.com/resources)
- [Descope agentic OAuth clients](https://docs.descope.com/agentic-identity-hub/core-components/clients)
- [Descope Inbound Apps and client credentials](https://docs.descope.com/identity-federation/inbound-apps/creating-inbound-apps)
- [Descope session validation](https://docs.descope.com/sessions/validation)
- [Descope JWTs with AWS API Gateway](https://docs.descope.com/sessions/validation/jwt-authorizers/aws-jwt-authorizer)
- [Descope Agentic Identity Hub](https://docs.descope.com/agentic-identity-hub)
- [Descope Access Keys](https://docs.descope.com/access-keys)
