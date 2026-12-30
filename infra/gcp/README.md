# Google Cloud migration shadow

This directory contains a repeatable build for the private Cloud Run web shadow in project `project-52027130-6ebb-40a9-b1a`, region `us-east1`.

The workflow builds only after a successful `PDAO Wallet CI` run on `main`, checks out that exact CI commit, builds it in Cloud Build, and deploys it to `pdao-wallet-web-shadow`. The Cloud Run service remains private. GitHub uses Workload Identity Federation; no service account key belongs in GitHub.

This is a web hosting mirror, not a completed application migration. The checked-in `public/pdao-config.js` still points wallet and agent API traffic to AWS API Gateway. Wallet APIs, agent identity, Agent Exchange, DynamoDB state, AWS Secrets Manager, and the settlement schedule remain on AWS. External RPC, swap, bridge, identity, and MagicBlock providers remain separate integrations. No production DNS, store release, AWS resource, or Mainnet contract is changed by this workflow.

Do not promote the shadow to a public domain or retire AWS until the GCP API implementations, authenticated data replication, secrets, scheduled jobs, client updates, and rollback checks have all passed their own release gates.

## Wallet API private shadow

The private `pdao-wallet-api-shadow` Cloud Run service adapts the wallet Lambda handler to Firestore in the `pdao-wallet-shadow` database and reads the Alchemy, Helius, Jupiter, and LI.FI credentials from Google Secret Manager. The service requires Cloud Run IAM and Auth0 JWT validation. Its shadow-only server blocks vault/early-access/Coinbase writes, signed EVM broadcasts, signed Solana broadcasts, and public rate-limited routes without a trusted gateway source IP.

The Firestore adapter covers only the DynamoDB operations used by the wallet handler (conditional item writes, reads, atomic public request counters, and SPR quota transactions). The service is not a client route and has no imported production records or live dual-write feed. Keep AWS authoritative until encrypted vault/consent records and quota state are migrated and reconciled, every route and provider has parity, and rollback/monitoring gates pass. No client, DNS, Android, extension, or Mainnet contract is changed.
