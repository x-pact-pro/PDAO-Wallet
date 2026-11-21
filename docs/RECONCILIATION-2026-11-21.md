# Wallet source reconciliation — 2026-11-21

## Selected implementation

The most complete buildable wallet matching the supplied navy/gold screenshots
is the existing `x-pact-pro/PDAO-Wallet` application, including the Experience
integration previously merged into it. The working checkout is now
`/home/x-pact/PDAO-Wallet-Unified`.

The inspected GitHub baseline was
`c8c2b660a20b868ce6fa4401af7a08b7bb0115d9`, including the Android-origin fix
merged as `c0916c67c550414343a6fddeeb44551a006e3fe4`. An existing uncommitted
four-line Trade patch was recovered from `/tmp/review-pdao-wallet`: it passes
live-price state into Trade and labels the existing Metis-only quote request
accurately. It adds no new trading route or production restriction.

This is source reconciliation and a development handoff. No funded wallet
operation, production deployment, DNS cutover or certification was performed.

## Coverage and source decisions

Inspection covered all ten accessible repositories under `x-pact-pro`, their
default-branch trees, wallet branch/PR metadata, local source hashes, release
archive contents, AWS source/hosting metadata and deployment bytes, live Auth0
application settings, the Descope company's enumerated project, and all 17
originally supplied images. Additional provider screenshots and a tenant CSV
were reviewed during the follow-up. Compiled artifacts and dependencies were distinguished from application
source by content. Coverage limits are recorded below rather than inferred.

| Source | Content-based finding | Decision |
|---|---|---|
| `PDAO-Wallet` | Local encrypted vault, Solana/EVM signing, wallet connection, market reads, Jupiter quote/sign flow, PrivatePAY integration, AI backend, shared web/Chrome/Android source | Selected |
| Experience main `b4fa7b1b41d8549a19fe7eb9b9376328b18da040` | Design/application already integrated; differences include generated Android assets and packaging/history files | Historical source; no second application tree imported |
| `/tmp/review-pdao-wallet` | Same application plus four uncommitted Trade lines; identical lockfile | Patch recovered; existing dependency installation moved into selected checkout |
| Prime | Earlier small UI/market/wallet-discovery implementation, lacking the selected local-signing/embedded-wallet implementation | Source preserved as history |
| Atelier-Fresh | Hardcoded balances/prices; sign-in/create/restore actions navigate screens; no fetch, Auth0 SDK or signing implementation | Design prototype |
| Quarantined Atelier/Nova and older temporary wallet checkouts | Earlier source versions | Source snapshots and Git history preserved before removal |
| Desktop release/deliverables | 109 wallet ZIP/APK artifacts inspected; ten exact-duplicate groups across Desktop/temporary paths | Version evidence retained; only verified duplicate artifacts selected for removal |
| GitHub `PrivateDAO` / local Core | Separate Next.js/protocol application; apex `/wallet/` has a different UI and real Solana wallet/service functions | Remains separate |
| Core's earlier Android/Chrome packages | Public-address balance/market reads and website links; not the shared wallet's local custody/Auth0/embedded-wallet workflow | Not substituted for selected platform apps |
| S3 `pdao-wallet-prod` root | Older compiled Flutter app with Auth0/market/API references; no matching complete Flutter source recovered in inspected roots | Remote artifact retained; insufficient source/provenance to replace selected app |
| S3 `wallet-v1/` | Incomplete Next.js source: duplicate `POST` exports, mock order storage, DCA function creates a transaction hash with `Math.random()` | Not imported as production code |
| S3 `beta/...debug.apk` | 38 bytes; not a ZIP/APK. CodeBuild separately holds a genuine older APK | Invalid artifact identified; no cloud deletion |
| PulseVault | Separate proof-of-concept/architecture material | Separate project |
| Greenfield / contracts / groth16-solana | Go blockchain, Base contracts and Rust proof-verification sources | Separate protocol/dependency projects |
| docs / magicblock-dev-skill | Umbra documentation and MagicBlock guidance | References, not wallet applications |
| Agent Exchange | Dedicated service with regional/version differences below | Kept independent |

The current Amplify landing page renders “A quieter way to hold value” and
matches the supplied visual family. A populated balance or quote screenshot
does not establish settled trading.

## Actual capability and remaining development

| Capability | Implemented evidence | Not established |
|---|---|---|
| Human identity | Auth0 React SDK; memory token cache; web/native/Chrome callback handling | Google/email/MFA completion; callback registration differs by origin/client |
| Local self custody | BIP39 derivation; local AES-GCM/PBKDF2 vault; Solana/EVM signing | Funded transfer or device/recovery E2E in this task |
| External/embedded wallet | Wallet Standard, EIP-6963/EIP-1193, mobile wallet support, Web3Auth mainnet initialization | Authenticated wallet session and reported blank embedded-wallet modal resolution |
| Trading | Solana SOL/USDC Jupiter quote, transaction inspection/simulation, reviewed signing/execution code | Funded swap, wider asset coverage or cross-chain execution |
| Native send/receive | SOL/ETH send code and public-address receive UI | Arbitrary ERC-20/SPL transfers |
| Ask PDAO | Virginia Bedrock handler and quote/policy review UI | Autonomous signing or execution |
| Bots | Local policy/profile storage and AI review | No complete Descope-authorized autonomous trading executor found in inspected wallet code |
| PrivatePAY/x402 | Existing Exchange API integration and user signing path | Funded settlement, receipt and developer-fee accounting proof |
| Chrome | Shared app packaged as Manifest V3 with Chrome Identity | Correct runtime-client callback registration, store release and authenticated extension E2E |
| Android | Shared app through Capacitor with separate native Auth0 client | Attached-device/session E2E, release signing and store publication |

## Wallet deployment correspondence

Both Amplify apps are in Virginia; no Amplify application was returned in
Stockholm.

| Item | Actual observation |
|---|---|
| d1 `d1yr54h1b2l04l` | Repository-linked; job 122 `SUCCEED` at `8bfacdc1d71df02747c3af37734898a0ca4a8892`; main automatic builds false |
| d2 `d2iwf2bo6lci0r` | No repository linkage; manual job 125 `SUCCEED`; main automatic builds false |
| Public Amplify hosts | HTML, entry JS/CSS and runtime config matched byte for byte |
| Entry JS | `assets/index-CgYx_umm.js`; SHA-256 `d1e5a51855c9a942ef55346fffddeb80c6aec63689d888a4f26bdad986403641` |
| Runtime config | `pdao-config.js`; SHA-256 `d24e4f946ff83f700fbe677b3cc8e19c74f79609c0b2f3a2092f599f30943422` |
| Wallet AI / vault Lambdas | Downloaded ZIP hashes match AWS `CodeSha256`; handlers match `backend/ai/handler.cjs` and `backend/wallet/handler.cjs` after the renderer strips the final newline |
| Agent identity Lambda | Handler matches `infra/template.yaml:AgentHandler` |

The Android-origin commit changes backend behavior, not the baseline Vite UI.
The recovered Trade patch changes the local build and was not published to
Amplify by this task.

Two independent public DNS resolvers return Namecheap's
`registrar-servers.com` nameservers. The existing Route 53 zone is not publicly
authoritative. The wallet hostname points to `d16o6udopifxas.cloudfront.net`;
Amplify expects `d3girmftahg4rp.cloudfront.net` and its association is `FAILED`.
The wallet hostname did not load successfully in this inspection. No DNS was
changed. Other inspected old wallet CloudFront origins returned 403 or had a
bucket returning 404.

## Provider identity findings

Native Auth0 MCP returned eleven applications and their settings. Runtime
selects **PrivateDAO Wallet Atelier — Web** and **PrivateDAO Wallet Atelier —
Android**. Platform and machine-to-machine clients are not automatically
duplicates to delete.

| Surface | Callback on actual selected client | Web origin |
|---|---|---|
| d2 Amplify | Registered | Registered |
| d1 Amplify | Missing | Missing |
| wallet custom domain | Registered | Missing |
| Android native URI | Registered | Separate native client |
| Chrome `abaojepdpaahppmjjiaclbpldkccpide` | Missing; it is registered on a different legacy client | Missing on selected web client |

The `dev-` tenant-name prefix is not used as an environment classification.
The supplied dashboard labels it Production; live client settings and actual
sign-in verification are separate evidence. No MFA/tenant/client/key changes
were made.

The Descope company inventory completed on 2026-11-21. At 12:32:20 UTC,
the official Node SDK's `management.project.listProjects()` returned HTTP 200
using the existing credential file. It returned one project: **PrivateDAO**,
environment `production`, ID `P3LeEm9CWaHUiGrt0hNS1Xglk2Mt`. This is the same
project inspected in the earlier source audit. Earlier `403 / E111009`
responses remain historical evidence; they no longer block this inventory.

At 12:33:55 UTC, all five follow-up reads for the enumerated project returned
HTTP 200: one access-key metadata record, two roles, five permissions, one
SSO application and one tenant. The tenant is **PDAO Wallet**, matching the
owner's CSV and the earlier tenant-settings read; it is not another project.
That settings read reported `authType: none` and unconfigured OIDC/SAML tenant
SSO. The earlier project snapshot inspection read 166 files, including six
flows. These reads establish configuration coverage, not a successful user
login or agent-token acceptance.

The native Descope stdio sample MCP server was also initialized through its
saved Codex registration: all four tools were listed and `search-audits`
returned an actual audit record. Its tracked source matches upstream commit
`e983c18dd340924aa40a1c72ab6608b8b0b35ee7` in
`descope-sample-apps/descope-mcp-server-stdio`. No provider key, role,
permission, project or authentication setting was created or changed.

Virginia's gateway exposes public `GET /health` and JWT-protected
`GET /v1/agent/identity`, with `agent.identity.read` and the API URL audience.
It has no trading route. Runtime `descope.enabled` is false. Access-key
existence does not prove machine-client policy, scoped-token acceptance or a
running trader.

## Agent Exchange source and regions

Dedicated main: `d0b029531c9e228c2c3293cd74838a03d1d1ca0a`.

| Surface | Runtime/version actually inspected | Correspondence |
|---|---|---|
| Public hostname / Stockholm API `2rlm82zg14` | Published Lambda 390, Node.js 22 | Public catalog matches Stockholm |
| Stockholm `$LATEST` | Node.js 24 | Not invoked by that API; eight application files differ from current main |
| Virginia API `waljabkv3a` | Standby Lambda 10, Node.js 26 | Application source matches current dedicated main; package-lock differs |

Invoked regional packages differ in `src/privatepay.mjs`, `package.json` and
`package-lock.json`. Downloaded ZIP hashes matched AWS's code hashes. Public DNS
still chooses Stockholm although both regional custom-domain mappings exist.
Public and both regional health/catalog/PrivatePAY-status reads returned 200.
This proves those reads, not funded E2E or completed cutover.

Exchange PR #23 remains open at
`885fb4a44ec8860a58c82571cc1dd2d4b01e7bb3`, changing the handler and a retry
test. It was not merged by this task. No deployed version was overwritten and
no Exchange source tree was copied into the wallet.

## Checks and preservation

- Typecheck, existing npm tests and lint passed with the existing Node.js 26
  toolchain and identical-lock dependency installation.
- Web and Chrome builds passed; both backend test files passed, 18 tests.
- GitHub PR #7's `verify` and `android-debug` jobs both passed for application
  commit `343a09c8d140b1bf2d1f0f119651f860c38049de` in workflow run
  `44900846039`. Subsequent reconciliation-document edits do not change that
  application implementation.
- Production dependency audit: 0 critical, 0 high, 13 moderate, 6 low.
  Passing its critical threshold is not a security certification.
- Android/browser results, artifact hashes, exact cleanup and final GitHub
  synchronization are recorded in the local final handoff.
- `adb devices -l` returned no attached device.

Detailed local evidence:
`/home/x-pact/.local/state/pdao-wallet-reconciliation/20261121/`.
This contains source/archive hashes, provider metadata without secret values,
screenshots, check logs, verified source snapshots/Git bundles, cleanup records
and the final handoff. It is not another application repository.

Credentials, Codex sessions, plugin/tool caches, the token-saving proxy,
Bedrock authentication and separate Core sources were outside cleanup.
No remote repository or cloud resource was deleted.
