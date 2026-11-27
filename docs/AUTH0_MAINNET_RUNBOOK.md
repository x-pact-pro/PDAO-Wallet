# PDAO Wallet — production identity runbook

Last reconciled: 2026-11-26. This runbook reflects the live Auth0 tenant and
the selected Wallet source in `x-pact-pro/PDAO-Wallet`.

## Providers and applications

- Human sign-in uses the production Auth0 tenant
  `dev-xojmajo443e15z7n.us.auth0.com` through its custom domain
  `auth.pdaowallet.com`. The tenant hostname is for Auth0 management only.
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
`https://auth.pdaowallet.com` is DNS-verified and its certificate is active.
The current Wallet source uses this custom domain for browser and Android
sign-in callbacks.

Google sign-in also depends on the Google OAuth client used by the Auth0
`google-oauth2` connection. Its Authorized redirect URIs must include
`https://auth.pdaowallet.com/login/callback`. Keep the old tenant callback
registered while rolling out and verifying the custom domain. Auth0
Management API settings do not update the separate Google Cloud OAuth client.
The Google account-selection page may use `accounts.google.com`; after that
step, Wallet's Auth0 screens and callback should stay on `auth.pdaowallet.com`.

The web runtime, Android app, Wallet API Gateway JWT authorizer, Wallet Lambda,
and AI Lambda must all use the same issuer:
`https://auth.pdaowallet.com/`. Keep the API audience
`https://wallet.privatedao.org/api` unchanged. The production API authorizer
and both Lambdas were last observed using the tenant issuer; the cutover remains
incomplete until all three live settings are updated and verified together. The
Wallet Lambda keeps the old tenant string only as the stable namespace for
encrypted-vault ownership keys; this does not make old-issuer tokens valid.

## Automated Auth0 reconciliation

`.github/workflows/auth0-deploy.yml` runs only on `main` and uses the protected
GitHub secret `AUTH0_DEPLOY_CLIENT_SECRET`. It runs
`scripts/register-wallet-web-origins.mjs`, which merges the production web
callbacks/origins/logout URLs, the Android custom-domain callback, and the
approved sign-in connections into the two current clients.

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
- Keep the Auth0 custom domain as the single production issuer. Do not switch
  browser, Android, API Gateway, or Lambda back to the tenant hostname.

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
4. Wallet and AI Lambda issuer/audience/client checks and protected-route
   401/403 behavior.
5. Browser extension callbacks separately; it remains a distinct OAuth return
   surface.
6. Existing encrypted-vault ownership after login again with the custom domain.
   Rollback must restore the previous API authorizer and Lambda issuer settings
   together; do not route new tokens back to the tenant hostname.

Never put client secrets, wallet secrets, or private keys in public runtime
configuration or source control. Use GitHub Actions secrets and AWS Secrets
Manager for server-side credentials.
