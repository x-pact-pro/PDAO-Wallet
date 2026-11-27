# PDAO Wallet release readiness

This report distinguishes implementation and build evidence from production
operation. No claim below treats configuration alone as proof of a live
transaction, settlement, or autonomous trading system.

## Current production reconciliation — 2026-11-27

- The selected source is `x-pact-pro/PDAO-Wallet`, local branch `main` at
  `b8fc1bf8a035458fdff7ea7414cf28799339873d`. Amplify source-build job `137`
  succeeded for this commit; domain mirror job `154` also succeeded. The
  GitHub Actions workflow runs after successful Wallet CI checks, deploys the
  source artifact to both Virginia Amplify apps, verifies the public runtime
  config, and rolls both apps back to the previous commit if deployment fails.
  Amplify auto-build is intentionally disabled because CI owns release order.
- On 2026-11-27, the public HTML, `pdao-config.js`, and main JavaScript asset
  served from `pdaowallet.com` matched the linked source app's hosted files by
  SHA-256. None contained the Auth0 tenant hostname. The observed tenant URL is
  in the Google social-login/MFA redirect, not in the Wallet's static assets.
- Auth0's custom domain `auth.pdaowallet.com` is primary and default, and the
  current Wallet web and Android clients use it. The Google social connection
  still has no PDAO-owned OAuth client credentials. Live browser evidence
  shows the web app starts on the custom domain, then Auth0's shared Google
  Developer Keys return through a shared callback and expose the tenant
  hostname at MFA. Auth0 documents that shared Developer Keys do not support
  custom domains or MFA. See
  [the Auth0 production runbook](AUTH0_MAINNET_RUNBOOK.md). Complete this by
  configuring a PDAO-owned Google OAuth Web client directly in the existing
  Auth0 Google connection. Do not weaken the MFA policy.
- Virginia Wallet API Lambda `pdao-wallet-beta-api` is Active on Node.js 24.
  API Gateway `rhp4rjefsk` uses JWT issuer
  `https://auth.pdaowallet.com/` and audience
  `https://wallet.privatedao.org/api`. EVM network/assets/prices/transfers and
  LI.FI quote/status routes are deployed behind that authorizer, with
  auto-deploy enabled. The route configuration was rechecked on 2026-11-27;
  anonymous requests receive `401`. No EVM feature flag or disabled route was
  found. Authenticated quote review still requires a signed-in Wallet account,
  an EVM wallet, and valid route data. No authenticated EVM quote or funded
  EVM swap was verified because the Google/MFA flow remains incomplete.
- The remaining Google OAuth client ID and secret are provider configuration,
  not Wallet API secrets. Create the client in the PDAO-owned Google project
  and enter its credentials directly in Auth0; never copy its secret to this
  repository, the Wallet frontend, or AWS Secrets Manager.
- Firefox was rebuilt from this same `main` source using Node.js 24.10.0. Its
  120 packaged files match
  `/home/x-pact/Desktop/PDAO Wallet/release-artifacts/pdaowallet-firefox-2026-11-27-evm-access.xpi`
  byte-for-byte; SHA-256 is
  `a0ff980a7842887a1b94767b75801f6ad6d50e5f958cd050b7ee22cb444fcc78`.
  `web-ext lint` reports zero errors and 18 warnings, including the isolated
  SPR prover's WASM sandbox policy and static heuristics in bundled provider
  dependencies. The artifact is unsigned; Mozilla AMO signing and listing are
  still required for public Firefox distribution.

## Source consolidation

The intended single source is `x-pact-pro/PDAO-Wallet`. The web SPA, Chrome
extension (`platforms/chrome/`), and Capacitor Android app (`android/`) are
maintained and released separately from one reviewed repository commit.
`PDAO-Wallet-Experience` is an integration source, not a second product source.
The production source is `main` at the commit recorded above. CI verifies the
source/platform packages before the workflow publishes the same artifact to
the source-build and custom-domain Amplify apps.

## Readiness matrix

| Area | Evidence in this branch | Remaining release evidence |
|---|---|---|
| Web UI and shared configuration | Experience UI and runtime configuration are integrated in the wallet source | Production build and live Amplify commit verification |
| Human sign-in | Current web and Android runtime use the Auth0 custom domain; the custom issuer is accepted by the Wallet API | Add PDAO-owned Google OAuth credentials to Auth0 and verify Google and MFA stay on the custom domain |
| Embedded and external wallets | Web3Auth and wallet-provider flows are implemented separately from Auth0 | Verify project/client configuration and browser/device connect, reject, disconnect, and recovery cases |
| Alchemy | Client RPC configuration is integrated | Successful read checks for intended chains with outage/fallback behavior |
| EVM trading | LI.FI Mainnet routes for Ethereum, Base, Arbitrum, Robinhood Chain, and Arc are enabled behind JWT; user-owned wallets retain simulation and signing | Complete authenticated Mainnet quote, wallet-approved minimum-value swap/bridge, finality, fee, balance, and UI reconciliation after Google/MFA is usable |
| Agent Exchange | Client integration targets the exchange API | Confirm the current public DNS/Lambda target and Virginia rollout from live infrastructure before making regional or runtime claims |
| Descope agents | Existing us-east-1 gateway stack updated to Node.js 26; live health returns 200 and unauthenticated identity requests return 401 with the current wallet origin allowed | Verify scoped machine-client policy, valid-token access, and wrong-audience/scope rejection; never expose service tokens to clients |
| Solana trading | SOL/USDC Jupiter Swap V2 uses an inspected, simulated transaction; only the Metis router is accepted and the order is reinspected before signing | Verify production Jupiter API access and route support, then complete a user-approved funded Mainnet swap and confirm its chain receipt |
| Transfers and networks | Native SOL and ETH transfers are implemented; portfolio reads are configured for Solana and Ethereum | Add/verify the remaining intended network transfer and token routes; current trading is not cross-chain |
| Autonomous trading | The Bots UI contains policy/profile controls; it does not independently sign or execute trades | No live agent signer or automated trading evidence. Requires scoped agent client/policy, strict limits, revocation, monitoring, and a capped canary |
| PrivatePAY / fees | x402/client checkout path exists; no fee collection is proved by UI presence | Funded, user-approved settlement and idempotent receipt on supported rail; configure and verify service/affiliate fee destination and accounting |
| Chrome extension | Separate MV3 package is built from canonical wallet source | Install/update checks, callback allowlist verification, store review, and artifact checksum |
| Firefox extension | MV3 package rebuilds from `main`; current XPI matches the fresh build and `web-ext lint` has zero errors | Review the 18 lint warnings, test install/auth callback on Firefox, and obtain Mozilla AMO signing before public distribution |
| Android | Capacitor Android module targets the requested API level family | Release signing, reproducible build, upgrade/install test, F-Droid metadata review, and artifact checksum |
| Domain and TLS | `pdaowallet.com` and `www.pdaowallet.com` serve the CI-mirrored Amplify artifact over HTTPS; public files match the linked source app | Monitor the release workflow's artifact verification and resolve any future domain-association/DNS drift |

`npm audit --omit=dev` reports 19 transitive issues (6 low, 13 moderate),
including an elliptic cryptography advisory in the current Web3Auth dependency
tree. The audit's configured critical-only CI threshold passes, but this is
still an open dependency review item; do not apply a forced Web3Auth downgrade.

The supplied Auth0 console capture shows the tenant marked Production and
identifies `PrivateDAO Wallet Atelier — Web` as the intended browser SPA and
`PrivateDAO Wallet Atelier — Android` as the native app. Their public client IDs
match `public/pdao-config.js`; the separate `PDAO Wallet` SPA shown in the same
tenant has a different ID and is not selected by the wallet runtime. The
`AUTH0_CLIENT_ID` in `auth0.env` is the Deploy CLI machine client configured in
`auth0/config.json`; it is not a human-login client ID and must never be copied
into browser runtime configuration. A read-only Auth0 CLI inventory could not
authenticate because that client does not allow the client-credentials grant.
`WALLET_CLIENT_ID` in `auth0/config.json` still names the separate `PDAO Wallet`
SPA, but the mapping is not referenced in `auth0/tenant.yaml`. The owner-provided
application-list screenshot verifies app selection and IDs, but not that the
Wallet Atelier callback URLs, allowed origins, Google connection, and single
provider-login behavior are configured and working. No Auth0 tenant changes
were made.

The additional Auth0 screenshots from 2026-11-21 show the tenant labeled
`PRODUCTION`, with the domain `dev-xojmajo443e15z7n.us.auth0.com`. The `dev-`
substring alone does not establish the tenant's environment. They also show
the legacy `PDAO Wallet` SPA alongside the separate Wallet
Atelier Web SPA and Android native app. The intended runtime points to the
Wallet Atelier clients; the legacy app is not proof of a duplicate runtime
integration, but should be treated as an unused Auth0 application until its
ownership and references are confirmed. A production label alone does not
prove that the tenant uses a production Auth0 domain or that social login is
configured correctly.
A fresh read-only attempt to inspect the tenant's Guardian MFA policy through
the local Auth0 CLI could not proceed because its management session is
expired; no MFA policy was read or changed. In the wallet code, social sign-in
redirects through Auth0 and Web3Auth opens only from the separate explicit
embedded-wallet action. This confirms the two SDK flows are not chained by the
wallet's login handler, but it does not identify the tenant-side reason for the
reported additional authenticator challenge.

A read-only fetch of `https://main.d2iwf2bo6lci0r.amplifyapp.com/pdao-config.js`
on 2026-11-21 confirms that the live site has Auth0 enabled and uses the same
Wallet Atelier web/native client IDs, domain, and Virginia agent API origin as
this branch. The live site's `index.html` references
`/assets/index-DCzrfbuL.js`, while this branch's local production build
references `/assets/index-D0tETiR3.js`; this confirms the live site is not serving
this branch's exact build artifact. The public config match does not verify the
Auth0 callback allowlist or complete an interactive Google sign-in.

AWS read-only state confirms that Amplify app `d1yr54h1b2l04l` in `us-east-1`
is connected to `x-pact-pro/PDAO-Wallet`; its latest listed production job
117 succeeded, and it has no custom-domain association. The supplied live URL
uses a different app, `d2iwf2bo6lci0r` (`PDAO-Wallet-Atelier`), which has no
GitHub repository configured and whose main branch is not marked production.
Its latest listed job 119 succeeded, but its `privatedao.org` domain
association is `FAILED` because Amplify could not validate the required DNS
records. Although an AWS Route 53 hosted zone exists, public DNS reports
registrar nameservers (`dns1.registrar-servers.com` and
`dns2.registrar-servers.com`), so the Route 53 zone is not authoritative for
the domain. A fresh DNS lookup on 2026-11-21 confirms `agents.privatedao.org`
still resolves to the Stockholm API Gateway. AWS API Gateway mapping and
integration reads confirm the public route points at Lambda version 390 on
Node 22. Virginia's API mapping points at Lambda version 10 on Node 26. Both
regional health endpoints were previously observed returning HTTP 200/version
1.7.6. GitHub Actions production run `44845448190` succeeded for Agent
Exchange main commit `d0b029531c9e228c2c3293cd74838a03d1d1ca0a`, but that
deployment does not perform the public DNS cutover. The domain remains served
from Stockholm; no DNS or Amplify changes were made.

The latest direct Amplify API read confirms app `d1yr54h1b2l04l` is the
production `main` branch linked to the canonical repository, with automatic
builds disabled. App `d2iwf2bo6lci0r` has no repository, no production branch,
and automatic builds disabled. Manual release job 118 was started after the
main merge, then failed in preBuild because its Amplify image had no Node 26
installed (`nvm use 26` returned “version v26 is not yet installed”). No
artifact was deployed. This branch adds `nvm install 26` before `nvm use 26`;
a new CI run and release attempt are pending.

The Node 26 minimum remains unmet for the public Agent Exchange route and the
separate Stockholm engineer. The public Stockholm Agent Exchange alias is Node
22 (its unqualified function configuration is Node 24); Virginia's API
integration invokes Lambda version 10 on Node 26. On 2026-11-21, the existing
`pdao-wallet-agent-gateway` stack was updated from the canonical
`infra/template.yaml`; its `pdao-wallet-agent-identity` Lambda now runs Node 26.
The three wallet backend stacks were subsequently updated through reviewed
CloudFormation change sets; their Lambda functions now report Node 26 and
successful code updates. The beta update also refreshed its API Gateway
integration URI without replacing the integration. The gateway stack preserved
the existing `main.d2iwf2bo6lci0r.amplifyapp.com` CORS origin until the
consolidated Amplify app is deployed. The Stockholm
`PrivateDAO-MagicBlock-Engineer` `$LATEST` configuration remains Node 22.
The Descope frontend feature flag is false. A fresh read-only check in the
production `PrivateDAO` project confirms the API resource and
`agent.identity.read` scope exist, but policy search returns zero rules and
agent identity search returns zero identities. The connected Descope tool
session exposes read-only buckets and has no write elevation, so client/policy
creation is not available from this session. Agent authorization is not
enabled. The
Jupiter API key is not configured in the client; the live
unauthenticated probe returned HTTP 200 but no executable transaction because
the disposable test wallet was unfunded. Provider production access remains
unverified, and no Jupiter key should be embedded in a browser or extension.

CloudFormation inspection found the three wallet functions in separate
Virginia stacks, with source originally embedded in `ZipFile`. This branch
tracks the corresponding templates and handlers under `infra/stacks/` and
`backend/`, plus a renderer. The beta handler matches the previously deployed
code; the AI handler uses a canonical CommonJS source with an ESM compatibility
wrapper. The archiver source was recovered from its current CloudFormation
template. Rendered templates target Node.js 26 and passed AWS
`ValidateTemplate`.

Reviewed change sets were applied to all three existing Virginia stacks on
2026-11-21. Each stack reached `UPDATE_COMPLETE`; the Lambda functions report
`nodejs26.x`, `Active`, and `LastUpdateStatus=Successful`. The change sets
showed no resource replacement. The beta stack also updated the API Gateway
integration URI derived from the Lambda ARN. An unauthenticated read to the
wallet vault endpoint returned HTTP 401 after deployment, matching the expected
authentication boundary. These checks do not establish authenticated AI,
vault recovery, or end-to-end business behavior. The unrelated Stockholm
`PrivateDAO-MagicBlock-Engineer` runtime remains Node 22 and has no source in
either selected GitHub repository.

A fresh Node.js runtime inventory on 2026-11-21 confirms the three Virginia
wallet backend functions and the Virginia agent gateway/identity functions run
Node 26. The public Stockholm Agent Exchange alias remains Node 22 (unqualified
function Node 24), and `PrivateDAO-MagicBlock-Engineer` remains Node 22. Thus
wallet backends in Virginia meet the requested runtime floor, while the public
exchange endpoint and Stockholm engineer still do not.

**Runtime status update — 2026-11-26:** a new read-only inventory found all
five Virginia PDAO wallet/Agent Exchange Lambda functions on AWS-managed
`nodejs24.x`, Active, and `LastUpdateStatus=Successful`, with update mode
`Auto`. This aligns the production runtime major. AWS controls the exact
managed runtime version, so this does not claim that Lambda runs precisely
Node 24.10.0; local verification and CI use that exact version.

## Identity separation

Auth0 authenticates people. Web3Auth creates/recovers an embedded wallet only
through an explicit wallet action. MetaMask and other providers connect through
wallet protocols. Descope authorizes machine clients at backend APIs. These
systems have distinct audiences and credentials; none substitutes for another.

## Decision

The consolidation branch has passing static checks, focused boundary tests,
and fresh web, Chrome, and Android debug builds. Production readiness is not established until the
remaining evidence above is verified. In particular, do not describe
autonomous funded trading, fees, or settlement as active based only on UI or
provider configuration.

## Local verification for this branch

- With Node.js 26.13.1, `npm run typecheck`, `npm test` (including
  Jupiter instruction-boundary cases), `npm run lint`, and the 9-case AI
  handler Vitest suite: passed.
- `npm run build` and `npm run build:chrome`: passed. Both report JavaScript
  chunks above 500 kB; the Chrome build also reports the existing non-module
  `pdao-config.js` script warning. Bundle sizing and that warning remain open.
- Amplify release job 118 failed because Node 26 was not installed. Job 119
  confirmed that, after installing Node 26, the AL2023 image also lacked
  `libatomic.so.1`. The current build spec installs the OS package with `sudo
  yum` before selecting Node 26. Release job 120 must confirm the complete fix.
- Chrome MV3 manifest validation: passed; it has only the `identity`
  permission and no host permissions or content scripts.
- `npm run android:sync` and `:app:assembleDebug`: passed with Node.js 26 and
  the installed Android SDK. The APK was installed over the existing package
  on the attached Samsung SM-A235F and launched; no AndroidRuntime fatal
  exception was found in the captured log. Package `org.privatedao.wallet`,
  version `0.1.1`, min SDK 26, target SDK 35, compile SDK 36. This is a
  debug-signed APK, not an F-Droid/store release.
- All three rendered Virginia backend templates passed AWS CloudFormation
  `ValidateTemplate`. Reviewed change sets completed with `UPDATE_COMPLETE`;
  Lambda reports Node 26, Active, and successful code updates. No resource was
  replaced. The unauthenticated wallet vault route returned 401 as expected.
- `npm audit --omit=dev --audit-level=critical`: command passed its critical
  threshold; the 19 low/moderate transitive findings above remain documented.

## 2026-11-21 — Ask PDAO and trading assistant correction (release pending)

The screenshot review exposed that Trade lacked obvious shortcuts for Send,
Receive, PrivatePAY, and Ask PDAO. Those navigation shortcuts and the receive
address copy panel are now in the previously released UI. The next source
change adds a Bedrock review action beside an inspected, fresh Jupiter quote
and a policy review action in Bots. Both submit only sanitized user-provided
quote/policy context to the existing Virginia `/v1/ai/ask` route. The response
is advisory; it cannot sign or execute a swap, and each swap still requires
wallet review and approval.

Live inspection found that the AI route was present and integrated with the
Virginia `pdao-wallet-ai-analysis` Lambda on Node.js 26, but its origin check
accepted only `wallet.privatedao.org`; the actual d1 and d2 Amplify origins
were rejected. The source now allows exactly the official wallet host, the
two existing Amplify hosts, and Capacitor Android's `https://localhost`
WebView origin. The wallet API CORS template is narrowed to those four origins.
The localhost entry is limited to the native WebView; the development server
origin and wildcard are not allowed. This change has passed local typecheck,
`npm test`, focused AI handler cases, lint, web build, and Chrome build. The
CloudFormation update, GitHub CI, and production release are still pending; do
not treat this correction as live until its API change set and Amplify release
are verified.

Descope remains intentionally disconnected: the resource/scope exists, but
there is no verified machine-client access policy and scoped token. Bots remain
policy review only; no autonomous trade executor is active. Human-initiated
trading remains the supported Jupiter Solana SOL/USDC flow; a real funded
transaction receipt, cross-chain trading, x402 settlement, and fee collection
are not evidenced by this UI work.
