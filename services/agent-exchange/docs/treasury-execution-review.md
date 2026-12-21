# Treasury execution journal and finalized receipts

This change adds the durable journal between a reserved project-revenue batch
and an independently observed PDAO conversion receipt. A lost response must not
cause another transaction to be signed, or permit one signature to be attributed
to two batches. It is an administration-only backend component. It does not
sign, submit, grant spending authority, or start automatic conversion.

## API and recovery

The existing `x-pdao-admin-smoke` credential protects these POST routes under
`/api/treasury/conversions/<batchId>/`. Anonymous requests and unrelated identity
tokens receive 404. Auth0 human login and Descope agent authorization are unchanged.

| Action | Exact request fields | Result |
| --- | --- | --- |
| `prepare` | `requestId`, `transactionBase64`, `lastValidBlockHeight`, `minimumOutputBaseUnits`, `maximumFeeLamports`, `maximumRentLamports`, `expiresAt` | Revalidate each reserved payment and atomically save its unsigned message and reviewed terms. |
| `signed` | `signedTransactionBase64` | Validate the owner's signature over the exact saved message; persist its bytes and exclusive signature claim atomically. |
| `finalize` | Empty object | Read the original signature from finalized Solana RPC and verify its conversion evidence. |

Atomic amount, fee and block-height fields are decimal integer strings.
`expiresAt` is a safe integer Unix timestamp in milliseconds. The quote's
minimum output must be positive. The input, destination, assets, network and
source IDs come from the existing reservation, never from these requests.

A first transition returns 201; an identical replay returns 200. GET of the
existing batch returns its durable state. `signingAuthorized` remains false:
recording bytes is not a substitute for the owner's local route review and
approval. No private key is received by these endpoints.

The unsigned state may be refreshed after its review expires, provided no
signature has been persisted. Once signed, the original message, signature and
bytes stay bound to this batch even after a timeout or expiry. Resume that
transaction; do not request a replacement quote. This change deliberately has
no automatic claim release or replacement transaction. A finalized failure
records zero conversion input/output and the observed network fee, preserving
all evidence for explicit reconciliation.

An expired unsigned review may still exist in an owner's local process. That
process must confirm persistence of its signed bytes before it can broadcast.
It must never broadcast a signature rejected by this journal or whose storage
acknowledgement remains unresolved.

## Evidence and atomicity

Preparation reconstructs the source accounting and rechecks original finalized
payments. Its write conditions the original batch and the five snapshots per
source. The 14-source maximum fits 71 DynamoDB actions. Signature persistence
uses two actions: conditional batch replacement and an exclusive signature claim.
The claim has no TTL. A failed or ambiguous acknowledgement is resolved through
a consistent read of the original batch; raw storage errors are not reflected.

Finalization requires the exact signed wire, one treasury fee-payer signature,
and a successful finalized transaction at or after all source-payment slots.
It binds Jupiter's encoded ExactIn amount and output floor to the reservation,
canonical USDC/WSOL input account, and canonical treasury PDAO Token-2022 account.
The PDAO credit and USDC debit use exact token-balance strings. SOL input comes
from the encoded route; native deltas include fees, rent and refunds. Native
SOL and owned WSOL are bounded together so an unwrap refund cannot conceal an
extra debit. Other treasury token accounts must not lose tokens.

RPC unavailability, incomplete metadata, inconsistent owner/mint/program,
insufficient output or mismatched bytes leave the batch signed and unresolved.
Neither a provider success response nor a submitted signature alone is a final
conversion receipt. The saved fee/rent ceilings describe the owner's reviewed
budget, not a universal provider limit or a proof of all instruction semantics.

## Provider contract

The publisher-operated Jupiter MCP exposes `swap_get_order` and
`swap_execute_order`: obtain an order and request ID, sign its transaction, then
submit those same signed bytes with that ID. Its documented optional router and
transaction-version selection supports a wallet-paid Metis v0 route. This
journal contains no HTTP submission client and does not invent provider statuses.

The MCP does not expose Jupiter's binary instruction IDL. Receipt parsing uses
the four existing ExactIn layouts recorded in Wallet Core's
`src/lib/jupiterRoute.ts`, whose source reference is Jupiter's deployed IDL
account `C88XWfp26heEmDkmfSzeXP7Fd7GQJ2j9dDTUsyiZbUTa`. A successful on-chain
execution establishes that Jupiter decoded its route plan. This small receipt
parser is **not** a substitute for Core's pre-signing instruction inspection,
lookup resolution and simulation.

Solana Developer MCP supplied finalized transaction/status and retry semantics.
An RPC timeout or expired blockhash alone does not establish that a prior signed
transaction never landed. AWS's documentation establishes atomic DynamoDB
transactions; the production adapter is exercised against official DynamoDB
Local 3.3.2 with dummy credentials on loopback.

## Verification and remaining execution work

Focused tests cover immutable message binding, standard signature validation,
unsigned refresh, duplicate/competing requests, source changes, exclusive
signature claims, lost acknowledgements, finalized success/failure, atomic
amounts, SOL/WSOL refunds, extra USDC debit, receipt timing, invalid metadata,
RPC/storage redaction and administrative access. DynamoDB Local tests exercise
actual conditional expressions, nested values and competing signature claims.
All wallet keys and receipts in those tests are disposable fixtures. They are
not funded Mainnet execution evidence.

Local validation on 2026-12-21 with Node.js 24.23.0: 49 focused tests passed
(47 journal tests and two handler tests); the service suite passed 503 tests
with one pre-existing skip. DynamoDB Local passed nine scenarios plus the parent
test (10 reported tests). These counts overlap and must not be added together.
Provider conformance and syntax checks passed. The official DynamoDB archive
matched its published SHA-256
`7a94eb65f81aee270738751a4e5e3e6a7ad02a5d25194f55b83e08ec2ba6342b`.

Before enabling the owner execution command, complete the following:

- Reconcile available funds, retained processing costs, seller obligations,
  legacy records and other active batches without treating historical revenue
  as a current balance or treating a non-snapshot scan as spending authority.
- Reuse the reviewed Core transaction inspection and simulation in the local
  signer, with exact review/approval binding and private-key buffer cleanup.
- Persist the signed transaction before submission and implement original-byte
  recovery across process restarts and ambiguous network responses.
- Complete a specifically approved funded conversion and retain its verified
  finalized PDAO receipt. Cross-network LI.FI proceeds and private withdrawals
  still require their own source and fee-wallet evidence.

This component remains a review candidate until that integration is complete.
It is not a Certora report, a whole-wallet certificate, or a claim that treasury
automation is live. Production and the paused identity migration remain intact.
