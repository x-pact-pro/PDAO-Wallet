import { randomUUID } from "node:crypto";
import { PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "./spl-token.mjs";
import { canonicalRstJson, rstSha256, RST_USDC_MINT } from "./rst-distribution.mjs";
import { readRpc } from "./solana.mjs";

const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const USDC_DECIMALS = 6;
const MAX_RECIPIENTS = 16;
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,160}$/;
const HASH_PATTERN = /^(?:0x)?[a-f0-9]{64}$/i;

function fail(code, message, statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

const hash = value => String(value || "").replace(/^0x/i, "").toLowerCase();
const cleanRecord = record => {
  if (!record) return record;
  const { signed_transaction_base64: _signed, unsigned_transaction_base64: _unsigned, ...publicRecord } = record;
  return publicRecord;
};

function exactRequest(input, authorization, now) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("RST_INVALID_BATCH", "A batch execution request is required.");
  if (input.version !== "1" || input.chain !== "solana") fail("RST_UNSUPPORTED_BATCH", "RST batch V1 supports Solana only.");
  if (!KEY_PATTERN.test(String(input.request_id || "")) || !KEY_PATTERN.test(String(input.idempotency_key || "")))
    fail("RST_INVALID_IDEMPOTENCY_KEY", "Portable request and idempotency identifiers are required.");
  if (input.asset?.symbol !== "USDC" || input.asset?.mint !== RST_USDC_MINT || input.asset?.decimals !== USDC_DECIMALS)
    fail("RST_UNSUPPORTED_ASSET", "RST batch V1 supports Solana Mainnet USDC.");
  if (!HASH_PATTERN.test(String(input.rule_hash || "")) || hash(input.rule_hash) !== authorization.rule_hash ||
      !HASH_PATTERN.test(String(input.execution_plan_hash || "")) || hash(input.execution_plan_hash) !== authorization.plan_hash)
    fail("RST_EXECUTION_PLAN_MISMATCH", "The batch hashes do not match the wallet-authorised RST plan.", 409);
  if (String(input.input_amount || "") !== authorization.plan?.input_amount_base_units)
    fail("RST_AMOUNT_MISMATCH", "The batch input amount does not match the authorised RST plan.", 409);
  if (!Array.isArray(input.recipients) || input.recipients.length < 2 || input.recipients.length > MAX_RECIPIENTS ||
      input.recipients.length !== authorization.plan?.recipients?.length)
    fail("RST_RECIPIENT_MISMATCH", "The batch recipients do not match the authorised RST plan.", 409);
  const recipients = input.recipients.map((item, index) => {
    const expected = authorization.plan.recipients[index];
    if (item?.recipient !== expected.address || String(item?.amount || "") !== expected.amount_base_units)
      fail("RST_RECIPIENT_MISMATCH", "A recipient or amount differs from the authorised RST plan.", 409);
    return { recipient: expected.address, amount: expected.amount_base_units };
  });
  const total = recipients.reduce((sum, recipient) => sum + BigInt(recipient.amount), 0n);
  if (total.toString() !== authorization.plan.input_amount_base_units) fail("RST_CONSERVATION_FAILED", "Recipient amounts do not conserve the authorised input.", 422);
  const deadline = Number(input.deadline);
  const authorizationExpiry = Math.floor(Date.parse(authorization.expires_at) / 1000);
  if (!Number.isSafeInteger(deadline) || deadline <= Math.floor(now / 1000) || deadline > authorizationExpiry)
    fail("RST_DEADLINE_INVALID", "The batch deadline is expired or exceeds the wallet authorisation.", 409);
  if (input.authorisation?.signer !== authorization.payer || input.authorisation?.signature !== authorization.signature ||
      hash(input.authorisation?.message_hash) !== authorization.message_hash)
    fail("RST_AUTHORISATION_MISMATCH", "The batch does not carry the stored wallet authorisation.", 401);
  if (authorization.plan?.settlement?.mode !== "public_atomic")
    fail("RST_PRIVATE_BATCH_PROVIDER_UNAVAILABLE", "The authorised rule requests private settlement, but no official Mainnet private batch provider is active.", 422);
  return { request_id: input.request_id, idempotency_key: input.idempotency_key, deadline, recipients };
}

function requestDigest(authorization, request) {
  return rstSha256(canonicalRstJson({
    authorization_id: authorization.authorization_id,
    request_id: request.request_id,
    idempotency_key: request.idempotency_key,
    rule_hash: authorization.rule_hash,
    execution_plan_hash: authorization.plan_hash,
    input_amount: authorization.plan.input_amount_base_units,
    recipients: request.recipients,
    deadline: request.deadline,
  }));
}

function settlementId(idempotencyKey) {
  return `rst_batch_${rstSha256(idempotencyKey).slice(0, 40)}`;
}

function response(record, statusCode = 200) {
  return { statusCode, body: cleanRecord(record) };
}

function parsedTransfers(tx) {
  return (tx?.transaction?.message?.instructions || []).flatMap(instruction => {
    const parsed = instruction?.parsed;
    if (instruction?.program !== "spl-token" || !["transfer", "transferChecked"].includes(parsed?.type)) return [];
    const info = parsed.info || {};
    return [{
      source: info.source,
      destination: info.destination,
      mint: info.mint,
      amount: String(info.amount ?? info.tokenAmount?.amount ?? ""),
      authority: info.authority,
    }];
  });
}

export async function reconcileRstAtomicBatch(config, storage, record, rpc = readRpc) {
  if (!record?.transaction_id) return response(record, 202);
  let status;
  try {
    status = (await rpc(config, "getSignatureStatuses", [[record.transaction_id], { searchTransactionHistory: true }])).result?.value?.[0] || null;
  } catch (error) {
    return response({ ...record, status: "pending", reconciliation: "rpc_unavailable", message: "Settlement outcome is pending reconciliation; do not resubmit." }, 202);
  }
  if (!status || status.confirmationStatus !== "finalized")
    {
      if (!status) {
        try {
          const blockHeight = (await rpc(config, "getBlockHeight", [{ commitment: "confirmed" }])).result;
          if (Number.isSafeInteger(blockHeight) && blockHeight > record.last_valid_block_height) {
            const failed = { ...record, status: "failed", settlement_status: "failed", failure: "blockhash_expired_without_transaction", signed_transaction_base64: null, updated_at: new Date().toISOString() };
            await storage.put("Registry", record.id, failed);
            return response(failed);
          }
        } catch { /* keep the saved signature pending until RPC can prove its outcome */ }
      }
      return response({ ...record, status: "pending", reconciliation: "awaiting_finality", message: "Settlement is pending finality; do not resubmit." }, 202);
    }
  if (status.err) {
    const failed = { ...record, status: "failed", settlement_status: "failed", failure: "transaction_reverted", signed_transaction_base64: null, updated_at: new Date().toISOString() };
    await storage.put("Registry", record.id, failed);
    return response(failed);
  }
  let tx;
  try {
    tx = (await rpc(config, "getTransaction", [record.transaction_id, { commitment: "finalized", maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }])).result;
  } catch {
    return response({ ...record, status: "pending", reconciliation: "receipt_evidence_unavailable", message: "Transaction finalized; receipt evidence is still being reconciled." }, 202);
  }
  if (!tx || tx.meta?.err) {
    const review = { ...record, status: "reconciliation_required", settlement_status: "reconciliation_required", failure: "finalized_transaction_evidence_invalid", signed_transaction_base64: null, updated_at: new Date().toISOString() };
    await storage.put("Registry", record.id, review);
    return response(review, 409);
  }
  const expected = record.recipients.map(item => ({
    recipient: item.recipient,
    destination: getAssociatedTokenAddressSync(new PublicKey(record.asset.mint), new PublicKey(item.recipient)).toBase58(),
    amount: item.amount,
  }));
  const transfers = parsedTransfers(tx);
  if (transfers.length !== expected.length || expected.some(item => !transfers.some(transfer =>
    transfer.source === record.source_token_account && transfer.destination === item.destination &&
    transfer.mint === record.asset.mint && transfer.amount === item.amount && transfer.authority === record.payer))) {
    const review = { ...record, status: "reconciliation_required", settlement_status: "reconciliation_required", failure: "recipient_batch_evidence_mismatch", signed_transaction_base64: null, updated_at: new Date().toISOString() };
    await storage.put("Registry", record.id, review);
    return response(review, 409);
  }
  const memo = (tx.transaction?.message?.instructions || []).some(instruction =>
    instruction?.program === "spl-memo" && String(instruction.parsed || "") === record.memo);
  if (!memo) {
    const review = { ...record, status: "reconciliation_required", settlement_status: "reconciliation_required", failure: "receipt_binding_mismatch", signed_transaction_base64: null, updated_at: new Date().toISOString() };
    await storage.put("Registry", record.id, review);
    return response(review, 409);
  }
  const settledAt = Number.isFinite(Number(tx.blockTime)) ? Number(tx.blockTime) : Math.floor(Date.now() / 1000);
  const receipt = {
    status: "settled", request_id: record.request_id, idempotency_key: record.idempotency_key,
    rule_hash: record.rule_hash, execution_plan_hash: record.execution_plan_hash,
    input_amount: record.input_amount, settled_amount: record.input_amount,
    recipients: record.recipients.map(item => ({ ...item, status: "settled" })),
    network: record.network, asset: record.asset, transaction_id: record.transaction_id,
    receipt_id: record.receipt_id, settled_at: settledAt, slot: tx.slot,
  };
  const settled = { ...record, ...receipt, kind: record.kind, id: record.id, settlement_status: "settled", receipt, signed_transaction_base64: null, updated_at: new Date().toISOString() };
  await storage.put("Registry", record.id, settled);
  return response(settled);
}

export async function executeRstAtomicBatch(config, storage, input, { rpc = readRpc, now = Date.now() } = {}) {
  const authorization = await storage.get("Registry", String(input?.authorization_id || ""));
  if (!authorization || authorization.kind !== "rst_distribution_authorisation" || authorization.status !== "authorised")
    fail("RST_AUTHORISATION_REQUIRED", "A stored wallet-authorised RST plan is required.", 401);
  const request = exactRequest(input, authorization, now);
  const digest = requestDigest(authorization, request);
  const id = settlementId(request.idempotency_key);
  const existing = await storage.get("Registry", id);
  if (existing) {
    if (existing.request_digest !== digest) fail("RST_IDEMPOTENCY_CONFLICT", "The idempotency key belongs to a different batch.", 409);
    if (existing.transaction_id) return reconcileRstAtomicBatch(config, storage, existing, rpc);
    if (!input.signed_transaction_base64) return response(existing);
  }
  let record = existing;
  if (!record) {
    const payer = new PublicKey(authorization.payer), mint = new PublicKey(RST_USDC_MINT);
    const sourceAta = getAssociatedTokenAddressSync(mint, payer);
    let balance;
    try { balance = (await rpc(config, "getTokenAccountBalance", [sourceAta.toBase58(), { commitment: "confirmed" }])).result?.value?.amount; }
    catch { fail("RST_BALANCE_UNAVAILABLE", "The payer USDC balance could not be verified.", 503); }
    if (!/^\d+$/.test(String(balance || "")) || BigInt(balance) < BigInt(authorization.plan.input_amount_base_units))
      fail("RST_INSUFFICIENT_FUNDS", "The payer does not have enough available USDC for the authorised batch.", 422);
    const latest = (await rpc(config, "getLatestBlockhash", [{ commitment: "finalized" }])).result?.value;
    if (!latest?.blockhash || !Number.isSafeInteger(latest.lastValidBlockHeight)) fail("RST_RPC_UNAVAILABLE", "A fresh Solana blockhash is unavailable.", 503);
    const memo = `PDAO_RST_BATCH:${id}:${authorization.rule_hash}:${authorization.plan_hash}`;
    const tx = new Transaction({ feePayer: payer, recentBlockhash: latest.blockhash });
    for (const recipient of request.recipients) {
      const owner = new PublicKey(recipient.recipient), destination = getAssociatedTokenAddressSync(mint, owner);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(payer, destination, owner, mint, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID));
      tx.add(createTransferCheckedInstruction(sourceAta, mint, destination, payer, BigInt(recipient.amount), USDC_DECIMALS, [], TOKEN_PROGRAM_ID));
    }
    tx.add(new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: payer, isSigner: true, isWritable: false }], data: Buffer.from(memo) }));
    const unsigned = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
    record = {
      id, kind: "rst_atomic_batch_settlement", status: "signature_required", settlement_status: "signature_required",
      provider: "PDAO_PrivatePay", execution_mode: "public_atomic", privacy: "public_solana",
      request_id: request.request_id, idempotency_key: request.idempotency_key, request_digest: digest,
      authorization_id: authorization.authorization_id, payer: authorization.payer,
      rule_hash: authorization.rule_hash, execution_plan_hash: authorization.plan_hash,
      input_amount: authorization.plan.input_amount_base_units, recipients: request.recipients,
      network: "solana-mainnet-beta", asset: { symbol: "USDC", mint: RST_USDC_MINT, decimals: USDC_DECIMALS },
      source_token_account: sourceAta.toBase58(), memo, deadline: request.deadline,
      last_valid_blockhash: latest.blockhash, last_valid_block_height: latest.lastValidBlockHeight,
      unsigned_transaction_base64: unsigned,
      prepared: { version: "legacy", transactionBase64: unsigned, requiredSigners: [authorization.payer] },
      receipt_id: `rst_provider_receipt_${digest.slice(0, 32)}`, created_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(),
    };
    try { await storage.put("Registry", id, record, true); }
    catch (error) {
      const concurrent = await storage.get("Registry", id);
      if (!concurrent || concurrent.request_digest !== digest) throw error;
      record = concurrent;
    }
    if (!input.signed_transaction_base64) return response(record, 201);
  }
  if (record.status !== "signature_required") return record.transaction_id ? reconcileRstAtomicBatch(config, storage, record, rpc) : response(record);
  const signedText = String(input.signed_transaction_base64 || "");
  let signed;
  try {
    const wire = Buffer.from(signedText, "base64");
    if (!wire.length || wire.toString("base64") !== signedText) throw new Error("non-canonical");
    signed = Transaction.from(wire);
    const expected = Transaction.from(Buffer.from(record.unsigned_transaction_base64, "base64"));
    if (!signed.serializeMessage().equals(expected.serializeMessage()) || !signed.verifySignatures() ||
        signed.signatures.length !== 1 || !signed.signatures[0]?.publicKey.equals(new PublicKey(record.payer)) || !signed.signature)
      throw new Error("mismatch");
  } catch { fail("RST_SIGNED_TRANSACTION_INVALID", "The signed transaction does not match the prepared atomic batch.", 401); }
  const signature = bs58.encode(signed.signature);
  const claimId = `rst-submit-${randomUUID()}`;
  try {
    await storage.claim("Registry", record.id, { claim_started_at: new Date().toISOString(), claim_expires_at: new Date(Date.now() + 120000).toISOString(), claim_installation_id: claimId });
  } catch {
    const current = await storage.get("Registry", record.id);
    return current?.transaction_id ? reconcileRstAtomicBatch(config, storage, current, rpc) : response({ ...current, status: "pending", message: "Another worker is submitting this exact batch." }, 202);
  }
  const submitting = { ...record, status: "pending", settlement_status: "pending", transaction_id: signature, signed_transaction_base64: signedText, updated_at: new Date().toISOString() };
  await storage.put("Registry", record.id, submitting);
  try {
    const sent = (await rpc(config, "sendTransaction", [signedText, { encoding: "base64", skipPreflight: false, maxRetries: 3 }])).result;
    if (sent !== signature) fail("RST_RPC_SIGNATURE_MISMATCH", "The RPC returned a different transaction identifier.", 503);
  } catch (error) {
    return response({ ...submitting, message: "Broadcast outcome is unknown; reconciliation will resolve the saved transaction without paying twice." }, 202);
  }
  return reconcileRstAtomicBatch(config, storage, submitting, rpc);
}

export async function readRstAtomicBatch(storage, idempotencyKey) {
  if (!KEY_PATTERN.test(String(idempotencyKey || ""))) fail("RST_INVALID_IDEMPOTENCY_KEY", "A valid idempotency key is required.");
  const record = await storage.get("Registry", settlementId(idempotencyKey));
  if (!record) fail("RST_BATCH_NOT_FOUND", "The RST batch was not found.", 404);
  const { prepared: _prepared, ...status } = cleanRecord(record);
  return status;
}
