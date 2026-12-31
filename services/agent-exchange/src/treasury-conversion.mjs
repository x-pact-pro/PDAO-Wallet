import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { buildRevenueRecord } from "./revenue.mjs";

// Five source checks and two exclusive claims per source, plus the batch Put.
// DynamoDB permits at most 100 actions in one transaction: 14 * 7 + 1 = 99.
export const MAX_CONVERSION_SOURCES = 14;
const U64_MAX = (1n << 64n) - 1n;
const SOL_MINT = "So11111111111111111111111111111111111111112";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pick = (value, fields) => Object.fromEntries(fields.map(field => [field, value[field] ?? null]));
const fail = (code, message, statusCode = 409) => {
  throw Object.assign(new Error(message), { code, statusCode });
};
const moneyFields = ["accountingVersion", "accountingStatus", "revenueClass", "jobId", "service", "quoteId",
  "network", "asset", "decimals", "mint", "treasury", "grossAmountBaseUnits", "protocolFeeBaseUnits",
  "processingFeeBaseUnits", "privatePayFeeBaseUnits", "treasuryRevenueBaseUnits", "sellerNetBaseUnits",
  "buyerAmountBaseUnits", "paymentMode", "paymentSignature", "seller_agent_id"];
const quoteBindingFields = ["quote_id", "job_id", "currency", "network", "mint", "treasuryOwner", "recipient",
  "treasuryTokenAccount", "amountAtomic", "amount", "paymentReference", "expected_payer", "distribution",
  "created_at", "issued_at", "payment_mode", "gross_amount", "gross_amount_base_units",
  "platform_fee_bps", "platform_fee_amount", "platform_fee_base_units", "processing_fee_bps",
  "processing_fee_amount", "processing_fee_base_units", "privatepay_fee_bps", "privatepay_fee_amount",
  "privatepay_fee_base_units", "seller_net_amount", "seller_net_amount_base_units"];

function units(value) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > U64_MAX)
    fail("TREASURY_SOURCE_INVALID", "Revenue must contain exact atomic amounts.");
  return BigInt(value);
}

function requestTerms(body, config) {
  if (!body || Array.isArray(body) || typeof body !== "object" ||
      Object.keys(body).sort().join(",") !== "idempotencyKey,sourceIds" ||
      typeof body.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(body.idempotencyKey) ||
      !Array.isArray(body.sourceIds) || body.sourceIds.length < 1 || body.sourceIds.length > MAX_CONVERSION_SOURCES ||
      body.sourceIds.some(id => typeof id !== "string" || !/^rev_[A-Za-z0-9_-]{1,200}$/.test(id)) ||
      new Set(body.sourceIds).size !== body.sourceIds.length)
    fail("TREASURY_REQUEST_INVALID", `Provide a unique idempotency key and 1–${MAX_CONVERSION_SOURCES} revenue IDs.`, 400);
  const sourceIds = [...body.sourceIds].sort();
  const terms = { treasury: config.treasury, destination: config.treasury, outputMint: config.pdaoMint,
    network: "solana-mainnet-beta", sourceIds };
  return { ...terms, id: `treasury_conversion_${hash([config.treasury, body.idempotencyKey])}`,
    requestDigest: hash(terms) };
}

function replay(existing, terms) {
  if (existing.kind !== "treasury_conversion_batch" || existing.requestDigest !== terms.requestDigest)
    fail("TREASURY_IDEMPOTENCY_CONFLICT", "This idempotency key belongs to a different conversion batch.");
  return { replay: true, batch: existing };
}

export async function reconcileTreasurySource({ storage, config, verifyPayment, id, recordOverride }) {
  const record = recordOverride ?? await storage.get("Revenue", id);
  if (!record || record.accountingVersion !== 2 || record.accountingStatus !== "balanced")
    fail("TREASURY_SOURCE_RECONCILIATION_REQUIRED", "This revenue source requires receipt reconciliation.");
  if (record.paymentMode !== "direct")
    fail("TREASURY_PRIVATE_SOURCE_RECONCILIATION_REQUIRED", "Private proceeds require a verified public withdrawal before a public swap.");
  const value = units(record.treasuryRevenueBaseUnits);
  if (value === 0n) fail("TREASURY_SOURCE_INVALID", "A zero-revenue source cannot fund a conversion.");
  if (record.id !== id || id !== `rev_${record.jobId}` || !record.quoteId ||
      !/^[1-9A-HJ-NP-Za-km-z]{64,128}$/.test(record.paymentSignature || ""))
    fail("TREASURY_SOURCE_INVALID", "The revenue source lacks its original payment identity.");
  const paymentId = `payment_${record.paymentSignature}`;
  const [job, quote, payment] = await Promise.all([
    storage.get("Jobs", record.jobId), storage.get("Quotes", record.quoteId), storage.get("Payments", paymentId),
  ]);
  if (job?.id !== record.jobId || job.status !== "completed" || job.quote_id !== record.quoteId || !job.receipt_id ||
      quote?.quote_id !== record.quoteId || quote.job_id !== job.id || quote.payment_mode === "privatepay" ||
      payment?.job_id !== job.id || payment.signature !== record.paymentSignature)
    fail("TREASURY_SOURCE_INVALID", "The completed job, quote and original payment do not match.");
  const receipt = await storage.get("Receipts", job.receipt_id);
  if (receipt?.receipt_id !== job.receipt_id || receipt.job_id !== job.id || receipt.status !== "VERIFIED" ||
      receipt.payment_signature !== record.paymentSignature || receipt.payment_mode === "privatepay")
    fail("TREASURY_SOURCE_INVALID", "The service receipt does not match the original payment.");
  const expected = buildRevenueRecord({ job, quote,
    payment: { signature: record.paymentSignature, currency: quote.currency, amount: quote.amount },
    treasury: config.treasury, usdcMint: config.usdcMint });
  if (!isDeepStrictEqual(pick(record, moneyFields), pick(expected, moneyFields)))
    fail("TREASURY_SOURCE_INVALID", "Recorded revenue differs from its server-side quote.");
  let verification;
  try { verification = await verifyPayment(config, { signature: record.paymentSignature }, quote); }
  catch { fail("TREASURY_RECEIPT_UNAVAILABLE", "The original payment could not be reconciled. Retry the same batch key.", 503); }
  if (verification?.ok !== true) {
    if (verification?.transient) fail("TREASURY_RECEIPT_UNAVAILABLE", "Finalized payment evidence is temporarily unavailable. Retry the same batch key.", 503);
    fail("TREASURY_RECEIPT_INVALID", "The original finalized payment does not satisfy the quote.");
  }
  // Exact snapshots are checked again in the same transaction as all claims.
  const checks = [
    { collection: "Revenue", id, expected: pick(record, moneyFields) },
    { collection: "Jobs", id: job.id, expected: pick(job, ["id", "status", "quote_id", "receipt_id", "seller_agent_id", "service_id", "platform_fee_bps"]) },
    { collection: "Quotes", id: quote.quote_id, expected: { ...Object.fromEntries(Object.entries(quote).filter(([, value]) => value !== undefined)),
      ...pick(quote, quoteBindingFields) } },
    { collection: "Payments", id: paymentId, expected: pick(payment, ["job_id", "signature"]) },
    { collection: "Receipts", id: receipt.receipt_id, expected: pick(receipt, ["receipt_id", "job_id", "status", "payment_signature", "payment_mode"]) },
  ];
  return { checks, verification, source: { id, jobId: job.id, quoteId: quote.quote_id, receiptId: receipt.receipt_id,
    paymentSignature: record.paymentSignature, treasuryRevenueBaseUnits: value.toString(),
    sellerNetBaseUnits: record.sellerNetBaseUnits, processingFeeBaseUnits: record.processingFeeBaseUnits,
    buyerAmountBaseUnits: record.buyerAmountBaseUnits, asset: record.asset, mint: record.mint,
    network: record.network, treasury: record.treasury, paymentSlot: verification.slot ?? null } };
}

/** Reserves project revenue only. It never supplies signing authority or sends funds. */
export async function reserveTreasuryConversion({ storage, config, verifyPayment, body, now = Date.now }) {
  const terms = requestTerms(body, config);
  const previous = await storage.get("Registry", terms.id);
  if (previous) return replay(previous, terms);
  if (typeof storage.reserveTreasuryConversion !== "function")
    fail("TREASURY_STORAGE_UNAVAILABLE", "Atomic treasury reservation storage is unavailable.", 503);
  const reconciled = await Promise.all(terms.sourceIds.map(id => reconcileTreasurySource({ storage, config, verifyPayment, id })));
  const sources = reconciled.map(item => item.source);
  const first = sources[0];
  if (sources.some(source => source.asset !== first.asset || source.mint !== first.mint ||
      source.network !== first.network || source.treasury !== first.treasury) ||
      new Set(sources.map(source => source.paymentSignature)).size !== sources.length)
    fail("TREASURY_SOURCE_CONFLICT", "A batch must use distinct payments in the same treasury, network and asset.");
  const total = sources.reduce((sum, source) => sum + units(source.treasuryRevenueBaseUnits), 0n);
  if (total > U64_MAX) fail("TREASURY_AMOUNT_TOO_LARGE", "Split this batch into amounts supported by the settlement asset.");
  const batch = { ...terms, kind: "treasury_conversion_batch", version: 1, state: "reserved",
    asset: first.asset, inputMint: first.asset === "SOL" ? SOL_MINT : first.mint,
    inputAmountBaseUnits: total.toString(), sources, createdAt: new Date(now()).toISOString(),
    signingAuthorized: false, execution: "not_started" };
  const claims = sources.flatMap(source => [
    { id: `treasury_revenue_claim_${hash(source.id)}`, kind: "treasury_conversion_source_claim", batchId: batch.id, sourceId: source.id },
    { id: `treasury_payment_claim_${hash([source.network, source.paymentSignature])}`, kind: "treasury_conversion_payment_claim", batchId: batch.id, sourceId: source.id },
  ]);
  try {
    await storage.reserveTreasuryConversion({ batch, checks: reconciled.flatMap(item => item.checks), claims });
    return { replay: false, batch };
  } catch (error) {
    // A timeout can occur after the atomic write committed. Resolve that key,
    // never allocate a replacement reservation or release its source claims.
    const existing = await storage.get("Registry", terms.id);
    if (existing) return replay(existing, terms);
    const conditionFailed = error.name === "ConditionalCheckFailedException" ||
      error.name === "TransactionCanceledException" && Array.isArray(error.CancellationReasons) &&
      error.CancellationReasons.some(reason => reason?.Code === "ConditionalCheckFailed");
    if (conditionFailed)
      fail("TREASURY_RESERVATION_CONFLICT", "A source changed or belongs to another conversion batch.");
    fail("TREASURY_STORAGE_UNAVAILABLE", "Reservation outcome is unavailable. Retry the same batch key.", 503);
  }
}

export function matchesTreasurySnapshot(record, expected) {
  return !!record && Object.entries(expected).every(([key, value]) => isDeepStrictEqual(record[key] ?? null, value));
}

export function treasurySnapshotCondition({ collection, id, expected }, table) {
    const names = { "#id": "id" }, values = {};
    const clauses = ["attribute_exists(#id)"];
    Object.entries(expected).forEach(([key, value], index) => {
      const name = `#f${index}`, token = `:v${index}`;
      names[name] = key; values[token] = value;
      clauses.push(value === null ? `(attribute_not_exists(${name}) OR ${name} = ${token})` : `${name} = ${token}`);
    });
    return { TableName: table(collection), Key: { id }, ConditionExpression: clauses.join(" AND "),
      ExpressionAttributeNames: names, ExpressionAttributeValues: values };
}

/** SDK input is shared by the production store and real DynamoDB-local tests. */
export function treasuryReservationTransaction({ batch, checks, claims }, table) {
  const put = item => ({ Put: { TableName: table("Registry"), Item: item, ConditionExpression: "attribute_not_exists(id)" } });
  return { TransactItems: [put(batch), ...checks.map(check => ({ ConditionCheck: treasurySnapshotCondition(check, table) })), ...claims.map(put)] };
}
