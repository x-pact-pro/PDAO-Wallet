import { PublicKey } from "@solana/web3.js";
import { readTreasuryStatus } from "./treasury-status.mjs";
import { readRpc } from "./solana.mjs";
import { historicalTreasuryCredit } from "./solana-token-evidence.mjs";

const U64 = (1n << 64n) - 1n;
const SOL = "So11111111111111111111111111111111111111112";
const SPL = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const fail = (code, message, statusCode = 409) => { throw Object.assign(new Error(message), { code, statusCode }); };
const units = value => {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > U64)
    throw new Error("Exact atomic amount required");
  return BigInt(value);
};
const positivePart = n => n > 0n ? n : 0n;

async function verifyPayout(config, settlement, rpc) {
  const owner = new PublicKey(settlement.payout?.address);
  if (owner.toBase58() !== settlement.payout.address || owner.toBase58() === config.treasury ||
      settlement.payout.network !== "solana-mainnet-beta" || settlement.payout.asset !== "USDC")
    throw new Error("Unverified payout rail");
  const account = PublicKey.findProgramAddressSync([owner.toBytes(), SPL.toBytes(), new PublicKey(config.usdcMint).toBytes()], ATA)[0];
  const source = PublicKey.findProgramAddressSync([new PublicKey(config.treasury).toBytes(), SPL.toBytes(),
    new PublicKey(config.usdcMint).toBytes()], ATA)[0].toBase58();
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(settlement.payout_signature)) throw Error();
  const { result: tx } = await rpc(config, "getTransaction", [settlement.payout_signature,
    { commitment: "finalized", maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }]);
  const message = tx?.transaction?.message, amount = units(settlement.seller_net_amount_base_units);
  if (amount === 0n || tx?.meta?.err !== null || !Number.isSafeInteger(tx.slot) || tx.slot < 0 ||
      tx.transaction.signatures?.length !== 1 || tx.transaction.signatures[0] !== settlement.payout_signature ||
      message.accountKeys?.[0]?.pubkey !== config.treasury || message.accountKeys[0].signer !== true ||
      message.accountKeys.filter(key => key.signer === true).length !== 1) throw Error();
  const instructions = message.instructions;
  const transfer = instructions?.filter(ix => ix.programId === SPL.toBase58() && ix.parsed?.type === "transferChecked");
  if (transfer?.length !== 1) throw Error();
  const info = transfer[0].parsed.info;
  if (info?.authority !== config.treasury || info.source !== source || info.destination !== account.toBase58() ||
      info.mint !== config.usdcMint || info.tokenAmount?.decimals !== 6 || units(info.tokenAmount.amount) !== amount ||
      !instructions.some(ix => ix.programId === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" &&
        ix.parsed === `PDAO_SETTLEMENT:${settlement.id}`) ||
      !historicalTreasuryCredit(tx, { treasuryOwner: owner.toBase58(), treasuryTokenAccount: account.toBase58(),
        mint: config.usdcMint }, amount)) throw Error();
  // Require the treasury's canonical source debit, independently of instruction presentation.
  const index = message.accountKeys.findIndex(key => key.pubkey === source);
  const values = [tx.meta.preTokenBalances, tx.meta.postTokenBalances].map(rows => {
    const entries = rows?.filter(row => row.accountIndex === index);
    if (index < 0 || entries?.length !== 1) throw Error();
    const row = entries[0];
    if (row.owner !== config.treasury || row.mint !== config.usdcMint || row.programId !== SPL.toBase58() ||
        row.uiTokenAmount?.decimals !== 6) throw Error();
    return units(row.uiTokenAmount.amount);
  });
  if (values[0] - values[1] !== amount) throw Error();
  return { ok: true, slot: tx.slot };
}

/** Administrative observation only. A scan is not a spend lock or a ledger-wide snapshot. */
export async function readTreasuryFunding({ storage, config, id, body, balances = readTreasuryStatus,
  rpc = readRpc, now = Date.now }) {
  let fee, rent;
  try {
    if (!body || Array.isArray(body) || Object.keys(body).sort().join(",") !== "maximumFeeLamports,maximumRentLamports") throw Error();
    fee = units(body.maximumFeeLamports); rent = units(body.maximumRentLamports);
  } catch { fail("TREASURY_FUNDING_INVALID", "Provide exact reviewed network-fee and account-rent ceilings.", 400); }
  if (typeof id !== "string" || !/^treasury_conversion_[a-f0-9]{64}$/.test(id))
    fail("TREASURY_FUNDING_INVALID", "Provide the original reserved batch ID.", 400);
  let batch, revenues, registry;
  try {
    batch = await storage.get("Registry", id);
    [revenues, registry] = await Promise.all([storage.list("Revenue", { consistentRead: true }),
      storage.list("Registry", { consistentRead: true })]);
  } catch { fail("TREASURY_FUNDING_UNAVAILABLE", "The recorded treasury obligations are temporarily unavailable.", 503); }
  if (!batch || batch.kind !== "treasury_conversion_batch") fail("TREASURY_BATCH_NOT_FOUND", "Conversion batch not found.", 404);
  let input;
  try {
    input = units(batch.inputAmountBaseUnits);
    if (input === 0n || batch.id !== id || !["SOL", "USDC"].includes(batch.asset) || batch.treasury !== config.treasury ||
      batch.destination !== config.treasury || batch.network !== "solana-mainnet-beta" || batch.outputMint !== config.pdaoMint ||
      batch.inputMint !== (batch.asset === "SOL" ? SOL : config.usdcMint) ||
      !Array.isArray(batch.sources) || !batch.sources.length || batch.sources.some(source =>
        !Number.isSafeInteger(source.paymentSlot) || source.paymentSlot < 0)) throw Error();
  } catch { fail("TREASURY_FUNDING_INVALID", "The reserved batch does not match this treasury.", 400); }
  const issues = [], issue = (id, reason) => issues.push({ id, reason });
  const groups = Object.fromEntries(["SOL", "USDC"].map(asset => [asset, {
    seller: 0n, processing: 0n, otherConversions: 0n,
  }]));
  const settlements = new Map(), seenJobs = new Set(), seenPayments = new Set(), seenPayouts = new Set();
  let minimumSlot = Math.max(...batch.sources.map(source => source.paymentSlot)), otherGas = 0n;
  for (const row of registry) {
    if (row.kind === "seller_settlement") {
      if (settlements.has(row.job_id)) issue(row.id, "duplicate_seller_settlement");
      else settlements.set(row.job_id, row);
    }
  }
  for (const row of revenues) {
    try {
      if (row.accountingVersion !== 2 || row.accountingStatus !== "balanced" || row.network !== "solana-mainnet-beta" ||
        row.treasury !== config.treasury || !["SOL", "USDC"].includes(row.asset) ||
        row.decimals !== (row.asset === "SOL" ? 9 : 6) || row.mint !== (row.asset === "SOL" ? null : config.usdcMint)) throw Error();
      const buyer = units(row.buyerAmountBaseUnits), seller = units(row.sellerNetBaseUnits),
        processing = units(row.processingFeeBaseUnits), revenue = units(row.treasuryRevenueBaseUnits);
      if (buyer !== seller + processing + revenue || !row.jobId || seenJobs.has(row.jobId) ||
        buyer > 0n && (!row.paymentSignature || seenPayments.has(row.paymentSignature))) throw Error();
      seenJobs.add(row.jobId);
      if (buyer > 0n) seenPayments.add(row.paymentSignature);
      if (buyer === 0n) continue;
      if (row.paymentMode !== "direct") { issue(row.id, "private_proceeds_need_withdrawal_reconciliation"); continue; }
      const group = groups[row.asset];
      group.processing += processing;
      group.seller += seller;
      const settlement = settlements.get(row.jobId);
      if (seller === 0n) {
        if (settlement) issue(settlement.id, "settlement_has_no_matching_seller_principal");
        continue;
      }
      if (!settlement || settlement.id !== `seller_settlement_${row.jobId}` || settlement.asset !== row.asset ||
        settlement.seller_net_amount_base_units !== row.sellerNetBaseUnits ||
        settlement.processing_fee_base_units !== row.processingFeeBaseUnits ||
        settlement.buyer_amount_base_units !== row.buyerAmountBaseUnits) {
        issue(row.id, "seller_settlement_requires_reconciliation"); continue;
      }
      if (settlement.status !== "settled") continue; // Pending, failed and ambiguous payouts still owe the principal.
      try {
        if (row.asset !== "USDC" || !settlement.payout_signature || seenPayouts.has(settlement.payout_signature)) throw Error();
        seenPayouts.add(settlement.payout_signature);
        const proof = await verifyPayout(config, settlement, rpc);
        if (proof?.ok !== true || !Number.isSafeInteger(proof.slot) || proof.slot < 0) throw Error();
        minimumSlot = Math.max(minimumSlot, proof.slot);
        group.seller -= seller;
      } catch { issue(settlement.id, "settled_payout_receipt_unverified"); }
    } catch { issue(row.id, "revenue_requires_reconciliation"); }
  }
  for (const [job, settlement] of settlements) if (!seenJobs.has(job)) issue(settlement.id, "orphan_seller_settlement");
  for (const row of registry) {
    if (row.kind !== "treasury_conversion_batch" || row.id === id) continue;
    try {
      if (row.treasury !== config.treasury || row.network !== "solana-mainnet-beta" || !groups[row.asset]) throw Error();
      if (["finalized", "failed"].includes(row.state)) {
        if (row.receipt?.commitment !== "finalized" || !Number.isSafeInteger(row.receipt.slot) || row.receipt.slot < 0 ||
          row.receipt.successful !== (row.state === "finalized")) throw Error();
        minimumSlot = Math.max(minimumSlot, row.receipt.slot);
        continue;
      }
      if (!["reserved", "prepared", "signed"].includes(row.state)) throw Error();
      groups[row.asset].otherConversions += units(row.inputAmountBaseUnits);
      if (row.executionRecord) otherGas += units(row.executionRecord.maximumFeeLamports) + units(row.executionRecord.maximumRentLamports);
      // A reservation holds its input, but has no executable transaction or gas
      // budget yet. Prepared/signed batches must retain their reviewed budget.
      else if (row.state !== "reserved") issue(row.id, "other_conversion_fee_budget_unreviewed");
    } catch { issue(row.id, "other_conversion_requires_reconciliation"); }
  }
  let observed;
  try {
    observed = await balances(config, { minContextSlot: minimumSlot });
    if (observed.owner !== config.treasury || observed.usdcMint !== config.usdcMint ||
      observed.balanceContext?.commitment !== "finalized" || !Number.isSafeInteger(observed.balanceContext.slot) ||
      observed.balanceContext.slot < minimumSlot) throw Error();
    units(observed.solLamportsBaseUnits); units(observed.usdcBalanceBaseUnits);
  } catch { fail("TREASURY_BALANCE_UNAVAILABLE", "Balances at or after the reconciled payout receipts are unavailable.", 503); }
  if (observed.usdcStatus === "FROZEN" && batch.asset === "USDC") issue(id, "input_token_account_frozen");
  const protectedAmount = asset => groups[asset].seller + groups[asset].processing + groups[asset].otherConversions;
  const availableSol = positivePart(units(observed.solLamportsBaseUnits) - protectedAmount("SOL") - otherGas);
  const availableUsdc = positivePart(units(observed.usdcBalanceBaseUnits) - protectedAmount("USDC"));
  const requiredSol = fee + rent + (batch.asset === "SOL" ? input : 0n);
  const sufficient = availableSol >= requiredSol && (batch.asset !== "USDC" || availableUsdc >= input);
  return {
    batchId: id, treasury: config.treasury, status: issues.length ? "needs_reconciliation" : sufficient ? "observed_available" : "insufficient_funds",
    signingAuthorized: false, ledgerSnapshot: false, observedAt: new Date(now()).toISOString(),
    balanceContext: observed.balanceContext, balance: { SOL: observed.solLamportsBaseUnits, USDC: observed.usdcBalanceBaseUnits },
    retained: Object.fromEntries(Object.entries(groups).map(([asset, values]) => [asset, {
      sellerPrincipalBaseUnits: values.seller.toString(), processingReserveBaseUnits: values.processing.toString(),
      otherConversionsBaseUnits: values.otherConversions.toString(),
    }])), otherConversionGasLamports: otherGas.toString(),
    availableAfterRecordedObligations: issues.length ? null : { SOL: availableSol.toString(), USDC: availableUsdc.toString() },
    required: { SOL: requiredSol.toString(), USDC: batch.asset === "USDC" ? input.toString() : "0" },
    unresolved: issues,
    boundary: "Recorded obligations and finalized balances are observations, not an atomic spend reservation or clearance of unrecorded liabilities.",
  };
}
