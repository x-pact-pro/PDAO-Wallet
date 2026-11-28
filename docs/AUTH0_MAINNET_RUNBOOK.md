# PDAO Wallet — production identity runbook

Last reconciled: 2026-11-27. This runbook reflects the live Auth0 tenant and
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
`https://auth.pdaowallet.com` is DNS-verified, its certificate is active, and
it is both the primary and default Auth0 domain.
The current Wallet source uses this custom domain for browser and Android
sign-in callbacks.

The production web bundle and Firefox package do not contain the Auth0 tenant
hostname. On November 27, a stale generated Android WebView asset directory was
found to contain the tenant callback in its runtime config and Coinbase import
bundle. The Android WebView assets have been refreshed from the current `dist`,
and Android package checks now reject the tenant hostname. An APK/AAB has not
yet been rebuilt, signed, installed, or released with these refreshed assets.

Google sign-in currently uses Auth0's shared Developer Keys: the live
`google-oauth2` connection has no project-owned `client_id` or `client_secret`.
The live domain was set as Auth0's default on 2026-11-27. A fresh production
login starts at `auth.pdaowallet.com`, but Google redirects back through the
shared Auth0 callback and the subsequent MFA page exposes the tenant hostname.
The browser capture shows the Google client as Auth0's shared Developer Keys;
the live connection has no project-owned OAuth credentials. This is the
remaining production identity defect. Auth0 documents that Developer Keys are
not for production use, do not support custom domains, and do not support MFA:
[Auth0 Developer Keys](https://auth0.com/docs/authenticate/identity-providers/social-identity-providers/devkeys).

In the PDAO-owned Google Cloud project, configure the Google Auth Platform
consent screen and create a Google OAuth **Web application** client. Use
`pdaowallet.com` as an authorized domain. Add this exact Authorized redirect
URI to the Web application client:
`https://auth.pdaowallet.com/login/callback`.

In Auth0 Dashboard → Authentication → Social, configure that client ID and
secret on the existing `google-oauth2` connection and keep its `email` and
`profile` scopes. Enter the secret directly in Auth0; never put it in chat,
GitHub, browser runtime configuration, or an AWS secret used by the Wallet.
Test the connection in Auth0, then verify a fresh sign-in from
`https://pdaowallet.com`: the Google account chooser may be on
`accounts.google.com`, but every Auth0 Universal Login and MFA page must remain
on `auth.pdaowallet.com`.

The existing web and Android clients remain enabled on Google, Twitter, and
username/password. The Android client must allow only the branded Auth0
callback; the retired tenant-host callback has been removed and is pruned by
the production reconciliation script. No Auth0 connection or MFA policy should be weakened to
work around the redirect defect.

The web runtime, Android app, Wallet API Gateway JWT authorizer, Wallet Lambda,
and AI Lambda must use the issuer `https://auth.pdaowallet.com/` and the API
audience `https://wallet.privatedao.org/api`. The Virginia Wallet API Gateway
JWT authorizer and `pdao-wallet-beta-api` Lambda were verified on November 27
with that custom issuer and audience. The Lambda retains the previous tenant
issuer internally as the encrypted-vault identity namespace; it must not be
used as a browser, Android, API-authorizer, or new-token issuer.

The LI.FI EVM routes are deployed and JWT-protected, not disabled. Quote review
also requires a signed-in Wallet account, an EVM wallet, a supported source
network, verified tokens, and a valid amount. Keep those controls. The current
Google Developer Keys redirect/MFA defect prevents completing the login step
needed to reach an authenticated EVM quote.

## Automated Auth0 reconciliation

`.github/workflows/auth0-deploy.yml` runs only on `main` and uses the protected
GitHub secret `AUTH0_DEPLOY_CLIENT_SECRET`. It runs
`scripts/register-wallet-web-origins.mjs`, which reconciles the production web
callbacks/origins/logout URLs, the Android custom-domain callback, and the
approved sign-in connections in the two current clients. The web client
reconciliation removes only the verified retired
`wallet.privatedao.org` and GitHub Pages wallet origins while preserving active
production, Amplify, Firefox, Chrome, localhost, and Android callbacks.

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
