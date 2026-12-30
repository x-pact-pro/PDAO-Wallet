# PDAO Wallet GCP shadow status — 2026-12-30

## Current result

GCP now has a private, read-only Descope Agent shadow alongside the existing
Wallet and authenticated AI shadows. The public API Gateway is active on
`wallet-agent-config-agent-shadow-v1`. AWS remains the production origin: no
Wallet client, DNS record, store package, production Lambda, or deployed
contract was switched.

## Deployed resources

- Project: `project-52027130-6ebb-40a9-b1a`
- API Gateway: `unified-pdao-gateway`, `us-central1`
- Gateway host: `unified-pdao-gateway-a5j8coow.uc.gateway.dev`
- Active API config: `wallet-agent-config-agent-shadow-v1`
- Rollback API config: `wallet-agent-config-ai-v2`
- Agent Cloud Run service: `pdao-wallet-agent-shadow`, `us-east1`
- Agent revision: `pdao-wallet-agent-shadow-00001-2vc`
- Agent Cloud Run service URL from the deploy response:
  `https://pdao-wallet-agent-shadow-795688438784.us-east1.run.app`
- The Cloud Run service is private. Its service-level `roles/run.invoker` grant
  contains only `gateway-invoker-sa@project-52027130-6ebb-40a9-b1a.iam.gserviceaccount.com`.
- Runtime identity: `pdao-wallet-agent-ro@project-52027130-6ebb-40a9-b1a.iam.gserviceaccount.com`.
  It has `roles/datastore.viewer` conditioned on the Firestore database resource
  `projects/project-52027130-6ebb-40a9-b1a/databases/pdao-wallet-shadow`.
- The Firestore composite index for the Agent table query is `READY`.

## Gateway routes

[`openapi.yaml`](openapi.yaml) is OpenAPI 2.0 and defines both Auth0 Wallet
authentication and the live Descope Agent issuer, JWKS URI, and audience. The
five Agent paths are read-only:

- `GET /v1/agent/identity`
- `GET /v1/bots`
- `GET /v1/bots/{botId}/settings`
- `GET /v1/bots/{botId}/files`
- `GET /v1/bots/{botId}/files/{fileName}`

The service re-verifies the forwarded caller JWT, checks the same identity and
bot-read scopes as the AWS Agent handler, and partitions Firestore reads by the
verified `sub`. It does not accept `PUT` or `DELETE`. Browser preflight allows
only the configured Wallet origins.

The unauthenticated probes on 2026-12-30 returned `200` for `/health`, `401`
for the existing Wallet and AI protected routes and each Agent route, `204`
for an allowed Agent CORS preflight, and `404` for `/v1/ai/ask`. A valid
Descope JWT was not available, so authorized identity/config reads and
scope-denial responses have not been verified end to end. The AWS Agent table
and its Firestore mirror both had zero items at the time of verification.

## Build and source evidence

- Agent handler, tests, and container source commit: `ec55637228e9aeb4350aec6abcf325e4791dcfd3`
- OpenAPI backend URL commit: `46c936b2e2b4d971c96134729fe74d2d0b1e26c1`
- Cloud Build: `08aaf35b-61cf-41b9-9d5d-9cf4587c6706` — `SUCCESS`
- Image:
  `us-east1-docker.pkg.dev/project-52027130-6ebb-40a9-b1a/pdao-wallet-migration/agent:agent-shadow-20261230-ec55637`
- Image digest: `sha256:19c79614d88e60cc64a66482cd7aa84b28b041f982d8e63f741e4ffd64f65bdd`
- Agent handler tests: 6 passed, 0 failed. The same test command is in the
  Cloud Build configuration.

## Limits and remaining gates

- This is a shadow, not a production migration. Current clients and release
  workflows still target AWS.
- Agent reads have not been exercised with a valid Descope session token, and
  the mirrored Agent table is empty. Do not cut clients over on this evidence.
- `/v1/ai/ask` remains unpublished because the Gemini wrapper has no verified
  client-IP trust boundary. Do not trust a caller-supplied
  `X-Forwarded-For` value.
- Wallet write parity, authenticated provider flows, stream freshness and
  recovery, app-client compatibility, monitoring/cost controls, and a full
  rollback exercise remain before production cutover.
- The separately operated Agent Exchange remains outside this Wallet API and
  database migration.

## Rollback

Restore the previous Gateway config; AWS receives no traffic change from this
rollback:

```sh
gcloud api-gateway gateways update unified-pdao-gateway \
  --api=wallet-agent-api \
  --api-config=wallet-agent-config-ai-v2 \
  --location=us-central1 \
  --project=project-52027130-6ebb-40a9-b1a
```
