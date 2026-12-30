# Recovered GCP shadow build inputs — 2026-12-30

The active Wallet API and Gemini AI Cloud Run images were built from Cloud
Build storage archives rather than a Git repository source revision. I restored
the exact build inputs into separate directories so they can be audited without
overwriting the modified canonical `backend/` files in this checkout.

| Shadow | Cloud Build | Source archive (bytes, SHA-256) | Active image tag | Image digest |
| --- | --- | --- | --- | --- |
| Wallet API | `cbd92624-c89d-40f6-b924-c8842c7fa416` (`SUCCESS`) | `source/1798659978.634648-8305a06a5ebc459b9dcf4535eb93041e.tgz` (55,451; `e0562b66b7c53c62772472b4b66a199a1806aff46de7e0ea3c43f8ef1acc1861`) | `wallet-api-gateway-auth-20261230` | `sha256:ab51354e898b0067cfb824f87ca065af1ec80492ec923ec10873ed2e9863c72d` |
| Gemini AI | `c0e5f9ef-9ab7-4ed5-b4da-9b433f03d1a5` (`SUCCESS`) | `source/1798662151.59596-40f26fd43cc44872afd4dd3520a38cda.tgz` (45,693; `48d7ca14e9e5a7e2327c742bf8ec39112ea5e5d2ac9f580ec86b9fc96757eeb9`) | `ai-auth-gateway-shadow-20261230-v2` | `sha256:59c30f5daf1d75adf01bbd0f4740be6021b2f29320c360ea0ab8c70174eca187` |

The restored layouts retain each build's original paths, Dockerfile, Cloud Build
config, package lock, and tests. Their Cloud Build configs run `npm ci`, the
adapter/provider unit tests, then build the container. The Wallet archive's
handler files differ from the current modified checkout; keep both copies until
those changes have been reviewed and reconciled. Do not treat these snapshots as
the AWS production Lambda package or as a production cutover.

The active Agent shadow has a separate, directly tracked Git source and build
record documented in the parent README.

## Rebuild from the recovered Git source

The snapshots were committed as `893bc9e` on
`codex/gcp-agent-shadow-20261230`, then rebuilt from their restored source
directories. Cloud Build ran install, unit-test, and container-build steps
successfully:

| Shadow | Cloud Build | Image tag and digest | Tagged Cloud Run revision | Traffic |
| --- | --- | --- | --- | --- |
| Wallet API | `e86f6641-1e7b-492a-bd66-2a5af6ca910f` (`SUCCESS`) | `wallet-api:893bc9e-source-recovery`, `sha256:c234b60e0434745768fa1bda430e6a9f53a4b822fe3e6f934c48ef0a888574e4` | `pdao-wallet-api-shadow-00009-tuk` | 0% |
| Gemini AI | `844457a7-1ffb-452c-a5d7-a9623b999a7d` (`SUCCESS`) | `ai:893bc9e-source-recovery`, `sha256:c5c6df0c2801eaf1ff1d96216a3f173875aa8753c1e36a9d032eb38fe7525cdd` | `pdao-wallet-ai-shadow-00008-pib` | 0% |

Each tagged revision's authenticated `/health` request returned HTTP `200`.
The prior service revisions remain at 100% traffic; these builds are not a
production Wallet cutover.
