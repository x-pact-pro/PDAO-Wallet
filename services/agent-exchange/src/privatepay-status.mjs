import { PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";

export const PRIVATEPAY_STATUS_ORIGINS = Object.freeze([
  "https://agent.pdaowallet.com",
  "https://agents.pdaowallet.com",
  "https://agents.privatedao.org",
]);

const PAYMENT_ID = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^pp_[a-f0-9]{32}$/;
const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function notFound() {
  return Object.assign(new Error("PrivatePAY checkout was not found."), { statusCode: 404, code: "PRIVATEPAY_CHECKOUT_NOT_FOUND" });
}

function unauthorized() {
  return Object.assign(new Error("A recent payer signature is required to read this checkout."), { statusCode: 401, code: "PRIVATEPAY_STATUS_UNAUTHORIZED" });
}

function statusMessage(origin, payer, requestId, paymentId, issuedAt) {
  return `PrivateDAO PrivatePAY status v1\norigin=${origin}\npayer=${payer}\nrequest_id=${requestId}\npayment_id=${paymentId}\nissued_at=${issuedAt}`;
}

function decodeSignature(encoded) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length === 64 && bytes.toString("base64") === encoded ? bytes : null;
}

function authorizedOrigin(signature, payer, requestId, paymentId, issuedAt) {
  let publicKey;
  try {
    if (!WALLET.test(payer) || new PublicKey(payer).toBase58() !== payer) return null;
    publicKey = new PublicKey(payer).toBytes();
  } catch { return null; }
  for (const origin of PRIVATEPAY_STATUS_ORIGINS) {
    const message = new TextEncoder().encode(statusMessage(origin, payer, requestId, paymentId, issuedAt));
    if (nacl.sign.detached.verify(message, signature, publicKey)) return origin;
  }
  return null;
}

function paymentStatus(record, now) {
  if (["paid", "settled"].includes(record.state)) return "paid";
  if (["settling", "settlement_pending"].includes(record.state)) return "pending";
  const expiry = record.checkout_expires_at || record.expires_at;
  if (expiry && Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) <= now) return "expired";
  if (["failed", "settlement_failed", "challenge_failed"].includes(record.state)) return "failed";
  if (record.state === "creating") return "pending";
  if (["checkout_created", "payment_required"].includes(record.state)) return "created";
  return null;
}

export async function persistPrivatePayCheckoutState({ storage, requestKey, record, state, retryAfterSeconds, now = Date.now }) {
  if (!record?.payment_id) return;
  const changes = { state, updated_at: new Date(now()).toISOString() };
  if (retryAfterSeconds !== undefined)
    changes.retry_after_seconds = Math.max(1, Math.min(60, Number(retryAfterSeconds) || 2));
  return storage.updatePrivatePayCheckout({
    paymentId: record.payment_id,
    requestId: record.request_id,
    payer: record.payer,
    requestKey,
    onlyIfUnpaid: true,
    changes,
  });
}

export async function persistPrivatePayCheckoutPending({ storage, requestKey, record, state, retryAfterSeconds = 2, now = Date.now }) {
  return persistPrivatePayCheckoutState({ storage, requestKey, record, state, retryAfterSeconds, now });
}

export async function persistPrivatePayCheckoutPaid({ storage, requestKey, record, paymentResponse, settlementTransaction, paidAt, now = Date.now }) {
  if (!record?.payment_id) return;
  return storage.updatePrivatePayCheckout({
    paymentId: record.payment_id,
    requestId: record.request_id,
    payer: record.payer,
    requestKey,
    onlyIfUnpaid: true,
    changes: {
      state: "paid",
      paid_at: paidAt,
      payment_response: paymentResponse,
      settlement_transaction: settlementTransaction ?? null,
      updated_at: new Date(now()).toISOString(),
    },
  });
}

/** Reads the Exchange-owned checkout record after verifying a short-lived payer message signature. */
export async function readPrivatePayCheckoutStatus({ storage, query = {}, authorization = "", now = Date.now() }) {
  const requestId = String(query.request_id || "").trim();
  const paymentId = String(query.payment_id || "").trim();
  if (!REQUEST_ID.test(requestId) || !PAYMENT_ID.test(paymentId)) throw notFound();

  const match = /^PrivatePAY-Status ([1-9A-HJ-NP-Za-km-z]{32,44})\.([0-9]{10})\.(.+)$/.exec(String(authorization).trim());
  if (!match) throw unauthorized();
  const [, payer, issuedAt, encoded] = match;
  const issuedSeconds = Number(issuedAt);
  if (!Number.isSafeInteger(issuedSeconds) || Math.abs(Math.floor(now / 1000) - issuedSeconds) > 300) throw unauthorized();
  const signature = decodeSignature(encoded);
  if (!signature || !authorizedOrigin(signature, payer, requestId, paymentId, issuedAt)) throw unauthorized();

  if (!storage || typeof storage.get !== "function")
    throw Object.assign(new Error("PrivatePAY checkout storage is unavailable."), { statusCode: 503, code: "PRIVATEPAY_STATUS_STORAGE_UNAVAILABLE" });
  const record = await storage.get("Payments", `privatepay_checkout_${paymentId}`);
  if (!record || record.kind !== "privatepay_checkout" || record.payment_id !== paymentId
    || record.request_id !== requestId || record.payer !== payer) throw notFound();

  const status = paymentStatus(record, now);
  if (!status)
    throw Object.assign(new Error("PrivatePAY checkout status is not available."), { statusCode: 503, code: "PRIVATEPAY_STATUS_UNKNOWN" });
  const reference = status === "paid" ? record.payment_response?.transaction : undefined;
  if (status === "paid" && !/^privatepay:[a-f0-9]{32}$/.test(String(reference || "")))
    throw Object.assign(new Error("PrivatePAY receipt reference is unavailable."), { statusCode: 503, code: "PRIVATEPAY_STATUS_RECEIPT_UNAVAILABLE" });

  const body = {
    version: 1,
    read_only: true,
    request_id: requestId,
    payment_id: paymentId,
    payer,
    resource: record.resource,
    provider_id: record.provider_id,
    amount_base_units: record.amount_base_units,
    asset: record.asset,
    network: record.network,
    payTo: record.pay_to,
    status,
    ...(status === "paid" ? { reference } : {}),
    ...(status === "pending" ? { retry_after_seconds: Number(record.retry_after_seconds) || 2 } : {}),
  };
  if (![body.resource, body.provider_id, body.amount_base_units, body.asset, body.network, body.payTo]
    .every(value => typeof value === "string" && value.length > 0))
    throw Object.assign(new Error("PrivatePAY checkout terms are incomplete."), { statusCode: 503, code: "PRIVATEPAY_STATUS_TERMS_UNAVAILABLE" });
  return { statusCode: status === "pending" ? 202 : 200, body };
}
