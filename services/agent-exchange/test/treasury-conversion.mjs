import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStore } from "../src/storage.mjs";
import { config, clock, verified, source } from "./fixtures/treasury-source.mjs";
import { reserveTreasuryConversion, MAX_CONVERSION_SOURCES, treasuryReservationTransaction } from "../src/treasury-conversion.mjs";

const body = (ids, key = "batch_request_0001") => ({ idempotencyKey: key, sourceIds: ids });
const reserve = (storage, request, options = {}) => reserveTreasuryConversion({ storage, config,
  body: request, verifyPayment: verified, now: () => clock, ...options });
const code = value => error => error.code === value;

test("a conversion batch reserves only project proceeds, never seller principal, processing reserve or gas", async () => {
  const storage = new MemoryStore();
  const a = await source(storage, 1), b = await source(storage, 2, { external: true });
  const result = await reserve(storage, body([b.record.id, a.record.id]));
  assert.equal(result.replay, false);
  assert.equal(result.batch.inputAmountBaseUnits, "1100000");
  assert.equal(result.batch.outputMint, config.pdaoMint);
  assert.equal(result.batch.destination, config.treasury);
  assert.equal(result.batch.signingAuthorized, false);
  assert.equal(result.batch.execution, "not_started");
  assert.equal((await storage.list("Registry")).length, 5);
  assert.deepEqual(await storage.get("Revenue", a.record.id), a.record);
  assert.deepEqual(await storage.get("Revenue", b.record.id), b.record);
});

test("exact large atomic amounts and one-lamport SOL survive reservation", async () => {
  for (const options of [{ gross: "9007199254740993" }, { gross: "1", asset: "SOL" }]) {
    const storage = new MemoryStore();
    const f = await source(storage, 1, options);
    const result = await reserve(storage, body([f.record.id]));
    assert.equal(result.batch.inputAmountBaseUnits, options.gross);
    assert.equal(result.batch.inputMint, options.asset === "SOL" ? "So11111111111111111111111111111111111111112" : config.usdcMint);
  }
});

test("identical parallel calls recover one durable batch; replay survives receipt-provider unavailability", async () => {
  const storage = new MemoryStore();
  const f = await source(storage);
  const responses = await Promise.all(Array.from({ length: 12 }, () => reserve(storage, body([f.record.id]))));
  assert.equal(responses.filter(item => !item.replay).length, 1);
  assert.equal(new Set(responses.map(item => item.batch.id)).size, 1);
  assert.equal((await storage.list("Registry")).length, 3);
  const replay = await reserve(storage, body([f.record.id]), { verifyPayment() { throw new Error("must not reverify a reserved source"); }, now: () => clock + 86400000 });
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.batch, responses[0].batch);
});

test("different executors cannot reserve a source twice and failed batches leave no partial claims", async () => {
  const storage = new MemoryStore();
  const a = await source(storage, 1), b = await source(storage, 2);
  const responses = await Promise.allSettled([
    reserve(storage, body([a.record.id], "batch_executor_0001")),
    reserve(storage, body([a.record.id, b.record.id], "batch_executor_0002")),
  ]);
  assert.equal(responses.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(responses.find(item => item.status === "rejected").reason.code, "TREASURY_RESERVATION_CONFLICT");
  const batch = responses.find(item => item.status === "fulfilled").value.batch;
  assert.equal((await storage.list("Registry")).length, 1 + 2 * batch.sourceIds.length);
});

test("request ordering is stable but changed sources or destination config cannot reuse a batch key", async () => {
  const storage = new MemoryStore();
  const a = await source(storage, 1), b = await source(storage, 2);
  const first = await reserve(storage, body([a.record.id, b.record.id]));
  const again = await reserve(storage, body([b.record.id, a.record.id]));
  assert.equal(again.batch.id, first.batch.id);
  await assert.rejects(reserve(storage, body([a.record.id])), code("TREASURY_IDEMPOTENCY_CONFLICT"));
  await assert.rejects(reserve(storage, body([a.record.id, b.record.id]), { config: { ...config, pdaoMint: config.usdcMint } }), code("TREASURY_IDEMPOTENCY_CONFLICT"));
});

for (const [label, mutation] of [
  ["legacy record", record => { delete record.accountingVersion; }],
  ["unbalanced record", record => { record.accountingStatus = "needs_reconciliation"; }],
  ["private rail without withdrawal", record => { record.paymentMode = "privatepay"; }],
  ["invented project income", record => { record.treasuryRevenueBaseUnits = "2000000"; record.buyerAmountBaseUnits = "2000000"; }],
  ["wrong treasury", record => { record.treasury = config.pdaoMint; }],
  ["wrong payment identity", record => { record.paymentSignature = "3".repeat(88); }],
  ["zero income", record => { record.treasuryRevenueBaseUnits = "0"; }],
  ["rounded numeric amount", record => { record.treasuryRevenueBaseUnits = 1000000; }],
]) test(`${label} cannot fund a conversion`, async () => {
  const storage = new MemoryStore();
  const f = await source(storage);
  mutation(f.record); await storage.put("Revenue", f.record.id, f.record);
  await assert.rejects(reserve(storage, body([f.record.id])));
  assert.equal((await storage.list("Registry")).length, 0);
});

for (const [collection, field, value] of [["Jobs", "status", "recovery_required"], ["Quotes", "job_id", "another_job"],
  ["Payments", "job_id", "another_job"], ["Receipts", "payment_signature", "3".repeat(88)]])
  test(`a mismatched ${collection} binding cannot fund a conversion`, async () => {
    const storage = new MemoryStore(), f = await source(storage);
    const id = { Jobs: f.job.id, Quotes: f.quote.quote_id, Payments: `payment_${f.signature}`, Receipts: f.job.receipt_id }[collection];
    await storage.update(collection, id, record => ({ ...record, [field]: value }));
    await assert.rejects(reserve(storage, body([f.record.id])), code("TREASURY_SOURCE_INVALID"));
    assert.equal((await storage.list("Registry")).length, 0);
  });

test("non-finalized and failed receipts do not create reservations", async () => {
  for (const verification of [{ ok: false, transient: true }, { ok: false }, undefined]) {
    const storage = new MemoryStore(), f = await source(storage);
    await assert.rejects(reserve(storage, body([f.record.id]), { verifyPayment: async () => verification }));
    assert.equal((await storage.list("Registry")).length, 0);
  }
});

for (const [label, changes] of [["changed amount", { amountAtomic: "1" }],
  ["new payer binding", { expected_payer: config.treasury }], ["new distribution", { distribution: [] }]])
  test(`${label} after reconciliation aborts the entire atomic write`, async () => {
    const storage = new MemoryStore(), a = await source(storage, 1), b = await source(storage, 2);
    const original = storage.reserveTreasuryConversion.bind(storage);
    storage.reserveTreasuryConversion = async request => {
      await storage.update("Quotes", a.quote.quote_id, quote => ({ ...quote, ...changes }));
      return original(request);
    };
    await assert.rejects(reserve(storage, body([a.record.id, b.record.id])), code("TREASURY_RESERVATION_CONFLICT"));
    assert.equal((await storage.list("Registry")).length, 0);
  });

test("lost commit acknowledgement recovers the original batch; failed storage does not invent one", async () => {
  for (const committed of [false, true]) {
    const storage = new MemoryStore(), f = await source(storage);
    const original = storage.reserveTreasuryConversion.bind(storage);
    storage.reserveTreasuryConversion = async request => { if (committed) await original(request); throw new Error("transport timeout"); };
    if (committed) assert.equal((await reserve(storage, body([f.record.id]))).replay, true);
    else await assert.rejects(reserve(storage, body([f.record.id])), code("TREASURY_STORAGE_UNAVAILABLE"));
    assert.equal((await storage.list("Registry")).length, committed ? 3 : 0);
  }
});

for (const reason of ["TransactionConflict", "ProvisionedThroughputExceeded", "ThrottlingError", undefined])
  test(`DynamoDB cancellation ${reason ?? "without reasons"} permits retry with the same key`, async () => {
    const storage = new MemoryStore(), f = await source(storage);
    const original = storage.reserveTreasuryConversion.bind(storage);
    storage.reserveTreasuryConversion = async () => {
      throw Object.assign(new Error("transaction cancelled"), { name: "TransactionCanceledException",
        ...(reason ? { CancellationReasons: [{ Code: "None" }, { Code: reason }] } : {}) });
    };
    await assert.rejects(reserve(storage, body([f.record.id])), { code: "TREASURY_STORAGE_UNAVAILABLE", statusCode: 503 });
    assert.equal((await storage.list("Registry")).length, 0);
    storage.reserveTreasuryConversion = original;
    assert.equal((await reserve(storage, body([f.record.id]))).replay, false);
  });

test("a DynamoDB conditional cancellation reports an actual source conflict", async () => {
  const storage = new MemoryStore(), f = await source(storage);
  storage.reserveTreasuryConversion = async () => {
    throw Object.assign(new Error("transaction cancelled"), { name: "TransactionCanceledException",
      CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }] });
  };
  await assert.rejects(reserve(storage, body([f.record.id])), { code: "TREASURY_RESERVATION_CONFLICT", statusCode: 409 });
  assert.equal((await storage.list("Registry")).length, 0);
});

test("mixed assets, summed u64 overflow and duplicate payment backing are rejected", async () => {
  const mixed = new MemoryStore();
  const a = await source(mixed, 1), b = await source(mixed, 2, { asset: "SOL" });
  await assert.rejects(reserve(mixed, body([a.record.id, b.record.id])), code("TREASURY_SOURCE_CONFLICT"));
  const large = new MemoryStore();
  const c = await source(large, 1, { gross: ((1n << 64n) - 1n).toString() }), d = await source(large, 2, { gross: "1" });
  await assert.rejects(reserve(large, body([c.record.id, d.record.id])), code("TREASURY_AMOUNT_TOO_LARGE"));
  // A second row cannot claim the first job's payment even before the batch transaction.
  b.record.paymentSignature = a.signature;
  await mixed.put("Revenue", b.record.id, b.record);
  await assert.rejects(reserve(mixed, body([b.record.id])), code("TREASURY_SOURCE_INVALID"));
});

test("the reserve request accepts IDs only and refuses caller-selected amount, mint, recipient or duplicate IDs", async () => {
  const storage = new MemoryStore(), f = await source(storage);
  for (const request of [null, [], {}, body([]), body([f.record.id, f.record.id]), body([f.record.id], "short"),
    body(Array.from({ length: MAX_CONVERSION_SOURCES + 1 }, (_, n) => `rev_${n}`)),
    ...["amount", "outputMint", "destination", "treasury"].map(field => ({ ...body([f.record.id]), [field]: "attacker" }))])
    await assert.rejects(reserve(storage, request), code("TREASURY_REQUEST_INVALID"));
  assert.equal((await storage.list("Registry")).length, 0);
});

test("DynamoDB transaction checks source snapshots and claims them without changing the revenue rows", async () => {
  const storage = new MemoryStore(), f = await source(storage);
  let captured;
  storage.reserveTreasuryConversion = async request => { captured = request; };
  await reserve(storage, body([f.record.id]));
  const transaction = treasuryReservationTransaction(captured, name => `Test-${name}`);
  assert.equal(transaction.TransactItems.length, 8);
  assert.equal(transaction.TransactItems.filter(item => item.ConditionCheck).length, 5);
  assert.ok(transaction.TransactItems.filter(item => item.Put).every(item => item.Put.TableName === "Test-Registry" && item.Put.ConditionExpression === "attribute_not_exists(id)"));
  assert.ok(transaction.TransactItems.every(item => !item.Update && !item.Delete));
});
