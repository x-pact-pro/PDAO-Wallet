# PDAO Wallet — Auth0 production integration runbook

Current PDAO Wallet is **React 19 + Vite 7** with official `@auth0/auth0-spa-js` already installed. **Do not install `@auth0/nextjs-auth0` in the static browser app.** Next.js Auth0 v4 uses a trusted server and server-held cookie/Client Secret, whereas this React application is deployed as static AWS Amplify Hosting.

## Choose one consistent Auth0 architecture

- **Current Vite static wallet:** configure Auth0 application type **Single Page Application**, Token Endpoint Authentication Method **None**, and Authorization Code + PKCE. Only the public domain and Client ID belong in `public/runtime-config.js`.
- **Regular Web Application** with `client_secret_post`: requires a separate trusted server-side application or BFF. Keep the secret in AWS Secrets Manager and perform session handling on the server. Never inject `AUTH0_CLIENT_SECRET` or `AUTH0_SECRET` into JavaScript shipped to users.

Confirm the exact Application Type of the *same client ID* used by the wallet. A successful Auth0 Connection Tester does not prove that the wallet SPA is authorized.

## URLs for current Vite SPA

Under Auth0 > Applications > Applications > PDAO Wallet > Settings / URLs:

| Field | Production value |
|---|---|
| Allowed Callback URLs | `https://wallet.privatedao.org/callback` |
| Allowed Logout URLs | `https://wallet.privatedao.org` |
| Allowed Web Origins | `https://wallet.privatedao.org` |
| Allowed Origins (CORS) | `https://wallet.privatedao.org` when needed |

If using Amplify's diagnostic origin, add `https://main.d1yr54h1b2l04l.amplifyapp.com/callback` to callbacks and `https://main.d1yr54h1b2l04l.amplifyapp.com` to allowed origins/logout. For local development add `http://localhost:5173/callback` and `http://localhost:5173` to their respective settings. Keep wildcards disabled.

**Critical:** `src/auth.ts` redirects to **`/callback`**. `/auth/callback` is for the separate Next.js quickstart and does not match this app.

## Activation steps

1. In Auth0 verify the intended SPA Client ID and enabled Google/Email connections.
2. Under Social Connections, test X separately; the X Provider -> Auth0 callback is **not** the Auth0 -> wallet callback.
3. Verify passkey availability in your configured Universal Login / Auth0 authentication policy.
4. Copy the **case-sensitive SPA Client ID** into `public/runtime-config.js` and only then set `auth0Enabled: true`; never expose any Auth0 Client Secret.
5. Run `npm ci && npm test && npm run build` and deploy via GitHub + Amplify.
6. From `https://wallet.privatedao.org`, test Google, email/password, logout and account session state; monitor Auth0 Logs.
7. Verify wallet creation, local export, device-loss recovery and unchanged on-chain addresses independently from the Auth0 login tests.

## Security gate before production cloud recovery

Initial AWS audit showed **no API JWT authorizers** for `GET /v1/vaults/{vaultId}` or `POST /v1/vaults`. Encrypting the vault is necessary but not sufficient. Require verified Auth0 JWTs with a dedicated API audience, enforce owner-bound access server-side, protect against overwrite/replay, rate-limit requests and test unauthorized access. Do not trust client-supplied `ownerSub` without token verification.

Social login/passkeys do **not** directly recover cryptocurrency private keys. Browser PRF-based key encryption and backup retrieval must pass separate, second-device recovery tests with no server access to unencrypted keys.

## Scope boundary

Keep Codex CLI's existing local `127.0.0.1` proxy and configuration unchanged.
