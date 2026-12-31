import assert from "node:assert/strict";
import test from "node:test";
import { FirestoreStore } from "../src/firestore-storage.mjs";

const copy = value => value === undefined ? undefined : structuredClone(value);

class FakeSnapshot {
  constructor(ref, value) { this.ref = ref; this.exists = value !== undefined; this.value = copy(value); }
  data() { return copy(this.value); }
}

class FakeReference {
  constructor(db, path) { this.db = db; this.path = path; }
  async get() { return new FakeSnapshot(this, this.db.rows.get(this.path)); }
}

class FakeQuery {
  constructor(db, collection, field, value) { this.db = db; this.collection = collection; this.field = field; this.value = value; }
  async get() {
    const prefix = `${this.collection}/`;
    const docs = [...this.db.rows.entries()]
      .filter(([path, value]) => path.startsWith(prefix) && value?.[this.field] === this.value)
      .map(([path, value]) => new FakeSnapshot(new FakeReference(this.db, path), value));
    return { docs };
  }
}

class FakeCollection {
  constructor(db, name) { this.db = db; this.name = name; }
  doc(id) { return new FakeReference(this.db, `${this.name}/${id}`); }
  where(field, operation, value) {
    assert.equal(operation, "==");
    return new FakeQuery(this.db, this.name, field, value);
  }
}

class FakeFirestore {
  constructor() { this.rows = new Map(); }
  collection(name) { return new FakeCollection(this, name); }
  async runTransaction(callback) {
    const staged = new Map();
    const read = ref => staged.has(ref.path) ? staged.get(ref.path) : this.rows.get(ref.path);
    const transaction = {
      getAll: async (...refs) => refs.map(ref => new FakeSnapshot(ref, read(ref))),
      set: (ref, value) => staged.set(ref.path, copy(value)),
    };
    const result = await callback(transaction);
    for (const [path, value] of staged) this.rows.set(path, value);
    return result;
  }
}

const fixture = () => {
  const firestore = new FakeFirestore();
  return { firestore, store: new FirestoreStore({ firestore }) };
};

test("Firestore storage preserves mirrored envelope and conditional writes", async () => {
  const { firestore, store } = fixture();
  const record = { id: "job_1", amount_base_units: "900719925474099312345" };
  await store.put("Jobs", record.id, record, true);
  assert.deepEqual(await store.get("Jobs", record.id), record);
  assert.deepEqual(await store.list("Jobs"), [record]);
  await assert.rejects(store.put("Jobs", record.id, { ...record, state: "duplicate" }, true), error =>
    error.name === "ConditionalCheckFailedException");
  const envelope = [...firestore.rows.values()][0];
  assert.equal(envelope.sourceAuthority, "gcp");
  assert.equal(envelope.item.amount_base_units, "900719925474099312345");
});

test("Firestore storage creates job and quote atomically without partial collisions", async () => {
  const { store } = fixture();
  const job = { id: "job_external", external: true };
  const quote = { quote_id: "quote_external", job_id: job.id };
  assert.deepEqual(await store.putJobAndQuote(job, quote), { job, quote });
  await assert.rejects(store.putJobAndQuote(job, { ...quote, quote_id: "quote_other", amount: 2 }), error =>
    error.name === "ConditionalCheckFailedException");
  assert.equal(await store.get("Quotes", "quote_other"), null);

  const otherJob = { id: "job_other" };
  await assert.rejects(store.putJobAndQuote(otherJob, quote), error =>
    error.name === "ConditionalCheckFailedException");
  assert.equal(await store.get("Jobs", otherJob.id), null);
  assert.equal((await store.get("Quotes", quote.quote_id)).job_id, job.id);
});

test("Firestore storage reserves one payment and job execution atomically", async () => {
  const { store } = fixture();
  const job = {
    id: "job_paid",
    status: "awaiting_payment",
    quote_id: "quote_paid",
    input_hash: "input_hash_paid",
    payment_mode: "direct",
  };
  await store.put("Jobs", job.id, job, true);
  const payment = {
    id: "payment_signature_a",
    job_id: job.id,
    quote_id: job.quote_id,
    input_hash: job.input_hash,
    payment_mode: "direct",
    state: "execution_started",
    binding_digest: "binding_paid",
    execution_id: "execution_paid",
    claim_installation_id: "claim_a",
  };
  const running = {
    ...job,
    status: "running",
    payment_id: payment.id,
    execution_id: payment.execution_id,
    execution_claim_id: payment.claim_installation_id,
  };
  assert.deepEqual(await store.reservePaymentForJob({ payment, expectedJob: job, nextJob: running }), {
    payment,
    job: running,
  });
  assert.deepEqual(await store.get("Payments", payment.id), payment);
  assert.deepEqual(await store.get("Jobs", job.id), running);

  const secondPayment = { ...payment, id: "payment_signature_b", binding_digest: "binding_paid_b", claim_installation_id: "claim_b" };
  await assert.rejects(store.reservePaymentForJob({
    payment: secondPayment,
    expectedJob: job,
    nextJob: { ...running, payment_id: secondPayment.id, execution_claim_id: secondPayment.claim_installation_id },
  }), error => error.name === "ConditionalCheckFailedException");
  assert.equal(await store.get("Payments", secondPayment.id), null);
  assert.deepEqual(await store.get("Jobs", job.id), running);
});

test("Firestore payment and job transitions reject stale snapshots without partial writes", async () => {
  const { store } = fixture();
  const payment = {
    id: "privatepay_signature",
    job_id: "job_privatepay",
    quote_id: "quote_privatepay",
    input_hash: "input_hash_privatepay",
    payment_mode: "privatepay",
    state: "settled",
    binding_digest: "binding_privatepay",
    execution_id: "execution_privatepay",
    claim_installation_id: "claim_privatepay",
  };
  const job = {
    id: payment.job_id,
    status: "awaiting_payment",
    quote_id: payment.quote_id,
    input_hash: payment.input_hash,
    payment_mode: payment.payment_mode,
    payment_id: payment.id,
    execution_id: payment.execution_id,
    execution_claim_id: payment.claim_installation_id,
  };
  await store.put("Payments", payment.id, payment, true);
  await store.put("Jobs", job.id, job, true);
  const nextPayment = { ...payment, state: "execution_started", execution_started_at: "2026-12-31T00:00:00.000Z" };
  const nextJob = { ...job, status: "running" };
  assert.deepEqual(await store.transitionPaymentJob({
    expectedPayment: payment,
    nextPayment,
    expectedJob: job,
    nextJob,
  }), { payment: nextPayment, job: nextJob });

  const stalePayment = { ...nextPayment, state: "settled" };
  await assert.rejects(store.transitionPaymentJob({
    expectedPayment: stalePayment,
    nextPayment: { ...nextPayment, state: "completed" },
    expectedJob: nextJob,
    nextJob: { ...nextJob, status: "completed" },
  }), error => error.name === "ConditionalCheckFailedException");
  assert.deepEqual(await store.get("Payments", payment.id), nextPayment);
  assert.deepEqual(await store.get("Jobs", job.id), nextJob);
});

test("Firestore paid execution journal rejects cross-record identity substitution", async () => {
  const { store } = fixture();
  const job = {
    id: "job_identity",
    status: "awaiting_payment",
    quote_id: "quote_identity",
    input_hash: "input_hash_identity",
    payment_mode: "direct",
  };
  await store.put("Jobs", job.id, job, true);
  const payment = {
    id: "payment_identity",
    job_id: job.id,
    quote_id: job.quote_id,
    input_hash: job.input_hash,
    payment_mode: job.payment_mode,
    state: "execution_started",
    binding_digest: "binding_identity",
    execution_id: "execution_identity",
    claim_installation_id: "claim_identity",
  };
  await assert.rejects(store.reservePaymentForJob({
    payment,
    expectedJob: job,
    nextJob: {
      ...job,
      id: "job_substituted",
      status: "running",
      payment_id: payment.id,
      execution_id: payment.execution_id,
      execution_claim_id: payment.claim_installation_id,
    },
  }), error => error instanceof TypeError && /bindings do not match/.test(error.message));
  assert.equal(await store.get("Payments", payment.id), null);
  assert.deepEqual(await store.get("Jobs", job.id), job);

  const running = {
    ...job,
    status: "running",
    payment_id: payment.id,
    execution_id: payment.execution_id,
    execution_claim_id: payment.claim_installation_id,
  };
  await store.reservePaymentForJob({ payment, expectedJob: job, nextJob: running });
  await assert.rejects(store.transitionPaymentJob({
    expectedPayment: payment,
    nextPayment: { ...payment, id: "payment_substituted", state: "completed" },
    expectedJob: running,
    nextJob: { ...running, status: "completed" },
  }), error => error instanceof TypeError && /bindings do not match/.test(error.message));
  assert.deepEqual(await store.get("Payments", payment.id), payment);
  assert.equal(await store.get("Payments", "payment_substituted"), null);
  assert.deepEqual(await store.get("Jobs", job.id), running);
});

test("Firestore reservation treats a legacy null binding as present and does not overwrite it", async () => {
  const { store } = fixture();
  const job = {
    id: "job_legacy_null",
    status: "awaiting_payment",
    quote_id: "quote_legacy_null",
    input_hash: "input_hash_legacy_null",
    payment_mode: "direct",
    payment_id: null,
  };
  await store.put("Jobs", job.id, job, true);
  const payment = {
    id: "payment_legacy_null",
    job_id: job.id,
    quote_id: job.quote_id,
    input_hash: job.input_hash,
    payment_mode: job.payment_mode,
    state: "execution_started",
    binding_digest: "binding_legacy_null",
    execution_id: "execution_legacy_null",
    claim_installation_id: "claim_legacy_null",
  };
  await assert.rejects(store.reservePaymentForJob({
    payment,
    expectedJob: job,
    nextJob: {
      ...job,
      status: "running",
      payment_id: payment.id,
      execution_id: payment.execution_id,
      execution_claim_id: payment.claim_installation_id,
    },
  }), error => error.name === "ConditionalCheckFailedException");
  assert.equal(await store.get("Payments", payment.id), null);
  assert.deepEqual(await store.get("Jobs", job.id), job);
});

test("Firestore finalizes payment, job, receipt, revenue, and seller settlement atomically", async () => {
  const { store } = fixture();
  const payment = {
    id: "payment_finalize",
    job_id: "job_finalize",
    quote_id: "quote_finalize",
    input_hash: "input_hash_finalize",
    payment_mode: "direct",
    state: "execution_started",
    binding_digest: "binding_finalize",
    execution_id: "execution_finalize",
    claim_installation_id: "claim_finalize",
  };
  const job = {
    id: payment.job_id,
    status: "running",
    quote_id: payment.quote_id,
    input_hash: payment.input_hash,
    payment_mode: payment.payment_mode,
    payment_id: payment.id,
    execution_id: payment.execution_id,
    execution_claim_id: payment.claim_installation_id,
    immutable_metadata: "preserved",
  };
  await store.put("Payments", payment.id, payment, true);
  await store.put("Jobs", job.id, job, true);
  const completedAt = "2026-12-31T12:00:00.000Z";
  const receipt = { receipt_id: "receipt_finalize", job_id: job.id, completed_at: completedAt };
  const revenue = { id: `rev_${job.id}`, jobId: job.id, accountingVersion: 2 };
  const settlement = { id: `seller_settlement_${job.id}`, job_id: job.id, status: "payable_pending_scheduled_settlement" };
  const nextPayment = { ...payment, state: "completed", receipt_id: receipt.receipt_id, completed_at: completedAt };
  const nextJob = { ...job, status: "completed", result: { ok: true }, receipt_id: receipt.receipt_id, completed_at: completedAt };
  const finalized = await store.finalizePaidJob({
    expectedPayment: payment, nextPayment, expectedJob: job, nextJob, receipt, revenue, settlement,
  });
  assert.equal(finalized.job.immutable_metadata, "preserved");
  assert.deepEqual(await store.get("Payments", payment.id), nextPayment);
  assert.deepEqual(await store.get("Jobs", job.id), nextJob);
  assert.deepEqual(await store.get("Receipts", receipt.receipt_id), receipt);
  assert.deepEqual(await store.get("Revenue", revenue.id), revenue);
  assert.deepEqual(await store.get("Registry", settlement.id), settlement);

  await assert.rejects(store.finalizePaidJob({
    expectedPayment: payment,
    nextPayment: { ...nextPayment, receipt_id: "receipt_conflict" },
    expectedJob: job,
    nextJob: { ...nextJob, receipt_id: "receipt_conflict" },
    receipt: { ...receipt, receipt_id: "receipt_conflict" },
    revenue: { ...revenue, id: `rev_${job.id}` },
    settlement: { ...settlement, id: "settlement_conflict" },
  }), error => error.name === "ConditionalCheckFailedException");
  assert.equal(await store.get("Receipts", "receipt_conflict"), null);
  assert.equal(await store.get("Registry", "settlement_conflict"), null);
});

test("Firestore public trade reservation is atomic and replay-safe", async () => {
  const { store } = fixture();
  const now = Date.now();
  const scope = { mandateId: "mandate_1", mandateDigest: "digest_1", owner: "owner", agent: "agent" };
  await store.put("Registry", "mandate_record", {
    id: "mandate_record", kind: "public_trade_mandate", mandate_id: scope.mandateId,
    mandate_digest: scope.mandateDigest, owner: scope.owner, agent: scope.agent,
    mandate: { validFrom: now - 1000, expiresAt: now + 60000 },
  });
  const input = {
    mandateId: "mandate_record", dailyId: "daily_1", orderId: "order_1", scope, now,
    intent: { reservedUnits: "5", reservedFee: "2", reference: "ref", requestDigest: "request", signedIntent: { side: "buy" }, expiresAt: now + 30000 },
    limits: { maxOrders: 2, maxTotalUnits: "10", maxTotalFee: "4", maxDailyUnits: "10", maxDailyFee: "4" },
  };
  assert.equal((await store.reservePublicTradeOrder(input)).replay, false);
  assert.equal((await store.reservePublicTradeOrder(input)).replay, true);
  assert.equal((await store.get("Registry", "mandate_record")).usage_orders, 1);
  assert.equal((await store.get("Registry", "daily_1")).usage_daily_units, 5);
});

test("Firestore checkout updates and rate limits keep transactional semantics", async () => {
  const { store } = fixture();
  const paymentId = "payment_1", requestKey = "request_1";
  const binding = { payment_id: paymentId, request_id: "req", payer: "payer", state: "pending" };
  await store.put("Payments", `privatepay_checkout_${paymentId}`, { id: `privatepay_checkout_${paymentId}`, ...binding });
  await store.put("Payments", requestKey, { id: requestKey, ...binding });
  assert.deepEqual(await store.updatePrivatePayCheckout({
    paymentId, requestId: "req", payer: "payer", requestKey, changes: { state: "paid" }, onlyIfUnpaid: true,
  }), { updated: true, request_updated: true });
  assert.deepEqual(await store.updatePrivatePayCheckout({
    paymentId, requestId: "req", payer: "payer", requestKey, changes: { state: "settled" }, onlyIfUnpaid: true,
  }), { updated: false, request_updated: false });
  assert.equal((await store.consumeRateLimit("ip:1", 1, 60000)).allowed, true);
  assert.equal((await store.consumeRateLimit("ip:1", 1, 60000)).allowed, false);
});
