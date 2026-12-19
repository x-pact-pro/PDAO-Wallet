import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import nacl from "tweetnacl";
import { Keypair } from "@solana/web3.js";
import { MemoryStore } from "../src/storage.mjs";
import { handler, resetForTests } from "../src/handler.mjs";
import {
  createPublicTradeApi,
  PUBLIC_TRADE_SIGNING_DOMAIN,
  PUBLIC_TRADE_SOL,
  PUBLIC_TRADE_USDC,
} from "../src/public-trade.mjs";

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

function sign(keypair, kind, body) {
  return Buffer.from(nacl.sign.detached(
    Buffer.from(`${PUBLIC_TRADE_SIGNING_DOMAIN}\n${kind}\n${stable(body)}`), keypair.secretKey,
  )).toString("base64");
}

function fixture(now = Date.now()) {
  const owner = Keypair.generate();
  const agent = Keypair.generate();
  const source = Keypair.generate();
  const mandate = {
    owner: owner.publicKey.toBase58(), agent: agent.publicKey.toBase58(), sourceAccount: source.publicKey.toBase58(),
    mandateId: "mandate_test_1", network: "solana-mainnet", ringProgram: "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
    privacy: "mixed", action: "trade", venue: "jupiter", assetMint: PUBLIC_TRADE_SOL, destination: PUBLIC_TRADE_USDC,
    feeCurrency: "SOL-lamports", maxOrderUnits: "10000000", maxDailyUnits: "30000000", maxTotalUnits: "100000000",
    maxOrderFee: "100000", maxDailyFee: "300000", maxTotalFee: "1000000", maxOrders: 10,
    validFrom: now - 1000, expiresAt: now + 3_600_000, beneficiary: source.publicKey.toBase58(),
    minRateNumerator: "1000000", minRateDenominator: "1000000", strategy: "dca",
  };
  const sourceSignature = sign(source, "source-binding", mandate);
  const ownerSignature = sign(owner, "mandate", mandate);
  const approval = { mandate, sourceSignature, ownerSignature };
  const scope = {
    owner: mandate.owner, agent: mandate.agent, mandateId: mandate.mandateId,
    mandateDigest: null,
  };
  return { owner, agent, source, mandate, approval, scope, now };
}

function makeAgentIntent(f, now, reference, changes = {}) {
  const mandateDigest = createHash("sha256").update(stable(f.mandate)).digest("hex");
  const unsigned = {
    version: 1, mode: "public_trade", reference, mandateId: f.mandate.mandateId, mandateDigest,
    issuedAt: now, expiresAt: Math.min(now + 20_000, f.mandate.expiresAt),
    review: {
      network: "solana-mainnet", venue: "jupiter", router: "metis", strategy: f.mandate.strategy,
      beneficiary: f.mandate.beneficiary, assetMint: f.mandate.assetMint, destination: f.mandate.destination,
      inputUnits: "1000000", quotedOutputUnits: "1100000", minimumOutputUnits: "1000000",
      maxNetworkFeeLamports: "20000", maxRentLamports: "10000", requestMinOutputUnits: "1000000",
      slippageBps: 100, platformFeeBps: 50, platformFeeMint: f.mandate.destination,
    },
    ...changes,
  };
  const signature = Buffer.from(nacl.sign.detached(Buffer.from(`PrivateDAO Exchange agent trade intent v1\n${stable(unsigned)}`), f.agent.secretKey)).toString("base64");
  return { ...unsigned, signature };
}

test("public trade capabilities advertise the configured local executor only when atomic queue storage exists", async () => {
  const api = createPublicTradeApi({ storage: new MemoryStore() });
  const response = await api.dispatch("GET", "capabilities");
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    mode: "public_trade", executable: true, venues: ["jupiter"], network: "solana-mainnet",
    reason: null, signingDomain: PUBLIC_TRADE_SIGNING_DOMAIN,
    strategies: ["momentum", "mean_reversion", "dca"],
  });

  const basic = new MemoryStore();
  const incomplete = createPublicTradeApi({ storage: { get: basic.get.bind(basic), put: basic.put.bind(basic) } });
  const unavailable = await incomplete.dispatch("GET", "capabilities");
  assert.equal(unavailable.body.executable, false);
  assert.equal(unavailable.body.reason, "BOT_TRADE_NOT_CONFIGURED");
});

test("Agent Exchange exposes the public trade API contract at its HTTP route", async () => {
  resetForTests({ storage: new MemoryStore() });
  const response = await handler({ requestContext: { http: { method: "GET", path: "/api/bot-trades/capabilities" } } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(response.body), {
    mode: "public_trade", executable: true, venues: ["jupiter"], network: "solana-mainnet",
    reason: null, signingDomain: PUBLIC_TRADE_SIGNING_DOMAIN,
    strategies: ["momentum", "mean_reversion", "dca"],
  });
});

test("public trade validates and installs signed mandates while exposing the scoped local executor", async () => {
  const time = Date.now();
  const storage = new MemoryStore();
  const api = createPublicTradeApi({ storage, now: () => time });
  const f = fixture(time);

  const prepared = await api.dispatch("POST", "prepare", { mandate: f.mandate, sourceSignature: f.approval.sourceSignature });
  assert.equal(prepared.statusCode, 200);

  const installed = await api.dispatch("POST", "install", f.approval);
  assert.equal(installed.statusCode, 200);
  assert.equal(installed.body.state, "active");
  assert.equal(installed.body.executable, true);

  const mandateDigest = createHash("sha256").update(stable(f.mandate)).digest("hex");
  assert.equal((await storage.get("Registry", `public_trade_mandate_${mandateDigest}`)).mandate_digest, mandateDigest);
});

test("stored mandates remain readable and owner-revocable without claiming execution", async () => {
  const time = Date.now();
  const storage = new MemoryStore();
  const api = createPublicTradeApi({ storage, now: () => time });
  const f = fixture(time);
  const mandateDigest = createHash("sha256").update(stable(f.mandate)).digest("hex");
  const scope = { owner: f.mandate.owner, agent: f.mandate.agent, mandateId: f.mandate.mandateId, mandateDigest };
  const id = `public_trade_mandate_${mandateDigest}`;
  await storage.put("Registry", id, {
    id, kind: "public_trade_mandate", mode: "public_trade", owner: scope.owner, agent: scope.agent,
    mandate_id: scope.mandateId, mandate_digest: mandateDigest, mandate: f.mandate,
    source_signature: f.approval.sourceSignature, owner_signature: f.approval.ownerSignature,
    orders: 0, total_units: "0", total_fee: "0", daily_units: "0", daily_fee: "0",
  });

  const checked = await api.dispatch("POST", "status", { mandateEnvelope: f.approval });
  assert.equal(checked.statusCode, 200);
  assert.deepEqual(checked.body.scope, scope);
  assert.equal(checked.body.state, "active");
  assert.equal(checked.body.executable, true);
  assert.equal(checked.body.reason, null);

  const revokeBody = { scope, ownerSignature: sign(f.owner, "revoke", scope) };
  const revoked = await api.dispatch("POST", "revoke", revokeBody);
  assert.equal(revoked.statusCode, 200);
  assert.equal(revoked.body.state, "revoked");
  assert.equal(revoked.body.executable, true);
  assert.equal(revoked.body.replay, false);
  const repeated = await api.dispatch("POST", "revoke", revokeBody);
  assert.equal(repeated.statusCode, 200);
  assert.equal(repeated.body.state, "revoked");
  assert.equal(repeated.body.executable, true);
  assert.equal(repeated.body.replay, true);
  const afterRevoke = await api.dispatch("POST", "status", { mandateEnvelope: f.approval });
  assert.equal(afterRevoke.body.state, "revoked");
  assert.equal(afterRevoke.body.executable, true);
});

test("public trade API rejects altered mandates, wrong signers, unknown scopes, and unreserved receipts", async () => {
  const now = Date.now();
  const api = createPublicTradeApi({ storage: new MemoryStore(), now: () => now });
  const f = fixture(now);
  const altered = { ...f.mandate, maxOrderUnits: "10000001" };
  const wrongSource = await api.dispatch("POST", "prepare", { mandate: altered, sourceSignature: f.approval.sourceSignature });
  assert.equal(wrongSource.statusCode, 401);
  assert.equal(wrongSource.body.code, "BOT_TRADE_INVALID_SIGNATURE");

  const wrongOwner = await api.dispatch("POST", "install", { ...f.approval, ownerSignature: f.approval.sourceSignature });
  assert.equal(wrongOwner.statusCode, 401);

  const missing = await api.dispatch("POST", "status", { mandateEnvelope: f.approval });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.code, "SPR_UNKNOWN_MANDATE");

  const receipt = await api.dispatch("POST", "receipt", { mandateEnvelope: f.approval, reference: "order_missing" });
  assert.equal(receipt.statusCode, 404);
  assert.equal(receipt.body.code, "SPR_UNKNOWN_MANDATE");
});

test("public trade API rejects unsupported routes and expired mandates", async () => {
  let time = Date.now();
  const api = createPublicTradeApi({ storage: new MemoryStore(), now: () => time });
  const f = fixture(time);
  const method = await api.dispatch("DELETE", "prepare");
  assert.equal(method.statusCode, 405);
  time = f.mandate.expiresAt;
  const expired = await api.dispatch("POST", "prepare", { mandate: f.mandate, sourceSignature: f.approval.sourceSignature });
  assert.equal(expired.statusCode, 409);
  assert.equal(expired.body.code, "SPR_MANDATE_EXPIRED");
  const noLongerActive = await api.dispatch("POST", "install", f.approval);
  assert.equal(noLongerActive.statusCode, 409);
  assert.equal(noLongerActive.body.code, "SPR_MANDATE_EXPIRED");
  const unknown = await api.dispatch("POST", "nonesuch", {});
  assert.equal(unknown.statusCode, 404);
});

test("public trade queues a signed agent intent once, enforces mandate budgets, and leases it to one local executor", async () => {
  let now = Date.now();
  const storage = new MemoryStore();
  const api = createPublicTradeApi({ storage, now: () => now });
  const f = fixture(now);
  const installed = await api.dispatch("POST", "install", f.approval);
  assert.equal(installed.statusCode, 200);

  const intent = makeAgentIntent(f, now, "order_001");
  const envelope = { mandateEnvelope: f.approval, intent };
  const submitted = await api.dispatch("POST", "submit", envelope);
  assert.equal(submitted.statusCode, 200);
  assert.equal(submitted.body.state, "reserved");
  assert.equal(submitted.body.replay, false);
  const replay = await api.dispatch("POST", "submit", envelope);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.body.replay, true);

  const receipt = await api.dispatch("POST", "receipt", { mandateEnvelope: f.approval, reference: "order_001" });
  assert.equal(receipt.statusCode, 200);
  assert.equal(receipt.body.requestDigest, submitted.body.requestDigest);

  const invalidSignature = { ...makeAgentIntent(f, now, "order_002"), signature: intent.signature };
  const rejected = await api.dispatch("POST", "submit", { mandateEnvelope: f.approval, intent: invalidSignature });
  assert.equal(rejected.statusCode, 401);
  assert.equal(rejected.body.code, "BOT_TRADE_INVALID_SIGNATURE");

  const installationId = "browser_installation_1234";
  const claim = await api.dispatch("POST", "claim", { mandateEnvelope: f.approval, reference: "order_001", installationId });
  assert.equal(claim.statusCode, 200);
  assert.equal(claim.body.state, "claimed");
  assert.equal(claim.body.intent.reference, "order_001");
  const secondClaim = await api.dispatch("POST", "claim", { mandateEnvelope: f.approval, reference: "order_001", installationId: "other_installation_123" });
  assert.equal(secondClaim.statusCode, 409);

  const begun = await api.dispatch("POST", "begin", { mandateEnvelope: f.approval, reference: "order_001",
    requestDigest: submitted.body.requestDigest, installationId });
  assert.equal(begun.statusCode, 200);
  assert.equal(begun.body.state, "signing");
  assert.equal(begun.body.replay, false);
  const beginReplay = await api.dispatch("POST", "begin", { mandateEnvelope: f.approval, reference: "order_001",
    requestDigest: submitted.body.requestDigest, installationId });
  assert.equal(beginReplay.statusCode, 200);
  assert.equal(beginReplay.body.replay, true);
  now += 31_000;
  const anotherClaimAfterLease = await api.dispatch("POST", "claim", { mandateEnvelope: f.approval, reference: "order_001",
    installationId: "other_installation_123" });
  assert.equal(anotherClaimAfterLease.statusCode, 409);
  const signingReceipt = await api.dispatch("POST", "receipt", { mandateEnvelope: f.approval, reference: "order_001" });
  assert.equal(signingReceipt.body.state, "signing");
  assert.equal(signingReceipt.body.signature, null);

  const status = await api.dispatch("POST", "status", { mandateEnvelope: f.approval });
  assert.equal(status.statusCode, 200);
  assert.equal(status.body.orders, 1);
  assert.equal(status.body.totalUnits, "1030000");
  assert.equal(status.body.totalFee, "30000");
  assert.equal(status.body.dailyUnits, "1030000");
});

test("public trade reservation rejects intents outside the signed order and daily limits", async () => {
  const now = Date.now();
  const storage = new MemoryStore();
  const api = createPublicTradeApi({ storage, now: () => now });
  const f = fixture(now);
  await api.dispatch("POST", "install", f.approval);
  const tooLarge = makeAgentIntent(f, now, "large_order", { review: {
    ...makeAgentIntent(f, now, "unused").review, inputUnits: "10000001",
  } });
  const outOfScope = await api.dispatch("POST", "submit", { mandateEnvelope: f.approval, intent: tooLarge });
  assert.equal(outOfScope.statusCode, 409);
  assert.equal(outOfScope.body.code, "BOT_TRADE_INTENT_OUT_OF_SCOPE");

  const noFee = makeAgentIntent(f, now, "fee_bypass", { review: {
    ...makeAgentIntent(f, now, "unused_fee").review, platformFeeBps: 0, platformFeeMint: null,
  } });
  const feeBypass = await api.dispatch("POST", "submit", { mandateEnvelope: f.approval, intent: noFee });
  assert.equal(feeBypass.statusCode, 409);
  assert.equal(feeBypass.body.code, "BOT_TRADE_INTENT_OUT_OF_SCOPE");

  const requests = Array.from({ length: 11 }, (_, index) => {
    const intent = makeAgentIntent(f, now, `daily_${index}`);
    return api.dispatch("POST", "submit", { mandateEnvelope: f.approval, intent });
  });
  const results = await Promise.all(requests);
  assert.equal(results.filter(result => result.statusCode === 200).length, 10);
  assert.equal(results.filter(result => result.body.code === "BOT_TRADE_LIMIT_REACHED").length, 1);
});
