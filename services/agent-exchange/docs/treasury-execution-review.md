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
| `funding` | `maximumFeeLamports`, `maximumRentLamports` | Observe finalized balances after recorded source/payout slots, retaining seller principal, processing reserves and other conversion inputs/gas. Always returns an observation, not spending authority. |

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
SOL, owned WSOL and canonical Pump AMM volume-account refunds are bounded
together so a refund cannot conceal an extra debit. Other treasury token accounts must not lose tokens.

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
Signing keys and finalized receipts in those tests are disposable fixtures.
A separately captured public unsigned route is identified below; none of these
tests is funded Mainnet execution evidence.

Local validation on 2026-12-21 uses Node.js 24.23.0. The expanded service suite
passed 601 tests with one pre-existing skip, including no-charge reconciliation checks. The owner-process suite passed 16
tests; the recorded Pump route suite passed 25, including exhaustive nonzero
account-state-byte rejection. The six offline integration tests passed
with those suites on the exact candidate source tree (47 combined reported
tests). DynamoDB Local passed eleven scenarios plus the parent test (12 reported
tests). Existing Core Jupiter inspection/receipt checks, provider conformance
root lint and TypeScript checks passed. Focused funding/status/handler results are included in the
service totals and must not be added again. The official DynamoDB archive
matched its published SHA-256
`7a94eb65f81aee270738751a4e5e3e6a7ad02a5d25194f55b83e08ec2ba6342b`.

Before enabling treasury conversion, reconcile the historical ledger and current
spendable funds, verify the integrated owner command against the reconciled
backend, and complete a specifically approved funded conversion with its finalized PDAO
receipt. Cross-network LI.FI proceeds and private withdrawals still require
their own source and fee-wallet evidence. Unattended or cross-device treasury
execution additionally needs an atomic accounting/cutover protocol; a scan and
local file lock do not provide that property.

This component remains a review candidate until that integration is complete.
It is not a Certora report, a whole-wallet certificate, or a claim that treasury
automation is live. Production and the paused identity migration remain intact.

## Owner-local execution candidate

`scripts/treasury-convert.mjs` provides `review`, `execute` and `resume`. It uses
the existing Wallet Core mint verification, Jupiter intent parser, instruction
inspection and simulation. It chooses the provider-supported Metis v0 path and
the existing Wallet slippage ceiling; these are PDAO product choices, not
universal Jupiter requirements. Credentials are read from owner-only local files.
The API origin is fixed to `agents.pdaowallet.com`, Jupiter credentials are sent
only to `api.jup.ag`, redirects are refused, and RPC genesis is checked against
Mainnet. No new npm dependency or identity-provider setting is introduced.
The owner CLI runs on Linux and requires the system `flock` utility from
util-linux. It takes a nonblocking exclusive lock on the owner-only state
directory's open descriptor, retained by the Node process. The kernel releases
that lock on close or process death, including SIGKILL. No PID file is reclaimed
or lock inode unlinked. Use the same local state directory for every invocation;
older CLI processes must be stopped before upgrading.

Execution displays exact base-unit amounts, assets, minimum output, fees, rent,
message hash and funding observations. After the owner's confirmation it saves
the reviewed terms on the backend, repeats the funding observation and Core
simulation, and only then reads the owner key. The key reader accepts a local
32/64-byte JSON array or base58 export, validates its public owner, and clears
its owned byte buffers and parsed numeric array in `finally`. JavaScript string
copies and garbage-collected internals do not offer guaranteed memory erasure;
this is not a hardware-wallet isolation claim.

Signed bytes are fsynced to an owner-only local journal using an atomic
no-overwrite link. The backend must acknowledge those same bytes and the
exclusive signature before Jupiter receives them. Lost acknowledgements recover
by reading the same batch. A backend-only recovery restores a durable local
copy before acknowledgement or broadcast. Resume never reads a private key or
requests a fresh order. It checks the original finalized receipt before rebroadcasting the exact
saved bytes; an expired transaction with no receipt stays unresolved.

The new funding review independently verifies settled seller payouts using
finalized transaction evidence: original signature, treasury payer and token
source, payout recipient, USDC mint/decimals, settlement memo, exact source debit
and recipient credit. Incoming-payment verification deliberately remains bound
to the production treasury and is not reused for outgoing seller payouts.
Legacy, private-withdrawal, orphaned or ambiguous accounting is reported for
reconciliation and never becomes a fabricated zero liability. Balance reads use
Solana's documented `minContextSlot` at or after relevant receipts.

Strongly consistent DynamoDB scans are **not an atomic ledger snapshot**. The
CLI lock excludes concurrent processes only on the owner's configured local
state directory. This candidate does not solve cross-device treasury operation,
unrecorded liabilities or a payment whose accounting has not yet been written.
It must not be enabled as an unattended revenue sweeper. A reconciled treasury
cutover and end-to-end owner acceptance remain release gates; the local command
does not override them. No transaction was signed or broadcast by this work.
The existing production reconciliation API separately migrated 27 historical
paid rows on 2026-12-21, preserving their originals and journals: 2.84 USDC and
0.0001 SOL of recorded treasury revenue. One completed SOL job first recovered
its existing original quote link through a conditioned seven-action transaction,
after verifying the original finalized payment. No funds moved. The 91 no-charge
legacy rows remain unchanged in production pending this candidate's deployment.

Offline orchestration tests use a synthetic transfer with an injected inspection
boundary to exercise crash/retry ordering; the real Core inspector rejects that
transfer. Separate existing Core tests inspect recorded Jupiter routes and
simulations. These fixtures establish neither a funded USDC-to-PDAO execution
nor Solana Mainnet settlement. The service journal and funding verifier have
their own boundary and negative tests. Run `node --test
scripts/test-treasury-executor.mjs scripts/test-jupiter-pump-volume.mjs scripts/test-treasury-integration.mjs` from the root and the standard service suite
from `services/agent-exchange`; CI includes the owner-process tests.

The added offline integration suite combines the real owner executor, Core
inspection, funding calculation, reservation/preparation/signature/receipt
backend functions and fsynced local journal. It re-addresses the recorded
unsigned SOL/PDAO route and its RPC observations to a public deterministic
test seed. The resulting transaction, signature and receipt are synthetic.
Incoming-payment verification and chain observations remain fixture boundaries;
HTTP authentication and pinned production RPC/treasury configuration remain
covered separately by the service handler tests. No production configuration
accepts a test treasury to make this test possible.

Six integration tests cover the complete local success path, cancellation,
execution while another unsigned reservation retains its own input,
lost provider response with a new executor resuming the original signature,
changed simulation/source/funding before signing, and invalid receipt output,
slot or bytes followed by recovery. They confirm JSON boundary compatibility,
two inspections and funding reads, persisted signed bytes before submission,
and no replacement order or key access during finalized recovery. CI installs
the service's own locked dependencies alongside the root dependencies to test
both Solana client implementations together. This closes the offline module
integration gap; reconciled production API acceptance and a funded finalized
receipt are still separate release gates.

## Empty Pump AMM account retirement — owner command only

The official Jupiter order for the treasury's SOL/PDAO route closes its existing
Pump AMM user-volume accumulator. Core previously rejected that shape even when
this account contained no rewards or historical state. The owner command opts
into a narrowly checked retirement; the default Wallet inspector policy stays
unchanged. The refund is shown as `reclaimedAccountRentLamports` before consent
and must match the second inspection before the local key is requested.

The account must be the canonical Pump AMM PDA for the payer, owned by the exact
program, non-executable, exactly 137 bytes, with the expected discriminator and
user. Every byte of reward/cashback/history/reserved state must be zero. Its
read balance must equal the simulation's starting balance and its final balance
must be zero. The close CPI must contain the exact payer, PDA, event authority
and program, followed by the matching close event with zero reward/volume
counters. It also enumerates token accounts owned by the accumulator under both SPL
programs, across all mints: every account must have a known layout, the correct
owner and zero token balance. Nonzero cashback, unknown extensions, frozen
accounts or unavailable balance evidence stop retirement. Unknown layouts or
nonempty accounts remain unsupported. Native
accounting subtracts the verified refund before comparing the exact reviewed
input, preventing a one-lamport extra debit from hiding behind refunded rent.
The backend separately includes canonical volume-account debits in its native
spending ceiling, for both SOL and USDC conversions.

Solana Developer MCP did not supply the Pump account-closing contract; no
publisher Pump MCP was available. Primary fallback: Pump's published
[IDL](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/idl/pump_amm.json)
and [cashback documentation](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/PUMP_CASHBACK_README.md).
This is a restricted account/trace validation, not a new Pump contract audit.
The reads and simulation remain point-in-time evidence; they do not lock state
until execution or prove every provider behavior.

After the fix, a fresh official Jupiter MCP order passed Core inspection and
public Mainnet simulation at slot **484088495**, observed
**2026-12-21T05:43:06.332Z**, request
`01a2971f-fed1-720b-bbb5-62536f57a466`. Input was 100,000 lamports of SOL,
minimum output 186,325,373 PDAO base units, network-fee ceiling 5,091 lamports,
account-rent ceiling 2,945,800 lamports, and observed refund 682,375 lamports.
Message SHA-256:
`fd40dcff1ab88c42586e3dbe71b68881c0197be93ee596ebcce6c4bdbbf4c31f`.
**No key was accessed, transaction signed or transaction submitted.** This clears
the unsigned Core route-shape check only; historical-funds reconciliation and
a funded finalized conversion receipt remain outstanding. The captured fixture
uses an earlier real unsigned order with the same closure, for deterministic
positive and negative regression tests.

Additional cashback evidence: confirmed public reads at slots 484089697 and
484089698 returned one initialized classic token account with zero balance,
and no Token-2022 accounts for this accumulator. These were later reads, not
part of the earlier simulation bank. The final guard passed recorded replay.
A subsequent fresh quote request (`01a29724-bc50-709b-af91-27eaed6b3da6`) returned
HTTP 400 `Failed to get quotes`; it was not signed, submitted or automatically
retried. A fresh provider order is still required at execution time.

## Historical services with no charge

The existing administrator reconciliation endpoint now also recognizes a completed
first-party service whose original job and verified receipt establish no charge.
It requires the original zero-valued ledger amounts, absent quote and seller,
explicit null payment signature, matching service/input/result evidence, the
configured treasury and Mainnet network, and no paid or private receipt marker.
Nonzero atomic amounts and any attached payment/quote record prevent this path.
No chain transaction, payment slot or collected revenue is invented.

The Revenue replacement, unchanged completed Job and Receipt conditions, original
row journal and absence of an existing revenue allocation are one DynamoDB
transaction. Previously absent monetary and quote fields are conditioned too.
The payment/quote scans are consistent observations, not collection-wide locks;
the normal payment endpoint returns the existing receipt for an already completed
job before claiming a payment. This path does not permit a completed service to
acquire a new paid quote. A zero-value source cannot fund a conversion.

Tests cover paid/private/mismatched receipts, integer-unit liabilities, missing
evidence, unavailable scans, concurrent reconciliation, changed fee/quote fields,
lost acknowledgements, HTTP admin authorization and real DynamoDB conditions.
A restricted local clone of the 91 observed no-charge legacy jobs and receipts
passed all 91 previews, 91 local reconciliations and 91 idempotent replays. This
used captured original evidence; no production record was modified by that test.
The 27 paid records were separately reconciled using original payment evidence.

## Review corrections

An unsigned reservation now retains its conversion input without demanding a
nonexistent execution fee budget. Once another batch is prepared or signed,
its reviewed fee and rent ceilings are retained; missing ceilings still require
reconciliation. Funding is rechecked after preparation and before local signing.
This removes the deadlock between two reservations without releasing their
principal or treating a balance observation as cross-device spending authority.

Process tests kill the lock holder with SIGKILL, race two successors, require
exactly one owner, and verify that the original journal survives. A separate
test confirms that `mkdir` with mode 0700 under umask 022 creates mode 0700;
umask removes permission bits and cannot add group/world access. Existing
insecure directories and symlinks remain rejected, without silently chmodding
them. The util-linux `flock(1)` descriptor interface is the lock contract.
