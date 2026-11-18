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

## ADR-006 — Auth0 login: 5 root causes fixed (2026-11-18)
- **Status:** RESOLVED
- **Root causes (in order of discovery):**
  1. App type `regular_web` → `spa` (token exchange without client_secret)
  2. Client ID wrong: `AA7B5GNSIjiqY1gnzVbTrMIZcK3VYzbc` → `AA7B5GNSIJiqYlgnzVbTrMIZcK3VYzbc`
  3. Amplify had no SPA rewrite rules → `/callback` returned 404
  4. Resource Server `https://wallet.privatedao.org/api` not registered → `Service not found`
  5. `organization_usage: allow` with `pre_login_prompt` conflicted with `connection` param
- **All fixed via Management API (M2M: pdao/wallet/auth0-deploy in AWS SM)**
- **Google login now reaches accounts.google.com ✓**

## ADR-007 — Auth0 M2M deployment pipeline (2026-11-18)
- **Status:** ACTIVE
- **M2M App:** PDAO-Deploy (cmxvwRC9QMU50on6absFZbELn3RwegCV)
- **Stored:** AWS SM eu-north-1 → pdao/wallet/auth0-deploy
- **GitHub Secrets:** AUTH0_DEPLOY_CLIENT_ID, AUTH0_DEPLOY_CLIENT_SECRET
- **Workflow:** .github/workflows/auth0-deploy.yml
- **Tenant config:** auth0/tenant.yaml (exported, 2700 lines)
- **Re-export command:** cd /tmp/auth0-tools && ./node_modules/.bin/a0deploy export --config_file config-export.json --format yaml --strip --output_folder /tmp/auth0-export
- **Dev tenant note:** Development tenant, 150K M2M tokens/month. Sufficient for all current work.

## ADR-008 — Token-2022 program ID was truncated (2026-11-18)
- **Status:** RESOLVED
- **Bug:** `const TOKEN_2022_PROGRAM = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPF6P74j4y4Z5g5q9')`
  - 40 chars, missing `TGn` suffix → `Invalid public key input` at module load → blank screen
- **Fix:** `TokenzQdBNbLqP5VEhdkAS6EPF6P74j4y4Z5g5q9TGn` (43 chars)
- **Detection:** Node.js `new PublicKey()` test

## ADR-009 — Amplify SPA routing (2026-11-18)
- **Status:** ACTIVE
- **Fix:** Added custom rewrite rules to Amplify app via `aws amplify update-app`
  - `</^[^.]+$|.../>` → `/index.html` 200 (regex for non-asset paths)
  - `/<*>` → `/index.html` 404-200 (catch-all fallback)
- **Note:** `public/_redirects` is Netlify format — Amplify ignores it

## ADR-010 — PrivateDAO P logo + visual identity (2026-11-18)
- **Status:** ACTIVE
- **Logo source:** public/pdao-logo.svg — blue isometric P with silver highlight (SVG provided by owner)
- **Sidebar:** Shows real SVG logo in blue-glow halo container + "PrivateDAO · WALLET · MAINNET"
- **Favicon:** public/favicon.svg = same real P logo
- **Card:** Dark metal (#090d1a) + blue edge glow + circuit line art + NFC + VISA text
- **Brand tagline:** "Private by design"

## ADR-011 — Design system v3.0 (2026-11-18)
- **Status:** ACTIVE
- **Files:** src/design-system.css (global), src/extra.css (component overrides)
- **Typography:** Space Grotesk (display) + Inter (body)
- **Mesh background:** Radial gradients (blue/cyan/purple) on body::before
- **Network chips:** SOL=purple-green, ETH=blue, BNB=yellow, BASE=blue, TRX=red
- **Exchange catalog:** Service ID + emoji icon + category color + x402 badge + "Published price X USDC"
