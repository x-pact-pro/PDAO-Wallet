import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey, Transaction } from "@solana/web3.js";
import nacl from "tweetnacl";
import { authorizeRstDistribution, createRstDistributionPreview, prepareRstDistributionSettlement, rstAuthorizationMessage, RST_USDC_MINT } from "../src/rst-distribution.mjs";
import { executeRstAtomicBatch } from "../src/rst-batch-settlement.mjs";
import { getAssociatedTokenAddressSync } from "../src/spl-token.mjs";
import { handler, resetForTests } from "../src/handler.mjs";
import { MemoryStore } from "../src/storage.mjs";

const payerKey = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));
const payer = new PublicKey(payerKey.publicKey).toBase58();
const recipient1 = new PublicKey(new Uint8Array(32).fill(10)).toBase58();
const recipient2 = new PublicKey(new Uint8Array(32).fill(11)).toBase58();

function rule(overrides = {}, mode = "public_atomic") {
  return {
    version: "1.0", protocol: "RST", operation: "distribution",
    asset: { chain: "solana", standard: "SPL", mint: RST_USDC_MINT },
    payer,
    input: { amount: 100_000_000 },
    recipients: [
      { id: "recipient_1", address: recipient1, allocation: { operator: "scale", value: 8000 } },
      { id: "recipient_2", address: recipient2, allocation: { operator: "complement" } },
    ],
    constraints: { conservation: true, reject_overflow: true, reject_invalid_recipients: true, minimum_total_allocation: 10000 },
    settlement: { provider: "PDAO_PrivatePay", mode, atomic: true },
    authorisation: { required: true, signer: "PDAO_WALLET" },
    ...overrides,
  };
}

function request(path, method = "GET", body) {
  return handler({
    requestContext: { http: { method, path, sourceIp: "127.0.0.1" } },
    rawPath: path,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("RST calculates an exact conserved 80/20 USDC plan and binds every field to the challenge", () => {
  const preview = createRstDistributionPreview(rule(), {
    origin: "https://agents.privatedao.org", now: Date.parse("2026-12-31T12:00:00.000Z"), nonce: "ab".repeat(16),
  });
  assert.equal(preview.plan.input_amount_base_units, "100000000");
  assert.deepEqual(preview.plan.recipients.map(row => row.amount_base_units), ["80000000", "20000000"]);
  assert.deepEqual(preview.plan.recipients.map(row => row.allocation_units), ["8000", "2000"]);
  assert.equal(preview.challenge.payer, payer);
  assert.match(preview.challenge.rule_hash, /^[a-f0-9]{64}$/);
  assert.match(preview.challenge.plan_hash, /^[a-f0-9]{64}$/);
  assert.equal(Buffer.from(preview.signing_message_base64, "base64").toString("utf8"), rstAuthorizationMessage(preview.challenge).toString("utf8"));
  assert.equal(preview.settlement_capability.state, "execution_ready");
});

test("RST verifies the payer signature and refuses an altered rule", () => {
  const preview = createRstDistributionPreview(rule(), {
    origin: "https://agents.privatedao.org", now: Date.now(), nonce: "cd".repeat(16),
  });
  const signature = Buffer.from(nacl.sign.detached(rstAuthorizationMessage(preview.challenge), payerKey.secretKey)).toString("base64");
  const authorization = authorizeRstDistribution({ rule: rule(), challenge: preview.challenge, signature }, preview.challenge);
  assert.equal(authorization.status, "authorised");
  assert.equal(authorization.rule_hash, preview.challenge.rule_hash);
  assert.equal(authorization.plan_hash, preview.challenge.plan_hash);
  assert.match(authorization.message_hash, /^[a-f0-9]{64}$/);
  assert.equal(authorization.execution_reference, null);
  assert.equal(authorization.settlement_status, "execution_ready");
  assert.throws(() => authorizeRstDistribution({ rule: rule({ input: { amount: 99_000_000 } }), challenge: preview.challenge, signature }, preview.challenge),
    error => error.code === "RST_CHALLENGE_MISMATCH");
});

test("RST never represents two sequential PrivatePAY transfers as atomic settlement", () => {
  const preview = createRstDistributionPreview(rule({}, "private"), { origin: "https://agents.privatedao.org", now: Date.now(), nonce: "ef".repeat(16) });
  const signature = Buffer.from(nacl.sign.detached(rstAuthorizationMessage(preview.challenge), payerKey.secretKey)).toString("base64");
  const authorization = authorizeRstDistribution({ rule: rule({}, "private"), challenge: preview.challenge, signature }, preview.challenge);
  assert.throws(() => prepareRstDistributionSettlement(authorization), error =>
    error.code === "RST_ATOMIC_PROVIDER_UNAVAILABLE" && error.statusCode === 422);
});

test("Agent Exchange publishes the atomic batch contract and keeps private batches gated", async () => {
  resetForTests({ storage: new MemoryStore() });
  const statusResponse = await request("/api/rst/distributions/status");
  assert.equal(statusResponse.statusCode, 200);
  assert.equal(JSON.parse(statusResponse.body).wallet_authorisation, "live");

  const previewResponse = await request("/api/rst/distributions/preview", "POST", { rule: rule() });
  assert.equal(previewResponse.statusCode, 200);
  const preview = JSON.parse(previewResponse.body);
  const signature = Buffer.from(nacl.sign.detached(Buffer.from(preview.signing_message_base64, "base64"), payerKey.secretKey)).toString("base64");

  const authorizationResponse = await request("/api/rst/distributions/authorize", "POST", { rule: rule(), challenge: preview.challenge, signature });
  assert.equal(authorizationResponse.statusCode, 201);
  const authorization = JSON.parse(authorizationResponse.body);
  assert.match(authorization.authorization_id, /^rst_auth_[a-f0-9]{32}$/);
  assert.equal(authorization.settlement_status, "execution_ready");

  const replayResponse = await request("/api/rst/distributions/authorize", "POST", { rule: rule(), challenge: preview.challenge, signature });
  assert.equal(replayResponse.statusCode, 200);
  assert.equal(JSON.parse(replayResponse.body).authorization_id, authorization.authorization_id);

  assert.equal(JSON.parse(statusResponse.body).settlement.atomic_multi_recipient, true);
  assert.equal(JSON.parse(statusResponse.body).routes.execute_batch, "/api/rst/distributions/execute-batch");
});

function authorizedFixture(now = Date.now()) {
  const preview = createRstDistributionPreview(rule(), { origin: "https://agents.pdaowallet.com", now, nonce: "12".repeat(16) });
  const signature = Buffer.from(nacl.sign.detached(rstAuthorizationMessage(preview.challenge), payerKey.secretKey)).toString("base64");
  const authorization = authorizeRstDistribution({ rule: rule(), challenge: preview.challenge, signature }, preview.challenge, now + 1);
  return { preview, authorization: { id: authorization.authorization_id, kind: "rst_distribution_authorisation", ...authorization } };
}

function batchRequest(authorization, overrides = {}) {
  return {
    authorization_id: authorization.authorization_id,
    version: "1", request_id: "request-rst-80-20", idempotency_key: "settlement-rst-80-20", chain: "solana",
    asset: { symbol: "USDC", mint: RST_USDC_MINT, decimals: 6 },
    rule_hash: authorization.rule_hash, execution_plan_hash: authorization.plan_hash,
    input_amount: authorization.plan.input_amount_base_units,
    recipients: authorization.plan.recipients.map(item => ({ recipient: item.address, amount: item.amount_base_units })),
    deadline: Math.floor(Date.parse(authorization.expires_at) / 1000) - 1,
    authorisation: { signer: authorization.payer, signature: authorization.signature, message_hash: authorization.message_hash },
    ...overrides,
  };
}

function rpcFixture(state) {
  return async (_config, method, params) => {
    if (method === "getTokenAccountBalance") return { result: { value: { amount: "100000000" } } };
    if (method === "getLatestBlockhash") return { result: { value: { blockhash: new PublicKey(new Uint8Array(32).fill(19)).toBase58(), lastValidBlockHeight: 12345 } } };
    if (method === "sendTransaction") { state.sent += 1; state.signed = params[0]; return { result: state.signature }; }
    if (method === "getSignatureStatuses") return { result: { value: [state.finalized ? { confirmationStatus: "finalized", err: state.failed ? { InstructionError: [1, "Custom"] } : null } : null] } };
    if (method === "getTransaction") return { result: state.transaction };
    throw new Error(`unexpected RPC ${method}`);
  };
}

test("RST provider prepares one exact transaction and idempotently replays it", async () => {
  const storage = new MemoryStore(), { authorization } = authorizedFixture();
  await storage.put("Registry", authorization.id, authorization);
  const state = { sent: 0, signature: "", finalized: false, transaction: null };
  const input = batchRequest(authorization);
  const first = await executeRstAtomicBatch({}, storage, input, { rpc: rpcFixture(state) });
  const replay = await executeRstAtomicBatch({}, storage, input, { rpc: rpcFixture(state) });
  assert.equal(first.statusCode, 201);
  assert.equal(first.body.status, "signature_required");
  assert.deepEqual(replay.body.prepared, first.body.prepared);
  const transaction = Transaction.from(Buffer.from(first.body.prepared.transactionBase64, "base64"));
  assert.equal(transaction.instructions.length, 5);
  assert.equal(transaction.instructions.filter(instruction => instruction.programId.toBase58() === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").length, 2);
  await assert.rejects(() => executeRstAtomicBatch({}, storage, { ...input, recipients: [{ ...input.recipients[0], amount: "79999999" }, input.recipients[1]] }, { rpc: rpcFixture(state) }), error => error.code === "RST_RECIPIENT_MISMATCH");
});

test("RST provider journals once, reconciles both transfers and rejects partial evidence", async () => {
  const storage = new MemoryStore(), { authorization } = authorizedFixture();
  await storage.put("Registry", authorization.id, authorization);
  const state = { sent: 0, signature: "", finalized: false, transaction: null };
  const input = batchRequest(authorization), prepared = await executeRstAtomicBatch({}, storage, input, { rpc: rpcFixture(state) });
  const tx = Transaction.from(Buffer.from(prepared.body.prepared.transactionBase64, "base64"));
  tx.sign({ publicKey: new PublicKey(payerKey.publicKey), secretKey: payerKey.secretKey });
  const signed = tx.serialize().toString("base64");
  state.signature = (await import("bs58")).default.encode(tx.signature);
  const pending = await executeRstAtomicBatch({}, storage, { ...input, signed_transaction_base64: signed }, { rpc: rpcFixture(state) });
  assert.equal(pending.statusCode, 202);
  assert.equal(state.sent, 1);
  const mint = RST_USDC_MINT;
  state.finalized = true;
  state.transaction = { slot: 99, blockTime: 1790000000, meta: { err: null }, transaction: { message: { instructions: [
    ...authorization.plan.recipients.map(item => ({ program: "spl-token", parsed: { type: "transferChecked", info: { source: pending.body.source_token_account, destination: getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(item.address)).toBase58(), mint, authority: payer, tokenAmount: { amount: item.amount_base_units } } } })),
    { program: "spl-memo", parsed: pending.body.memo },
  ] } } };
  const settled = await executeRstAtomicBatch({}, storage, input, { rpc: rpcFixture(state) });
  assert.equal(settled.body.status, "settled");
  assert.equal(settled.body.receipt.recipients.length, 2);
  assert.equal(state.sent, 1);
  const record = await storage.get("Registry", pending.body.id);
  await storage.put("Registry", record.id, { ...record, status: "pending", settlement_status: "pending", receipt: undefined });
  state.transaction.transaction.message.instructions = state.transaction.transaction.message.instructions.slice(1);
  const review = await executeRstAtomicBatch({}, storage, input, { rpc: rpcFixture(state) });
  assert.equal(review.statusCode, 409);
  assert.equal(review.body.status, "reconciliation_required");
});

test("RST provider rejects an expired authorisation", async () => {
  const storage = new MemoryStore(), { authorization } = authorizedFixture(Date.now() - 600000);
  await storage.put("Registry", authorization.id, authorization);
  await assert.rejects(() => executeRstAtomicBatch({}, storage, batchRequest(authorization), { rpc: rpcFixture({ sent: 0 }) }), error => error.code === "RST_DEADLINE_INVALID");
});

test("RST provider records a finalized transaction failure without a partial-success receipt", async () => {
  const storage = new MemoryStore(), { authorization } = authorizedFixture();
  await storage.put("Registry", authorization.id, authorization);
  const state = { sent: 0, signature: "", finalized: false, failed: false, transaction: null };
  const input = batchRequest(authorization);
  const prepared = await executeRstAtomicBatch({}, storage, input, { rpc: rpcFixture(state) });
  const tx = Transaction.from(Buffer.from(prepared.body.prepared.transactionBase64, "base64"));
  tx.sign({ publicKey: new PublicKey(payerKey.publicKey), secretKey: payerKey.secretKey });
  state.signature = (await import("bs58")).default.encode(tx.signature);
  const pending = await executeRstAtomicBatch({}, storage, { ...input, signed_transaction_base64: tx.serialize().toString("base64") }, { rpc: rpcFixture(state) });
  assert.equal(pending.statusCode, 202);
  state.finalized = true;
  state.failed = true;
  const failed = await executeRstAtomicBatch({}, storage, input, { rpc: rpcFixture(state) });
  assert.equal(failed.body.status, "failed");
  assert.equal(failed.body.failure, "transaction_reverted");
  assert.equal(failed.body.receipt, undefined);
  assert.equal(state.sent, 1);
});

