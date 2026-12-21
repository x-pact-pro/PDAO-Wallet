import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import { MemoryStore } from "../src/storage.mjs";
import { readTreasuryFunding } from "../src/treasury-funding.mjs";
import { config, clock, source } from "./fixtures/treasury-source.mjs";

const batchId = `treasury_conversion_${"a".repeat(64)}`;
const spl = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const seller = "11111111111111111111111111111112";
const ata = owner => PublicKey.findProgramAddressSync([new PublicKey(owner).toBytes(), new PublicKey(spl).toBytes(),
  new PublicKey(config.usdcMint).toBytes()], new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"))[0].toBase58();
const balance = () => ({ owner: config.treasury, usdcMint: config.usdcMint,
  balanceContext: { slot: 2000, commitment: "finalized" }, solLamportsBaseUnits: "10000000",
  usdcBalanceBaseUnits: "1150000", usdcStatus: "ready" });
async function fixture({ external = true, asset = "USDC", gross = "1000000" } = {}) {
  const storage = new MemoryStore(), entry = await source(storage, 1, { external, asset, gross });
  const batch = { id: batchId, kind: "treasury_conversion_batch", treasury: config.treasury, destination: config.treasury,
    network: "solana-mainnet-beta", asset, inputMint: asset === "SOL" ? "So11111111111111111111111111111111111111112" : config.usdcMint,
    outputMint: config.pdaoMint, inputAmountBaseUnits: entry.record.treasuryRevenueBaseUnits, state: "reserved",
    sources: [{ id: entry.record.id, paymentSlot: 1000 }] };
  await storage.put("Registry", batch.id, batch);
  const settlement = { id: `seller_settlement_${entry.job.id}`, kind: "seller_settlement", job_id: entry.job.id,
    buyer_amount_base_units: entry.record.buyerAmountBaseUnits, seller_net_amount_base_units: entry.record.sellerNetBaseUnits,
    processing_fee_base_units: entry.record.processingFeeBaseUnits, asset, status: "payable_pending_scheduled_settlement",
    payout: { network: "solana-mainnet-beta", asset, address: seller }, payout_signature: "2".repeat(88) };
  if (external) await storage.put("Registry", settlement.id, settlement);
  const calls = [], observed = balance();
  const args = { storage, config, id: batch.id, body: { maximumFeeLamports: "5000", maximumRentLamports: "2039280" },
    balances: async (_config, options) => { calls.push(options); return observed; },
    rpc: async () => { throw new Error("Unexpected payout read"); }, now: () => clock };
  return { storage, entry, settlement, batch, observed, calls, args, run: () => readTreasuryFunding(args),
    settle: async () => { settlement.status = "settled"; await storage.put("Registry", settlement.id, settlement); } };
}
function payout(f) {
  const token = (index, owner, amount) => ({ accountIndex: index, owner, mint: config.usdcMint,
    programId: spl, uiTokenAmount: { amount, decimals: 6 } });
  return { slot: 1234, transaction: { signatures: [f.settlement.payout_signature], message: {
    accountKeys: [{ pubkey: config.treasury, signer: true }, { pubkey: ata(config.treasury), signer: false },
      { pubkey: ata(seller), signer: false }], instructions: [
      { programId: spl, parsed: { type: "transferChecked", info: { authority: config.treasury,
        source: ata(config.treasury), destination: ata(seller), mint: config.usdcMint,
        tokenAmount: { amount: "1000000", decimals: 6 } } } },
      { programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", parsed: `PDAO_SETTLEMENT:${f.settlement.id}` },
    ],
  } }, meta: { err: null, preBalances: [10000000, 2039280, 0],
    preTokenBalances: [token(1, config.treasury, "1150000")],
    postTokenBalances: [token(1, config.treasury, "150000"), token(2, seller, "1000000")] } };
}

test("funding retains seller principal and processing fees without authorizing or writing", async () => {
  const f = await fixture(), original = structuredClone(f.storage.maps);
  const list = f.storage.list.bind(f.storage), scans = [];
  f.storage.list = async (name, options) => { scans.push(options); return list(name); };
  const r = await f.run();
  assert.equal(r.status, "observed_available");
  assert.equal(r.signingAuthorized, false); assert.equal(r.ledgerSnapshot, false);
  assert.deepEqual(r.retained.USDC, { sellerPrincipalBaseUnits: "1000000", processingReserveBaseUnits: "50000", otherConversionsBaseUnits: "0" });
  assert.deepEqual(r.availableAfterRecordedObligations, { SOL: "10000000", USDC: "100000" });
  assert.deepEqual(r.required, { SOL: "2044280", USDC: "100000" });
  assert.deepEqual(scans, [{ consistentRead: true }, { consistentRead: true }]);
  assert.deepEqual(f.storage.maps, original);
});
test("one atomic unit short is insufficient even with a large gross treasury balance", async () => {
  const f = await fixture(); f.observed.usdcBalanceBaseUnits = "1149999";
  assert.equal((await f.run()).status, "insufficient_funds");
  f.observed.usdcBalanceBaseUnits = "1150000"; f.observed.solLamportsBaseUnits = "2044279";
  assert.equal((await f.run()).status, "insufficient_funds");
});
test("SOL revenue includes the conversion input in the native gas and rent requirement", async () => {
  const f = await fixture({ external: false, asset: "SOL", gross: "9000000" });
  assert.equal((await f.run()).status, "insufficient_funds");
  f.observed.solLamportsBaseUnits = "11044280";
  assert.equal((await f.run()).status, "observed_available");
});
test("atomic amounts above the Number precision limit remain exact", async () => {
  const f = await fixture({ external: false, gross: "9007199254740993" });
  f.observed.usdcBalanceBaseUnits = "9007199254740992";
  assert.equal((await f.run()).status, "insufficient_funds");
  f.observed.usdcBalanceBaseUnits = "9007199254740993";
  assert.equal((await f.run()).status, "observed_available");
});
test("a settled payout releases principal only after finalized original receipt proof", async () => {
  const f = await fixture(); await f.settle(); const tx = payout(f);
  f.args.rpc = async (_config, method, params) => {
    assert.equal(method, "getTransaction"); assert.equal(params[0], f.settlement.payout_signature);
    assert.equal(params[1].commitment, "finalized"); return { result: tx };
  };
  f.observed.usdcBalanceBaseUnits = "150000";
  const r = await f.run(); assert.equal(r.status, "observed_available");
  assert.equal(r.retained.USDC.sellerPrincipalBaseUnits, "0");
  assert.deepEqual(f.calls, [{ minContextSlot: 1234 }]);
  f.observed.balanceContext.slot = 1233;
  await assert.rejects(f.run(), { code: "TREASURY_BALANCE_UNAVAILABLE" });
});
for (const [name, mutate] of Object.entries({
  missing: _tx => null,
  failed: tx => { tx.meta.err = { InstructionError: [0, "Custom"] }; return tx; },
  signature: tx => { tx.transaction.signatures[0] = "3".repeat(88); return tx; },
  payer: tx => { tx.transaction.message.accountKeys[0].pubkey = seller; return tx; },
  authority: tx => { tx.transaction.message.instructions[0].parsed.info.authority = seller; return tx; },
  source: tx => { tx.transaction.message.instructions[0].parsed.info.source = ata(seller); return tx; },
  recipient: tx => { tx.transaction.message.instructions[0].parsed.info.destination = ata(config.treasury); return tx; },
  decimals: tx => { tx.transaction.message.instructions[0].parsed.info.tokenAmount.decimals = 9; return tx; },
  amount: tx => { tx.transaction.message.instructions[0].parsed.info.tokenAmount.amount = "999999"; return tx; },
  reference: tx => { tx.transaction.message.instructions[1].parsed += "wrong"; return tx; },
  debit: tx => { tx.meta.postTokenBalances[0].uiTokenAmount.amount = "150001"; return tx; },
  credit: tx => { tx.meta.postTokenBalances[1].uiTokenAmount.amount = "999999"; return tx; },
  tokenOwner: tx => { tx.meta.postTokenBalances[1].owner = config.treasury; return tx; },
  tokenMint: tx => { tx.meta.postTokenBalances[1].mint = config.pdaoMint; return tx; },
  tokenProgram: tx => { tx.meta.postTokenBalances[1].programId = "wrong"; return tx; },
  duplicateTransfer: tx => { tx.transaction.message.instructions.push(tx.transaction.message.instructions[0]); return tx; },
  duplicateBalance: tx => { tx.meta.postTokenBalances.push(tx.meta.postTokenBalances[0]); return tx; },
})) test(`unverified ${name} payout retains principal and demands reconciliation`, async () => {
  const f = await fixture(); await f.settle(); f.args.rpc = async () => ({ result: mutate(payout(f)) });
  const r = await f.run(); assert.equal(r.status, "needs_reconciliation");
  assert.equal(r.retained.USDC.sellerPrincipalBaseUnits, "1000000");
  assert.equal(r.availableAfterRecordedObligations, null);
});
for (const status of ["settlement_failed", "settlement_review_required", "broadcasting", "unknown"])
  test(`${status} payout retains the full seller principal`, async () => {
    const f = await fixture(); f.settlement.status = status;
    await f.storage.put("Registry", f.settlement.id, f.settlement);
    assert.equal((await f.run()).retained.USDC.sellerPrincipalBaseUnits, "1000000");
  });
for (const [name, change] of Object.entries({
  legacy: row => { delete row.accountingVersion; },
  wrongMint: row => { row.mint = config.pdaoMint; },
  wrongDecimals: row => { row.decimals = 9; },
  imbalanced: row => { row.sellerNetBaseUnits = "999999"; },
  negative: row => { row.buyerAmountBaseUnits = "-1"; },
  floating: row => { row.buyerAmountBaseUnits = 1150000; },
  private: row => { row.paymentMode = "privatepay"; },
})) test(`${name} proceeds cannot be silently classified as disposable funds`, async () => {
  const f = await fixture(); change(f.entry.record); await f.storage.put("Revenue", f.entry.record.id, f.entry.record);
  const r = await f.run(); assert.equal(r.status, "needs_reconciliation"); assert.equal(r.availableAfterRecordedObligations, null);
});
test("orphan, duplicate and mismatched settlement records require reconciliation", async () => {
  for (const mode of ["orphan", "duplicate", "mismatch", "missing"]) {
    const f = await fixture();
    if (mode === "missing") f.storage.map("Registry").delete(f.settlement.id);
    else if (mode === "mismatch") await f.storage.put("Registry", f.settlement.id, { ...f.settlement, seller_net_amount_base_units: "2" });
    else await f.storage.put("Registry", "other", { ...f.settlement, id: "other", job_id: mode === "orphan" ? "job_missing" : f.entry.job.id });
    assert.equal((await f.run()).status, "needs_reconciliation", mode);
  }
});
test("duplicate revenue identities cannot conceal liabilities", async () => {
  for (const reuse of ["jobId", "paymentSignature"]) {
    const f = await fixture(), extra = await source(f.storage, 2);
    extra.record[reuse] = f.entry.record[reuse];
    await f.storage.put("Revenue", extra.record.id, extra.record);
    const r = await f.run(); assert.equal(r.status, "needs_reconciliation");
    assert.equal(r.availableAfterRecordedObligations, null);
  }
});
test("one payout signature cannot discharge two seller debts", async () => {
  const f = await fixture(); await f.settle();
  const extra = await source(f.storage, 2, { external: true });
  await f.storage.put("Registry", `seller_settlement_${extra.job.id}`, {
    ...f.settlement, id: `seller_settlement_${extra.job.id}`, job_id: extra.job.id,
  });
  let reads = 0; f.args.rpc = async () => { reads++; return { result: payout(f) }; };
  const r = await f.run(); assert.equal(r.status, "needs_reconciliation");
  assert.equal(r.retained.USDC.sellerPrincipalBaseUnits, "1000000");
  assert.equal(reads, 1); assert.equal(r.availableAfterRecordedObligations, null);
});
test("payout RPC failure preserves debt and does not expose provider diagnostics", async () => {
  const f = await fixture(); await f.settle();
  f.args.rpc = async () => { throw Error("private endpoint fixture secret"); };
  const r = await f.run(); assert.equal(r.status, "needs_reconciliation");
  assert.equal(r.retained.USDC.sellerPrincipalBaseUnits, "1000000");
  assert.doesNotMatch(JSON.stringify(r), /private endpoint fixture secret/);
});
for (const [field, value] of Object.entries({ destination: seller, treasury: seller, inputMint: config.pdaoMint,
  outputMint: config.usdcMint, inputAmountBaseUnits: "0", id: "wrong", network: "devnet" }))
  test(`a mismatched batch ${field} cannot produce a funding review`, async () => {
    const f = await fixture(); await f.storage.put("Registry", f.batch.id, { ...f.batch, [field]: value });
    await assert.rejects(f.run(), { code: "TREASURY_FUNDING_INVALID" });
  });
test("other conversion inputs and gas remain reserved until a finalized outcome", async () => {
  const f = await fixture();
  const other = { ...f.batch, id: `treasury_conversion_${"b".repeat(64)}`, inputAmountBaseUnits: "1", state: "signed",
    executionRecord: { maximumFeeLamports: "5", maximumRentLamports: "7" } };
  await f.storage.put("Registry", other.id, other);
  const r = await f.run(); assert.equal(r.status, "insufficient_funds");
  assert.equal(r.availableAfterRecordedObligations.USDC, "99999"); assert.equal(r.otherConversionGasLamports, "12");
  other.state = "finalized"; other.receipt = { slot: 1800, commitment: "finalized", successful: true };
  await f.storage.put("Registry", other.id, other);
  assert.equal((await f.run()).status, "observed_available");
  assert.equal(f.calls.at(-1).minContextSlot, 1800);
});
test("two unsigned reservations retain both inputs without blocking either funding review", async () => {
  const f = await fixture({ external: false });
  const other = { ...f.batch, id: `treasury_conversion_${"b".repeat(64)}` };
  await f.storage.put("Registry", other.id, other);
  f.observed.usdcBalanceBaseUnits = "2000000";
  for (const id of [f.batch.id, other.id]) {
    const r = await readTreasuryFunding({ ...f.args, id });
    assert.equal(r.status, "observed_available");
    assert.equal(r.retained.USDC.otherConversionsBaseUnits, "1000000");
    assert.equal(r.otherConversionGasLamports, "0");
    f.observed.usdcBalanceBaseUnits = "1999999";
    assert.equal((await readTreasuryFunding({ ...f.args, id })).status, "insufficient_funds");
    f.observed.usdcBalanceBaseUnits = "2000000";
  }
  other.state = "prepared";
  other.executionRecord = { maximumFeeLamports: "5000", maximumRentLamports: "8000000" };
  await f.storage.put("Registry", other.id, other);
  const r = await f.run();
  assert.equal(r.otherConversionGasLamports, "8005000");
  assert.equal(r.status, "insufficient_funds");
});
test("unpriced executable or opaque other conversions require reconciliation", async () => {
  for (const state of ["prepared", "signed", "unknown", "finalized"]) {
    const f = await fixture(); await f.storage.put("Registry", "other", { ...f.batch, id: "other", state });
    assert.equal((await f.run()).status, "needs_reconciliation");
  }
});
test("frozen input account is never reported as available", async () => {
  const f = await fixture(); f.observed.usdcStatus = "FROZEN";
  assert.equal((await f.run()).status, "needs_reconciliation");
});
test("storage and RPC failures are redacted and never become zero obligations", async () => {
  const f = await fixture(); f.storage.list = async () => { throw Error("secret fixture value"); };
  await assert.rejects(f.run(), error => error.code === "TREASURY_FUNDING_UNAVAILABLE" && !error.message.includes("secret"));
  const g = await fixture(); g.args.balances = async () => { throw Error("secret fixture value"); };
  await assert.rejects(g.run(), error => error.code === "TREASURY_BALANCE_UNAVAILABLE" && !error.message.includes("secret"));
});
for (const value of ["-1", "1.1", "01", "18446744073709551616", 1, null])
  test(`invalid fee budget ${JSON.stringify(value)} is rejected before scans`, async () => {
    const f = await fixture(); f.args.body.maximumFeeLamports = value;
    f.storage.list = async () => { throw Error("must not scan"); };
    await assert.rejects(f.run(), { code: "TREASURY_FUNDING_INVALID", statusCode: 400 });
  });
