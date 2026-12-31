import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStore } from "../src/storage.mjs";
import { reconcileLegacyTreasuryRevenue, treasuryReconciliationTransaction } from "../src/treasury-reconciliation.mjs";
import { reserveTreasuryConversion } from "../src/treasury-conversion.mjs";
import { config, clock, source } from "./fixtures/treasury-source.mjs";

const verified = async () => ({ ok: true, slot: 1234, feeLamports: 5000 });
const reconcile = (storage, id, options = {}) => reconcileLegacyTreasuryRevenue({ storage, config,
  verifyPayment: verified, body: { sourceId: id }, now: () => clock, ...options });
async function legacy(storage, options = {}) {
  const f = await source(storage, 1, options);
  const original = { id: f.record.id, jobId: f.job.id, asset: f.record.asset,
    paymentSignature: f.signature, timestamp: f.record.timestamp, protocolFee: 0 };
  await storage.put("Revenue", original.id, original);
  return { ...f, original };
}

test("preview verifies the original payment without changing either table", async () => {
  const storage = new MemoryStore(), f = await legacy(storage);
  const result = await reconcile(storage, f.record.id, { commit: false });
  assert.equal(result.preview, true);
  assert.equal(result.record.treasuryRevenueBaseUnits, "1000000");
  assert.deepEqual(await storage.get("Revenue", f.record.id), f.original);
  assert.equal((await storage.list("Registry")).length, 0);
});

test("legacy first-party proceeds are reconstructed from original evidence and become reservable once", async () => {
  const storage = new MemoryStore(), f = await legacy(storage);
  let checkedQuote;
  const r = await reconcile(storage, f.record.id, { verifyPayment: async (_config, payment, quote) => {
    assert.equal(payment.signature, f.signature); checkedQuote = quote; return verified();
  } });
  assert.deepEqual(checkedQuote, f.quote);
  assert.equal(r.replay, false);
  assert.deepEqual(r.record, f.record);
  assert.deepEqual((await storage.get("Registry", r.reconciliationId)).original, f.original);
  assert.equal((await storage.list("Revenue")).length, 1);
  const reserved = await reserveTreasuryConversion({ storage, config, verifyPayment: verified,
    body: { idempotencyKey: "reconciled_batch_001", sourceIds: [f.record.id] } });
  assert.equal(reserved.batch.inputAmountBaseUnits, "1000000");
  const replay = await reconcile(storage, f.record.id, { verifyPayment() { throw Error("must not fetch again"); } });
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.record, f.record);
});

for (const [label, options, expected] of [["seller proceeds", { external: true }, "100000"],
  ["one lamport", { asset: "SOL", gross: "1" }, "1"],
  ["large exact amount", { gross: "9007199254740993" }, "9007199254740993"]])
  test(`${label} remains exact and isolates liabilities during reconciliation`, async () => {
    const storage = new MemoryStore(), f = await legacy(storage, options);
    const result = await reconcile(storage, f.record.id);
    assert.equal(result.record.treasuryRevenueBaseUnits, expected);
    assert.equal(result.record.sellerNetBaseUnits, options.external ? "1000000" : "0");
    assert.equal(result.record.networkFeeBaseUnits, "5000");
  });

test("concurrent reconciliation calls create a single journal and one ledger row", async () => {
  const storage = new MemoryStore(), f = await legacy(storage);
  const results = await Promise.all(Array.from({ length: 12 }, () => reconcile(storage, f.record.id)));
  assert.equal(results.filter(r => !r.replay).length, 1);
  assert.equal(new Set(results.map(r => r.reconciliationId)).size, 1);
  assert.equal((await storage.list("Registry")).length, 1);
  assert.equal((await storage.list("Revenue")).length, 1);
});

for (const [label, mutate] of [
  ["missing job quote", async (s, f) => s.update("Jobs", f.job.id, row => ({ ...row, quote_id: null }))],
  ["uncompleted job", async (s, f) => s.update("Jobs", f.job.id, row => ({ ...row, status: "pending" }))],
  ["missing receipt signature", async (s, f) => s.update("Receipts", f.job.receipt_id, row => ({ ...row, payment_signature: null }))],
  ["different receipt signature", async (s, f) => s.update("Receipts", f.job.receipt_id, row => ({ ...row, payment_signature: "3".repeat(88) }))],
  ["private proceeds", async (s, f) => s.update("Receipts", f.job.receipt_id, row => ({ ...row, payment_mode: "privatepay" }))],
  ["changed payment owner", async (s, f) => s.update("Payments", `payment_${f.signature}`, row => ({ ...row, job_id: "different" }))],
  ["wrong treasury", async (s, f) => s.update("Revenue", f.record.id, row => ({ ...row, treasury: config.pdaoMint }))],
  ["unknown accounting version", async (s, f) => s.update("Revenue", f.record.id, row => ({ ...row, accountingVersion: 1 }))],
]) test(`${label} cannot rewrite a historical record`, async () => {
  const storage = new MemoryStore(), f = await legacy(storage);
  await mutate(storage, f);
  const before = await storage.get("Revenue", f.record.id);
  await assert.rejects(reconcile(storage, f.record.id));
  assert.deepEqual(await storage.get("Revenue", f.record.id), before);
  assert.equal((await storage.list("Registry")).length, 0);
});

test("missing historical seller fees cannot use current policy defaults", async () => {
  const storage = new MemoryStore(), f = await legacy(storage, { external: true });
  await storage.update("Quotes", f.quote.quote_id, ({ processing_fee_base_units, ...row }) => row);
  await assert.rejects(reconcile(storage, f.record.id), { code: "TREASURY_LEGACY_EVIDENCE_REQUIRED" });
  assert.deepEqual(await storage.get("Revenue", f.record.id), f.original);
});

for (const proof of [{ ok: false }, { ok: false, transient: true },
  { ok: true, slot: 1234 }, { ok: true, feeLamports: 5000 },
  { ok: true, slot: 1234, feeLamports: Number.MAX_SAFE_INTEGER + 1 }])
  test(`insufficient finalized evidence ${JSON.stringify(proof)} does not credit income`, async () => {
    const storage = new MemoryStore(), f = await legacy(storage);
    await assert.rejects(reconcile(storage, f.record.id, { verifyPayment: async () => proof }));
    assert.deepEqual(await storage.get("Revenue", f.record.id), f.original);
    assert.equal((await storage.list("Registry")).length, 0);
  });

for (const [collection, change] of [["Revenue", { quoteId: "new_quote" }],
  ["Quotes", { expected_payer: config.treasury }], ["Jobs", { status: "recovery_required" }]])
  test(`a concurrent ${collection} change aborts both accounting and audit writes`, async () => {
    const storage = new MemoryStore(), f = await legacy(storage);
    const original = storage.reconcileTreasuryRevenue.bind(storage);
    storage.reconcileTreasuryRevenue = async input => {
      const id = { Revenue: f.record.id, Quotes: f.quote.quote_id, Jobs: f.job.id }[collection];
      await storage.update(collection, id, row => ({ ...row, ...change }));
      return original(input);
    };
    await assert.rejects(reconcile(storage, f.record.id), { code: "TREASURY_RECONCILIATION_CONFLICT" });
    assert.equal((await storage.get("Revenue", f.record.id)).accountingVersion, undefined);
    assert.equal((await storage.list("Registry")).length, 0);
  });

test("already allocated payment backing prevents a legacy rewrite", async () => {
  const storage = new MemoryStore(), f = await source(storage);
  await reserveTreasuryConversion({ storage, config, verifyPayment: verified,
    body: { idempotencyKey: "before_legacy_rewrite", sourceIds: [f.record.id] } });
  await legacy(storage);
  await assert.rejects(reconcile(storage, f.record.id), { code: "TREASURY_RECONCILIATION_CONFLICT" });
  assert.equal((await storage.get("Revenue", f.record.id)).accountingVersion, undefined);
});

test("ambiguous acknowledgement recovers the same journal without repeating a credit", async () => {
  const storage = new MemoryStore(), f = await legacy(storage);
  const original = storage.reconcileTreasuryRevenue.bind(storage);
  storage.reconcileTreasuryRevenue = async input => { await original(input); throw new Error("lost acknowledgement"); };
  assert.equal((await reconcile(storage, f.record.id)).replay, true);
  assert.equal((await storage.list("Registry")).length, 1);
});

test("an interrupted write returns retryable status and preserves the legacy record", async () => {
  const storage = new MemoryStore(), f = await legacy(storage);
  storage.reconcileTreasuryRevenue = async () => { throw Object.assign(new Error("busy"), {
    name: "TransactionCanceledException", CancellationReasons: [{ Code: "TransactionConflict" }] }); };
  await assert.rejects(reconcile(storage, f.record.id), { code: "TREASURY_STORAGE_UNAVAILABLE", statusCode: 503 });
  assert.deepEqual(await storage.get("Revenue", f.record.id), f.original);
});

test("an independently written v2 record and altered reconciliation record are not silently overwritten", async () => {
  const storage = new MemoryStore(), f = await source(storage);
  await assert.rejects(reconcile(storage, f.record.id));
  await legacy(storage);
  await reconcile(storage, f.record.id);
  await storage.update("Revenue", f.record.id, row => ({ ...row, treasuryRevenueBaseUnits: "2" }));
  await assert.rejects(reconcile(storage, f.record.id), { code: "TREASURY_RECONCILIATION_CONFLICT" });
});

test("request accepts only a source ID, without caller-selected financial terms", async () => {
  const storage = new MemoryStore();
  for (const body of [null, {}, [], { sourceId: "x" }, { sourceId: "rev_job_1", amount: "100" }])
    await assert.rejects(reconcileLegacyTreasuryRevenue({ storage, config, verifyPayment: verified, body }), { statusCode: 400 });
});

test("DynamoDB puts the revenue condition on its write and has no duplicate transaction targets", async () => {
  const storage = new MemoryStore(), f = await legacy(storage);
  let captured;
  storage.reconcileTreasuryRevenue = async input => { captured = input; };
  await reconcile(storage, f.record.id);
  const { TransactItems } = treasuryReconciliationTransaction(captured, c => `test-${c}`);
  assert.equal(TransactItems.length, 8);
  const keys = TransactItems.map(item => { const op = item.Put || item.ConditionCheck; return `${op.TableName}:${(op.Item || op.Key).id}`; });
  assert.equal(new Set(keys).size, 8);
  assert.ok(TransactItems.find(item => item.Put?.TableName === "test-Revenue").Put.ConditionExpression.includes("attribute_exists"));
});
