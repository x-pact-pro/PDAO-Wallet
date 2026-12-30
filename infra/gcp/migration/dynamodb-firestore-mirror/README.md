# PDAO Wallet DynamoDB to Firestore shadow mirror

This Lambda replicates the two Wallet tables that currently contain records into the private `pdao-wallet-shadow` Firestore database. AWS DynamoDB remains authoritative until every workload has been migrated and a production cutover is explicitly completed.

## Record mapping

- The source allowlist is `pdao-wallet-beta` and `pdao-wallet-ai-quotas`.
- Firestore documents use `walletItems/{sha256(table + NUL + pk)}` and store the typed DynamoDB image under `item`, which is the shape consumed by the Wallet Firestore adapter.
- `sourceSequence` makes stream retries idempotent and prevents an older event from replacing a newer event for the same partition key.
- `REMOVE` events delete the corresponding Firestore document. A DynamoDB `expiresAt` value maps to `ttlExpiresAt`, which must have Firestore TTL enabled.
- Logs contain event IDs and error types only; they never include the item image.

## Identity and stream setup

Use a dedicated AWS Lambda execution role and a Google Workload Identity Federation AWS provider. Map the AWS role name to a custom attribute and grant `roles/iam.workloadIdentityUser` to only that role on the dedicated Google service account. The service account needs Firestore access for the migration database. Do not use a downloaded Google service-account private key in Lambda.

Enable DynamoDB Streams with `NEW_AND_OLD_IMAGES` on the two allowlisted tables. Add one Lambda event source mapping per stream with `TRIM_HORIZON`, partial batch failures, bounded retries, and an encrypted SQS on-failure destination. The queue can hold full item images; keep it private and limit access. The Lambda bundle includes a generated external-account credential configuration at `gcp-wif.json`, not a private key.

## Validation and cutover gates

The Lambda's `probe` invocation validates the federated identity and Firestore access. A synthetic insert/remove invocation can validate stream record handling without writing to a production DynamoDB table. Compare source and destination records using a script that emits aggregate counts and mismatch counts only; never print user records or ciphertext.

This mirror is not a production cutover. Keep Wallet clients, DNS, AWS API Gateway, Lambda, and Mainnet integrations unchanged until data parity, all route/provider behavior, load and cost checks, rollback, and monitoring are approved and verified. The source archiver, agent identity service, public web distribution, extension/mobile stores, and Mainnet routing have separate migration workstreams.
