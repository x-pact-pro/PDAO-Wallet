# PDAO Wallet GCP migration status — 2026-12-31

## Safety boundary

AWS `us-east-1` is still the production origin for the public Wallet domain and
released clients. The GCP services below are parallel migration targets. No DNS,
store release, deployed contract address, funded Mainnet transaction, or AWS
production route was changed while producing this evidence.

Project: `project-52027130-6ebb-40a9-b1a` (number `795688438784`). Primary GCP
region: `us-east1`. API Gateway region: `us-central1`.

## Public migration gateways

- Unified API Gateway: `unified-pdao-gateway`
- Host: `https://unified-pdao-gateway-a5j8coow.uc.gateway.dev`
- Active config: `wallet-agent-config-ai-r3`
- Immediate rollback config: `wallet-agent-config-wallet-r2`
- Web preview Gateway: `pdao-wallet-web-preview-gateway`
- Web preview: `https://pdao-wallet-web-preview-gateway-a5j8coow.uc.gateway.dev`

The unified Gateway routes Auth0 Wallet requests, Descope Agent identity reads,
authenticated Wallet AI analysis, and explicitly read-only Agent Exchange
surfaces to private Cloud Run services. The public web preview fronts the private
web service through its own API Gateway because the organization policy blocks
an `allUsers` Cloud Run grant.

## Private Cloud Run targets

| Service | Current migration revision | State |
| --- | --- | --- |
| `pdao-wallet-api-shadow` | `pdao-wallet-api-shadow-00012-lap` | 100% shadow traffic, read-only; `pdao-wallet-api-shadow-lineage-r4` is a verified 0% candidate |
| `pdao-wallet-ai-shadow` | `pdao-wallet-ai-shadow-canonical-r1` | 100% Gemini traffic; prior revisions remain tagged at 0% |
| `pdao-wallet-agent-shadow` | `pdao-wallet-agent-shadow-00002-huc` | Agent identity/config parity target |
| `pdao-wallet-agent-exchange-shadow` | `pdao-wallet-agent-exchange-shadow-00003-liw` | read-only public Gateway surfaces; `pdao-wallet-agent-exchange-shadow-r2921987089` is the verified `gb31a4a8e29` 0% candidate |
| `pdao-wallet-agent-exchange-canary` | `pdao-wallet-agent-exchange-canary-journal-r9` | private isolated free-write and unfunded paid-quote canary; no Gateway or production traffic |
| `pdao-wallet-web-shadow` | `pdao-wallet-web-shadow-00002-sjc` | private origin behind the preview Gateway; `pdao-wallet-web-shadow-repro-r1` is a verified 0% candidate |

The current Agent Exchange image uses Google Gemini model
`gemini-3.1-flash-lite`; the API key is injected from Secret Manager and is not
stored in source or returned by the provider-status endpoint. Bedrock is disabled
in this migration revision.

The committed GitHub-to-GCP workflow run `52921987089` built main commit
`b31a4a8e29b5f45094e07b0e9d806ba65799635a` in Cloud Build
`9865ccdc-a892-4b66-90be-13c33754925e` and deployed image digest
`sha256:1d7b261379f32249cbb03b4865672f83a819c9ef2425205358c88d34fc0ec687`
as revision `pdao-wallet-agent-exchange-shadow-r2921987089`, tag
`gb31a4a8e29`, at `0%` traffic. The authenticated workflow probe returned
health `200` and rejected a job write as `503 shadow_read_only`.

That revision declares Firestore as the storage provider, keeps proxy-header
trust disabled, disables Bedrock, enables Gemini, and sets
`AGENT_EXCHANGE_TELEMETRY_DISABLED=true`. Its seven runtime secret bundles are
references to named Secret Manager versions; no secret value is stored in the
workflow or this document.

## Data protection and replication

- Firestore database `pdao-wallet-shadow`: delete protection and point-in-time
  recovery enabled.
- Isolated write-test database `pdao-wallet-cutover-test`: delete protection and
  point-in-time recovery enabled.
- The 13 Agent Exchange DynamoDB tables were compared with consistent AWS reads
  after the latest mirror drain: `78,953/78,953` record IDs matched exactly.
  This includes `76,845/76,845` Telemetry records. Six synthetic direct-probe
  Telemetry documents created earlier by the GCP shadow were validated as
  `sourceAuthority: gcp`, removed by exact document ID, and are recoverable
  within the enabled seven-day point-in-time recovery window. A repeat query
  found zero remaining GCP-authority Telemetry documents.
- The four Wallet DynamoDB tables were compared after the exact-copy pass:
  `4/4` records matched.
- The compliance-evidence mirror currently has exact current-key parity at
  `520/520`. GCS object versioning and seven-day soft delete are enabled. The
  mirror runtime has a conditional custom role containing only
  `storage.objects.delete`, restricted to this evidence bucket, so replacing a
  current alias preserves the previous generation without granting bucket-wide
  object administration.
- The AWS stream mirror remains the continuity mechanism while AWS is the write
  authority. GCP shadows must not become write authority until the final freeze,
  drain, parity, canary, and rollback gates complete.

## Wallet API evidence

The Wallet image `20261231-lineage-r4` was built successfully by Cloud Build
`f4484385-0704-4dde-9ea6-2fb4878bacd6` with digest
`sha256:727efbe815e2127c9b8ae7d3ed4652d214f510180f007a8805498f2b9fef3728`.
The image contains the canonical Wallet market/provider modules and the
provider-neutral Google/AWS secret-store seam; an in-container lineage job
matched all three source hashes exactly.

The isolated Cloud Run Job `pdao-wallet-cutover-probe` execution
`pdao-wallet-cutover-probe-plds2` completed successfully:

- card enrollment write: `200`
- card enrollment read: `200`
- encrypted-vault create: `201`
- encrypted-vault owner read: `200`
- cross-owner vault read: `404`

The probe uses synthetic encrypted material and synthetic verified claims only.
It never contains a real private key, recovery phrase, passkey, or funded account.
The private HTTP probe `pdao-wallet-candidate-http-probe-8rdcp` also returned
Wallet health `200` and rejected a protected request without Auth0 as `401`.

## Agent Exchange isolated write-canary evidence

Cloud Build `384a3b06-30ff-4747-9709-3500b3a663e6` produced image
`20261231-canary-r6` with digest
`sha256:6b9c5ac9ffda8d4c60df85ad651eac13da928bfbb8bc6df8819858a80c7f7ebb`.
The public shadow received this image only as the `canary-r6` tag at `0%` traffic;
its health returned `200` and its write fence returned `503`.

The separate private canary uses Firestore database
`pdao-wallet-cutover-test`, collection `agentExchangeCanary_lineage_r1`, a
dedicated runtime identity with no production secrets, and an exact write
allowlist for `POST /api/jobs` with free `verify.basic`, record-only input, and
a UUIDv4 `Idempotency-Key`. Payment, PrivatePAY, paid-service, registry, and
missing-key writes remain fail-closed.

Cloud Run Job execution `pdao-wallet-agent-exchange-canary-probe-f9wpb`
completed successfully from a separate invoker identity:

- first free request: `200`
- exact replay: `200`, same job and receipt
- changed body with the same key: `409 JOB_CREATE_CONFLICT`
- missing key, paid service, and payment write: `503`
- provider lineage: `gcp-cloud-run` execution and `firestore` persistence
- funded action: `false`

The matching Firestore inspection found exactly one Job, one Receipt, and one
zero-value accounting record for the probe, with no Quote or Payment record.

Cloud Build `201d2e98-3456-4796-9fd7-54bfe0e74588` then produced
`20261231-paid-quote-r8` with digest
`sha256:accc014fae26b368a95374a3debc7dfe60abb3bf1d28a40bf1951b1c310ba7cd`.
The build uses the project-pinned `node:24.23.0-slim` runtime and runs the full
Agent Exchange suite before packaging: `614` tests, `613` passing and one
explicitly skipped official fixture, plus the Cloud Run adapter tests.

The first-party paid path now creates the Job and Quote in one conditional
transaction across Memory, DynamoDB, and Firestore storage. Tests cover both
collision directions, quote-construction failure with no orphan Job, and a
committed transaction whose transport acknowledgement is lost. The keyed retry
recovers the original reciprocal Job/Quote pair instead of creating another
quote.

The private canary permits only one exact unfunded paid-quote shape:
`verify.deep`, direct USDC, the fixed synthetic payer, Wrapped SOL as the public
mint under review, and a UUIDv4 `Idempotency-Key`. Its live result was:

- first request: `402` with a `500000`-base-unit quote
- exact replay: `402` with the same Job, Quote, reference, amount, and expiry
- payment submission: `503 shadow_read_only`
- Firestore reciprocal binding: `Job.quote_id == Quote.quote_id` and
  `Quote.job_id == Job.id`, both with `sourceAuthority: gcp`
- Payments table count after the probe: `0`
- funded action, signing, settlement, and broadcast: `false`

The same image is deployed to the public shadow only as tag `paid-quote-r8` on
revision `pdao-wallet-agent-exchange-shadow-00007-yab` at `0%` traffic. Its
health returned `200`; its write fence returned `503`. The active public revision
remains `pdao-wallet-agent-exchange-shadow-00003-liw` at `100%`.

Cloud Build `f90d4418-71fe-4ea9-a593-ea4c836fff4f` produced the follow-up image
`20261231-paid-journal-r9` with digest
`sha256:8161b73a7da3c1eb22359a9c99f408838b57904c4b9ab3fb26afd5071476d594`.
The build passed the provider conformance gate, `621` tests (`620` passing and
one explicit official-fixture skip), the elliptic CVE regression, and the Cloud
Run adapter tests before packaging.

The paid execution state machine now reserves Payment and Job ownership before
any service invocation, prevents two PrivatePAY signatures from settling one
Job, never automatically replays an ambiguous settlement, and atomically
finalizes Payment, Job, Receipt, Revenue, and an optional seller Settlement.
The storage contract validates reciprocal IDs, quote/input/payment-mode
bindings, immutable execution IDs and claim IDs consistently across Memory,
DynamoDB, and Firestore. Ambiguous transaction acknowledgements are accepted
only after consistent reads prove that the same claim committed.

The private `journal-r9` canary returned an unfunded `402` paid quote and an
identical `402` replay for Job
`job_38194ede-94ba-4fa7-85ec-b9d9163219a3` and Quote
`q_38194ede-94ba-4fa7-85ec-b9d9163219a3`. No signature, payment, settlement,
provider execution, or broadcast was submitted. The public shadow contains the
same image only as tag `jr9` at `0%`; the active public revision remains
`pdao-wallet-agent-exchange-shadow-00003-liw` at `100%`.
The tagged public candidate also returned `200` from `/api/health` and rejected
a direct job write as `503 shadow_read_only`. The temporary human invoker grant
used for this direct probe was removed; the service retains only the Gateway
and constrained GitHub deployer invokers.

Gateway verification after activating `wallet-agent-config-ai-r3`:

- `GET /health`: `200`
- Wallet route without Auth0 JWT: `401`
- Wallet public write while the shadow is read-only: `409`
- Coinbase protected route without JWT: `401`
- Coinbase launch without configured registration: `503` with
  `coinbase_registration_required`
- Agent Exchange health/provider/catalog discovery: `200`
- Agent Exchange MCP discovery: `200`; state-changing MCP calls remain blocked
  by the shadow.
- Public Gemini Ask preflight: `204`; valid Ask requests: `200` with
  `gemini-3.1-flash-lite`; disallowed Origin: `403`.
- API Gateway source-IP handling was verified against both plain and spoofed
  `X-Forwarded-For` requests. The quota identity uses the validated penultimate
  hop instead of trusting caller-prepended values; two differently spoofed
  requests incremented one Firestore user quota identity by exactly two.

The AWS Coinbase OAuth secret exists as metadata but has no current version.
The GCP migration therefore keeps Coinbase explicitly unconfigured instead of
inventing credentials or silently accepting an incomplete flow.

## Web preview evidence

The preview root, the sampled built assets, `/sitemap.xml`, `/robots.txt`,
`/pdao-token.html`, and `/privacy.html` returned `200`. The built frontend still
contains AWS API origins, so the preview is storefront evidence, not yet a
client/backend cutover.

Cloud Build `3f50fe28-4863-4d4c-be47-cec3ec032b33` produced the first tracked,
reproducible web-container layout as image `web:20261231-repro-r1`. The build
ran the official-provider gate, pinned SPR verification, deterministic artwork
generation, TypeScript and Vite builds, discovery checks, and static-server
tests before creating the image. Revision `pdao-wallet-web-shadow-repro-r1` is
ready under tag `repro-r1` at `0%` traffic; its authenticated `/health` and root
requests returned `200`. Revision `pdao-wallet-web-shadow-00002-sjc` remains at
`100%`.

## GitHub-to-GCP candidate delivery

The live Workload Identity pool now has five separate providers for Web,
Wallet API, AI, Agent, and Agent Exchange. Every provider is restricted to
`x-pact-pro/PDAO-Wallet`, `refs/heads/main`, one exact workflow filename, and
the `workflow_run` event. The deployer can act only as the named Cloud Build and
runtime service accounts needed by these candidates and can invoke the five
private services for post-deploy probes; it is not the broad
`server-migration-sa` Owner identity.

The matching repository workflows build the exact commit that passed `PDAO
Wallet CI`, deploy a private tagged revision with `--no-traffic`, prove the
revision has zero traffic, then run authenticated health and write-fence checks.
These workflows must be committed to `main` together with their build inputs
before the OIDC conditions allow them to run; the identity restrictions are
already live in GCP.

## Monitoring and cost guardrails

Cloud Monitoring checks the public migration surfaces every 60 seconds with
TLS certificate validation and a ten-second timeout:

- `pdao-unified-gateway-health-kozgEf96Db8`: unified Gateway `/health`
- `pdao-agent-exchange-gateway-health-Zgpz1KMIOPQ`: unified Gateway
  `/exchange/api/health`
- `pdao-web-preview-health-Zgpz1KMIMUE`: Web Preview Gateway `/`

Three enabled sustained-outage policies wait 180 seconds and require repeated
checker failures before notifying the `PDAO Production Owner` email channel.
Their IDs are `1626070964880383266`, `5088884703066051147`, and
`6971807939079219823`. The Cloud Billing Budget API is enabled; budget creation
still depends on billing-account permission and is not a traffic or service
shutdown mechanism.

## Remaining production gates

1. Exercise valid Auth0 and Descope sessions end to end, including denial cases.
2. The isolated free write, atomic unfunded paid quote, durable
   payment/settlement execution journal, and atomic completion transaction are
   verified. Verify authenticated funded provider flows and recovery drills;
   keep the public shadow read-only fence until those gates pass.
3. Candidate CI/CD, monitoring, sustained-outage alerting, and the read-only
   rollback boundary are active. Complete the production write-authority
   rollback drill and billing-budget permissions before enabling GCP writes.
4. Rebuild clients with the final GCP origin and test Android, Chrome, Edge,
   Firefox, Linux, Huawei, Samsung, and Solana Mobile candidates.
5. Perform final AWS write freeze, stream drain, exact parity check, GCP write
   canary, DNS/client canary, and rollback exercise before moving the public
   domains or store releases.

## Rollback

The current Gateway change does not alter AWS traffic. Restore the previous safe
Gateway config with:

```sh
gcloud api-gateway gateways update unified-pdao-gateway \
  --api=wallet-agent-api \
  --api-config=wallet-agent-config-wallet-r2 \
  --location=us-central1 \
  --project=project-52027130-6ebb-40a9-b1a
```

Cloud Run revision tags are retained for service-level rollback. Do not delete
AWS resources or old GCP revisions until production clients have completed the
post-cutover observation window.
