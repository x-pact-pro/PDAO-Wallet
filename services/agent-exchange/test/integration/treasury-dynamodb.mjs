import assert from "node:assert/strict";
import test from "node:test";
import { DynamoDBClient, CreateTableCommand, DeleteTableCommand } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createStore } from "../../src/storage.mjs";
import { reserveTreasuryConversion, MAX_CONVERSION_SOURCES } from "../../src/treasury-conversion.mjs";
import { reconcileLegacyTreasuryRevenue } from "../../src/treasury-reconciliation.mjs";
import { config, clock, verified, source } from "../fixtures/treasury-source.mjs";

// This test deliberately cannot target AWS or use real credentials.
const endpoint = process.env.PDAO_DYNAMODB_LOCAL_ENDPOINT || "http://127.0.0.1:18079";
const url = new URL(endpoint);
assert.equal(url.protocol, "http:");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "DynamoDB integration requires a loopback endpoint");
assert.ok(!url.username && !url.password);

test("production treasury store commits atomically against DynamoDB Local", { timeout: 120000 }, async t => {
  const client = new DynamoDBClient({ endpoint, region: "us-east-1", maxAttempts: 1,
    credentials: { accessKeyId: "localTest", secretAccessKey: "localTest" } });
  const doc = DynamoDBDocumentClient.from(client);
  t.mock.method(DynamoDBDocumentClient, "from", () => doc);
  const tablePrefix = `treasury-test-${process.pid}-${Date.now()}`;
  const collections = ["Registry", "Revenue", "Jobs", "Quotes", "Payments", "Receipts"];
  const created = [];
  t.after(async () => {
    await Promise.all(created.map(TableName => client.send(new DeleteTableCommand({ TableName }))));
    client.destroy();
  });
  for (const collection of collections) {
    const TableName = `${tablePrefix}-${collection}`;
    await client.send(new CreateTableCommand({ TableName, BillingMode: "PAY_PER_REQUEST",
      KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
      AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }] }));
    created.push(TableName);
  }
  const storage = await createStore({ tablePrefix, region: "us-east-1" });
  const reserve = (ids, key, overrides = {}) => reserveTreasuryConversion({ storage, config,
    body: { idempotencyKey: key, sourceIds: ids }, verifyPayment: verified, now: () => clock, ...overrides });

  await t.test("source snapshots with absent attributes accept one exact atomic amount", async () => {
    const f = await source(storage, 1, { gross: "9007199254740993" });
    const result = await reserve([f.record.id], "local_batch_00001");
    assert.equal(result.batch.inputAmountBaseUnits, "9007199254740993");
    assert.equal((await storage.list("Registry")).length, 3);
    assert.equal((await storage.get("Revenue", f.record.id)).treasuryRevenueBaseUnits, "9007199254740993");
    assert.deepEqual((await reserve([f.record.id], "local_batch_00001")).batch, result.batch);
  });

  await t.test("overlapping executors cannot claim the same income and cancellation leaves no partial rows", async () => {
    const a = await source(storage, 2), b = await source(storage, 3, { external: true });
    const before = (await storage.list("Registry")).length;
    const requests = [[[a.record.id], "local_executor_01"], [[a.record.id, b.record.id], "local_executor_02"]];
    const results = await Promise.allSettled(requests.map(args => reserve(...args)));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const rejected = results.findIndex(r => r.status === "rejected");
    assert.ok(["TREASURY_RESERVATION_CONFLICT", "TREASURY_STORAGE_UNAVAILABLE"].includes(results[rejected].reason.code));
    // DynamoDB may initially report transaction contention. Once the winner
    // committed, the same losing request must observe the durable source claim.
    await assert.rejects(reserve(...requests[rejected]), { code: "TREASURY_RESERVATION_CONFLICT" });
    const batch = results.find(r => r.status === "fulfilled").value.batch;
    assert.equal((await storage.list("Registry")).length, before + 1 + batch.sources.length * 2);
  });

  await t.test("adding a previously absent payer binding aborts all writes", async () => {
    const f = await source(storage, 4);
    const before = (await storage.list("Registry")).length;
    const original = storage.reserveTreasuryConversion.bind(storage);
    storage.reserveTreasuryConversion = async request => {
      await storage.update("Quotes", f.quote.quote_id, quote => ({ ...quote, expected_payer: config.treasury }));
      return original(request);
    };
    try {
      await assert.rejects(reserve([f.record.id], "local_mutation_01"), { code: "TREASURY_RESERVATION_CONFLICT" });
      assert.equal((await storage.list("Registry")).length, before);
    } finally { storage.reserveTreasuryConversion = original; }
  });

  await t.test("lost commit acknowledgement returns the original durable reservation", async () => {
    const f = await source(storage, 5);
    const original = storage.reserveTreasuryConversion.bind(storage);
    storage.reserveTreasuryConversion = async request => { await original(request); throw new Error("acknowledgement lost"); };
    try {
      const result = await reserve([f.record.id], "local_ack_loss_01");
      assert.equal(result.replay, true);
      assert.equal((await storage.get("Registry", result.batch.id)).state, "reserved");
    } finally { storage.reserveTreasuryConversion = original; }
  });

  await t.test("the maximum fourteen sources fit one real ninety-nine-action transaction", async () => {
    const sources = [];
    for (let i = 0; i < MAX_CONVERSION_SOURCES; i++) sources.push(await source(storage, i + 20));
    const before = (await storage.list("Registry")).length;
    const result = await reserve(sources.map(f => f.record.id), "local_maximum_01");
    assert.equal(result.batch.sources.length, 14);
    assert.equal(result.batch.inputAmountBaseUnits, "14000000");
    assert.equal((await storage.list("Registry")).length, before + 29);
  });

  const reconcile = sourceId => reconcileLegacyTreasuryRevenue({ storage, config, body: { sourceId },
    verifyPayment: async () => ({ ok: true, slot: 1234, feeLamports: 5000 }), now: () => clock });
  await t.test("legacy reconciliation atomically preserves its original row in a journal and recovers lost acknowledgement", async () => {
    const f = await source(storage, 41, { gross: "9007199254740993" });
    const legacy = { id: f.record.id, jobId: f.job.id, paymentSignature: f.signature, timestamp: f.record.timestamp };
    await storage.put("Revenue", legacy.id, legacy);
    const original = storage.reconcileTreasuryRevenue.bind(storage);
    storage.reconcileTreasuryRevenue = async request => { await original(request); throw new Error("ack lost"); };
    try {
      const result = await reconcile(legacy.id);
      assert.equal(result.replay, true);
      assert.deepEqual(result.record, f.record);
      assert.deepEqual((await storage.get("Registry", result.reconciliationId)).original, legacy);
      assert.deepEqual((await reconcile(legacy.id)).record, result.record);
    } finally { storage.reconcileTreasuryRevenue = original; }
  });

  await t.test("a new legacy payment binding after proof aborts both journal and revenue replacement", async () => {
    const f = await source(storage, 42);
    const legacy = { id: f.record.id, jobId: f.job.id };
    await storage.put("Revenue", legacy.id, legacy);
    const original = storage.reconcileTreasuryRevenue.bind(storage);
    const before = (await storage.list("Registry")).length;
    storage.reconcileTreasuryRevenue = async request => {
      await storage.update("Revenue", legacy.id, row => ({ ...row, paymentSignature: "3".repeat(88) }));
      return original(request);
    };
    try {
      await assert.rejects(reconcile(legacy.id), { code: "TREASURY_RECONCILIATION_CONFLICT" });
      assert.equal((await storage.list("Registry")).length, before);
      assert.equal((await storage.get("Revenue", legacy.id)).accountingVersion, undefined);
    } finally { storage.reconcileTreasuryRevenue = original; }
  });
});
