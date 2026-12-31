# Google Cloud migration shadow

This directory contains a repeatable build for the private Cloud Run web shadow in project `project-52027130-6ebb-40a9-b1a`, region `us-east1`.

The workflow builds only after a successful `PDAO Wallet CI` run on `main`, checks out that exact CI commit, builds it in Cloud Build, and deploys it to `pdao-wallet-web-shadow`. The Cloud Run service remains private. GitHub uses Workload Identity Federation; no service account key belongs in GitHub.

This is a web hosting mirror, not a completed application migration. The checked-in `public/pdao-config.js` still points wallet and agent API traffic to AWS API Gateway. Wallet APIs, agent identity, Agent Exchange, DynamoDB state, AWS Secrets Manager, and the settlement schedule remain on AWS. External RPC, swap, bridge, identity, and MagicBlock providers remain separate integrations. No production DNS, store release, AWS resource, or Mainnet contract is changed by this workflow.

Do not promote the shadow to a public domain or retire AWS until the GCP API implementations, authenticated data replication, secrets, scheduled jobs, client updates, and rollback checks have all passed their own release gates.
