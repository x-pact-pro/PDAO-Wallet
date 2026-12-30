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
- Wallet, AI, and DynamoDB mirror runtime identities have `roles/datastore.user`
  conditioned on that same database. The previous project-wide binding was removed.
- Firestore delete protection is enabled. Point-in-time recovery remains disabled.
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
for an allowed Agent CORS preflight, and `404` for `/v1/ai/ask`. Invalid Wallet
and Agent bearer tokens returned `401`; a disallowed Agent origin returned
`403`. A valid Descope JWT was not available, so authorized identity/config
reads and scope-denial responses have not been verified end to end. The AWS
Agent table and its Firestore mirror both had zero items at the time of
verification.

## Build and source evidence

- Agent handler, tests, and container source commit: `ec55637228e9aeb4350aec6abcf325e4791dcfd3`
- OpenAPI backend URL commit: `46c936b2e2b4d971c96134729fe74d2d0b1e26c1`
- Cloud Build: `08aaf35b-61cf-41b9-9d5d-9cf4587c6706` — `SUCCESS`
- Image:
  `us-east1-docker.pkg.dev/project-52027130-6ebb-40a9-b1a/pdao-wallet-migration/agent:agent-shadow-20261230-ec55637`
- Image digest: `sha256:19c79614d88e60cc64a66482cd7aa84b28b041f982d8e63f741e4ffd64f65bdd`
- Agent handler tests: 6 passed, 0 failed. The same test command is in the
  Cloud Build configuration.
- Exact source archives for the deployed Wallet API and Gemini AI shadows were
  recovered from their successful Cloud Build inputs and preserved under
  [`source-snapshots/`](source-snapshots/README.md). Those builds were started
  from storage archives without a Git revision; the recovered copies now make
  those shadow builds reviewable and reproducible from this repository.
- Source commit `893bc9e` was rebuilt in Cloud Build: Wallet adapter tests and
  Gemini provider tests passed, and both container builds succeeded. The
  resulting images are deployed to tagged, **0% traffic** revisions for direct
  health checks: Wallet `pdao-wallet-api-shadow-00009-tuk`, AI
  `pdao-wallet-ai-shadow-00008-pib`. Both `/health` checks returned `200` with
  IAM-authenticated requests. These revisions do not receive Gateway traffic;
  Wallet revision `00006-cbf` and AI revision `00006-hez` remain at 100%.

## Replication evidence

The AWS DynamoDB stream mappings for the four Wallet data tables were enabled
at inspection time, and the compliance-evidence S3 bucket had an active
`ObjectCreated` trigger to the GCS mirror Lambda. A read-only comparison on
2026-12-30 scanned each DynamoDB table and compared canonical item hashes with
the Firestore mirror: Wallet records `2/2`, AI quota records `2/2`, public
trade-limit records `0/0`, and Agent bot-config records `0/0` matched. The
mirror's read-only Firestore probe returned `status: ok` and one collection.
The source S3 bucket has versioning enabled. The GCS object set was not counted,
so object-by-object evidence parity remains unverified.

## Limits and remaining gates

- This is a shadow, not a production migration. Current clients and release
  workflows still target AWS.
- A method-and-path comparison against the live AWS APIs on 2026-12-30 found
  20 of 21 Wallet routes and 6 of 10 Agent routes in the Gateway spec. The
  omitted Wallet route is `POST /v1/ai/ask`; the four omitted Agent routes are
  `PUT` and `DELETE` for bot settings and files. The Agent write routes remain
  intentionally unavailable until their storage, policy, and authorization
  behavior is migrated and verified.
- Agent reads have not been exercised with a valid Descope session token, and
  the mirrored Agent table is empty. Do not cut clients over on this evidence.
- `/v1/ai/ask` remains unpublished because the Gemini wrapper has no verified
  client-IP trust boundary. The deployed Gateway has not been verified to
  replace or safely append to a caller-supplied `X-Forwarded-For` value. Do not
  use that header as the quota identity until the Gateway-to-backend proxy
  chain is verified.
- Wallet and AI shadows remain read-only. State-changing Wallet operations and
  Agent bot policy/file writes have not been migrated or authenticated end to
  end. The GCP shadow cannot replace the AWS production API yet.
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
