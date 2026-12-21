import assert from "node:assert/strict";
import { digest } from "../../src/canonical.mjs";
import { MemoryStore } from "../../src/storage.mjs";
import { reconcileLegacyTreasuryRevenue } from "../../src/treasury-reconciliation.mjs";
import { config, clock } from "./treasury-source.mjs";

export async function noChargeFixture(storage = new MemoryStore(), suffix = "service") {
  const job = { id: `job_free_${suffix}`, status: "completed", service_id: "receipt.verify",
    receipt_id: `receipt_free_${suffix}`, input_hash: digest({ fixture: "input" }), result: { valid: true } };
  const receipt = { receipt_id: job.receipt_id, job_id: job.id, status: "VERIFIED", service: job.service_id,
    amount: 0, asset: null, payment_signature: null, input_hash: job.input_hash,
    result_hash: digest(job.result), evidence_hash: digest(job.result),
    network: "solana-mainnet-beta", treasury: config.treasury };
  const original = { id: `rev_${job.id}`, jobId: job.id, service: job.service_id, grossAmount: 0,
    providerAmount: 0, protocolFee: 0, asset: "USDC", paymentSignature: null, timestamp: new Date(clock).toISOString() };
  await storage.put("Jobs", job.id, job);
  await storage.put("Receipts", receipt.receipt_id, receipt);
  await storage.put("Revenue", original.id, original);
  const run = options => reconcileLegacyTreasuryRevenue({ storage, config, body: { sourceId: original.id },
    now: () => clock, verifyPayment: () => assert.fail("A no-charge receipt is not an on-chain payment"), ...options });
  return { storage, job, receipt, original, run };
}
