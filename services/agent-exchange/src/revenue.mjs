import { isDeepStrictEqual } from "node:util";

const U64_MAX = (1n << 64n) - 1n;

function units(value, decimals, atomic = false) {
  if (typeof value !== "string" && typeof value !== "number") throw new Error("revenue amount is invalid");
  if (typeof value === "number" && (!Number.isFinite(value) || value < 0 ||
      atomic && !Number.isSafeInteger(value))) throw new Error("revenue amount must be exact");
  const text = String(value).trim();
  if (text.length > 100 || atomic && !/^\d+$/.test(text)) throw new Error("revenue base units are invalid");
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(text);
  if (!match) throw new Error("revenue amount is invalid");
  const fraction = match[2] || "";
  const shift = decimals + Number(match[3] || 0) - fraction.length;
  if (Math.abs(shift) > 100) throw new Error("revenue amount is out of range");
  let result = BigInt(match[1] + fraction);
  if (shift >= 0) result *= 10n ** BigInt(shift);
  else {
    const scale = 10n ** BigInt(-shift);
    if (result % scale !== 0n) throw new Error("revenue amount has excess decimal precision");
    result /= scale;
  }
  if (result > U64_MAX) throw new Error("revenue amount exceeds the settlement range");
  return result;
}

function amount(atomic, decimal, decimals) {
  return atomic != null ? units(atomic, 0, true) : units(decimal ?? 0, decimals);
}

function rate(value) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > 10000) throw new Error("revenue fee basis points are invalid");
  return result;
}

function fee(gross, bps) {
  // Match the quoted commercial policy: half-up to one atomic unit.
  return (gross * BigInt(bps) + 5000n) / 10000n;
}

function decimal(value, decimals) {
  const scale = 10n ** BigInt(decimals);
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${value / scale}${fraction ? `.${fraction}` : ""}`;
}

/** Accounting only. This record never authorizes a withdrawal or proves a swap. */
export function buildRevenueRecord({ job, payment = {}, quote, policy = {}, treasury, usdcMint, timestamp }) {
  payment ??= {};
  const asset = quote?.currency || payment.currency || "USDC";
  // PRIVATEPAY is the public redaction marker, not a settlement asset.
  const redactedAsset = payment.payment_mode === "privatepay" && payment.currency === "PRIVATEPAY" && quote?.currency === "USDC";
  if (!["USDC", "SOL"].includes(asset) || payment.currency && payment.currency !== asset && !redactedAsset)
    throw new Error("revenue settlement asset does not match the quote");
  const decimals = asset === "SOL" ? 9 : 6;
  const firstParty = !job.seller_agent_id;
  const gross = amount(quote?.gross_amount_base_units,
    quote?.gross_amount ?? payment.accounting_amount ?? payment.amount ?? 0, decimals);
  const feeBps = firstParty ? 0 : rate(quote?.platform_fee_bps ?? job.platform_fee_bps ?? policy.platform_fee_bps ?? 0);
  const protocolFee = quote?.platform_fee_base_units != null || quote?.platform_fee_amount != null
    ? amount(quote.platform_fee_base_units, quote.platform_fee_amount, decimals) : fee(gross, feeBps);
  // A first-party service has no seller processing charge unless its quote says so.
  const processingFeeBps = rate(quote?.processing_fee_bps ?? (firstParty ? 0 : policy.processing_fee_bps ?? 0));
  const processing = quote?.processing_fee_base_units != null || quote?.processing_fee_amount != null
    ? amount(quote.processing_fee_base_units, quote.processing_fee_amount, decimals) : fee(gross, processingFeeBps);
  const privatePayFee = amount(quote?.privatepay_fee_base_units, quote?.privatepay_fee_amount, decimals);
  const buyer = amount(quote?.amountAtomic,
    payment.accounting_amount ?? payment.amount ?? quote?.amount ?? decimal(gross, decimals), decimals);
  const seller = firstParty ? 0n : amount(quote?.seller_net_amount_base_units,
    quote?.seller_net_amount ?? decimal(gross, decimals), decimals);
  const treasuryRevenue = (firstParty ? gross : 0n) + protocolFee + privatePayFee;
  const networkFee = units(payment.feeLamports ?? 0, 0, true);
  const display = value => Number(decimal(value, decimals));
  return {
    id: `rev_${job.id}`, jobId: job.id, service: job.service_id,
    accountingVersion: 2,
    accountingStatus: buyer === seller + treasuryRevenue + processing ? "balanced" : "needs_reconciliation",
    revenueClass: firstParty ? "first_party_service" : "external_seller_service",
    seller_agent_id: job.seller_agent_id || null,
    quoteId: job.quote_id || null,
    network: "solana-mainnet-beta", asset, decimals, mint: asset === "SOL" ? null : usdcMint,
    treasury,
    grossAmount: display(gross), grossAmountBaseUnits: gross.toString(), providerAmount: display(gross),
    protocolFee: display(protocolFee), protocolFeeBaseUnits: protocolFee.toString(),
    platformFeeAmount: display(protocolFee), feeBps,
    processingFeeAmount: display(processing), processingFeeBaseUnits: processing.toString(), processingFeeBps,
    privatePayFeeAmount: display(privatePayFee), privatePayFeeBaseUnits: privatePayFee.toString(),
    privatePayFeeBps: rate(quote?.privatepay_fee_bps ?? 0),
    treasuryRevenueAmount: display(treasuryRevenue), treasuryRevenueBaseUnits: treasuryRevenue.toString(),
    sellerNetAmount: display(seller), sellerNetBaseUnits: seller.toString(),
    buyerAmount: display(buyer), buyerAmountBaseUnits: buyer.toString(),
    networkFeeLamports: Number(networkFee), networkFeeBaseUnits: networkFee.toString(),
    networkFeePolicy: payment.payment_mode === "privatepay" ? "private_rail_fee_payer_not_public" : "payer_direct",
    paymentMode: payment.payment_mode === "privatepay" ? "privatepay" : "direct",
    paymentSignature: payment.signature || null,
    timestamp,
  };
}

/** Repeating the same write cannot credit a job twice or replace its economics. */
export async function persistRevenueRecord(storage, record) {
  try { await storage.put("Revenue", record.id, record, true); return record; }
  catch (error) {
    const existing = await storage.get("Revenue", record.id);
    if (!existing) throw error;
    const comparable = ({ timestamp: _timestamp, ...value }) => value;
    if (!isDeepStrictEqual(comparable(existing), comparable(record)))
      throw new Error("revenue record conflicts with the recorded job");
    return existing;
  }
}

/** Exact totals stay separated by receiving treasury, network and asset mint. */
export function summarizeRevenueAccounting(entries) {
  const groups = new Map();
  let legacyRecords = 0, reconciliationRecords = 0;
  for (const record of entries) {
    if (record.accountingVersion !== 2) { legacyRecords++; continue; }
    if (record.accountingStatus !== "balanced") { reconciliationRecords++; continue; }
    try {
      const expectedDecimals = record.asset === "SOL" ? 9 : record.asset === "USDC" ? 6 : -1;
      if (record.network !== "solana-mainnet-beta" || record.decimals !== expectedDecimals ||
          !record.treasury || record.asset === "USDC" && !record.mint || record.asset === "SOL" && record.mint != null)
        throw new Error("invalid accounting asset");
      const buyer = units(record.buyerAmountBaseUnits, 0, true);
      const seller = units(record.sellerNetBaseUnits, 0, true);
      const revenue = units(record.treasuryRevenueBaseUnits, 0, true);
      const processing = units(record.processingFeeBaseUnits, 0, true);
      if (buyer !== seller + revenue + processing) throw new Error("unbalanced accounting record");
      const key = JSON.stringify([record.treasury, record.network, record.mint, record.asset]);
      const group = groups.get(key) || { treasury: record.treasury, network: record.network,
        asset: record.asset, mint: record.mint, decimals: record.decimals, jobs: 0,
        buyer: 0n, seller: 0n, revenue: 0n, processing: 0n };
      group.jobs++;
      group.buyer += buyer; group.seller += seller; group.revenue += revenue; group.processing += processing;
      groups.set(key, group);
    } catch { reconciliationRecords++; }
  }
  return {
    version: 2, legacyRecords, reconciliationRecords,
    balances: [...groups.values()].map(({ buyer, seller, revenue, processing, ...group }) => ({
      ...group,
      buyerAmountBaseUnits: buyer.toString(), sellerNetBaseUnits: seller.toString(),
      treasuryRevenueBaseUnits: revenue.toString(), processingFeeBaseUnits: processing.toString(),
      treasuryRevenueAmount: decimal(revenue, group.decimals),
    })),
  };
}
