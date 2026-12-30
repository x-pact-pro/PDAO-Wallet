# DynamoDB to Firestore mirror

This Lambda mirrors the Wallet API's DynamoDB state into the private
`pdao-wallet-shadow` Firestore database. It is an additive migration mirror:
AWS remains the production source until every reader and writer is cut over
and the rollback path is verified.

## Supported tables

- `pdao-wallet-beta` (partition key `pk`)
- `pdao-wallet-ai-quotas` (partition key `pk`)
- `pdao-wallet-beta-public-trade-limits` (partition key `pk`)
- `pdao-wallet-agent-bot-config` (composite key `agentSub`, `resourceKey`)

Document IDs are SHA-256 hashes of the table name and the source key, so raw
partition keys are not exposed in Firestore document paths. Composite keys are
encoded in the same order as the Firestore adapter. Stream sequence numbers
make retries and out-of-order delivery idempotent.

## Runtime requirements

- Node.js 24 Lambda
- `@google-cloud/firestore` pinned by this package lock
- `GOOGLE_APPLICATION_CREDENTIALS` pointing to an external-account WIF
  configuration (no downloaded Google service-account key)
- `GOOGLE_CLOUD_PROJECT=project-52027130-6ebb-40a9-b1a`
- `PDAO_WALLET_FIRESTORE_DATABASE=pdao-wallet-shadow`
- DynamoDB Streams with `NEW_AND_OLD_IMAGES`
- Event source mappings with partial batch failures and the encrypted
  `pdao-wallet-ddb-mirror-failures` SQS destination

Do not add API credentials or private key material to this directory. Stream
read IAM and the Workload Identity Federation binding should remain limited to
the four listed tables and the dedicated mirror runtime identity.
