# Wallet signing and data-access review packet

Prepared against public main commit `9e54e31efcb3f2840ed158454b1216151afe8b9b`.
`request.json` selects 12 PDAO-owned files (3,392 lines), and
`scope-lock.json` pins every source hash and the exact request bytes. The
remote source commit is immutable; the dirty working checkout is not the
review input. Auth0 human login and existing Descope agents remain unchanged.

The requested scope follows local key custody, encrypted connection storage,
reviewed message/transaction and typed-data signing, WalletConnect session
binding, and wallet-backend ownership checks. Supporting SDKs, tests and API
Gateway deployment configuration are context. Provider internals, cryptographic
primitive analysis, PrivatePAY settlement, funded trading, store publication
and full-product certification are outside this request.

Exact-source CI `50820601800`, job `156841856491`, completed successfully:
127 client/backend test files, 1,942 passing tests and two skipped tests.
Selected suite counts and limitations are in `preflight-evidence.json`.
Skipped tests are not passes. Existing targeted reviews describe the input
mutation, pending-operation cancellation, revoked-session and owner-isolation
regressions. A provider audit still needs to assess the source independently.

## Provider access

The official Certora REST API guide states that AI Auditor supports any
programming language. Engine runs use prepaid balance, while classic Prover
uses its separate free-minute allowance. Access checks and estimates are free.
It also requires a client-identifying User-Agent: Python's default urllib
header can receive edge error 1010 before authentication is evaluated.

Using `PDAO-Wallet-Certora-Review/1.0` resolved that edge rejection on
2026-12-21. Both locally stored keys returned HTTP 200, `prover:access` only,
and engine balance `0.0000`. `/v2/jobs` confirms the separate router job
`5d8138ee-1b31-47c3-9657-665412f575be` succeeded and its result is ready.
The router proof is not the review requested in this packet.

The next credential must include `runs:create` and `runs:read`. Store it with
`/home/x-pact/.local/bin/pdao-certora-runs-key-setup`; no key belongs in this
packet, source control or chat. Then run:

```sh
python3 scripts/certora-wallet-review.py --estimate
```

The client sends only `/v2/access` and `/v2/ai-auditor-full-runs/estimate`.
It follows no redirects, prints no credential, and has no launch operation.
Responses are retained owner-only beneath
`/home/x-pact/.local/state/pdao-wallet/certora-wallet-core/`.
The owner has authorized free usage only. A nonzero quote requires separate
cost authorization; a zero-balance account is not evidence of free AI runs.

Official reference consulted through the browser:
`https://app.certora.com/docs/api-reference`.
No Certora-specific MCP tool is available in this session.

Status: prepared, no wallet/backend engine run submitted, no wallet/backend
Certora report or certificate issued.
