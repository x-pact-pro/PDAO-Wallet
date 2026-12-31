import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import { authorizeRstDistribution, createRstDistributionPreview, prepareRstDistributionSettlement, rstAuthorizationMessage, RST_USDC_MINT } from "../src/rst-distribution.mjs";
import { handler, resetForTests } from "../src/handler.mjs";
import { MemoryStore } from "../src/storage.mjs";

const payerKey = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));
const payer = new PublicKey(payerKey.publicKey).toBase58();
const recipient1 = new PublicKey(new Uint8Array(32).fill(10)).toBase58();
const recipient2 = new PublicKey(new Uint8Array(32).fill(11)).toBase58();

function rule(overrides = {}) {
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
    settlement: { provider: "PDAO_PrivatePay", mode: "private", atomic: true },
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
  assert.equal(preview.settlement_capability.state, "awaiting_provider_batch_contract");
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
  assert.equal(authorization.execution_reference, null);
  assert.equal(authorization.settlement_status, "awaiting_provider_batch_contract");
  assert.throws(() => authorizeRstDistribution({ rule: rule({ input: { amount: 99_000_000 } }), challenge: preview.challenge, signature }, preview.challenge),
    error => error.code === "RST_CHALLENGE_MISMATCH");
});

test("RST never represents two sequential PrivatePAY transfers as atomic settlement", () => {
  const preview = createRstDistributionPreview(rule(), { origin: "https://agents.privatedao.org", now: Date.now(), nonce: "ef".repeat(16) });
  const signature = Buffer.from(nacl.sign.detached(rstAuthorizationMessage(preview.challenge), payerKey.secretKey)).toString("base64");
  const authorization = authorizeRstDistribution({ rule: rule(), challenge: preview.challenge, signature }, preview.challenge);
  assert.throws(() => prepareRstDistributionSettlement(authorization), error =>
    error.code === "RST_ATOMIC_PROVIDER_UNAVAILABLE" && error.statusCode === 422);
});

test("Agent Exchange publishes preview and wallet authorisation but gates unsupported atomic settlement", async () => {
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
  assert.equal(authorization.settlement_status, "awaiting_provider_batch_contract");

  const replayResponse = await request("/api/rst/distributions/authorize", "POST", { rule: rule(), challenge: preview.challenge, signature });
  assert.equal(replayResponse.statusCode, 200);
  assert.equal(JSON.parse(replayResponse.body).authorization_id, authorization.authorization_id);

  const prepareResponse = await request("/api/rst/distributions/prepare", "POST", { authorization_id: authorization.authorization_id });
  assert.equal(prepareResponse.statusCode, 422);
  assert.equal(JSON.parse(prepareResponse.body).code, "RST_ATOMIC_PROVIDER_UNAVAILABLE");
});

