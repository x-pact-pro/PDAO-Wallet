import { createHash } from "node:crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { PublicKey } from "@solana/web3.js";

export const PUBLIC_TRADE_SIGNING_DOMAIN = "PrivateDAO Exchange public trade v2";
export const PUBLIC_TRADE_STRATEGIES = Object.freeze(["momentum", "mean_reversion", "dca"]);
export const PUBLIC_TRADE_SOL = "11111111111111111111111111111111";
export const PUBLIC_TRADE_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const AGENT_INTENT_SIGNING_DOMAIN = "PrivateDAO Exchange agent trade intent v1";
const DAY_MS = 86_400_000;
const PDAO_JUPITER_FEE_BPS = 50;
const DEFAULT_RING = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
const mandateFields = Object.freeze([
  "owner", "agent", "sourceAccount", "mandateId", "network", "ringProgram", "privacy", "action", "venue",
  "assetMint", "destination", "feeCurrency", "maxOrderUnits", "maxDailyUnits", "maxTotalUnits", "maxOrderFee",
  "maxDailyFee", "maxTotalFee", "maxOrders", "validFrom", "expiresAt", "beneficiary", "minRateNumerator",
  "minRateDenominator", "strategy",
]);
const budgetFields = Object.freeze([
  "maxOrderUnits", "maxDailyUnits", "maxTotalUnits", "maxOrderFee", "maxDailyFee", "maxTotalFee",
]);
const scopeFields = Object.freeze(["owner", "agent", "mandateId", "mandateDigest"]);

function fail(code, message, statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function exact(value, fields, code = "BOT_TRADE_INVALID_FIELDS") {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== fields.length || fields.some((field) =>
        !Object.getOwnPropertyDescriptor(value, field)?.enumerable ||
        !("value" in Object.getOwnPropertyDescriptor(value, field)))) {
    fail(code, "The public trade request contains unsupported fields.");
  }
}

function canonicalJson(value) {
  return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])));
}

function publicKey(value, { signer = false } = {}) {
  let key;
  try {
    if (typeof value !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) throw new Error();
    key = new PublicKey(value);
    if (key.toBase58() !== value || key.toBytes().length !== 32 || (signer && !PublicKey.isOnCurve(key.toBytes()))) throw new Error();
  } catch { fail("BOT_TRADE_INVALID_ADDRESS", "A public trade address is invalid."); }
  return key;
}

function uint(value, { zero = false } = {}) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(value)) fail("BOT_TRADE_INVALID_LIMIT", "A public trade limit is invalid.");
  const parsed = BigInt(value);
  if ((!zero && parsed === 0n) || parsed > 1_000_000_000_000_000n) fail("BOT_TRADE_INVALID_LIMIT", "A public trade limit is invalid.");
  return parsed;
}

function validateMandate(value) {
  exact(value, mandateFields);
  const keys = Object.fromEntries(["owner", "agent", "sourceAccount"].map((field) => [field, publicKey(value[field], { signer: true }).toBase58()]));
  publicKey(value.assetMint);
  publicKey(value.destination);
  if (value.owner === value.sourceAccount || value.agent === value.owner || value.agent === value.sourceAccount ||
      typeof value.mandateId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value.mandateId) ||
      value.network !== "solana-mainnet" || value.ringProgram !== DEFAULT_RING || value.privacy !== "mixed" ||
      value.action !== "trade" || value.venue !== "jupiter" || value.feeCurrency !== "SOL-lamports" ||
      value.beneficiary !== value.sourceAccount || !PUBLIC_TRADE_STRATEGIES.includes(value.strategy) ||
      !((value.assetMint === PUBLIC_TRADE_SOL && value.destination === PUBLIC_TRADE_USDC) ||
        (value.assetMint === PUBLIC_TRADE_USDC && value.destination === PUBLIC_TRADE_SOL))) {
    fail("BOT_TRADE_INVALID_MANDATE", "Only a dedicated public Jupiter SOL/USDC mandate is supported.");
  }
  if (!Number.isSafeInteger(value.validFrom) || value.validFrom < 0 || !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= value.validFrom || value.expiresAt - value.validFrom > 7 * 86_400_000 ||
      !Number.isSafeInteger(value.maxOrders) || value.maxOrders < 1 || value.maxOrders > 10_000) {
    fail("BOT_TRADE_INVALID_MANDATE", "The mandate schedule or order limit is invalid.");
  }
  for (const suffix of ["Units", "Fee"]) {
    const [order, daily, total] = ["maxOrder", "maxDaily", "maxTotal"].map((prefix) => uint(value[`${prefix}${suffix}`], { zero: suffix === "Fee" }));
    if (order > daily || daily > total) fail("BOT_TRADE_INVALID_MANDATE", "Mandate spend and fee limits must increase from order to daily to total.");
  }
  uint(value.minRateNumerator);
  uint(value.minRateDenominator);
  return Object.freeze({ ...value, ...keys });
}

function digestMandate(mandate) {
  return createHash("sha256").update(canonicalJson(mandate)).digest("hex");
}

function signingBytes(kind, body) {
  return Buffer.from(`${PUBLIC_TRADE_SIGNING_DOMAIN}\n${kind}\n${canonicalJson(body)}`, "utf8");
}

function verifySignature(kind, body, signer, encoded) {
  try {
    if (typeof encoded !== "string") throw new Error();
    const signature = Buffer.from(encoded, "base64");
    if (signature.length !== 64 || signature.toString("base64") !== encoded ||
        !nacl.sign.detached.verify(signingBytes(kind, body), signature, publicKey(signer, { signer: true }).toBytes())) throw new Error();
  } catch { fail("BOT_TRADE_INVALID_SIGNATURE", "The public trade wallet signature did not verify.", 401); }
}

function scopeOf(mandate) {
  return Object.freeze({ owner: mandate.owner, agent: mandate.agent, mandateId: mandate.mandateId, mandateDigest: digestMandate(mandate) });
}

function validateApproval(value) {
  exact(value, ["mandate", "sourceSignature", "ownerSignature"]);
  const mandate = validateMandate(value.mandate);
  verifySignature("source-binding", mandate, mandate.sourceAccount, value.sourceSignature);
  verifySignature("mandate", mandate, mandate.owner, value.ownerSignature);
  return Object.freeze({ mandate, sourceSignature: value.sourceSignature, ownerSignature: value.ownerSignature });
}

function validateScope(value) {
  exact(value, scopeFields);
  publicKey(value.owner, { signer: true });
  publicKey(value.agent, { signer: true });
  if (typeof value.mandateId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value.mandateId) ||
      typeof value.mandateDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.mandateDigest)) {
    fail("BOT_TRADE_INVALID_SCOPE", "The public trade mandate reference is invalid.");
  }
  return value;
}

function mandateKey(digest) { return `public_trade_mandate_${digest}`; }
function dailyKey(digest, now) { return `public_trade_daily_${digest}_${new Date(now).toISOString().slice(0, 10)}`; }
function orderKey(digest, reference) { return `public_trade_order_${digest}_${reference}`; }

function stableJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  fail("BOT_TRADE_INVALID_INTENT", "The agent trade request contains unsupported data.");
}

function validateAgentIntent(value, mandate, now) {
  const intentFields = ["version", "mode", "reference", "mandateId", "mandateDigest", "issuedAt", "expiresAt", "review", "signature"];
  exact(value, intentFields, "BOT_TRADE_INVALID_INTENT");
  const unsigned = Object.fromEntries(intentFields.filter((field) => field !== "signature").map((field) => [field, value[field]]));
  const digest = digestMandate(mandate);
  if (value.version !== 1 || value.mode !== "public_trade" || typeof value.reference !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(value.reference) || value.mandateId !== mandate.mandateId || value.mandateDigest !== digest ||
      !Number.isSafeInteger(value.issuedAt) || !Number.isSafeInteger(value.expiresAt) || value.issuedAt > now + 5_000 ||
      value.issuedAt < now - 30_000 || value.expiresAt <= now || value.expiresAt <= value.issuedAt || value.expiresAt - value.issuedAt > 30_000 ||
      value.issuedAt < mandate.validFrom || value.issuedAt >= mandate.expiresAt) {
    fail("BOT_TRADE_INVALID_INTENT", "The agent trade request is stale or does not match this active mandate.", 409);
  }
  let signature;
  const message = Buffer.from(`${AGENT_INTENT_SIGNING_DOMAIN}\n${stableJson(unsigned)}`, "utf8");
  try {
    signature = Buffer.from(value.signature, "base64");
    if (signature.length !== 64 || signature.toString("base64") !== value.signature ||
        !nacl.sign.detached.verify(message, signature, publicKey(mandate.agent, { signer: true }).toBytes())) throw new Error();
  } catch { fail("BOT_TRADE_INVALID_SIGNATURE", "The agent trade request signature did not verify.", 401); }

  const reviewRequired = ["network", "venue", "router", "strategy", "beneficiary", "assetMint", "destination", "inputUnits",
    "quotedOutputUnits", "minimumOutputUnits", "maxNetworkFeeLamports", "maxRentLamports", "platformFeeBps", "platformFeeMint"];
  const reviewOptional = ["requestMinOutputUnits", "slippageBps"];
  if (!value.review || typeof value.review !== "object" || Array.isArray(value.review) ||
      reviewRequired.some((field) => !Object.hasOwn(value.review, field)) ||
      Object.keys(value.review).some((field) => !reviewRequired.includes(field) && !reviewOptional.includes(field)))
    fail("BOT_TRADE_INVALID_INTENT", "The agent trade review has unsupported or missing fields.");
  const r = value.review;
  const units = (field) => {
    if (typeof r[field] !== "string" || !/^[1-9][0-9]{0,15}$/.test(r[field])) fail("BOT_TRADE_INVALID_INTENT", "The agent trade amount or fee is invalid.");
    return BigInt(r[field]);
  };
  const input = units("inputUnits"), output = units("quotedOutputUnits"), minimum = units("minimumOutputUnits");
  const networkFee = units("maxNetworkFeeLamports"), rent = r.maxRentLamports === "0" ? 0n : units("maxRentLamports");
  const requestMinimum = r.requestMinOutputUnits === undefined || r.requestMinOutputUnits === "0" ? 0n : units("requestMinOutputUnits");
  const fee = networkFee + rent;
  const rateMinimum = requestMinimum || minimum;
  if (r.network !== mandate.network || r.venue !== mandate.venue || r.router !== "metis" || r.strategy !== mandate.strategy ||
      r.beneficiary !== mandate.beneficiary || r.assetMint !== mandate.assetMint || r.destination !== mandate.destination ||
      output < minimum || (requestMinimum > 0n && requestMinimum > minimum) ||
      !(r.slippageBps === undefined || r.slippageBps === null || (Number.isSafeInteger(r.slippageBps) && r.slippageBps >= 0 && r.slippageBps <= 100)) ||
      r.platformFeeBps !== PDAO_JUPITER_FEE_BPS || r.platformFeeMint !== mandate.destination ||
      fee > uint(mandate.maxOrderFee, { zero: true }) ||
      input + (mandate.assetMint === PUBLIC_TRADE_SOL ? fee : 0n) > uint(mandate.maxOrderUnits) ||
      rateMinimum * uint(mandate.minRateDenominator) < input * uint(mandate.minRateNumerator)) {
    fail("BOT_TRADE_INTENT_OUT_OF_SCOPE", "The proposed Jupiter trade exceeds the saved mandate or minimum-rate limit.", 409);
  }
  return Object.freeze({
    reference: value.reference, mandateId: value.mandateId, mandateDigest: digest,
    issuedAt: value.issuedAt, expiresAt: value.expiresAt,
    requestDigest: createHash("sha256").update(message).digest("hex"), signature: value.signature, signedIntent: value,
    review: r, reservedUnits: (input + (mandate.assetMint === PUBLIC_TRADE_SOL ? fee : 0n)).toString(), reservedFee: fee.toString(),
    day: Math.floor(now / DAY_MS),
  });
}

function statusRecord(record, scope, now, daily = null, executable = false) {
  if (!record || record.kind !== "public_trade_mandate" || record.mode !== "public_trade" ||
      record.owner !== scope.owner || record.agent !== scope.agent || record.mandate_id !== scope.mandateId ||
      record.mandate_digest !== scope.mandateDigest) {
    fail("SPR_UNKNOWN_MANDATE", "Agent Exchange could not find this signed mandate.", 404);
  }
  const mandate = record.mandate;
  const state = record.revoked_at ? "revoked" : now >= mandate.expiresAt ? "expired" : now < mandate.validFrom ? "scheduled" : "active";
  return Object.freeze({ mode: "public_trade", executable, reason: executable ? null : "BOT_TRADE_NOT_CONFIGURED", state, scope, asOf: now,
    orders: record.usage_orders ?? record.orders ?? 0, totalUnits: String(record.usage_total_units ?? record.total_units ?? "0"),
    totalFee: String(record.usage_total_fee ?? record.total_fee ?? "0"), dailyUnits: String(daily?.usage_daily_units ?? "0"), dailyFee: String(daily?.usage_daily_fee ?? "0") });
}

export function createPublicTradeApi({ storage, now = Date.now }) {
  if (!storage || typeof storage.get !== "function" || typeof storage.put !== "function") throw new TypeError("Public trade storage is required.");
  const respond = (status, body) => ({ statusCode: status, body });
  const executorReady = ["reservePublicTradeOrder", "pendingPublicTradeOrders", "claimPublicTradeOrder", "beginPublicTradeOrder"]
    .every((method) => typeof storage[method] === "function");
  async function dispatch(method, action, body = {}) {
    try {
      if (method === "GET" && action === "capabilities") {
        return respond(200, { mode: "public_trade", executable: executorReady, venues: ["jupiter"], network: "solana-mainnet",
          reason: executorReady ? null : "BOT_TRADE_NOT_CONFIGURED", signingDomain: PUBLIC_TRADE_SIGNING_DOMAIN, strategies: [...PUBLIC_TRADE_STRATEGIES] });
      }
      if (method !== "POST") fail("BOT_TRADE_METHOD_NOT_ALLOWED", "Use POST for this public trade operation.", 405);
      if (action === "prepare") {
        exact(body, ["mandate", "sourceSignature"]);
        const mandate = validateMandate(body.mandate);
        verifySignature("source-binding", mandate, mandate.sourceAccount, body.sourceSignature);
        if (now() >= mandate.expiresAt) fail("SPR_MANDATE_EXPIRED", "This public trade mandate has expired.", 409);
        return respond(200, { mandate, sourceSignature: body.sourceSignature });
      }
      if (action === "install") {
        const approval = validateApproval(body);
        const { mandate } = approval;
        const currentTime = now();
        if (currentTime >= mandate.expiresAt) fail("SPR_MANDATE_EXPIRED", "This public trade mandate has expired.", 409);
        const scope = scopeOf(mandate);
        const id = mandateKey(scope.mandateDigest);
        const item = { id, kind: "public_trade_mandate", mode: "public_trade", owner: scope.owner, agent: scope.agent,
          mandate_id: scope.mandateId, mandate_digest: scope.mandateDigest, mandate, source_signature: approval.sourceSignature,
          owner_signature: approval.ownerSignature, orders: 0, total_units: "0", total_fee: "0", daily_units: "0", daily_fee: "0",
          valid_from: mandate.validFrom, expires_at: mandate.expiresAt,
          created_at: new Date(currentTime).toISOString() };
        let replay = false;
        try { await storage.put("Registry", id, item, true); }
        catch (error) {
          const existing = await storage.get("Registry", id);
          if (!existing || existing.kind !== item.kind || existing.mandate_digest !== item.mandate_digest ||
              existing.source_signature !== item.source_signature || existing.owner_signature !== item.owner_signature) throw error;
          replay = true;
        }
        const record = await storage.get("Registry", id);
        return respond(200, { ...statusRecord(record, scope, currentTime, null, executorReady), replay });
      }
      if (action === "status") {
        exact(body, ["mandateEnvelope"]);
        const approval = validateApproval(body.mandateEnvelope);
        const scope = scopeOf(approval.mandate);
        const record = await storage.get("Registry", mandateKey(scope.mandateDigest));
        const currentTime = now();
        const daily = await storage.get("Registry", dailyKey(scope.mandateDigest, currentTime));
        return respond(200, statusRecord(record, scope, currentTime, daily, executorReady));
      }
      if (action === "submit") {
        exact(body, ["mandateEnvelope", "intent"]);
        const approval = validateApproval(body.mandateEnvelope);
        const { mandate } = approval;
        const currentTime = now();
        const scope = scopeOf(mandate);
        const record = await storage.get("Registry", mandateKey(scope.mandateDigest));
        const state = statusRecord(record, scope, currentTime, null, executorReady);
        if (state.state !== "active") fail("SPR_MANDATE_INACTIVE", "Only an active signed mandate can receive an agent trade request.", 409);
        const intent = validateAgentIntent(body.intent, mandate, currentTime);
        if (typeof storage.reservePublicTradeOrder !== "function")
          fail("BOT_TRADE_STORAGE_UNAVAILABLE", "Agent Exchange cannot atomically reserve this mandate's trading limits.", 503);
        let reserved;
        try {
          reserved = await storage.reservePublicTradeOrder({
            mandateId: mandateKey(scope.mandateDigest), dailyId: dailyKey(scope.mandateDigest, currentTime),
            orderId: orderKey(scope.mandateDigest, intent.reference), scope, intent,
            limits: { maxOrders: mandate.maxOrders, maxTotalUnits: mandate.maxTotalUnits, maxTotalFee: mandate.maxTotalFee,
              maxDailyUnits: mandate.maxDailyUnits, maxDailyFee: mandate.maxDailyFee },
            now: currentTime,
          });
        } catch (error) {
          if (error?.name === "ConditionalCheckFailedException" || error?.name === "TransactionCanceledException")
            fail("BOT_TRADE_LIMIT_REACHED", "The mandate's order, daily or lifetime allowance is already reserved.", 409);
          throw error;
        }
        return respond(200, { mode: "public_trade", state: reserved.order.state, reference: intent.reference,
          mandateDigest: scope.mandateDigest, requestDigest: intent.requestDigest, expiresAt: intent.expiresAt, replay: reserved.replay });
      }
      if (action === "next") {
        exact(body, ["mandateEnvelope", "installationId"]);
        const approval = validateApproval(body.mandateEnvelope);
        const scope = scopeOf(approval.mandate);
        const currentTime = now();
        const state = statusRecord(await storage.get("Registry", mandateKey(scope.mandateDigest)), scope, currentTime, null, executorReady);
        if (state.state !== "active") fail("SPR_MANDATE_INACTIVE", "Only an active signed mandate can run its local executor.", 409);
        if (typeof body.installationId !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(body.installationId))
          fail("BOT_TRADE_INVALID_CLAIM", "The local executor claim is invalid.");
        if (typeof storage.pendingPublicTradeOrders !== "function" || typeof storage.claimPublicTradeOrder !== "function")
          fail("BOT_TRADE_STORAGE_UNAVAILABLE", "Agent Exchange cannot find and safely claim local trade requests.", 503);
        const pending = await storage.pendingPublicTradeOrders({ scope, installationId: body.installationId, now: currentTime, limit: 3 });
        for (const order of pending) {
          let claimed;
          try {
            claimed = await storage.claimPublicTradeOrder({ id: order.id, mandateId: mandateKey(scope.mandateDigest), reference: order.reference,
              scope, installationId: body.installationId, now: currentTime, claimExpiresAt: Math.min(currentTime + 30_000, approval.mandate.expiresAt) });
          } catch (error) {
            if (["ConditionalCheckFailedException", "TransactionCanceledException"].includes(error?.name)) continue;
            throw error;
          }
          const verifiedIntent = claimed?.intent && validateAgentIntent(claimed.intent, approval.mandate, currentTime);
          if (!claimed || claimed.mandate_digest !== scope.mandateDigest || !verifiedIntent ||
              claimed.request_digest !== verifiedIntent.requestDigest) {
            fail("BOT_TRADE_STORAGE_UNAVAILABLE", "The stored trade request could not be verified.", 503);
          }
          return respond(200, { mode: "public_trade", state: "claimed", reference: claimed.reference,
            mandateDigest: scope.mandateDigest, requestDigest: claimed.request_digest, claimExpiresAt: claimed.claim_expires_at,
            intent: claimed.intent });
        }
        return respond(200, { mode: "public_trade", state: "empty", mandateDigest: scope.mandateDigest, asOf: currentTime });
      }
      if (action === "claim") {
        exact(body, ["mandateEnvelope", "reference", "installationId"]);
        const approval = validateApproval(body.mandateEnvelope);
        const scope = scopeOf(approval.mandate);
        const currentTime = now();
        statusRecord(await storage.get("Registry", mandateKey(scope.mandateDigest)), scope, currentTime, null, executorReady);
        if (typeof body.reference !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.reference) ||
            typeof body.installationId !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(body.installationId))
          fail("BOT_TRADE_INVALID_CLAIM", "The local executor claim is invalid.");
        if (typeof storage.claimPublicTradeOrder !== "function")
          fail("BOT_TRADE_STORAGE_UNAVAILABLE", "Agent Exchange cannot safely claim a local trade request.", 503);
        let claimed;
        try {
          claimed = await storage.claimPublicTradeOrder({ id: orderKey(scope.mandateDigest, body.reference), mandateId: mandateKey(scope.mandateDigest),
            reference: body.reference, scope,
            installationId: body.installationId, now: currentTime, claimExpiresAt: Math.min(currentTime + 30_000, approval.mandate.expiresAt) });
        } catch (error) {
          if (["ConditionalCheckFailedException", "TransactionCanceledException"].includes(error?.name))
            fail("SPR_ORDER_NOT_CLAIMABLE", "This trade request is unavailable or already claimed.", 409);
          throw error;
        }
        const verifiedIntent = claimed?.intent && validateAgentIntent(claimed.intent, approval.mandate, currentTime);
        if (!claimed || claimed.mandate_digest !== scope.mandateDigest || claimed.reference !== body.reference ||
            !verifiedIntent || claimed.request_digest !== verifiedIntent.requestDigest)
          fail("BOT_TRADE_STORAGE_UNAVAILABLE", "The stored trade request could not be verified.", 503);
        return respond(200, { mode: "public_trade", state: claimed.state, reference: claimed.reference,
          mandateDigest: scope.mandateDigest, requestDigest: claimed.request_digest, claimExpiresAt: claimed.claim_expires_at,
          intent: claimed.intent });
      }
      if (action === "begin") {
        exact(body, ["mandateEnvelope", "reference", "requestDigest", "installationId"]);
        const approval = validateApproval(body.mandateEnvelope);
        const scope = scopeOf(approval.mandate);
        const currentTime = now();
        const state = statusRecord(await storage.get("Registry", mandateKey(scope.mandateDigest)), scope, currentTime, null, executorReady);
        if (state.state !== "active") fail("SPR_MANDATE_INACTIVE", "Only an active signed mandate can start a local trade.", 409);
        if (typeof body.reference !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.reference) ||
            typeof body.requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(body.requestDigest) ||
            typeof body.installationId !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(body.installationId))
          fail("BOT_TRADE_INVALID_CLAIM", "The local executor signing reference is invalid.");
        if (typeof storage.beginPublicTradeOrder !== "function")
          fail("BOT_TRADE_STORAGE_UNAVAILABLE", "Agent Exchange cannot persist the local signing boundary.", 503);
        let begun;
        try {
          begun = await storage.beginPublicTradeOrder({ id: orderKey(scope.mandateDigest, body.reference),
            mandateId: mandateKey(scope.mandateDigest), reference: body.reference, requestDigest: body.requestDigest,
            scope, installationId: body.installationId, now: currentTime });
        } catch (error) {
          if (["ConditionalCheckFailedException", "TransactionCanceledException"].includes(error?.name))
            fail("SPR_ORDER_NOT_CLAIMABLE", "This trade is no longer claimed by this local executor and cannot start signing.", 409);
          throw error;
        }
        const order = begun?.order;
        if (!order || order.kind !== "public_trade_order" || order.state !== "signing" ||
            order.mandate_digest !== scope.mandateDigest || order.reference !== body.reference ||
            order.request_digest !== body.requestDigest || order.claim_installation_id !== body.installationId)
          fail("BOT_TRADE_STORAGE_UNAVAILABLE", "The local signing boundary could not be verified.", 503);
        return respond(200, { mode: "public_trade", state: "signing", reference: order.reference,
          mandateDigest: scope.mandateDigest, requestDigest: order.request_digest, replay: Boolean(begun.replay) });
      }
      if (action === "revoke") {
        exact(body, ["scope", "ownerSignature"]);
        const scope = validateScope(body.scope);
        verifySignature("revoke", scope, scope.owner, body.ownerSignature);
        const id = mandateKey(scope.mandateDigest);
        const current = await storage.get("Registry", id);
        statusRecord(current, scope, now(), null, executorReady);
        if (typeof storage.revokePublicTradeMandate !== "function")
          fail("BOT_TRADE_STORAGE_UNAVAILABLE", "Agent Exchange cannot safely persist a mandate revocation.", 503);
        const changed = await storage.revokePublicTradeMandate({ id, scope, signature: body.ownerSignature, revokedAt: new Date(now()).toISOString() });
        const record = changed.record || await storage.get("Registry", id);
        return respond(200, { ...statusRecord(record, scope, now(), null, executorReady), replay: !changed.updated });
      }
      if (action === "receipt") {
        exact(body, ["mandateEnvelope", "reference"]);
        const approval = validateApproval(body.mandateEnvelope);
        const scope = scopeOf(approval.mandate);
        statusRecord(await storage.get("Registry", mandateKey(scope.mandateDigest)), scope, now(), null, executorReady);
        if (typeof body.reference !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.reference))
          fail("SPR_INVALID_REFERENCE", "The public trade reference is invalid.");
        const order = await storage.get("Registry", orderKey(scope.mandateDigest, body.reference));
        if (!order || order.kind !== "public_trade_order" || order.mandate_digest !== scope.mandateDigest || order.reference !== body.reference)
          fail("SPR_NOT_RESERVED", "No trade reservation exists for this mandate and reference.", 404);
        return respond(200, { mode: "public_trade", state: order.state === "signing" ? "signing" : "reserved", reference: order.reference,
          mandateDigest: scope.mandateDigest, requestDigest: order.request_digest, signature: null, review: null, outcome: null });
      }
      fail("BOT_TRADE_NOT_FOUND", "This public trade operation is not available.", 404);
    } catch (error) {
      return respond(Number(error?.statusCode) || 400, { error: "request_failed", code: error?.code || "BOT_TRADE_REQUEST_REJECTED", message: error?.message || "Public trade request failed." });
    }
  }
  return Object.freeze({ dispatch });
}
