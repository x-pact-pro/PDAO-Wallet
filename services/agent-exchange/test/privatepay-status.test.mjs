import test from "node:test";
import assert from "node:assert/strict";
import nacl from "tweetnacl";
import { PublicKey } from "@solana/web3.js";
import { PRIVATEPAY_STATUS_ORIGINS, persistPrivatePayCheckoutPaid, persistPrivatePayCheckoutPending, persistPrivatePayCheckoutState, readPrivatePayCheckoutStatus } from "../src/privatepay-status.mjs";
import { MemoryStore } from "../src/storage.mjs";

process.env.AGENT_EXCHANGE_TEST_MODE = "true";
process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
process.env.AGENT_EXCHANGE_RPC_FIXTURE = "true";
const { handler, resetForTests } = await import("../src/handler.mjs");

const seed = new Uint8Array(32).fill(17);
const keypair = nacl.sign.keyPair.fromSeed(seed);
const payer = new PublicKey(keypair.publicKey).toBase58();
const requestId = `pp_${"1".repeat(32)}`;
const paymentId = "2".repeat(64);
const resource = "https://merchant.example/item/123";
const baseRecord = {
  id: `privatepay_checkout_${paymentId}`,
  kind: "privatepay_checkout",
  payment_id: paymentId,
  request_id: requestId,
  payer,
  resource,
  provider_id: "merchant.example",
  amount_base_units: "1250000",
  asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  pay_to: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
  state: "payment_required",
  checkout_expires_at: new Date(Date.now() + 60_000).toISOString(),
};

function testStorage(record = baseRecord) {
  return { async get(collection, id) { return collection === "Payments" && id === record.id ? structuredClone(record) : null; } };
}

function signedAuthorization({ wallet = payer, origin = PRIVATEPAY_STATUS_ORIGINS[0], request = requestId, payment = paymentId, issued = Math.floor(Date.now() / 1000) } = {}) {
  const message = new TextEncoder().encode(`PrivateDAO PrivatePAY status v1\norigin=${origin}\npayer=${wallet}\nrequest_id=${request}\npayment_id=${payment}\nissued_at=${issued}`);
  const encoded = Buffer.from(nacl.sign.detached(message, keypair.secretKey)).toString("base64");
  return `PrivatePAY-Status ${wallet}.${issued}.${encoded}`;
}

test("PrivatePAY checkout status returns only the signed payer's stored checkout state", async () => {
  const now = Date.now();
  const result = await readPrivatePayCheckoutStatus({
    storage: testStorage(),
    query: { request_id: requestId, payment_id: paymentId },
    authorization: signedAuthorization({ origin: PRIVATEPAY_STATUS_ORIGINS[2], issued: Math.floor(now / 1000) }),
    now,
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, {
    version: 1, read_only: true, request_id: requestId, payment_id: paymentId, payer,
    resource, provider_id: "merchant.example", amount_base_units: "1250000",
    asset: baseRecord.asset, network: baseRecord.network, payTo: baseRecord.pay_to, status: "created",
  });
});

test("PrivatePAY status reports a private receipt only after the stored payment is paid", async () => {
  const record = { ...baseRecord, state: "paid", payment_response: { transaction: `privatepay:${"a".repeat(32)}` },
    settlement_transaction: "must-not-be-returned" };
  const result = await readPrivatePayCheckoutStatus({
    storage: testStorage(record), query: { request_id: requestId, payment_id: paymentId },
    authorization: signedAuthorization(),
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.status, "paid");
  assert.equal(result.body.reference, record.payment_response.transaction);
  assert.equal("settlement_transaction" in result.body, false);
});

test("PrivatePAY pending and expired states are derived without provider calls", async () => {
  const pending = { ...baseRecord, state: "settlement_pending", retry_after_seconds: 4 };
  const pendingResult = await readPrivatePayCheckoutStatus({ storage: testStorage(pending), query: { request_id: requestId, payment_id: paymentId }, authorization: signedAuthorization() });
  assert.equal(pendingResult.statusCode, 202);
  assert.equal(pendingResult.body.status, "pending");
  assert.equal(pendingResult.body.retry_after_seconds, 4);
  const expired = { ...baseRecord, checkout_expires_at: new Date(Date.now() - 1).toISOString() };
  const expiredResult = await readPrivatePayCheckoutStatus({ storage: testStorage(expired), query: { request_id: requestId, payment_id: paymentId }, authorization: signedAuthorization() });
  assert.equal(expiredResult.statusCode, 200);
  assert.equal(expiredResult.body.status, "expired");
  const expiredSettlement = { ...baseRecord, state: "settlement_pending", checkout_expires_at: new Date(Date.now() - 1).toISOString() };
  const unresolved = await readPrivatePayCheckoutStatus({ storage: testStorage(expiredSettlement), query: { request_id: requestId, payment_id: paymentId }, authorization: signedAuthorization() });
  assert.equal(unresolved.statusCode, 202);
  assert.equal(unresolved.body.status, "pending");
});

test("a 202 checkout is durably recorded before its signed status is read", async () => {
  const storage = new MemoryStore();
  const requestKey = "privatepay_checkout_request_test";
  await storage.put("Payments", baseRecord.id, baseRecord);
  await storage.put("Payments", requestKey, baseRecord);
  await persistPrivatePayCheckoutPending({ storage, requestKey, record: baseRecord, state: "settlement_pending", retryAfterSeconds: 4 });
  const status = await readPrivatePayCheckoutStatus({
    storage, query: { request_id: requestId, payment_id: paymentId }, authorization: signedAuthorization(),
  });
  assert.equal(status.statusCode, 202);
  assert.equal(status.body.status, "pending");
  assert.equal(status.body.retry_after_seconds, 4);
  assert.equal((await storage.get("Payments", requestKey)).state, "settlement_pending");
});

test("a delayed pending response cannot downgrade a paid checkout or overwrite a newer request", async () => {
  const storage = new MemoryStore();
  const requestKey = "privatepay_checkout_request_test";
  const paid = { ...baseRecord, state: "paid", payment_response: { transaction: "privatepay:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } };
  await storage.put("Payments", paid.id, paid);
  await storage.put("Payments", requestKey, paid);
  await persistPrivatePayCheckoutPending({ storage, requestKey, record: baseRecord, state: "settlement_pending" });
  assert.equal((await storage.get("Payments", paid.id)).state, "paid");
  assert.equal((await storage.get("Payments", requestKey)).payment_response.transaction, paid.payment_response.transaction);

  const newer = { ...baseRecord, payment_id: "4".repeat(64), id: requestKey, state: "payment_required" };
  await storage.put("Payments", baseRecord.id, { ...baseRecord, state: "payment_required" });
  await storage.put("Payments", requestKey, newer);
  await persistPrivatePayCheckoutPending({ storage, requestKey, record: baseRecord, state: "settlement_pending" });
  assert.equal((await storage.get("Payments", baseRecord.id)).state, "settlement_pending");
  assert.equal((await storage.get("Payments", requestKey)).payment_id, newer.payment_id);
  assert.equal((await storage.get("Payments", requestKey)).state, "payment_required");
});

test("a paid receipt updates only its bound checkout and cannot replace a newer request", async () => {
  const storage = new MemoryStore();
  const requestKey = "privatepay_checkout_request_test";
  await storage.put("Payments", baseRecord.id, baseRecord);
  const newer = { ...baseRecord, payment_id: "4".repeat(64), id: requestKey, state: "payment_required" };
  await storage.put("Payments", requestKey, newer);
  const paymentResponse = { success: true, transaction: `privatepay:${"b".repeat(32)}` };
  await persistPrivatePayCheckoutPaid({
    storage, requestKey, record: baseRecord, paymentResponse,
    settlementTransaction: "provider-receipt", paidAt: new Date().toISOString(),
  });
  assert.equal((await storage.get("Payments", baseRecord.id)).state, "paid");
  assert.deepEqual((await storage.get("Payments", baseRecord.id)).payment_response, paymentResponse);
  assert.equal((await storage.get("Payments", requestKey)).payment_id, newer.payment_id);

  const settled = { ...baseRecord, state: "paid", payment_response: { transaction: `privatepay:${"c".repeat(32)}` } };
  await storage.put("Payments", baseRecord.id, settled);
  await persistPrivatePayCheckoutPaid({
    storage, requestKey, record: baseRecord, paymentResponse,
    settlementTransaction: "late-provider-receipt", paidAt: new Date().toISOString(),
  });
  assert.deepEqual((await storage.get("Payments", baseRecord.id)).payment_response, settled.payment_response);
});

test("a delayed checkout challenge cannot change a paid state back to payment-required", async () => {
  const storage = new MemoryStore();
  const requestKey = "privatepay_checkout_request_test";
  const paid = { ...baseRecord, state: "paid", payment_response: { transaction: `privatepay:${"d".repeat(32)}` } };
  await storage.put("Payments", paid.id, paid);
  await storage.put("Payments", requestKey, paid);
  await persistPrivatePayCheckoutState({ storage, requestKey, record: baseRecord, state: "payment_required" });
  assert.equal((await storage.get("Payments", paid.id)).state, "paid");
  assert.equal((await storage.get("Payments", requestKey)).state, "paid");
});

test("legacy checkout status never substitutes a different current asset or recipient", async () => {
  const { asset: _asset, pay_to: _payTo, ...legacy } = baseRecord;
  await assert.rejects(readPrivatePayCheckoutStatus({
    storage: testStorage(legacy), query: { request_id: requestId, payment_id: paymentId },
    authorization: signedAuthorization(),
    config: { privatePayConfidentialMint: "wrong-asset", privatePayX402PayTo: "wrong-recipient" },
  }), error => error.statusCode === 503 && error.code === "PRIVATEPAY_STATUS_TERMS_UNAVAILABLE");
});

test("PrivatePAY status rejects stale, malformed, mismatched, and non-payer authorization", async () => {
  const query = { request_id: requestId, payment_id: paymentId };
  await assert.rejects(readPrivatePayCheckoutStatus({ storage: testStorage(), query, authorization: signedAuthorization({ issued: 1 }) }), error => error.statusCode === 401);
  await assert.rejects(readPrivatePayCheckoutStatus({ storage: testStorage(), query, authorization: "PrivatePAY-Status broken" }), error => error.statusCode === 401);
  await assert.rejects(readPrivatePayCheckoutStatus({ storage: testStorage(), query, authorization: signedAuthorization({ payment: "3".repeat(64) }) }), error => error.statusCode === 401);
  const otherRequest = `pp_${"9".repeat(32)}`;
  await assert.rejects(readPrivatePayCheckoutStatus({ storage: testStorage(), query: { ...query, request_id: otherRequest }, authorization: signedAuthorization({ request: otherRequest }) }), error => error.statusCode === 404);
  const otherPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(19));
  const otherWallet = new PublicKey(otherPair.publicKey).toBase58();
  const otherIssued = Math.floor(Date.now() / 1000);
  const message = new TextEncoder().encode(`PrivateDAO PrivatePAY status v1\norigin=${PRIVATEPAY_STATUS_ORIGINS[0]}\npayer=${otherWallet}\nrequest_id=${requestId}\npayment_id=${paymentId}\nissued_at=${otherIssued}`);
  const otherSignature = Buffer.from(nacl.sign.detached(message, otherPair.secretKey)).toString("base64");
  await assert.rejects(readPrivatePayCheckoutStatus({ storage: testStorage(), query, authorization: `PrivatePAY-Status ${otherWallet}.${otherIssued}.${otherSignature}` }), error => error.statusCode === 404);
});

test("GET /api/privatepay/x402/status routes through the signed read-only checkout handler", async () => {
  const storage = new MemoryStore();
  await storage.put("Payments", baseRecord.id, baseRecord);
  resetForTests({ storage });
  const response = await handler({
    requestContext: { http: { method: "GET", path: "/api/privatepay/x402/status" } },
    queryStringParameters: { request_id: requestId, payment_id: paymentId },
    headers: { authorization: signedAuthorization() },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).read_only, true);
  assert.equal(JSON.parse(response.body).payer, payer);
});
