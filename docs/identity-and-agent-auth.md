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

A PDAO-owned HTTP API is deployed in AWS `us-east-1` at `https://nnnx1tvyqb.execute-api.us-east-1.amazonaws.com`. API Gateway has a native Descope JWT authorizer configured with issuer `https://api.descope.com/v1/apps/P3LeEm9CWaHUiGrt0hNS1Xglk2Mt`, the API URL as the exact audience, and protected routes with route-specific scopes. The API's only allowed browser origin is `https://pdaowallet.com`. Live evidence on 19 December 2026: the Production Resource is version 3 and defines `agent.identity.read`, `bots.config.read`, and `bots.config.write`; `clientAccess` is `allowViaPolicy` and `userAccess` is `deny`. The verified confidential Inbound App `PDAO Wallet` is enabled for `client_credentials` and lists only `bots.config.read` and `bots.config.write`. The enabled client-specific Permit policy grants only those two scopes to that client on this Resource. The client secret is stored in AWS Secrets Manager as `pdao-wallet/descope/inbound/pdaowallet-client`; the local AWS CLI principal can retrieve it, while the deployed `pdao-wallet-agent-identity` Lambda role has no secret-read permission and its only environment variable is `BOT_CONFIG_TABLE`. Live unauthenticated and malformed-bearer requests to `GET /v1/bots` return 401, and unauthenticated `GET /v1/agent/identity` returns 401. A secure local client-credentials request using the stored secret still receives HTTP 403 Cloudflare Error 1010 before Descope returns a token. The authenticated Descope MCP identity currently exposes read-only buckets only. No valid scoped token has been issued; authorized bot-config access and insufficient-scope, wrong-audience, and expired-token behavior remain unverified. The temporary Lambda probe was removed. The Bots UI remains local-only and must not claim remote settings are connected.

The existing Stockholm Agent Exchange API owns its route contract. Public catalog and x402 payment flows retain their current behavior; wallet-signed x402 authorization remains separate from agent identity. Do not attach a mandatory Descope check to those user payment routes or change the Stockholm Lambda as part of this wallet release.

## Resource-server contract and rollout

The CloudFormation source is `infra/template.yaml`. API Gateway's native JWT authorizer checks the Descope issuer, signature, expiry, and audience; route-level `AuthorizationScopes` requires each route's permission. The identity route is a validation/introspection endpoint. The source now defines a separate bot-configuration API, but it does not authorize trading or paid job execution.

### Bot configuration boundary

The scoped bot-management routes are `GET /v1/bots`, `GET|PUT|DELETE /v1/bots/{botId}/settings`, and `GET|PUT|DELETE /v1/bots/{botId}/files/{fileName}` (JSON files only). Reads require `bots.config.read`; writes and deletes require `bots.config.write`. The Lambda repeats the scope check and partitions every DynamoDB row by the verified Descope `sub`, so one agent cannot address another agent's settings by changing a bot ID.

The confidential `PDAO Wallet` Inbound App is associated with this API Resource, has its OAuth `client_credentials` grant enabled, and is granted only the bot-config scopes through an explicit client-specific policy. Its secret is stored in AWS Secrets Manager; grant `secretsmanager:GetSecretValue` only to the trusted server-side consumer, and request short-lived Resource-bound tokens only from that backend. Use a distinct Inbound App per independent machine agent because the client-credentials subject identifies the client application, and the gateway partitions configuration by verified `sub`. Never put client credentials or a Management Key in the SPA, browser extension, or mobile package. The Descope Client SDK initialization guide is for public client apps and does not apply to this confidential service flow; human sign-in remains Auth0.

The store accepts only allowlisted policy/team-bot fields and small JSON configuration documents. It is not a bot-secret vault: credential fields and common secret-shaped values are rejected, but no content filter catches every possible secret. Never send API keys, signing keys, recovery phrases, or credentials in these requests. Existing wallet-side bot preferences and the encrypted local secret vault are unchanged; the wallet UI is not yet connected to these agent API routes. These routes do not trade or submit payments.

Bot and file collection reads return at most 200 entries per page. When a response includes `nextCursor`, pass it as the `cursor` query parameter on the next request. The server reconstructs the DynamoDB partition key from the authenticated agent subject and rejects cursors outside the requested bot/file prefix; a cursor is only a pagination marker, not an authorization token.

The `pdao-wallet-agent-gateway` AWS stack and `/v1/bots` routes are deployed. The production Descope Resource has the bot scopes; the verified Inbound App has `client_credentials` enabled; and the explicit Permit policy is active. The client secret is stored in AWS Secrets Manager, but no workload role can read it; the deployed Lambda currently has only `BOT_CONFIG_TABLE` configured, and the Bots UI still saves settings locally. A local request and a temporary AWS Lambda probe in `us-east-1` both received HTTP 403 `error code: 1010` from Cloudflare before an OAuth response. Until Descope resolves the edge rejection and a trusted consumer passes scoped-token acceptance/rejection checks, remote bot management is not connected. This boundary covers bot files/settings only; trading, marketplace execution, wallet signing, payments, and MagicBlock PrivatePAY remain outside it.

To finish and verify the server-side integration:

1. Keep the Resource URI exactly `https://nnnx1tvyqb.execute-api.us-east-1.amazonaws.com`; its current version 3 already contains `agent.identity.read`, `bots.config.read`, and `bots.config.write`.
2. Keep the existing verified client-specific Permit policy limited to `bots.config.read` and `bots.config.write`. Store the client secret in AWS Secrets Manager and never ship it to the SPA, Chrome extension, or Android bundle.
3. Configure the trusted server-side token consumer to request short-lived tokens for the exact gateway Resource URI; verify the token uses that URI in `aud` and carries only the intended bot scope in `scope`.
4. Verify rejection for missing, expired, malformed, wrong-audience, and insufficient-scope tokens, and acceptance for an authorized short-lived bot-config token. Check `azp` where client restriction is required.
5. Never use a Descope bearer token as a substitute for a user's explicit wallet signature, a fresh x402 quote, payment authorization, or settlement receipt. Keep public catalog, trade execution, and PrivatePAY authorization on their existing separate paths.
6. Keep audit records free of bearer tokens, private keys, and recovery phrases. Only display “secured by Descope” for bot management after the API deployment and scoped-token acceptance/rejection checks pass. Do not enable Descope for human wallet sign-in.

The current SPA, extension, and Android app do not call the bot-management gateway. Any future client must use the same gateway audience and server-side policy; it cannot enforce authorization locally or embed a client secret. The existing Stockholm Agent Exchange and PrivatePAY routes retain their contracts and were not modified.

## Branding and provider disclosures

Use the provider name **Descope** with the linked official documentation in agent-security surfaces. The API Resource, bot-only client scopes, and client-specific Permit policy are configured. Only display “secured by Descope” or “Powered by Descope” for remote bot management after the trusted token consumer and scoped-token acceptance/rejection checks pass. Until then, show **Bot access configured · server connection pending**. Keep Auth0 attribution tied only to enabled human sign-in.

## References

- [Descope Resources and OAuth resource servers](https://docs.descope.com/resources)
- [Descope agentic OAuth clients](https://docs.descope.com/agentic-identity-hub/core-components/clients)
- [Descope Inbound Apps and client credentials](https://docs.descope.com/identity-federation/inbound-apps/creating-inbound-apps)
- [Descope session validation](https://docs.descope.com/sessions/validation)
- [Descope JWTs with AWS API Gateway](https://docs.descope.com/sessions/validation/jwt-authorizers/aws-jwt-authorizer)
- [Descope Agentic Identity Hub](https://docs.descope.com/agentic-identity-hub)
- [Descope Access Keys](https://docs.descope.com/access-keys)
