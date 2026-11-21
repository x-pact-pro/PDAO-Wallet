# D14 candidate review scope

Use the commit in `release-manifest.json` to retrieve the source listed in `source-files.txt`. The CI jobs check out the workflow SHA. A pull request run uses the GitHub test merge commit. Preserve the CI run URL for the exact revision tested.

## Build evidence

1. Install with `npm ci` under Node 26.13.1. `verify` runs typecheck, lint, the scripted checks registered in `npm test`, the `src`, `backend/ai` and `backend/wallet` Vitest suites, and the existing critical production dependency audit.
2. `android-debug` retains the existing CI check ID. It builds Web, Chrome MV3, and unsigned Android release APK/AAB on the same checkout. It runs Capacitor sync against that pass's web output and uses JDK 21, Android SDK 36 and the committed Gradle wrapper. Each APK and AAB must embed matching web bytes.
3. The job repeats packaging from clean outputs and compares the inventory, including byte size and SHA-256 of each artifact. The manifest also records the review scope and file list hashes. This checks repeatability in one CI environment. An independent build on a separate runner and final store-signing verification remain separate evidence.
4. Download `pdao-wallet-review-<sha>` from the successful Actions run on the private repository. Same-repository runs can upload it for seven days under repository access controls. Obtain source separately through approved read access or an approved export of the listed paths at the exact SHA. The inventory contains file paths; the bundle contains build outputs and review documentation. Record the downloaded artifact hashes before review. [GitHub artifact access](https://docs.github.com/en/actions/managing-workflow-runs/downloading-workflow-artifacts)
5. `android-candidate-apk` builds the debug APK, checks its embedded assets and uploads `pdao-wallet-android-test-<sha>`. `android-candidate-smoke` retrieves that APK, checks its SHA-256 and tests the native guest entry, Ask PDAO, Card early access and the PrivatePAY wallet gate on an emulator. For a physical device, record the installed package, version, signing certificate, APK SHA-256, Android and WebView versions, the screens visited and which responses came from fixtures.

| Output | Use |
| --- | --- |
| `web.zip` | Serve the build at an approved review origin. Verify the deployed bytes against this archive before testing. |
| `chrome-mv3.zip` | Inspect the root manifest and local resources, then verify the installed candidate under its actual extension ID and origin. |
| `app-debug.apk` in the Android test artifact | Install on a test device. Compare the embedded web assets with `web.zip` and verify the launcher icon, startup screen, mobile navigation and payment state in the installed app. |
| `android-release-unsigned.apk`, `android-release-unsigned.aab` | Inspect the release path and hand it to the signing owner. Record the resulting signed artifact or store-delivered APK hash, signing certificate fingerprint, package/version and lineage back to the unsigned build before device E2E. |
| `release-manifest.json`, `source-files.txt`, `candidate-review-scope.md` | Tie the exact bytes and scope to the selected checkout and CI run. |

## User acceptance and endpoint ownership

| Surface | Candidate entry point | Dependencies to verify separately |
| --- | --- | --- |
| Web | An approved HTTPS review origin serving `web.zip`. A final release run must identify the actual wallet URL and verified deployed bytes. | `wallet.privatedao.org` and the recorded Amplify origins are environment references. Confirm the current DNS, deployment, and exact Auth0 callback/origin before claiming live parity. |
| Chrome | The installed MV3 package and its actual `chrome-extension://` origin. | Register the exact `chromiumapp.org` callback with the selected Auth0 client. Accept after the implemented bridge passes dApp discovery, connection, signature approval/rejection and disconnect on the installed candidate. |
| Android | The signed candidate or approved private testing track for `org.privatedao.wallet`. | Verify native Auth0 return and exercise dApp connection, link routing, signature approval/rejection and disconnect on a device with the delivered signing identity. |
| Wallet API | Candidate's `public/pdao-config.js` value `walletApi.origin` for Ask and Card. Obtain the vault gateway origin from the wallet backend owner. Share approved base URLs and route paths with the reviewer. | AI `/v1/ai/ask` and authenticated review routes as enabled, encrypted vault `/v1/vaults` and `/v1/vaults/{id}`, and Card `/v1/cards/early-access` where deployed. Check deployed gateway route, origin policy, authorizer, invocation permission and dependencies against the handler and template versions. |
| Agent Exchange and PrivatePAY | Canonical API `https://agents.privatedao.org`. | Catalog `/api/services`, jobs `/api/jobs`, receipts `/api/receipts/{id}`, and `/api/privatepay/*` per the canonical x402 contract. The canonical state identifies Stockholm as the public route and Virginia as standby. Confirm deployment correspondence before acceptance. Descope's identity gateway is a separate agent authorization dependency. |

The user acceptance record needs the tested URL or installed artifact, device/browser, route version, outcome and timestamp. Acceptance requires implemented production code and E2E through the actual release configuration, entry points and dependencies. For an authorized funded flow retain the real transaction signature, settlement and receipt evidence required by the canonical state. Keep accounts, tokens, signing material and personal data out of the review bundle. Final E2E and user sign-off are pending.

## External review and contract verification

| Review | Endpoints and inputs | Required evidence |
| --- | --- | --- |
| Wallet product review, including Certora AI Auditor if the vendor confirms support for the scoped languages and layers | User-facing candidate origins above only if explicitly approved for that reviewer. Supply the private artifact inventory and approved source paths for client custody, signing, provider discovery, Android/Chrome bridges, in-scope handlers and IaC. Use reviewer-specific authorized access. Consult the vendor's [AI Auditor documentation](https://app.certora.com/docs) for supported intake. | The project handoff records screenshots of the AI Auditor interface. Available evidence does not establish an account tier, supported coverage for this submission, permission to upload, or a completed run. Status `NOT_RUN / NOT_CLEARED`. Obtain explicit supported scope, approved data handling, original results and covered SHA from the reviewer. Use suitable application tooling for layers outside the vendor's accepted scope. |
| Contracts and on-chain programs | Separate contract/program owner intake. Record chain and deployed address or Solana program ID, immutable source and build digest, compiler/toolchain, specs and invariants, and relevant interfaces for each target. Identify third-party contracts called by the wallet as dependencies. [Certora EVM Prover](https://docs.certora.com/en/latest/docs/user-guide/install.html) · [Certora Solana Prover](https://docs.certora.com/en/latest/docs/solana/usage.html) | The wallet checkout supplies client and wallet service code. It supplies no owned contract/program verification target. Any contract run requires independent source/build/deployment correspondence from its owner, a run reference and per-rule outcomes with assumptions and exclusions. |
| Exchange, identity and infrastructure | Separate deployed service inventories, version mappings and externally managed authorizer, permission, quota-table and guardrail evidence from the owning teams. Start from the endpoints above and reconcile them with the canonical state. | Wallet handler tests cover their local contracts. D14 packaging leaves runtime infrastructure ownership and cross-repository contract/E2E verification with the owning teams. |

Review inputs, tool findings, an independent human review and an issued certificate are distinct records. Record each only when its original evidence exists.
