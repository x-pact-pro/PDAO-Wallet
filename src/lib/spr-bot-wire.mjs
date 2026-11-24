import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";

export const DEFAULT_RING = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
export const SOL_ASSET = "11111111111111111111111111111111";
export const DAY_MS = 86_400_000;
const limit = 1_000_000_000_000_000n;
export const bindingFields = Object.freeze( ["owner", "agent", "sourceAccount", "mandateId", "network", "ringProgram", "privacy",
  "action", "venue", "assetMint", "destination", "feeCurrency"]);
const budgets = ["maxOrderUnits", "maxDailyUnits", "maxTotalUnits", "maxOrderFee", "maxDailyFee", "maxTotalFee"];
const scopeFields = ["owner", "agent", "mandateId", "mandateDigest"];
export function deny(code) { throw Object.assign(new Error(code), { code }); }
export function exact(object, keys) {
  if (!object || typeof object !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(object)) ||
      Reflect.ownKeys(object).length !== keys.length ||
      keys.some(k => !Object.getOwnPropertyDescriptor(object, k)?.enumerable || !("value" in Object.getOwnPropertyDescriptor(object, k))))
    deny("SPR_INVALID_FIELDS");
}
function id(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) deny("SPR_INVALID_ID");
}
function address(value, signer = false) {
  try {
    if (typeof value !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) throw new Error();
    const key = bs58.decode(value);
    if (key.length !== 32 || bs58.encode(key) !== value) throw new Error();
    if (signer) {
      const point = ed25519.ExtendedPoint.fromHex(key, false);
      if (point.isSmallOrder() || !point.isTorsionFree()) throw new Error();
    }
  } catch { deny("SPR_INVALID_ADDRESS"); }
}
export function amount(value, zero = false) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(value)) deny("SPR_INVALID_UNITS");
  const n = BigInt(value);
  if ((!zero && n === 0n) || n > limit) deny("SPR_INVALID_UNITS");
  return n;
}
export function instant(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000) deny("SPR_INVALID_TIME");
  return value;
}
function checkBinding(b) {
  id(b.mandateId);
  for (const k of ["owner", "agent", "sourceAccount"]) address(b[k], true);
  if (b.owner === b.sourceAccount || b.agent === b.owner) deny("SPR_DEDICATED_ACCOUNT_REQUIRED");
  if (b.network !== "solana-mainnet" || b.ringProgram !== DEFAULT_RING || b.feeCurrency !== "SOL-lamports") deny("SPR_WRONG_NETWORK_OR_DENOMINATION");
  address(b.assetMint);
  address(b.destination);
  if (!["mixed", "private_only"].includes(b.privacy)) deny("SPR_INVALID_PRIVACY");
  if (b.privacy === "private_only" && (b.action === "unshield" || ["jupiter", "pump"].includes(b.venue))) deny("SPR_PRIVATE_ONLY");
  if (b.action === "trade") {
    if (!["jupiter", "pump"].includes(b.venue) || b.assetMint === b.destination) deny("SPR_WRONG_VENUE");
    if (b.beneficiary !== b.sourceAccount) deny("SPR_TRADE_BENEFICIARY");
  } else if (!["private_transfer", "unshield"].includes(b.action) || b.venue !== "default-ring") deny("SPR_WRONG_VENUE");
}
export function validateMandate(m) {
  exact(m, [...bindingFields, ...budgets, "maxOrders", "validFrom", "expiresAt",
    ...(m?.action === "trade" ? ["beneficiary", "minRateNumerator", "minRateDenominator"] : [])]);
  checkBinding(m);
  instant(m.validFrom); instant(m.expiresAt);
  if (m.expiresAt <= m.validFrom || m.expiresAt - m.validFrom > 7 * DAY_MS ||
      !Number.isSafeInteger(m.maxOrders) || m.maxOrders < 1 || m.maxOrders > 10_000) deny("SPR_INVALID_LIMIT");
  for (const prefix of ["Units", "Fee"]) {
    const [order, daily, total] = ["maxOrder", "maxDaily", "maxTotal"].map(k => amount(m[k + prefix], prefix === "Fee"));
    if (order > daily || daily > total) deny("SPR_INVALID_LIMIT");
  }
  if (m.action === "trade") { amount(m.minRateNumerator); amount(m.minRateDenominator); }
  return m;
}
function checkDigest(d) {
  if (typeof d !== "string" || !/^[a-f0-9]{64}$/.test(d)) deny("SPR_INVALID_DIGEST");
}
export function validateScope(s) {
  exact(s, scopeFields);
  address(s.owner, true); address(s.agent, true); id(s.mandateId); checkDigest(s.mandateDigest);
}
export function validateRequest(r) {
  exact(r, [...bindingFields, "mandateDigest", "reference", "amountUnits", "maxFee", "expiresAt",
    ...(r?.action === "trade" ? ["beneficiary", "minOutputUnits"] : [])]);
  checkBinding(r); checkDigest(r.mandateDigest); id(r.reference); instant(r.expiresAt);
  amount(r.amountUnits); amount(r.maxFee, true);
  if (r.action === "trade") amount(r.minOutputUnits);
  return r;
}

// Callers validate before encoding. Every permitted body is flat and contains only JSON primitives.
function canonicalJson(body) {
  return JSON.stringify(Object.fromEntries(Object.keys(body).sort().map(key => [key, body[key]])));
}
// The scope digest hashes only these bytes, excluding the signing domain and delimiters.
export function canonicalMandateBytes(mandate) {
  validateMandate(mandate);
  return new TextEncoder().encode(canonicalJson(mandate));
}
// UTF-8, literal LF separators, no final LF.
export function sprSigningBytes(kind, body) {
  if (kind === "mandate" || kind === "source-binding") validateMandate(body);
  else if (kind === "request") validateRequest(body);
  else if (kind === "revoke") validateScope(body);
  else deny("SPR_UNKNOWN_SIGNATURE_DOMAIN");
  return new TextEncoder().encode(`PrivateDAO Exchange SPR offline v1\n${kind}\n${canonicalJson(body)}`);
}
