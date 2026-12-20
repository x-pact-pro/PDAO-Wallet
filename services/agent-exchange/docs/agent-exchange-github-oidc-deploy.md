# Agent Exchange GitHub OIDC production deployment

This runbook documents the production deployment workflow in the Wallet
monorepo at `.github/workflows/agent-exchange-production.yml`. The deployment
workflow and its checks are owned by `x-pact-pro/PDAO-Wallet`.

## Security model

The workflow does not use long-lived AWS access keys.

GitHub Actions requests a short-lived OIDC token and assumes one narrowly scoped
AWS IAM role. The only repository variable required for authentication is:

- `AGENT_EXCHANGE_AWS_ROLE_ARN` — the IAM role ARN to assume.

The role ARN is an identifier, not a credential. Do not add
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, Lambda private keys, GitHub App
private keys, or other runtime secrets to the repository or workflow.

The production Lambda keeps using its existing Lambda environment and AWS
Secrets Manager references. Deploying code does not rewrite those values.

Required production repository variables in `x-pact-pro/PDAO-Wallet`:

- `AGENT_EXCHANGE_AWS_REGION=us-east-1`
- `AGENT_EXCHANGE_FUNCTION_NAME=PrivateDAOAgentExchange-Virginia-Standby`
- `AGENT_EXCHANGE_PUBLIC_BASE_URL=https://agents.pdaowallet.com`
- `AGENT_EXCHANGE_AWS_ROLE_ARN=arn:aws:iam::535182441609:role/PrivateDAOAgentExchange-GitHubOIDCDeploy`

`agents.pdaowallet.com` is also mapped to the same Virginia API
(`waljabkv3a`). The workflow verifies the chosen hostname maps to the Virginia
API and fails closed for Stockholm, unknown Lambda names, or unverified
hostnames.

Pushes to `main` deploy automatically only after `PDAO Wallet CI`, including
the `agent-exchange-verify` job, passes for the same commit and changes under
`services/agent-exchange/`. Wallet-only changes do not redeploy this Lambda. A
manual dispatch requires the exact production phrase. The production
environment currently has no reviewer gate.

## AWS IAM OIDC trust

Create the GitHub OIDC provider in the AWS account if it does not already exist:

- Provider: `https://token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`

The production role now trusts only the Wallet monorepo and the
`agent-exchange-production` environment. The former standalone repository
subject has been removed so there is one production deployment writer. Keep
the old source checkout available for recovery until the first monorepo release
has passed its production smoke checks.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::535182441609:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:x-pact-pro@264253633/PDAO-Wallet@1460681150:environment:agent-exchange-production"
        }
      }
    }
  ]
}
```

## Least-privilege Lambda policy

The live inline policy is recorded in
[`../infra/iam/agent-exchange-github-oidc-policy.json`](../infra/iam/agent-exchange-github-oidc-policy.json).
It is restricted to the Virginia Lambda, settlement schedule, API, and both
Virginia custom-domain mappings. No Stockholm resources are included.

The role can update the Lambda configuration because the release reconciles
the existing payout secret reference and bounded batch size. It cannot read
Secrets Manager values, write DynamoDB data, administer IAM, or deploy to
Stockholm.

AWS-managed Lambda uses runtime identifier `nodejs24.x`; GitHub Actions and
local builds pin exactly Node.js `24.23.0`. AWS controls the patch version of
the managed Lambda runtime and applies its runtime updates.

## Deployment gate

A production deployment is eligible only when all of the following are true:

1. the candidate is the exact `main` commit;
2. `PDAO Wallet CI` passed for that exact SHA, including `agent-exchange-verify`;
3. the change touched `services/agent-exchange/`.

A manual `workflow_dispatch` deploys the current verified `main` revision
and still requires Wallet CI for that exact SHA.

Deployments are serialized with the
`agent-exchange-production` GitHub environment and concurrency group. A newer run never cancels an
in-progress production deployment.

## Artifact integrity

The deploy job rebuilds the Lambda package from the gated commit and reruns:

- syntax checks;
- unit/integration tests;
- local smoke tests;
- Lambda packaging validation.

Immediately after `UpdateFunctionCode`, the workflow computes the local ZIP
SHA-256 using the same base64 form returned by AWS and requires it to equal
Lambda's `CodeSha256`.

A successful release is also published as an immutable Lambda version whose
description contains `github:<commit-sha>`.

## Automatic rollback gate

Before changing production, the workflow downloads the exact currently deployed
Lambda ZIP from AWS and records its:

- `RevisionId`;
- `CodeSha256`;
- `LastModified`.

The code update uses the captured `RevisionId` as an optimistic concurrency
guard. This prevents the workflow from overwriting an unexpected concurrent
deployment.

After deployment the public gate checks:

- `/api/health`;
- `/api/services`;
- `/.well-known/agent-card.json`;
- `/openapi.json`;
- at least 24 services are present;
- `verify.basic` is present.

If code verification or a public smoke check fails, the workflow restores the
exact pre-deploy ZIP, waits for Lambda to become ready, verifies the restored
`CodeSha256`, and checks production health again.

The Actions run still finishes as failed after a successful rollback so the
failed release cannot look successful.

## First-time setup

1. Keep the OIDC provider and narrowly scoped Virginia IAM role above. The
   expected live trust policy is checked in at
   [`../infra/aws/agent-exchange-github-oidc-trust.json`](../infra/aws/agent-exchange-github-oidc-trust.json).
2. Add the four non-secret `AGENT_EXCHANGE_*` repository variables to
   `x-pact-pro/PDAO-Wallet`.
3. Optionally create the `agent-exchange-production` GitHub environment ahead
   of time and add deployment protection rules if desired.
4. Merge the monorepo migration after the complete Wallet CI succeeds. Because
   the migration changes `services/agent-exchange/`, the exact imported source
   is deployed automatically after merge and guarded production smoke checks.

If the OIDC variable or AWS trust is missing, the workflow fails closed before
any Lambda mutation.
