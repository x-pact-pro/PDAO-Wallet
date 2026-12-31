import test from "node:test";
import assert from "node:assert/strict";
import { reserveTreasuryConversion } from "../src/treasury-conversion.mjs";
import { config } from "./fixtures/treasury-source.mjs";
import { noChargeFixture } from "./fixtures/treasury-no-charge.mjs";


test("original no-charge completion becomes exact zero accounting with preserved evidence", async () => {
  const f = await noChargeFixture();
  for (const collection of ["Registry", "Payments", "Quotes"]) await f.storage.list(collection);
  const before = structuredClone(f.storage.maps);
  const preview = await f.run({ commit: false });
  assert.equal(preview.preview, true); assert.deepEqual(f.storage.maps, before);
  const result = await f.run();
  assert.equal(result.record.accountingVersion, 2); assert.equal(result.record.accountingStatus, "balanced");
  for (const field of ["buyerAmountBaseUnits", "sellerNetBaseUnits", "treasuryRevenueBaseUnits", "processingFeeBaseUnits", "networkFeeBaseUnits"])
    assert.equal(result.record[field], "0");
  assert.equal(result.record.paymentSignature, null); assert.equal(result.record.quoteId, null);
  const journal = await f.storage.get("Registry", result.reconciliationId);
  assert.deepEqual(journal.original, f.original); assert.equal(journal.paymentSlot, null);
  assert.deepEqual(journal.evidence, { kind: "no_charge_completed_service", receiptId: f.receipt.receipt_id });
  assert.equal((await f.run()).replay, true);
  await assert.rejects(reserveTreasuryConversion({ storage: f.storage, config, body: {
    idempotencyKey: "free_service_cannot_fund_001", sourceIds: [f.original.id],
  }, verifyPayment: () => assert.fail("Zero revenue cannot reach RPC verification") }), { code: "TREASURY_SOURCE_INVALID" });
});

for (const [name, collection, mutate] of [
  ["paid legacy amount", "Revenue", r => ({ ...r, grossAmount: 0.01 })],
  ["paid provider amount", "Revenue", r => ({ ...r, providerAmount: 1 })],
  ["processing liability", "Revenue", r => ({ ...r, processingFeeAmount: 0.01 })],
  ["seller liability", "Revenue", r => ({ ...r, sellerNetAmount: 1 })],
  ["atomic seller liability", "Revenue", r => ({ ...r, sellerNetBaseUnits: "1" })],
  ["atomic receipt charge", "Receipts", r => ({ ...r, amountAtomic: "1" })],
  ["numeric string", "Revenue", r => ({ ...r, grossAmount: "0" })],
  ["legacy paid signature", "Revenue", r => ({ ...r, paymentSignature: "2".repeat(88) })],
  ["missing signature evidence", "Revenue", ({ paymentSignature: _paymentSignature, ...r }) => r],
  ["legacy quote reference", "Revenue", r => ({ ...r, quoteId: "q_paid" })],
  ["different asset", "Revenue", r => ({ ...r, asset: "SOL" })],
  ["different legacy network", "Revenue", r => ({ ...r, network: "solana-devnet" })],
  ["different legacy mint", "Revenue", r => ({ ...r, mint: config.pdaoMint })],
  ["external legacy class", "Revenue", r => ({ ...r, revenueClass: "external_seller_service" })],
  ["different treasury", "Revenue", r => ({ ...r, treasury: config.pdaoMint })],
  ["legacy service mismatch", "Revenue", r => ({ ...r, service: "other.service" })],
  ["pending job", "Jobs", r => ({ ...r, status: "awaiting_payment" })],
  ["external seller", "Jobs", r => ({ ...r, seller_agent_id: "seller_1" })],
  ["private job", "Jobs", r => ({ ...r, payment_mode: "privatepay" })],
  ["changed job result", "Jobs", r => ({ ...r, result: { valid: false } })],
  ["missing receipt", "Jobs", r => ({ ...r, receipt_id: "not_found" })],
  ["paid receipt", "Receipts", r => ({ ...r, amount: 0.01 })],
  ["receipt gross charge", "Receipts", r => ({ ...r, gross_amount: 1 })],
  ["receipt liability", "Receipts", r => ({ ...r, seller_net_amount: 1 })],
  ["receipt signature", "Receipts", r => ({ ...r, payment_signature: "3".repeat(88) })],
  ["private redaction", "Receipts", r => ({ ...r, payment_mode: "privatepay" })],
  ["receipt asset", "Receipts", r => ({ ...r, asset: "USDC" })],
  ["receipt owner", "Receipts", r => ({ ...r, job_id: "different_job" })],
  ["receipt network", "Receipts", r => ({ ...r, network: "solana-devnet" })],
  ["receipt payment network", "Receipts", r => ({ ...r, payment_network: "solana-devnet" })],
  ["external receipt class", "Receipts", r => ({ ...r, revenue_class: "external_seller_service" })],
  ["unverified receipt", "Receipts", r => ({ ...r, status: "PENDING" })],
  ["changed input", "Receipts", r => ({ ...r, input_hash: "a".repeat(64) })],
  ["changed result evidence", "Receipts", r => ({ ...r, evidence_hash: "b".repeat(64) })],
]) test(`${name} cannot be normalized as a no-charge service`, async () => {
  const f = await noChargeFixture(), id = { Revenue: f.original.id, Jobs: f.job.id, Receipts: f.receipt.receipt_id }[collection];
  await f.storage.update(collection, id, mutate);
  const before = await f.storage.get("Revenue", f.original.id);
  await assert.rejects(f.run(), { code: "TREASURY_LEGACY_EVIDENCE_REQUIRED" });
  assert.deepEqual(await f.storage.get("Revenue", f.original.id), before);
  assert.equal((await f.storage.list("Registry")).length, 0);
});

for (const collection of ["Payments", "Quotes"]) {
  test(`an original ${collection} binding prevents no-charge classification`, async () => {
    const f = await noChargeFixture(); await f.storage.put(collection, "bound", { id: "bound", job_id: f.job.id });
    await assert.rejects(f.run(), { code: "TREASURY_LEGACY_EVIDENCE_REQUIRED" });
    assert.deepEqual(await f.storage.get("Revenue", f.original.id), f.original);
  });
}
test("unavailable evidence scans fail closed with no provider diagnostics", async () => {
  const f = await noChargeFixture(); f.storage.list = async () => { throw Error("private connection fixture"); };
  await assert.rejects(f.run(), error => error.code === "TREASURY_STORAGE_UNAVAILABLE" && !error.message.includes("private connection"));
  assert.deepEqual(await f.storage.get("Revenue", f.original.id), f.original);
});
test("receipt changes and late quote or fee fields fail the atomic write", async () => {
  for (const mode of ["quote", "fee", "receipt"]) {
    const f = await noChargeFixture(), write = f.storage.reconcileTreasuryRevenue.bind(f.storage);
    f.storage.reconcileTreasuryRevenue = async draft => {
      if (mode === "quote") await f.storage.update("Jobs", f.job.id, r => ({ ...r, quote_id: "q_late" }));
      if (mode === "fee") await f.storage.update("Revenue", f.original.id, r => ({ ...r, processingFeeAmount: 1 }));
      if (mode === "receipt") await f.storage.update("Receipts", f.receipt.receipt_id, r => ({ ...r, amount: 1 }));
      return write(draft);
    };
    await assert.rejects(f.run(), { code: "TREASURY_RECONCILIATION_CONFLICT" });
    assert.equal((await f.storage.list("Registry")).length, 0);
    assert.equal((await f.storage.get("Revenue", f.original.id)).accountingVersion, undefined);
  }
});
test("concurrent no-charge requests and a lost acknowledgement create one immutable journal", async () => {
  const f = await noChargeFixture(), write = f.storage.reconcileTreasuryRevenue.bind(f.storage);
  f.storage.reconcileTreasuryRevenue = async draft => { await write(draft); throw Error("lost response"); };
  const results = await Promise.all(Array.from({ length: 5 }, () => f.run()));
  assert.equal(new Set(results.map(r => r.reconciliationId)).size, 1);
  assert.equal((await f.storage.list("Registry")).length, 1);
  assert.equal((await f.storage.list("Revenue")).length, 1);
});
