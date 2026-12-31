import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PACKET_DATA_SIZE, PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { MAX_CONVERSION_SOURCES, reconcileTreasurySource, treasurySnapshotCondition } from "./treasury-conversion.mjs";
import { readRpc } from "./solana.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const fail = (code, message, statusCode = 409) => {
  throw Object.assign(new Error(message), { code, statusCode });
};
const invalid = () => fail("TREASURY_EXECUTION_INVALID", "The conversion execution does not match its reserved batch.", 400);
const units = value => {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > 0xffffffffffffffffn) invalid();
  return BigInt(value);
};
const sameKeys = (body, keys) => body && typeof body === "object" && !Array.isArray(body) &&
  Object.keys(body).sort().join(",") === keys.slice().sort().join(",");

export function readTreasuryWire(text, treasury, signed) {
  try {
    if (typeof text !== "string" || !text || text.length > 4 * Math.ceil(PACKET_DATA_SIZE / 3)) invalid();
    const wire = Buffer.from(text, "base64");
    if (wire.toString("base64") !== text || wire.length > PACKET_DATA_SIZE) invalid();
    const tx = VersionedTransaction.deserialize(wire);
    if (tx.version !== 0 || Buffer.from(tx.serialize()).toString("base64") !== text ||
        tx.message.staticAccountKeys[0]?.toBase58() !== treasury || tx.signatures.length !== 1 ||
        tx.message.header.numRequiredSignatures !== 1 || tx.message.header.numReadonlySignedAccounts !== 0) invalid();
    const message = Buffer.from(tx.message.serialize());
    if (signed ? !nacl.sign.detached.verify(message, tx.signatures[0], tx.message.staticAccountKeys[0].toBytes())
      : tx.signatures[0].some(byte => byte !== 0)) invalid();
    return { tx, messageHash: digest(message), signature: signed ? bs58.encode(tx.signatures[0]) : null };
  } catch { invalid(); }
}

async function getBatch(storage, config, id) {
  if (typeof id !== "string" || !/^treasury_conversion_[a-f0-9]{64}$/.test(id)) invalid();
  let batch;
  try { batch = await storage.get("Registry", id); }
  catch { fail("TREASURY_STORAGE_UNAVAILABLE", "Execution storage is temporarily unavailable. Resume the same batch.", 503); }
  if (!batch || batch.kind !== "treasury_conversion_batch") fail("TREASURY_BATCH_NOT_FOUND", "Conversion batch not found.", 404);
  if (batch.id !== id || batch.network !== "solana-mainnet-beta" || batch.treasury !== config.treasury ||
      batch.destination !== config.treasury || batch.outputMint !== config.pdaoMint ||
      !["USDC", "SOL"].includes(batch.asset) || batch.inputMint !== (batch.asset === "SOL" ? SOL_MINT : config.usdcMint) ||
      !Array.isArray(batch.sources) || !batch.sources.length || batch.sources.length > MAX_CONVERSION_SOURCES ||
      !Array.isArray(batch.sourceIds) || !isDeepStrictEqual(batch.sourceIds, batch.sources.map(source => source.id)) ||
      new Set(batch.sourceIds).size !== batch.sourceIds.length || units(batch.inputAmountBaseUnits) === 0n ||
      batch.sources.reduce((sum, source) => sum + units(source.treasuryRevenueBaseUnits), 0n) !== units(batch.inputAmountBaseUnits)) invalid();
  return batch;
}

async function commit(storage, batch, next, claims = [], checks = []) {
  if (typeof storage.transitionTreasuryConversion !== "function")
    fail("TREASURY_STORAGE_UNAVAILABLE", "Atomic execution storage is unavailable.", 503);
  try {
    await storage.transitionTreasuryConversion({ batch, next, claims, checks });
    return { replay: false, batch: next };
  } catch (error) {
    // The write may already have committed. The same immutable payload recovers it.
    let current;
    try { current = await storage.get("Registry", batch.id); }
    catch { fail("TREASURY_STORAGE_UNAVAILABLE", "Execution acknowledgement is unavailable. Read and resume this batch.", 503); }
    const { preparedAt: _prepared, signedAt: _signed, ...expected } = next.executionRecord;
    const progressed = current?.state === next.state || next.state === "prepared" && ["signed", "finalized", "failed"].includes(current?.state) ||
      next.state === "signed" && ["finalized", "failed"].includes(current?.state);
    if (current?.kind === next.kind && current.requestDigest === next.requestDigest &&
        current.inputAmountBaseUnits === next.inputAmountBaseUnits && progressed &&
        (!next.receipt || isDeepStrictEqual(current.receipt, next.receipt)) &&
        Object.entries(expected).every(([key, value]) => isDeepStrictEqual(current.executionRecord?.[key], value)))
      return { replay: true, batch: current };
    if (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException" &&
        error.CancellationReasons?.some(reason => reason?.Code === "ConditionalCheckFailed"))
      fail("TREASURY_EXECUTION_CONFLICT", "This batch or transaction already has a different execution record.");
    fail("TREASURY_STORAGE_UNAVAILABLE", "Execution acknowledgement is unavailable. Read and resume this batch.", 503);
  }
}

/** Journal only. The local owner validates the route and approves its signature. */
export async function prepareTreasuryExecution({ storage, config, id, body, verifyPayment, now = Date.now }) {
  if (!sameKeys(body, ["requestId", "transactionBase64", "lastValidBlockHeight", "minimumOutputBaseUnits",
    "maximumFeeLamports", "maximumRentLamports", "expiresAt"])) invalid();
  if (typeof body.requestId !== "string" || !/^[\x21-\x7e]{1,128}$/.test(body.requestId) ||
      !Number.isSafeInteger(body.expiresAt) || units(body.lastValidBlockHeight) === 0n ||
      units(body.minimumOutputBaseUnits) === 0n) invalid();
  units(body.maximumFeeLamports); units(body.maximumRentLamports);
  const batch = await getBatch(storage, config, id);
  const wire = readTreasuryWire(body.transactionBase64, config.treasury, false);
  const terms = { ...body, messageHash: wire.messageHash, blockhash: wire.tx.message.recentBlockhash };
  if (batch.executionRecord) {
    const { preparedAt: _prepared, signedAt: _signed, signature: _signature,
      signedTransactionBase64: _wire, ...original } = batch.executionRecord;
    if (isDeepStrictEqual(original, terms)) return { replay: true, batch };
    if (batch.state !== "prepared" || batch.executionRecord.signedTransactionBase64 || now() < batch.executionRecord.expiresAt)
      fail("TREASURY_EXECUTION_CONFLICT", "Resume this batch's original transaction before requesting another quote.");
  }
  if (!["reserved", "prepared"].includes(batch.state) || body.expiresAt <= now())
    fail("TREASURY_EXECUTION_EXPIRED", "Prepare a current quote for an unexecuted reserved batch.");
  // Reservations can outlive their source observations; do not reuse changed accounting.
  const reconciled = await Promise.all(batch.sources.map(source =>
    reconcileTreasurySource({ storage, config, verifyPayment, id: source.id })));
  for (let i = 0; i < reconciled.length; i++) {
    const { paymentSlot: _a, ...current } = reconciled[i].source;
    const { paymentSlot: _b, ...original } = batch.sources[i];
    if (!isDeepStrictEqual(current, original)) invalid();
    if (!Number.isSafeInteger(reconciled[i].source.paymentSlot) || reconciled[i].source.paymentSlot < 0)
      fail("TREASURY_RECEIPT_UNAVAILABLE", "The source payment slot is required before preparing a conversion.", 503);
  }
  return commit(storage, batch, { ...batch, state: "prepared", execution: "awaiting_local_signature",
    sources: reconciled.map(item => item.source),
    executionRecord: { ...terms, preparedAt: new Date(now()).toISOString() } }, [], reconciled.flatMap(item => item.checks));
}

/** Persist the exact signed bytes before any owner process may broadcast them. */
export async function recordSignedTreasuryExecution({ storage, config, id, body, now = Date.now }) {
  if (!sameKeys(body, ["signedTransactionBase64"])) invalid();
  const batch = await getBatch(storage, config, id);
  const record = batch.executionRecord;
  if (!record) fail("TREASURY_EXECUTION_CONFLICT", "Prepare this batch before recording a signature.");
  const signed = readTreasuryWire(body.signedTransactionBase64, config.treasury, true);
  const unsigned = readTreasuryWire(record.transactionBase64, config.treasury, false);
  if (signed.messageHash !== record.messageHash || signed.messageHash !== unsigned.messageHash ||
      signed.tx.message.recentBlockhash !== record.blockhash) invalid();
  if (record.signedTransactionBase64) {
    if (record.signedTransactionBase64 !== body.signedTransactionBase64 || record.signature !== signed.signature) invalid();
    return { replay: true, batch };
  }
  if (batch.state !== "prepared" || now() >= record.expiresAt)
    fail("TREASURY_EXECUTION_EXPIRED", "The unsigned conversion review expired before signature persistence.");
  const claim = { id: `treasury_conversion_signature_${digest(`solana-mainnet-beta:${signed.signature}`)}`,
    kind: "treasury_conversion_signature_claim", batchId: batch.id, signature: signed.signature };
  return commit(storage, batch, { ...batch, state: "signed", execution: "awaiting_finalized_receipt",
    executionRecord: { ...record, signedTransactionBase64: body.signedTransactionBase64,
      signature: signed.signature, signedAt: new Date(now()).toISOString() } }, [claim]);
}

const SOL_MINT = "So11111111111111111111111111111111111111112";
const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
// Same Jupiter ExactIn layouts as src/lib/jupiterRoute.ts. The on-chain
// program has already decoded its route plan when a finalized receipt succeeds.
const ROUTES = {
  bb64facc31c4af14: { v2: true, shared: false, authority: 0, source: 1, destination: 2, inputMint: 3, outputMint: 4 },
  d19853937cfed8e9: { v2: true, shared: true, authority: 1, source: 2, destination: 5, inputMint: 6, outputMint: 7 },
  e517cb977ae3ad2a: { v2: false, shared: false, authority: 1, source: 2, destination: 3, inputMint: null, outputMint: 5 },
  c1209b3341d69c81: { v2: false, shared: true, authority: 2, source: 3, destination: 6, inputMint: 7, outputMint: 8 },
};
const associated = (owner, mint, program) => PublicKey.findProgramAddressSync([
  new PublicKey(owner).toBytes(), new PublicKey(program).toBytes(), new PublicKey(mint).toBytes(),
], ATA)[0].toBase58();
const chainUnits = value => {
  if (!Number.isSafeInteger(value) || value < 0) invalid();
  return BigInt(value);
};

export function verifyTreasuryConversionReceipt(batch, response) {
  const record = batch.executionRecord;
  if (!record?.signedTransactionBase64 || !response?.meta || !Number.isSafeInteger(response.slot) || response.slot < 0 ||
      !Array.isArray(response.transaction) || response.transaction.length !== 2 || response.transaction[1] !== "base64" ||
      response.transaction[0] !== record.signedTransactionBase64) invalid();
  // A prior wallet swap cannot be attributed to revenue received afterwards.
  if (!Array.isArray(batch.sources) || !batch.sources.length || batch.sources.some(source =>
    !Number.isSafeInteger(source.paymentSlot) || source.paymentSlot < 0 || source.paymentSlot > response.slot)) invalid();
  const { tx, signature, messageHash } = readTreasuryWire(response.transaction[0], batch.treasury, true);
  if (signature !== record.signature || messageHash !== record.messageHash) invalid();
  const meta = response.meta;
  const fee = chainUnits(meta.fee);
  if (fee > units(record.maximumFeeLamports) || !Object.hasOwn(meta, "err")) invalid();
  const receipt = { signature, messageHash, slot: response.slot, commitment: "finalized", feeLamports: fee.toString(),
    inputMint: batch.inputMint, outputMint: batch.outputMint, destination: batch.destination };
  if (meta.err !== null) {
    if (typeof meta.err !== "object" && typeof meta.err !== "string") invalid();
    return { ...receipt, successful: false, inputAmountBaseUnits: "0", outputAmountBaseUnits: "0" };
  }
  const loaded = meta.loadedAddresses ?? { writable: [], readonly: [] };
  if (!Array.isArray(loaded.writable) || !Array.isArray(loaded.readonly) ||
      loaded.writable.length !== tx.message.addressTableLookups.reduce((n, row) => n + row.writableIndexes.length, 0) ||
      loaded.readonly.length !== tx.message.addressTableLookups.reduce((n, row) => n + row.readonlyIndexes.length, 0)) invalid();
  const keys = [...tx.message.staticAccountKeys.map(key => key.toBase58()), ...loaded.writable, ...loaded.readonly];
  if (keys.some(key => typeof key !== "string" || new PublicKey(key).toBase58() !== key) || new Set(keys).size !== keys.length ||
      !tx.message.compiledInstructions.some(ix => keys[ix.programIdIndex] === JUPITER) ||
      !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances) ||
      meta.preBalances.length !== keys.length || meta.postBalances.length !== keys.length ||
      !Array.isArray(meta.preTokenBalances) || !Array.isArray(meta.postTokenBalances)) invalid();
  const nativeDebit = chainUnits(meta.preBalances[0]) - chainUnits(meta.postBalances[0]);
  const maxNativeDebit = fee + units(record.maximumRentLamports) + (batch.inputMint === SOL_MINT ? units(batch.inputAmountBaseUnits) : 0n);
  if (nativeDebit > maxNativeDebit) invalid();
  const swaps = tx.message.compiledInstructions.filter(ix => keys[ix.programIdIndex] === JUPITER);
  if (swaps.length !== 1) invalid();
  const ix = swaps[0], data = Buffer.from(ix.data), route = ROUTES[data.subarray(0, 8).toString("hex")];
  if (!route) invalid();
  const key = index => keys[ix.accountKeyIndexes[index]];
  if (key(route.authority) !== batch.treasury || key(route.source) !== associated(batch.treasury, batch.inputMint, SPL) ||
      key(route.destination) !== associated(batch.treasury, batch.outputMint, TOKEN_2022) ||
      route.inputMint !== null && key(route.inputMint) !== batch.inputMint || key(route.outputMint) !== batch.outputMint) invalid();
  const offset = route.v2 ? route.shared ? 9 : 8 : data.length - 19;
  if (offset < 8 || offset + (route.v2 ? 22 : 19) > data.length) invalid();
  const encodedInput = data.readBigUInt64LE(offset), quotedOutput = data.readBigUInt64LE(offset + 8),
    slippage = data.readUInt16LE(offset + 16);
  if (encodedInput !== units(batch.inputAmountBaseUnits) || slippage > 10000 ||
      quotedOutput * BigInt(10000 - slippage) / 10000n < units(record.minimumOutputBaseUnits)) invalid();
  const rows = [meta.preTokenBalances, meta.postTokenBalances].map(entries => {
    const map = new Map();
    for (const row of entries) {
      if (!Number.isSafeInteger(row.accountIndex) || row.accountIndex < 0 || row.accountIndex >= keys.length || map.has(row.accountIndex)) invalid();
      map.set(row.accountIndex, row);
    }
    return map;
  });
  // Unwrapping an existing WSOL balance legitimately credits native SOL. Bound
  // their combined debit so that this refund cannot hide an unrelated debit.
  const wrappedBalances = rows.map(map => [...map.values()].reduce((sum, row) => {
    if (row.owner !== batch.treasury || row.mint !== SOL_MINT) return sum;
    if (row.programId !== SPL || row.uiTokenAmount?.decimals !== 9) invalid();
    return sum + units(row.uiTokenAmount.amount);
  }, 0n));
  // A canonical Pump AMM volume-account refund is also an existing treasury
  // asset. Include its debit so it cannot conceal spending beyond the review.
  const volumeAddress = PublicKey.findProgramAddressSync([
    Buffer.from("user_volume_accumulator"), new PublicKey(batch.treasury).toBytes(),
  ], new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"))[0].toBase58();
  const volumeIndex = keys.indexOf(volumeAddress);
  const volumeDebit = volumeIndex < 0 ? 0n : chainUnits(meta.preBalances[volumeIndex]) - chainUnits(meta.postBalances[volumeIndex]);
  const volumeRefund = volumeDebit > 0n ? volumeDebit : 0n;
  if (nativeDebit + wrappedBalances[0] - wrappedBalances[1] + volumeRefund > maxNativeDebit) invalid();
  const delta = (mint, program) => {
    const address = associated(batch.treasury, mint, program);
    const index = keys.indexOf(address);
    if (index < 0) invalid();
    const amounts = rows.map((map, side) => {
      const row = map.get(index);
      if (!row) {
        if (chainUnits((side === 0 ? meta.preBalances : meta.postBalances)[index]) !== 0n) invalid();
        return 0n;
      }
      if (row.owner !== batch.treasury || row.mint !== mint || row.programId !== program || row.uiTokenAmount?.decimals !== 6) invalid();
      return units(row.uiTokenAmount.amount);
    });
    return amounts[1] - amounts[0];
  };
  const output = delta(batch.outputMint, TOKEN_2022);
  if (output < units(record.minimumOutputBaseUnits)) invalid();
  let input;
  if (batch.inputMint === SOL_MINT) {
    // The signed route encodes the exact SOL input. Native account deltas also
    // include rent and refunds, so they cannot be used as the swap input alone.
    input = encodedInput;
  } else {
    if (batch.asset !== "USDC") invalid();
    input = -delta(batch.inputMint, SPL);
    if (input !== units(batch.inputAmountBaseUnits)) invalid();
  }
  // An unrelated treasury token debit is never revenue conversion evidence.
  const inputIndex = keys.indexOf(associated(batch.treasury, batch.inputMint, SPL));
  for (const [index, before] of rows[0]) {
    if (before.owner !== batch.treasury || index === inputIndex || before.mint === SOL_MINT) continue;
    const after = rows[1].get(index);
    if (!after || after.owner !== before.owner || after.mint !== before.mint || after.programId !== before.programId ||
        units(after.uiTokenAmount?.amount) < units(before.uiTokenAmount?.amount)) invalid();
  }
  return { ...receipt, successful: true, inputAmountBaseUnits: input.toString(), outputAmountBaseUnits: output.toString() };
}

export async function finalizeTreasuryExecution({ storage, config, id, body, rpc = readRpc, now = Date.now }) {
  if (!sameKeys(body, [])) invalid();
  const batch = await getBatch(storage, config, id);
  if (["finalized", "failed"].includes(batch.state) && batch.receipt) return { replay: true, batch };
  if (batch.state !== "signed" || !batch.executionRecord?.signature)
    fail("TREASURY_EXECUTION_CONFLICT", "Record the original signed transaction before checking its receipt.");
  let response;
  try { response = await rpc(config, "getTransaction", [batch.executionRecord.signature,
    { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 }]); }
  catch { fail("TREASURY_RECEIPT_UNAVAILABLE", "The original finalized conversion receipt is temporarily unavailable.", 503); }
  if (!response?.result) fail("TREASURY_RECEIPT_PENDING", "The original transaction has no available finalized receipt yet.", 503);
  let receipt;
  try { receipt = verifyTreasuryConversionReceipt(batch, response.result); }
  catch { fail("TREASURY_RECEIPT_INVALID", "The finalized transaction does not prove this conversion's terms."); }
  return commit(storage, batch, { ...batch, state: receipt.successful ? "finalized" : "failed",
    execution: receipt.successful ? "finalized" : "finalized_failure", receipt,
    finalizedAt: new Date(now()).toISOString() });
}

export function treasuryExecutionTransaction({ batch, next, claims, checks = [] }, table) {
  const snapshot = treasurySnapshotCondition({ collection: "Registry", id: batch.id, expected: batch }, table);
  const { Key: _key, ...condition } = snapshot;
  return { TransactItems: [{ Put: { ...condition, Item: next } },
    ...checks.map(check => ({ ConditionCheck: treasurySnapshotCondition(check, table) })), ...claims.map(item => ({ Put: {
    TableName: table("Registry"), Item: item, ConditionExpression: "attribute_not_exists(id)",
  } }))] };
}
