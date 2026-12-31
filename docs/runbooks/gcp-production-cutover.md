# PDAO Wallet GCP production cutover and rollback

The verified GCP candidate workflows remain the release gate. Setting the
repository variable `GCP_PRODUCTION_ENABLED=true` makes each workflow promote
its exact successful candidate image after its health and write-fence checks.
While that variable is true, automatic AWS Amplify and Agent Exchange releases
stay disabled so AWS remains a stable rollback target. The Agent Exchange AWS
workflow remains available through its approval-gated manual dispatch.

Production services are in `project-52027130-6ebb-40a9-b1a`, region
`us-east1`. The global external managed load balancer uses IPv4
`136.82.122.252` and Google-managed TLS for `pdaowallet.com` and
`*.pdaowallet.com`.

The API backend service injects the caller address at the trusted edge so
anonymous AI and public Solana RPC quotas do not depend on ambiguous forwarded
header chains:

```bash
gcloud compute backend-services update pdao-wallet-api-backend \
  --project=project-52027130-6ebb-40a9-b1a --global \
  --custom-request-header='X-PDAO-Client-IP:{client_ip_address}'
```

Cloud Run remains IAM-protected; the application accepts this edge-generated
header only after the load balancer and API Gateway path.

## DNS rollback

AWS remains intact during the observation window. Restore the exact retained
AWS application records with the dated Route 53 change batch saved outside the
repository:

```bash
aws route53 change-resource-record-sets \
  --hosted-zone-id Z0892039360QILDTCC25U \
  --change-batch file:///home/x-pact/Desktop/PDAO-Wallet-DNS-Backups-2026-12-31/pdao-wallet-aws-rollback-20261231T113538Z.json
```

This changes only the apex, `www`, `api`, `agents`, and compatibility `agent`
records. It does not alter MX, TXT, SPF, DKIM, DMARC, verification, Auth0,
Descope, Shopify, or any other DNS record.

## Cloud Run rollback

The immediate read-only revisions retained at cutover are:

```bash
gcloud run services update-traffic pdao-wallet-api-shadow \
  --project=project-52027130-6ebb-40a9-b1a --region=us-east1 \
  --to-revisions=pdao-wallet-api-shadow-r2951449150=100

gcloud run services update-traffic pdao-wallet-agent-exchange-shadow \
  --project=project-52027130-6ebb-40a9-b1a --region=us-east1 \
  --to-revisions=pdao-wallet-agent-exchange-shadow-r2951449271=100
```

Do not delete AWS or GCP resources during rollback. Keep the DynamoDB-to-
Firestore mirrors enabled until the observation window is explicitly closed.
