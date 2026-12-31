import { buildRevenueRecord } from "../../src/revenue.mjs";

export const config = { treasury: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
  usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", pdaoMint: "9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump" };
export const clock = 1797825600000;
export const verified = async () => ({ ok: true, slot: 1234 });

export async function source(storage, n = 1, { external = false, asset = "USDC", gross = "1000000" } = {}) {
  const signature = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58].repeat(88);
  const job = { id: `job_${n}`, service_id: "test.service", status: "completed", quote_id: `q_${n}`,
    receipt_id: `receipt_${n}`, ...(external ? { seller_agent_id: "seller_1" } : {}) };
  const quote = { quote_id: job.quote_id, job_id: job.id, currency: asset, network: "solana-mainnet-beta",
    gross_amount_base_units: gross, platform_fee_base_units: external ? "100000" : "0",
    platform_fee_bps: external ? 1000 : 0, processing_fee_base_units: external ? "50000" : "0",
    processing_fee_bps: external ? 500 : 0, seller_net_amount_base_units: external ? gross : "0",
    amountAtomic: (BigInt(gross) + (external ? 150000n : 0n)).toString(),
    mint: config.usdcMint, treasuryOwner: config.treasury, recipient: config.treasury };
  const record = buildRevenueRecord({ job, quote, payment: { signature, currency: asset, feeLamports: 5000 },
    ...config, timestamp: new Date(clock).toISOString() });
  await storage.put("Jobs", job.id, job);
  await storage.put("Quotes", quote.quote_id, quote);
  await storage.put("Payments", `payment_${signature}`, { job_id: job.id, signature });
  await storage.put("Receipts", job.receipt_id, { receipt_id: job.receipt_id, job_id: job.id,
    status: "VERIFIED", payment_signature: signature, payment_mode: "direct" });
  await storage.put("Revenue", record.id, record);
  return { job, quote, record, signature };
}
