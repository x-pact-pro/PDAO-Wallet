import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { buildRevenueRecord } from "./revenue.mjs";
import { reconcileTreasurySource, treasurySnapshotCondition } from "./treasury-conversion.mjs";
import { digest } from "./canonical.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (code, message, statusCode = 409) => {
  throw Object.assign(new Error(message), { code, statusCode });
};
const required = () => fail("TREASURY_LEGACY_EVIDENCE_REQUIRED", "The original job and receipt must establish the charge, with matching quote and payment evidence for paid services.");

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

const legacyMoney = ["grossAmount", "buyerAmount", "providerAmount", "treasuryRevenueAmount", "protocolFee",
  "platformFeeAmount", "processingFeeAmount", "privatePayFeeAmount", "networkFeeLamports", "sellerNetAmount"];
const receiptMoney = ["amount", "gross_amount", "buyer_amount", "platform_fee_amount", "processing_fee_amount",
  "privatepay_fee_amount", "private_dao_revenue_amount", "network_fee_lamports", "seller_net_amount"];
const legacyAtomicMoney = ["grossAmountBaseUnits", "buyerAmountBaseUnits", "protocolFeeBaseUnits", "processingFeeBaseUnits",
  "privatePayFeeBaseUnits", "treasuryRevenueBaseUnits", "sellerNetBaseUnits", "networkFeeBaseUnits"];
const receiptAtomicMoney = ["amountAtomic", "amount_base_units", "gross_amount_base_units", "buyer_amount_base_units",
  "platform_fee_base_units", "processing_fee_base_units", "privatepay_fee_base_units",
  "private_dao_revenue_base_units", "network_fee_base_units", "seller_net_amount_base_units"];
const absentOrZero = value => value == null || value === 0;
const absentOrAtomicZero = value => absentOrZero(value) || value === "0";
const snapshot = (value, fields) => ({ ...value, ...Object.fromEntries(fields.map(key => [key, value[key] ?? null])) });

/** A completed first-party service receipt can prove no charge; it never proves a paid transfer. */
async function noChargeEvidence({ storage, config, original, job, now }) {
  if (!job || job.id !== original.jobId || job.status !== "completed" || !job.receipt_id || job.quote_id != null ||
      job.seller_agent_id != null || original.seller_agent_id != null || original.quoteId != null ||
      original.paymentSignature !== null || original.asset !== "USDC" || original.service !== job.service_id ||
      original.grossAmount !== 0 || original.providerAmount !== 0 || original.protocolFee !== 0 ||
      !legacyMoney.every(field => absentOrZero(original[field])) ||
      !legacyAtomicMoney.every(field => absentOrAtomicZero(original[field])) ||
      ![undefined, null, "direct"].includes(job.payment_mode) || ![undefined, null, "direct"].includes(original.paymentMode) ||
      original.network != null && original.network !== "solana-mainnet-beta" ||
      original.mint != null && original.mint !== config.usdcMint ||
      original.revenueClass != null && original.revenueClass !== "first_party_service" ||
      original.treasury != null && original.treasury !== config.treasury) required();
  const receipt = await storage.get("Receipts", job.receipt_id);
  if (!receipt || receipt.receipt_id !== job.receipt_id || receipt.job_id !== job.id || receipt.service !== job.service_id ||
      receipt.status !== "VERIFIED" || receipt.amount !== 0 || receipt.asset !== null || receipt.payment_signature !== null ||
      receipt.seller_agent_id != null || ![undefined, null, "direct"].includes(receipt.payment_mode) ||
      receipt.revenue_class != null && receipt.revenue_class !== "first_party_service" ||
      receipt.payment_network != null && receipt.payment_network !== "solana-mainnet-beta" ||
      receipt.network !== "solana-mainnet-beta" || receipt.treasury !== config.treasury ||
      !receiptMoney.every(field => absentOrZero(receipt[field])) ||
      !receiptAtomicMoney.every(field => absentOrAtomicZero(receipt[field])) || !job.result ||
      !/^[a-f0-9]{64}$/.test(job.input_hash) || receipt.input_hash !== job.input_hash ||
      receipt.result_hash !== digest(job.result) || receipt.evidence_hash !== receipt.result_hash) required();
  // These consistent reads diagnose old conflicting claims. The atomic write
  // also conditions the completed job's absent quote and unchanged receipt.
  // submitPayment returns that receipt for a completed job, before claiming payment.
  let payments, quotes;
  try {
    [payments, quotes] = await Promise.all([storage.list("Payments", { consistentRead: true }),
      storage.list("Quotes", { consistentRead: true })]);
    if (!Array.isArray(payments) || !Array.isArray(quotes)) throw Error();
  } catch { fail("TREASURY_STORAGE_UNAVAILABLE", "Original payment and quote evidence is temporarily unavailable.", 503); }
  if (payments.some(row => row.job_id === job.id) || quotes.some(row => row.job_id === job.id)) required();
  const record = buildRevenueRecord({ job, payment: { amount: 0, currency: "USDC", feeLamports: 0 },
    treasury: config.treasury, usdcMint: config.usdcMint, timestamp: original.timestamp ?? new Date(now()).toISOString() });
  const checks = [
    { collection: "Revenue", id: original.id, expected: snapshot(original, [...legacyMoney, ...legacyAtomicMoney, "accountingVersion", "accountingStatus",
      "quoteId", "paymentMode", "treasury", "seller_agent_id", "network", "mint", "revenueClass"]) },
    { collection: "Jobs", id: job.id, expected: snapshot(job, ["quote_id", "seller_agent_id", "payment_mode"]) },
    { collection: "Receipts", id: receipt.receipt_id, expected: snapshot(receipt, [...receiptMoney, ...receiptAtomicMoney,
      "seller_agent_id", "payment_mode", "payment_network", "revenue_class"]) },
  ];
  return { record, checks, receiptId: receipt.receipt_id };
}

async function applyReconciliation({ storage, config, sourceId, journalId, record, journal, checks, absentIds, commit }) {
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
  if (!job?.quote_id) {
    const proof = await noChargeEvidence({ storage, config, original, job, now });
    const journal = { id: journalId, kind: "treasury_revenue_reconciliation", version: 1,
      sourceId, original, record: proof.record, reconciledAt: new Date(now()).toISOString(), paymentSlot: null,
      evidence: { kind: "no_charge_completed_service", receiptId: proof.receiptId } };
    return applyReconciliation({ storage, config, sourceId, journalId, record: proof.record, journal,
      checks: proof.checks, absentIds: [`treasury_revenue_claim_${hash(sourceId)}`], commit });
  }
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
  return applyReconciliation({ storage, config, sourceId, journalId, record, journal, checks, absentIds, commit });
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
