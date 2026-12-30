# Firestore shadow indexes

The Wallet API shadow stores typed DynamoDB records in the `walletItems` collection. Agent bot configuration uses the composite DynamoDB key `agentSub` + `resourceKey`; its prefix query needs a Firestore composite index over `table`, `item.agentSub.S`, and `item.resourceKey.S`.

The index is defined in `firestore.indexes.json`. Apply it to the shadow database with the Firebase CLI configured for the target project, or create the same index with:

```sh
gcloud firestore indexes composite create \\
  --database=pdao-wallet-shadow \\
  --collection-group=walletItems \\
  --field-config=field-path=table,order=ascending \\
  --field-config=field-path=item.agentSub.S,order=ascending \\
  --field-config=field-path=item.resourceKey.S,order=ascending \\
  --query-scope=collection
```

Wait for the index state to become `READY` before accepting the query path. The Wallet API shadow remains IAM-only and read-only.
