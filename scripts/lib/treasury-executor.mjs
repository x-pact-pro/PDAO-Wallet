import { isDeepStrictEqual } from "node:util";
import { decodeJupiterTransaction, jupiterMessageHash, readJupiterIntent, readJupiterSwapMint,
  SOL_MINT, USDC_MINT, verifySignedJupiterOrder } from "../../src/lib/jupiterOrder.ts";
import { inspectJupiterSwap } from "../../src/lib/solanaTransactionSecurity.ts";
import { MAX_SWAP_SLIPPAGE_BPS } from "../../src/lib/swapAmounts.ts";

export const TREASURY = "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL";
export const PDAO_MINT = "9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump";
const amount = x => typeof x === "string" && /^[1-9]\d{0,19}$/.test(x) && BigInt(x) <= 0xffffffffffffffffn;
const fail = message => { throw new Error(message); };
const terms = record => Object.fromEntries(["requestId", "transactionBase64", "lastValidBlockHeight", "minimumOutputBaseUnits",
  "maximumFeeLamports", "maximumRentLamports", "expiresAt"].map(key => [key, record[key]]));

/** Owner process only; dependencies separate transport, durable storage, and local signing. */
export function createTreasuryExecutor({ api, connection, order, submit, save, load, sign, confirm,
  now = Date.now, inspect = inspectJupiterSwap, treasury = TREASURY, outputMint = PDAO_MINT }) {
  function validate(batch, id) {
    if (!/^treasury_conversion_[a-f0-9]{64}$/.test(id) || batch?.id !== id || batch.kind !== "treasury_conversion_batch" ||
      batch.network !== "solana-mainnet-beta" || batch.treasury !== treasury || batch.destination !== treasury ||
      batch.outputMint !== outputMint || !["SOL", "USDC"].includes(batch.asset) ||
      batch.inputMint !== (batch.asset === "SOL" ? SOL_MINT : USDC_MINT) || !amount(batch.inputAmountBaseUnits))
      fail("The batch does not match the configured Mainnet treasury and assets.");
    return batch;
  }
  const batchRead = async id => validate((await api(id)).batch, id);
  async function funding(id, record) {
    const result = await api(id, "funding", { maximumFeeLamports: record.maximumFeeLamports, maximumRentLamports: record.maximumRentLamports });
    if (result.batchId !== id || result.treasury !== treasury || result.status !== "observed_available" ||
      !Array.isArray(result.unresolved) || result.unresolved.length || !result.availableAfterRecordedObligations ||
      result.balanceContext?.commitment !== "finalized")
      fail("The treasury funding review needs reconciliation or additional funds. No key was requested.");
    return result;
  }
  async function review(id, slippageBps) {
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SWAP_SLIPPAGE_BPS)
      fail(`Choose a slippage tolerance from 0 to ${MAX_SWAP_SLIPPAGE_BPS} basis points under the existing Wallet policy.`);
    const batch = await batchRead(id);
    if (!["reserved", "prepared"].includes(batch.state)) fail("Resume the existing signed batch; do not request another order.");
    const old = await load(id);
    if (old?.signedTransactionBase64) fail("A local signature already exists. Use resume for the original transaction.");
    const selection = { payer: treasury, inputMint: batch.inputMint, outputMint, inputAmount: BigInt(batch.inputAmountBaseUnits), slippageBps,
      inputLabel: batch.asset, outputLabel: "PDAO",
      ...(batch.inputMint === SOL_MINT ? {} : { inputToken: await readJupiterSwapMint(connection, batch.inputMint) }),
      outputToken: await readJupiterSwapMint(connection, outputMint) };
    const started = now();
    const response = await order({ inputMint: batch.inputMint, outputMint, amount: batch.inputAmountBaseUnits,
      taker: treasury, slippageBps, excludeRouters: "jupiterz,dflow,okx", maxSupportedTransactionVersion: "0" });
    const intent = readJupiterIntent(response, selection, started);
    const inspected = await inspect({ connection, intent, transaction: decodeJupiterTransaction(intent.transactionBase64), allowEmptyPumpVolumeClose: true });
    const record = { requestId: intent.requestId, transactionBase64: intent.transactionBase64,
      lastValidBlockHeight: intent.lastValidBlockHeight, expiresAt: intent.expiresAt,
      minimumOutputBaseUnits: intent.minimumOutput.toString(), maximumFeeLamports: inspected.maxNetworkFee.toString(),
      maximumRentLamports: inspected.maxAccountRent.toString(), messageHash: inspected.messageHash,
      reclaimedAccountRentLamports: (inspected.reclaimedAccountRent ?? 0n).toString() };
    const observation = await funding(id, record);
    return { batch, intent, record, observation };
  }
  async function finish(id, record) {
    try {
      const result = await api(id, "finalize", {}), batch = validate(result.batch, id);
      if (!["finalized", "failed"].includes(batch.state) || batch.executionRecord?.signature !== record.signature ||
        batch.receipt?.signature !== record.signature || batch.receipt.messageHash !== record.messageHash ||
        batch.receipt.commitment !== "finalized" || batch.receipt.successful !== (batch.state === "finalized"))
        fail("The backend response does not contain the original finalized conversion receipt.");
      return result;
    }
    catch (error) {
      if (["TREASURY_RECEIPT_PENDING", "TREASURY_RECEIPT_UNAVAILABLE"].includes(error.code))
        return { pending: true, batchId: id, signature: record.signature };
      throw error;
    }
  }
  async function acknowledge(id, record) {
    let batch;
    try { batch = (await api(id, "signed", { signedTransactionBase64: record.signedTransactionBase64 })).batch; }
    catch { batch = await batchRead(id); }
    validate(batch, id);
    if (!["signed", "finalized", "failed"].includes(batch.state) ||
      !isDeepStrictEqual(terms(batch.executionRecord ?? {}), terms(record)) ||
      batch.executionRecord.messageHash !== record.messageHash || batch.executionRecord.signature !== record.signature ||
      batch.executionRecord.signedTransactionBase64 !== record.signedTransactionBase64)
      fail("The original signed bytes are saved locally but backend acknowledgement is unresolved. Use resume.");
    return batch;
  }
  async function broadcast(id, record) {
    const finalized = await finish(id, record);
    if (!finalized.pending) return finalized;
    // Expiry is not proof of absence. Keep the original signature; never rebuild.
    if (BigInt(await connection.getBlockHeight("confirmed")) > BigInt(record.lastValidBlockHeight)) return finalized;
    try {
      await submit({ requestId: record.requestId, signedTransaction: record.signedTransactionBase64,
        lastValidBlockHeight: record.lastValidBlockHeight });
    } catch { /* The provider may have received it. Reconcile the original signature. */ }
    return finish(id, record);
  }
  async function execute(id, slippageBps) {
    const reviewed = await review(id, slippageBps), { intent, record } = reviewed;
    // Only presentation data crosses the confirmation callback, never mutable transaction objects.
    const approved = await confirm(Object.freeze({ batchId: id, treasury, inputMint: intent.inputMint, outputMint,
      inputAmountBaseUnits: intent.inputAmount.toString(), minimumOutputBaseUnits: record.minimumOutputBaseUnits,
      maximumFeeLamports: record.maximumFeeLamports, maximumRentLamports: record.maximumRentLamports,
      reclaimedAccountRentLamports: record.reclaimedAccountRentLamports,
      expiresAt: record.expiresAt, messageHash: record.messageHash, funding: structuredClone(reviewed.observation) }));
    if (approved !== true) return { cancelled: true, batchId: id };
    if (now() >= record.expiresAt) fail("The unsigned review expired. Review a fresh order before signing.");
    const prepared = validate((await api(id, "prepare", terms(record))).batch, id);
    if (prepared.state !== "prepared" || !isDeepStrictEqual(terms(prepared.executionRecord ?? {}), terms(record)) ||
      prepared.executionRecord.messageHash !== record.messageHash) fail("The backend did not persist this exact review.");
    await funding(id, record);
    const transaction = decodeJupiterTransaction(record.transactionBase64);
    const checked = await inspect({ connection, intent, transaction, allowEmptyPumpVolumeClose: true });
    if (checked.messageHash !== record.messageHash || checked.maxNetworkFee.toString() !== record.maximumFeeLamports ||
      checked.maxAccountRent.toString() !== record.maximumRentLamports ||
      (checked.reclaimedAccountRent ?? 0n).toString() !== record.reclaimedAccountRentLamports || now() >= record.expiresAt)
      fail("The reviewed transaction or simulation changed. Review it again before signing.");
    const signedTransactionBase64 = await sign(record.transactionBase64, treasury);
    const signature = await verifySignedJupiterOrder(signedTransactionBase64, intent, record.messageHash);
    const saved = { ...record, batchId: id, treasury, inputMint: intent.inputMint, outputMint,
      inputAmountBaseUnits: intent.inputAmount.toString(), signature, signedTransactionBase64 };
    await save(id, saved); // fsync in the production adapter, before any remote submission.
    await acknowledge(id, saved);
    return broadcast(id, saved);
  }
  async function resume(id) {
    const batch = await batchRead(id), local = await load(id);
    const record = local ?? batch.executionRecord;
    if (!record?.signedTransactionBase64 || local && (local.batchId !== id || local.treasury !== treasury ||
        local.inputMint !== batch.inputMint || local.outputMint !== outputMint || local.inputAmountBaseUnits !== batch.inputAmountBaseUnits))
      fail("No matching original signed transaction is available for this batch.");
    if (record.signature !== await verifySignedJupiterOrder(record.signedTransactionBase64, { payer: treasury }, record.messageHash) ||
      await jupiterMessageHash(decodeJupiterTransaction(record.transactionBase64)) !== record.messageHash)
      fail("The saved transaction does not match the original signature and reviewed message.");
    if (!local) await save(id, { ...record, batchId: id, treasury, inputMint: batch.inputMint,
      outputMint, inputAmountBaseUnits: batch.inputAmountBaseUnits });
    await acknowledge(id, record);
    return broadcast(id, record);
  }
  return { review, execute, resume };
}
