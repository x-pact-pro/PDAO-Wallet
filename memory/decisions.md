# Architecture Decisions

## ADR-001 — Auth0 disabled in production (2026-11-17)
- **Status:** OPEN — needs resolution
- **Decision:** `auth0Enabled: false` in `public/runtime-config.js`
- **Reason:** Auth0 application in dashboard is configured as `regular_web`
  with callback URL `http://localhost:5173/auth/callback` only.
  Production URL `https://wallet.privatedao.org/callback` is NOT registered.
- **Fix required:** Add `https://wallet.privatedao.org/callback` and
  `https://wallet.privatedao.org` to Auth0 app allowed callbacks/logouts,
  then set `auth0Enabled: true` and redeploy.
- **Auth0 credentials:** stored in AWS SM `eu-north-1` → `pdao/wallet/auth0`

## ADR-002 — Amplify auto-build disabled (2026-11-17)
- **Status:** INTENTIONAL
- **Decision:** `enableAutoBuild: false` on main branch
- **Reason:** Blank-screen incident caused by unreviewed deploy.
  Jobs 76/77 caused blank screen, jobs 78/79/80 were emergency reverts.
- **Fix required:** Re-enable only after M5 (Jupiter swap) passes in production.
- **Command to re-enable:**
  ```bash
  aws amplify update-branch --app-id d1yr54h1b2l04l --branch-name main \
    --enable-auto-build --region us-east-1
  ```

## ADR-003 — Runtime config vs compiled pins (2026-11-07)
- **Status:** ACTIVE — do not break
- **Decision:** All API/RPC/Auth0 endpoints are pinned in BOTH
  `public/runtime-config.js` (runtime) AND `src/trustedEndpoints.ts` (compiled).
- **Reason:** Prevents runtime hijack of wallet API or RPC endpoints.
- **Rule:** Changing any endpoint requires updating both files + rebuild.

## ADR-004 — PrivatePAY owned by Agent Exchange (2026-11-08)
- **Status:** ACTIVE — boundary enforced
- **Decision:** This wallet does NOT own PrivatePAY logic.
  All PrivatePAY calls go to `https://agents.privatedao.org`.
- **Rule:** Never duplicate x402 protocol logic here.
  Never call /settle directly. Never send private key to Agent Exchange.

## ADR-005 — No npm audit fix --force (2026-11-07)
- **Status:** ACTIVE — do not violate
- **Decision:** `npm audit fix --force` is prohibited.
- **Reason:** Breaks MagicBlock SDK via rkyv/crypto-bigint transitive deps.
- **Tracking:** Known advisory, no compatible upstream fix available.
