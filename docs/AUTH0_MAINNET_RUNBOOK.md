# PDAO Wallet — production identity runbook

Last reconciled: 2026-11-26. This runbook reflects the live Auth0 tenant and
the selected Wallet source in `x-pact-pro/PDAO-Wallet`.

## Providers and applications

- Human sign-in uses the Auth0 tenant `dev-xojmajo443e15z7n.us.auth0.com`,
  which the owner confirmed is the production tenant despite the `dev-` prefix.
- The Vite/React wallet uses the SPA **PrivateDAO Wallet Atelier — Web**
  (`wUmHt00awnKbC9Z3DXED0Ws6TYTVBNoh`) and the native app **PrivateDAO Wallet
  Atelier — Android** (`njohdXm9hwDoX6xh6HYtKS6eisF5plR5`).
- The older **PDAO Wallet** SPA is a separate legacy client. Do not copy its
  callbacks, connections, or client ID into the current runtime.
- Auth0 connections `google-oauth2`, `twitter`, and
  `Username-Password-Authentication` are enabled for both current clients.
  The wallet's **Continue with email** action uses the standard
  `Username-Password-Authentication` Universal Login screen. The separate
  passwordless `email` connection is not used by the wallet because direct
  connection selection requires an email/verification-code flow the app does
  not implement.
- Browser token caching remains memory-only. Auth0 never receives wallet
  signing keys or recovery phrases.

## Domains and issuer state

The wallet website uses `https://pdaowallet.com` and
`https://www.pdaowallet.com`. The Auth0-managed custom domain
`https://auth.pdaowallet.com` is DNS-verified and its certificate is
provisioned, but it is parked and unused. The wallet and API use only the
existing tenant issuer and Android callback until a separately planned
provider migration is justified.

The shipped web runtime, Android app, Wallet API Gateway JWT authorizer, and
Wallet Lambda issuer check use `https://dev-xojmajo443e15z7n.us.auth0.com/`.
Keep that one issuer consistent across browser, native, and API validation.

## Automated Auth0 reconciliation

`.github/workflows/auth0-deploy.yml` runs only on `main` and uses the protected
GitHub secret `AUTH0_DEPLOY_CLIENT_SECRET`. It runs
`scripts/register-wallet-web-origins.mjs`, which merges the production web
callbacks/origins/logout URLs, the Android custom-domain callback, and the
four approved sign-in connections into the two current clients.

The workflow deliberately does not run a tenant-wide Auth0 Deploy import.
`auth0/tenant.yaml` is an older export containing the legacy SPA and stale
tenant configuration; importing it could overwrite live settings. Its
keyword-replacement map is empty until a current, reviewed tenant export
replaces it.

## Keep the setup simple

- Auth0 is the only human sign-in provider for the wallet.
- Descope is reserved for machine-agent identity at the separate agent gateway.
- Wallet signing stays on the user device and always requires user approval.
- Do not add Descope login to the wallet or make Auth0 tokens acceptable to the
  agent gateway.
- Keep the custom Auth0 domain parked until there is a concrete migration need
  and production identity-provider credentials are ready.

## Descope boundary

Descope project `PrivateDAO` (`P3LeEm9CWaHUiGrt0hNS1Xglk2Mt`) is a separate
production project for agent identity and authorization. The wallet remains
an Auth0 human-sign-in application; do not add the Next.js SDK to this static
Vite app. Keep Descope client policy and scoped-token validation on the agent
gateway as separate work. Do not enable `descope.enabled` in the human wallet
runtime to represent an unverified agent configuration.

## Production verification

After any issuer cutover, verify all of the following before declaring it
complete:

1. Web sign-in and logout on `pdaowallet.com` using the enabled connections.
2. Android callback return with the native client and the delivered APK.
3. API Gateway acceptance of the new issuer, audience, and required scopes.
4. Lambda issuer/audience/client checks and protected-route 401/403 behavior.
5. Browser extension callbacks separately; it remains a distinct OAuth return
   surface.
6. Existing session behavior and rollback using the tenant-domain callback.

Never put client secrets, wallet secrets, or private keys in public runtime
configuration or source control. Use GitHub Actions secrets and AWS Secrets
Manager for server-side credentials.
