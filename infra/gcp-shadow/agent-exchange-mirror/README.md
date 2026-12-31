# Agent Exchange DynamoDB to Firestore mirror

This Lambda is a migration-only replication boundary. It reads the explicitly
configured Agent Exchange DynamoDB tables in `us-east-1` and writes decoded
documents to the `agentExchangeItems` collection in the protected
`pdao-wallet-shadow` Firestore database.

- Authentication to Google Cloud uses AWS Workload Identity Federation. No
  Google service-account private key is packaged.
- Initial copies use Firestore `create` with sequence `0`; live DynamoDB stream
  records use their sequence number and win over the backfill.
- Stream processing reports per-record failures so Lambda retries only failed
  DynamoDB records.
- The table map is explicit in `AGENT_EXCHANGE_TABLE_MAP_JSON`; unrelated
  PrivateDAO and LaunchWizard tables are not copied.

This mirror does not switch traffic, DNS, settlement, signing, or Mainnet
providers. Keep it enabled until the GCP service has passed parity and rollback
tests.
