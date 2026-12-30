# PDAO Wallet GCP migration shadow

This directory contains the reviewed source and deployment files for a parallel Google Cloud shadow. AWS remains the production origin; this migration has not changed customer DNS, client configuration, store releases, Lambda traffic, or deployed contracts.

## Current shadow routes

- The 19 Wallet API operations use `pdao-wallet-api-shadow` in `us-east1`. The handler remains read-only for state-changing operations.
- `POST /v1/ai/analysis` uses `pdao-wallet-ai-shadow`, Auth0 JWT authentication, Gemini, and Firestore quota storage. The Gateway validates the caller token, and the private Cloud Run wrapper verifies the forwarded caller token before invoking the existing AI handler.
- `/v1/ai/ask` is deliberately absent. It requires a trusted client IP for abuse limits; this Gateway setup does not establish a verified IP extraction contract.
- Agent Identity/Descope routes are absent because no GCP Agent Identity backend or verified Descope JWT configuration is available yet.

## GCP resources

- Project: `project-52027130-6ebb-40a9-b1a`
- API: `wallet-agent-api`
- API Gateway: `unified-pdao-gateway` (`us-central1`)
- API config with Wallet and authenticated AI analysis routes: `wallet-agent-config-ai-v2`
- Private invoker: `gateway-invoker-sa@project-52027130-6ebb-40a9-b1a.iam.gserviceaccount.com`
- AI shadow image: `us-east1-docker.pkg.dev/project-52027130-6ebb-40a9-b1a/pdao-wallet-migration/ai:ai-auth-gateway-shadow-20261230-v2`
- AI shadow revision: `pdao-wallet-ai-shadow-00006-hez`

Cloud Run remains private. The Gateway invoker has service-level `roles/run.invoker` bindings; it does not receive project-wide Cloud Run invoker access.

## Verification

- Gemini adapter unit tests pass in Cloud Build.
- AI shadow health returns 200 to an IAM caller and 403 without IAM authentication.
- AI analysis without a valid Auth0 user token returns 401.
- Allowed-origin AI preflight returns 204; a disallowed origin returns 403.
- `unified-pdao-gateway` is `ACTIVE` on `wallet-agent-config-ai-v2`.
- Gateway health returns 200; protected Wallet and AI routes return 401 without a token and the AI route returns 401 for an invalid token.
- Allowed AI and Wallet preflights return 204; an AI preflight from a disallowed origin returns 403.
- `/v1/ai/ask` and `/agent/v1/health` return 404 because those routes are deliberately not published.
- A valid Auth0 user token was not available for this run, so a full authenticated Gemini completion through the Gateway remains unverified.

## Rollback

The prior `wallet-agent-config` remains available and contains only the Wallet shadow routes. Restore it with:

```sh
gcloud api-gateway gateways update unified-pdao-gateway \
  --api=wallet-agent-api \
  --api-config=wallet-agent-config \
  --location=us-central1 \
  --project=project-52027130-6ebb-40a9-b1a
```

The AI shadow can be rolled back independently by routing `pdao-wallet-ai-shadow` back to revision `pdao-wallet-ai-shadow-00002-vkj`. Neither rollback changes AWS production because no production clients are routed through this Gateway.

## Production cutover gates

Keep AWS authoritative until wallet writes and reads have parity, all auth-protected operations have tests with valid Auth0 tokens, Agent Identity has a verified Descope backend, public Ask has a trustworthy IP boundary, external providers and secrets are validated, monitoring and cost controls are configured, and client/DNS cutover plus rollback are explicitly exercised.
