import { createHash, randomBytes } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

export const RST_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const RST_SIGNING_DOMAIN = "PDAO Wallet RST distribution authorization v1";
const BPS = 10_000n;
const MAX_AMOUNT = 18_446_744_073_709_551_615n;
const MAX_RECIPIENTS = 32;
const CHALLENGE_TTL_SECONDS = 300;

function fail(code, message, statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function exactObject(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("RST_INVALID_RULE", `${label} must be an object.`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail("RST_INVALID_RULE", `${label} contains unsupported or missing fields.`);
  }
  return value;
}

export function canonicalRstJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalRstJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalRstJson(value[key])}`).join(",")}}`;
}

export function rstSha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function solanaAddress(value, label) {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) fail("RST_INVALID_ADDRESS", `${label} is not a Solana address.`);
  try {
    const key = new PublicKey(value);
    if (key.toBase58() !== value) throw new Error("non-canonical");
    return value;
  } catch {
    fail("RST_INVALID_ADDRESS", `${label} is not a canonical Solana address.`);
  }
}

function unsignedInteger(value, label, { maximum = MAX_AMOUNT, positive = false } = {}) {
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== "string" || !/^(0|[1-9][0-9]*)$/.test(raw)) fail("RST_INVALID_AMOUNT", `${label} must be an unsigned integer in base units.`);
  const parsed = BigInt(raw);
  if ((positive && parsed === 0n) || parsed > maximum) fail("RST_INVALID_AMOUNT", `${label} is outside the supported range.`);
  return parsed;
}

export function validateRstDistributionRule(value) {
  const rule = exactObject(value, ["version", "protocol", "operation", "asset", "payer", "input", "recipients", "constraints", "settlement", "authorisation"], "RST rule");
  if (rule.version !== "1.0" || rule.protocol !== "RST" || rule.operation !== "distribution") {
    fail("RST_UNSUPPORTED_RULE", "Only RST distribution rules version 1.0 are supported.");
  }
  const asset = exactObject(rule.asset, ["chain", "standard", "mint"], "asset");
  if (asset.chain !== "solana" || asset.standard !== "SPL") fail("RST_UNSUPPORTED_ASSET", "The first RST release supports Solana SPL assets.");
  const mint = solanaAddress(asset.mint, "asset.mint");
  if (mint !== RST_USDC_MINT) fail("RST_UNSUPPORTED_ASSET", "The first RST release supports mainnet USDC.");
  const payer = solanaAddress(rule.payer, "payer");
  const input = exactObject(rule.input, ["amount"], "input");
  const amount = unsignedInteger(input.amount, "input.amount", { positive: true });
  if (!Array.isArray(rule.recipients) || rule.recipients.length < 2 || rule.recipients.length > MAX_RECIPIENTS) {
    fail("RST_INVALID_RECIPIENTS", `RST distributions require 2-${MAX_RECIPIENTS} recipients.`);
  }
  const ids = new Set(), addresses = new Set();
  let allocatedBps = 0n, complementIndex = -1;
  const recipients = rule.recipients.map((entry, index) => {
    const recipient = exactObject(entry, ["id", "address", "allocation"], `recipients[${index}]`);
    if (typeof recipient.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(recipient.id) || ids.has(recipient.id)) {
      fail("RST_INVALID_RECIPIENTS", `recipients[${index}].id must be unique and portable.`);
    }
    ids.add(recipient.id);
    const address = solanaAddress(recipient.address, `recipients[${index}].address`);
    if (address === payer || addresses.has(address)) fail("RST_INVALID_RECIPIENTS", "Recipient addresses must be unique and different from the payer.");
    addresses.add(address);
    if (!recipient.allocation || typeof recipient.allocation !== "object" || Array.isArray(recipient.allocation)) {
      fail("RST_INVALID_ALLOCATION", `recipients[${index}].allocation must be an object.`);
    }
    if (recipient.allocation.operator === "scale") {
      exactObject(recipient.allocation, ["operator", "value"], `recipients[${index}].allocation`);
      const value = unsignedInteger(recipient.allocation.value, `recipients[${index}].allocation.value`, { maximum: BPS, positive: true });
      allocatedBps += value;
      return { id: recipient.id, address, operator: "scale", value };
    }
    if (recipient.allocation.operator === "complement") {
      exactObject(recipient.allocation, ["operator"], `recipients[${index}].allocation`);
      if (complementIndex !== -1) fail("RST_INVALID_ALLOCATION", "Only one complement recipient is supported.");
      complementIndex = index;
      return { id: recipient.id, address, operator: "complement", value: 0n };
    }
    fail("RST_INVALID_ALLOCATION", `recipients[${index}] uses an unsupported allocation operator.`);
  });
  if (complementIndex === -1 || allocatedBps >= BPS) fail("RST_INVALID_ALLOCATION", "Scale allocations must leave a positive complement.");
  recipients[complementIndex].value = BPS - allocatedBps;

  const constraints = exactObject(rule.constraints, ["conservation", "reject_overflow", "reject_invalid_recipients", "minimum_total_allocation"], "constraints");
  if (constraints.conservation !== true || constraints.reject_overflow !== true || constraints.reject_invalid_recipients !== true ||
      unsignedInteger(constraints.minimum_total_allocation, "constraints.minimum_total_allocation", { maximum: BPS }) !== BPS) {
    fail("RST_UNSUPPORTED_CONSTRAINTS", "RST v1 requires conservation, overflow and recipient validation with 10,000 allocation units.");
  }
  const settlement = exactObject(rule.settlement, ["provider", "mode", "atomic"], "settlement");
  if (settlement.provider !== "PDAO_PrivatePay" || !["private", "public_atomic"].includes(settlement.mode) || settlement.atomic !== true) {
    fail("RST_UNSUPPORTED_SETTLEMENT", "RST v1 requires an atomic PDAO_PrivatePay settlement mode.");
  }
  const authorisation = exactObject(rule.authorisation, ["required", "signer"], "authorisation");
  if (authorisation.required !== true || authorisation.signer !== "PDAO_WALLET") {
    fail("RST_UNSUPPORTED_AUTHORISATION", "RST v1 requires explicit PDAO Wallet authorisation.");
  }

  const scaledAmounts = recipients.map((recipient, index) => index === complementIndex ? 0n : amount * recipient.value / BPS);
  scaledAmounts[complementIndex] = amount - scaledAmounts.reduce((total, recipientAmount) => total + recipientAmount, 0n);
  const planRecipients = recipients.map((recipient, index) => Object.freeze({
    id: recipient.id, address: recipient.address, allocation_units: recipient.value.toString(), amount_base_units: scaledAmounts[index].toString(),
  }));
  if (planRecipients.reduce((total, recipient) => total + BigInt(recipient.amount_base_units), 0n) !== amount) {
    fail("RST_CONSERVATION_FAILED", "The calculated distribution does not conserve the input amount.", 422);
  }
  return Object.freeze({ rule, payer, mint, amount: amount.toString(), recipients: Object.freeze(planRecipients), atomic: settlement.atomic, settlementMode: settlement.mode });
}

export function rstAuthorizationMessage(challenge) {
  return Buffer.from([
    RST_SIGNING_DOMAIN,
    `origin=${challenge.origin}`,
    `payer=${challenge.payer}`,
    `rule_hash=${challenge.rule_hash}`,
    `plan_hash=${challenge.plan_hash}`,
    `nonce=${challenge.nonce}`,
    `issued_at=${challenge.issued_at}`,
    `expires_at=${challenge.expires_at}`,
  ].join("\n"), "utf8");
}

export function createRstDistributionPreview(ruleValue, { origin, now = Date.now(), nonce = randomBytes(16).toString("hex") } = {}) {
  if (typeof origin !== "string" || !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(origin)) fail("RST_INVALID_ORIGIN", "A trusted HTTPS origin is required.");
  if (!/^[a-f0-9]{32}$/.test(nonce)) fail("RST_INVALID_NONCE", "The RST challenge nonce is invalid.");
  const checked = validateRstDistributionRule(ruleValue);
  const canonicalRule = canonicalRstJson(checked.rule);
  const plan = Object.freeze({
    version: "1.0", protocol: "RST", operation: "distribution", network: "solana-mainnet-beta",
    asset: Object.freeze({ standard: "SPL", mint: checked.mint }), payer: checked.payer,
    input_amount_base_units: checked.amount, recipients: checked.recipients,
    settlement: Object.freeze({ provider: "PDAO_PrivatePay", mode: checked.settlementMode, atomic: checked.atomic }),
  });
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + CHALLENGE_TTL_SECONDS * 1000).toISOString();
  const challenge = Object.freeze({
    version: 1, origin, payer: checked.payer, rule_hash: rstSha256(canonicalRule), plan_hash: rstSha256(canonicalRstJson(plan)),
    nonce, issued_at: issuedAt, expires_at: expiresAt,
  });
  return Object.freeze({
    status: "review_required", rule: checked.rule, plan, challenge,
    signing_message_base64: rstAuthorizationMessage(challenge).toString("base64"),
    settlement_capability: Object.freeze({
      provider: "PDAO_PrivatePay", atomic_multi_recipient: checked.settlementMode === "public_atomic",
      privacy: checked.settlementMode === "private" ? "provider_required" : "public_solana",
      state: checked.settlementMode === "public_atomic" ? "execution_ready" : "awaiting_private_batch_provider",
    }),
  });
}

function canonicalBase64(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) fail("RST_INVALID_SIGNATURE", `${label} must be Base64.`);
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) fail("RST_INVALID_SIGNATURE", `${label} is not canonical Base64.`);
  return bytes;
}

export function authorizeRstDistribution({ rule, challenge, signature }, storedChallenge, now = Date.now()) {
  const preview = createRstDistributionPreview(rule, { origin: challenge?.origin, now: Date.parse(challenge?.issued_at), nonce: challenge?.nonce });
  if (canonicalRstJson(preview.challenge) !== canonicalRstJson(challenge) || canonicalRstJson(storedChallenge) !== canonicalRstJson(challenge)) {
    fail("RST_CHALLENGE_MISMATCH", "The signed RST challenge does not match the reviewed rule.", 409);
  }
  const issuedAt = Date.parse(challenge.issued_at), expiresAt = Date.parse(challenge.expires_at);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || now < issuedAt - 30_000 || now >= expiresAt) {
    fail("RST_CHALLENGE_EXPIRED", "The RST authorisation challenge expired. Review the rule again.", 409);
  }
  const signatureBytes = canonicalBase64(signature, "signature");
  const signingMessage = rstAuthorizationMessage(challenge);
  if (signatureBytes.length !== nacl.sign.signatureLength || !nacl.sign.detached.verify(signingMessage, signatureBytes, bs58.decode(challenge.payer))) {
    fail("RST_SIGNATURE_INVALID", "The wallet signature does not authorise this RST rule.", 401);
  }
  const authorizationHash = rstSha256(canonicalRstJson({ challenge, signature }));
  return Object.freeze({
    authorization_id: `rst_auth_${authorizationHash.slice(0, 32)}`,
    receipt_id: `rst_receipt_${authorizationHash.slice(0, 32)}`,
    protocol: "RST", version: "1.0", operation: "distribution", payer: challenge.payer,
    rule_hash: challenge.rule_hash, plan_hash: challenge.plan_hash,
    message_hash: rstSha256(signingMessage), authorization_hash: authorizationHash,
    signature, authorised_at: new Date(now).toISOString(), expires_at: challenge.expires_at,
    plan: preview.plan, status: "authorised", execution_reference: null,
    settlement_status: preview.settlement_capability.state,
  });
}

export function prepareRstDistributionSettlement(authorization) {
  if (!authorization || authorization.status !== "authorised") fail("RST_AUTHORISATION_REQUIRED", "A verified RST wallet authorisation is required.", 401);
  if (authorization.plan?.settlement?.mode === "public_atomic") {
    return Object.freeze({
      status: "execute_batch_required",
      execution_mode: "public_atomic",
      privacy: "public_solana",
      route: "/api/rst/distributions/execute-batch",
      authorization_id: authorization.authorization_id,
    });
  }
  if (authorization.plan?.settlement?.atomic === true && authorization.plan?.recipients?.length > 1) {
    fail("RST_ATOMIC_PROVIDER_UNAVAILABLE", "The current PrivatePAY provider contract does not expose atomic multi-recipient settlement.", 422);
  }
  fail("RST_SETTLEMENT_ADAPTER_UNAVAILABLE", "This RST settlement shape is not enabled by the current PrivatePAY provider contract.", 422);
}

