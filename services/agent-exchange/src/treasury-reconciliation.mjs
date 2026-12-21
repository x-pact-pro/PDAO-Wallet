import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { buildRevenueRecord } from "./revenue.mjs";
import { reconcileTreasurySource, treasurySnapshotCondition } from "./treasury-conversion.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (code, message, statusCode = 409) => {
  throw Object.assign(new Error(message), { code, statusCode });
};
const required = () => fail("TREASURY_LEGACY_EVIDENCE_REQUIRED", "The original paid job, quote, payment claim and receipt are required.");

async function recovery(storage, sourceId, journalId, config) {
  const journal = await storage.get("Registry", journalId);
  if (!journal) return null;
  const record = await storage.get("Revenue", sourceId);
  if (journal.kind !== "treasury_revenue_reconciliation" || journal.sourceId !== sourceId ||
      record?.treasury !== config.treasury || record?.asset === "USDC" && record.mint !== config.usdcMint ||
      !isDeepStrictEqual(record, journal.record))
    fail("TREASURY_RECONCILIATION_CONFLICT", "The reconciled revenue differs from its immutable reconciliation record.");
  return { replay: true, record, reconciliationId: journalId };
}

/** Reconstruct one legacy ledger entry from original evidence; never infer income from a balance. */
export async function reconcileLegacyTreasuryRevenue({ storage, config, verifyPayment, body, now = Date.now, commit = true }) {
  if (!body || Array.isArray(body) || Object.keys(body).join(",") !== "sourceId" ||
      typeof body.sourceId !== "string" || !/^rev_[A-Za-z0-9_-]{1,200}$/.test(body.sourceId))
    fail("TREASURY_REQUEST_INVALID", "Provide one original revenue source ID.", 400);
  const sourceId = body.sourceId;
  const journalId = `treasury_reconciliation_${hash(sourceId)}`;
  const previous = await recovery(storage, sourceId, journalId, config);
  if (previous) return previous;
  const original = await storage.get("Revenue", sourceId);
  if (original?.accountingVersion === 2) {
    const committed = await recovery(storage, sourceId, journalId, config);
    if (committed) return committed;
  }
  if (!original || original.id !== sourceId || sourceId !== `rev_${original.jobId}` ||
      original.accountingVersion != null || original.accountingStatus != null) required();
  if (typeof storage.reconcileTreasuryRevenue !== "function")
    fail("TREASURY_STORAGE_UNAVAILABLE", "Atomic revenue reconciliation is unavailable.", 503);
  const job = await storage.get("Jobs", original.jobId);
  if (!job?.quote_id || !job.receipt_id || job.id !== original.jobId || job.status !== "completed") required();
  const [quote, receipt] = await Promise.all([
    storage.get("Quotes", job.quote_id), storage.get("Receipts", job.receipt_id),
  ]);
  if (!quote || !receipt?.payment_signature || quote.payment_mode === "privatepay" ||
      receipt.payment_mode === "privatepay" || original.paymentMode === "privatepay" ||
      original.paymentSignature && original.paymentSignature !== receipt.payment_signature ||
      original.quoteId && original.quoteId !== job.quote_id ||
      original.asset && original.asset !== quote.currency ||
      original.treasury && original.treasury !== config.treasury ||
      original.seller_agent_id != null && original.seller_agent_id !== job.seller_agent_id) required();
  // External proceeds cannot be reconstructed using today's fee defaults.
  if (job.seller_agent_id && ["gross_amount", "platform_fee", "processing_fee", "seller_net_amount"].some(field => {
    const atomic = `${field}_base_units`;
    const decimal = field.endsWith("amount") ? field : `${field}_amount`;
    return quote[atomic] == null && quote[decimal] == null;
  })) required();
  let record;
  try {
    record = buildRevenueRecord({ job, quote, treasury: config.treasury, usdcMint: config.usdcMint,
      payment: { signature: receipt.payment_signature, currency: quote.currency, amount: quote.amount },
      timestamp: original.timestamp ?? new Date(now()).toISOString() });
  } catch { required(); }
  const proof = await reconcileTreasurySource({ storage, config, verifyPayment, id: sourceId, recordOverride: record });
  // Network fees are recorded only from the same finalized transaction evidence.
  const networkFee = proof.verification.feeLamports;
  if (!Number.isSafeInteger(networkFee) || networkFee < 0 ||
      !Number.isSafeInteger(proof.source.paymentSlot) || proof.source.paymentSlot < 0)
    fail("TREASURY_LEGACY_EVIDENCE_REQUIRED", "The finalized transaction slot or fee is missing or inexact.");
  record.networkFeeLamports = networkFee;
  record.networkFeeBaseUnits = String(networkFee);
  const reconciledAt = new Date(now()).toISOString();
  const journal = { id: journalId, kind: "treasury_revenue_reconciliation", version: 1,
    sourceId, original, record, reconciledAt, paymentSlot: proof.source.paymentSlot };
  const checks = proof.checks.map(check => check.collection === "Revenue"
    ? { ...check, expected: { ...original, accountingVersion: null, accountingStatus: null,
      paymentSignature: original.paymentSignature ?? null, quoteId: original.quoteId ?? null,
      paymentMode: original.paymentMode ?? null, treasury: original.treasury ?? null,
      asset: original.asset ?? null, seller_agent_id: original.seller_agent_id ?? null } }
    : check);
  const absentIds = [`treasury_revenue_claim_${hash(sourceId)}`,
    `treasury_payment_claim_${hash([record.network, record.paymentSignature])}`];
  if (!commit) return { replay: false, preview: true, record, reconciliationId: journalId };
  try {
    await storage.reconcileTreasuryRevenue({ record, journal, checks, absentIds });
    return { replay: false, record, reconciliationId: journalId };
  } catch (error) {
    const committed = await recovery(storage, sourceId, journalId, config);
    if (committed) return committed;
    if (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException" &&
        error.CancellationReasons?.some(reason => reason?.Code === "ConditionalCheckFailed"))
      fail("TREASURY_RECONCILIATION_CONFLICT", "The source changed or has already been allocated.");
    fail("TREASURY_STORAGE_UNAVAILABLE", "Reconciliation outcome is unavailable. Retry the same source ID.", 503);
  }
}

export function treasuryReconciliationTransaction({ record, journal, checks, absentIds }, table) {
  return { TransactItems: [
    ...checks.map(check => {
      const condition = treasurySnapshotCondition(check, table);
      if (check.collection !== "Revenue") return { ConditionCheck: condition };
      const { Key: _key, ...put } = condition;
      return { Put: { ...put, Item: record } };
    }),
    { Put: { TableName: table("Registry"), Item: journal, ConditionExpression: "attribute_not_exists(id)" } },
    ...absentIds.map(id => ({ ConditionCheck: { TableName: table("Registry"), Key: { id },
      ConditionExpression: "attribute_not_exists(id)" } })),
  ] };
}
