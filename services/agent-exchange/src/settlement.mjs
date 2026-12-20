import { PublicKey, Connection, Transaction, TransactionInstruction } from "@solana/web3.js";
import { randomUUID } from "node:crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "./spl-token.mjs";
import { assertMainnetConfig, derivedTreasuryTokenAccount } from "./solana.mjs";

const USDC_DECIMALS = 6;
const USDC_SCALE = 10n ** BigInt(USDC_DECIMALS);
const MAX_SPL_TOKEN_AMOUNT = (1n << 64n) - 1n;
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

function parseSecretKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      if (!parsed.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return null;
      return Uint8Array.from(parsed);
    }
    if (parsed && Array.isArray(parsed.secretKey)) {
      if (!parsed.secretKey.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return null;
      return Uint8Array.from(parsed.secretKey);
    }
    if (parsed && typeof parsed.secretKey === "string") return parseSecretKey(parsed.secretKey);
  } catch {
    // Secret Manager may contain a base58 key or a JSON array string.
  }
  if (/^[0-9a-f]+$/i.test(raw) && raw.length % 2 === 0) {
    return Uint8Array.from(raw.match(/.{2}/g).map((pair) => Number.parseInt(pair, 16)));
  }
  try { return bs58.decode(raw); } catch { return null; }
}

function payoutKeypair(config) {
  const secret = parseSecretKey(config.payoutSignerSecret);
  let ownedKeypair;
  try {
    if (!secret || ![32, 64].includes(secret.length)) throw new Error("payout signer secret is invalid");
    ownedKeypair = nacl.sign.keyPair.fromSeed(secret.subarray(0, 32));
    if (secret.length === 64 && !nacl.verify(ownedKeypair.publicKey, secret.subarray(32)))
      throw new Error("payout signer secret is invalid");
    const publicKey = new PublicKey(ownedKeypair.publicKey);
    if (publicKey.toBase58() !== config.treasury) throw new Error("payout signer does not match the configured treasury");
    // A Signer with an owned buffer avoids Keypair.secretKey's copy-on-read
    // getter, so the signing finally block clears the actual signing bytes.
    return { publicKey, secretKey: ownedKeypair.secretKey };
  } catch (error) {
    ownedKeypair?.secretKey.fill(0);
    throw error;
  } finally {
    secret?.fill(0);
  }
}

export function sellerSettlementUsdcToBaseUnits(value) {
  if (typeof value !== "string" && typeof value !== "number") throw new Error("seller settlement amount is invalid");
  const amount = String(value).trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!match) throw new Error("seller settlement amount is invalid");
  const whole = BigInt(match[1]);
  const rawFraction = match[2] || "";
  const fraction = rawFraction.length > USDC_DECIMALS
    ? rawFraction.slice(0, USDC_DECIMALS) + rawFraction.slice(USDC_DECIMALS).replace(/0+$/, "")
    : rawFraction;
  if (fraction.length > USDC_DECIMALS) throw new Error("seller settlement amount has more than six decimal places");
  const units = whole * USDC_SCALE + BigInt(fraction.padEnd(USDC_DECIMALS, "0") || "0");
  if (units <= 0n || units > MAX_SPL_TOKEN_AMOUNT) throw new Error("seller settlement amount is outside the supported USDC range");
  return units;
}

export function sellerSettlementBaseUnits(value) {
  if (typeof value !== "string" && typeof value !== "bigint") throw new Error("seller settlement base units are invalid");
  const raw = String(value);
  if (!/^\d+$/.test(raw)) throw new Error("seller settlement base units are invalid");
  const units = BigInt(raw);
  if (units <= 0n || units > MAX_SPL_TOKEN_AMOUNT) throw new Error("seller settlement base units are outside the supported USDC range");
  return units;
}

async function markSellerSettlementSettled(storage, record, connection) {
  const tx = await connection.getTransaction(record.payout_signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
  if (!tx || tx.meta?.err) return false;
  await storage.put("Registry", record.id, {
    ...record,
    status: "settled",
    payout_network_fee_lamports: Number(tx.meta.fee || 0),
    settled_at: new Date().toISOString(),
    signed_transaction_base64: null,
  });
  return true;
}

/** Resume the exact pre-signed transaction; never rebuild a payout after an ambiguous broadcast. */
export async function resumeSellerSettlementBroadcast(storage, record, connection, expectedPayout) {
  const signature = String(record?.payout_signature || "");
  const wireText = String(record?.signed_transaction_base64 || "");
  const lastValidBlockHeight = Number(record?.last_valid_block_height);
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 1 || !wireText) {
    await storage.put("Registry", record.id, { ...record, status: "settlement_review_required", signed_transaction_base64: null, settlement_error: "saved payout transaction is incomplete" });
    return "review_required";
  }

  let wire;
  try {
    wire = Buffer.from(wireText, "base64");
    if (!wire.length || wire.toString("base64") !== wireText) throw new Error("invalid encoding");
    const decoded = Transaction.from(wire);
    if (!decoded.signature || bs58.encode(decoded.signature) !== signature || !decoded.verifySignatures()) throw new Error("signature mismatch");
    const feePayer = new PublicKey(expectedPayout?.feePayer || "");
    const sourceTokenAccount = new PublicKey(expectedPayout?.sourceTokenAccount || "");
    const destinationOwner = new PublicKey(expectedPayout?.destinationOwner || "");
    const destinationTokenAccount = new PublicKey(expectedPayout?.destinationTokenAccount || "");
    const mint = new PublicKey(expectedPayout?.mint || "");
    const amount = sellerSettlementBaseUnits(expectedPayout?.amountBaseUnits);
    const instructions = decoded.instructions;
    const createDestination = instructions[0];
    const transfer = instructions[1];
    const memo = instructions[2];
    const transferData = Buffer.from(transfer?.data || []);
    if (expectedPayout?.settlementId !== record.id ||
        !decoded.feePayer?.equals(feePayer) || decoded.recentBlockhash !== record.last_valid_blockhash ||
        decoded.signatures.length !== 1 || !decoded.signatures[0]?.publicKey.equals(feePayer) ||
        instructions.length !== 3 ||
        !createDestination.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) ||
        createDestination.keys.length !== 6 || !createDestination.keys[0].pubkey.equals(feePayer) ||
        !createDestination.keys[0].isSigner || !createDestination.keys[1].pubkey.equals(destinationTokenAccount) ||
        !createDestination.keys[2].pubkey.equals(destinationOwner) || !createDestination.keys[3].pubkey.equals(mint) ||
        createDestination.data.length !== 1 || createDestination.data[0] !== 1 ||
        !transfer.programId.equals(TOKEN_PROGRAM_ID) || transfer.keys.length !== 4 ||
        !transfer.keys[0].pubkey.equals(sourceTokenAccount) || !transfer.keys[1].pubkey.equals(mint) ||
        !transfer.keys[2].pubkey.equals(destinationTokenAccount) || !transfer.keys[3].pubkey.equals(feePayer) ||
        !transfer.keys[3].isSigner || transferData.length !== 10 || transferData[0] !== 12 ||
        transferData.readBigUInt64LE(1) !== amount || transferData[9] !== USDC_DECIMALS ||
        !memo.programId.equals(MEMO_PROGRAM_ID) || memo.keys.length !== 1 ||
        !memo.keys[0].pubkey.equals(feePayer) || !memo.keys[0].isSigner ||
        Buffer.from(memo.data).toString("utf8") !== `PDAO_SETTLEMENT:${record.id}`) {
      throw new Error("saved payout transaction does not match the settlement intent");
    }
  } catch {
    await storage.put("Registry", record.id, { ...record, status: "settlement_review_required", signed_transaction_base64: null, settlement_error: "saved payout transaction failed integrity validation" });
    return "review_required";
  }

  const observed = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
  const status = observed?.value?.[0] || null;
  if (status?.confirmationStatus === "finalized" && status.err) {
    await storage.put("Registry", record.id, { ...record, status: "settlement_failed", signed_transaction_base64: null, settlement_error: "payout transaction finalized with an error" });
    return "failed";
  }
  if (status?.confirmationStatus === "finalized") {
    return await markSellerSettlementSettled(storage, record, connection) ? "settled" : "pending";
  }
  // A processed/confirmed observation is not final. Keep the exact signed
  // transaction for reconciliation and avoid retrying it while RPC can see it.
  if (status) return "pending";

  const blockHeight = await connection.getBlockHeight("confirmed");
  if (blockHeight > lastValidBlockHeight) {
    await storage.put("Registry", record.id, { ...record, status: "settlement_review_required", signed_transaction_base64: null, settlement_error: "payout blockhash expired before finalized status could be proven" });
    return "review_required";
  }

  const blockhash = record.last_valid_blockhash;
  if (!blockhash) {
    await storage.put("Registry", record.id, { ...record, status: "settlement_review_required", signed_transaction_base64: null, settlement_error: "saved payout blockhash is missing" });
    return "review_required";
  }
  const submittedSignature = await connection.sendRawTransaction(wire, { skipPreflight: false, maxRetries: 3 });
  if (submittedSignature !== signature) throw new Error("RPC returned a different payout signature");
  const confirmation = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "finalized");
  if (confirmation.value.err) {
    await storage.put("Registry", record.id, { ...record, status: "settlement_failed", signed_transaction_base64: null, settlement_error: "payout transaction finalized with an error" });
    return "failed";
  }
  return await markSellerSettlementSettled(storage, record, connection) ? "settled" : "pending";
}

export async function runScheduledSellerSettlements(config, storage, { limit = config.payoutBatchLimit } = {}) {
  if (!config.payoutSecretId || !config.payoutSignerSecret) return { status: "disabled", reason: "payout signer secret is not configured", scanned: 0, settled: 0, failed: 0 };
  assertMainnetConfig(config);
  return settleSellerBatch(config, storage, new Connection(config.rpcPrimary, "finalized"), { limit });
}

/** Internal batch executor. The scheduled entry point validates the production configuration first. */
export async function settleSellerBatch(config, storage, connection, { limit = config.payoutBatchLimit } = {}) {
  const treasuryAta = await derivedTreasuryTokenAccount(config);
  const candidates = (await storage.list("Registry"))
    .filter((item) => item.kind === "seller_settlement" && ["payable_pending_scheduled_settlement", "settlement_broadcast_pending"].includes(item.status))
    .slice(0, limit);
  const result = { status: "completed", scanned: candidates.length, settled: 0, failed: 0, failures: [] };
  const treasuryPublicKey = new PublicKey(config.treasury);
  for (const candidate of candidates) {
    const claimInstallationId = `settlement-${candidate.id}:${randomUUID()}`;
    try {
      await storage.claim("Registry", candidate.id, { claim_started_at: new Date().toISOString(), claim_expires_at: new Date(Date.now() + 120000).toISOString(), claim_installation_id: claimInstallationId });
      const claimed = await storage.get("Registry", candidate.id);
      if (!claimed || !["payable_pending_scheduled_settlement", "settlement_broadcast_pending"].includes(claimed.status)) continue;
      const payout = claimed.payout;
      if (!payout?.address || payout.network !== "solana-mainnet-beta" || payout.asset !== "USDC" || payout.address === config.treasury) {
        await storage.put("Registry", candidate.id, { ...claimed, status: "settlement_review_required", signed_transaction_base64: null, settlement_error: "seller payout rail is invalid" });
        result.failed += 1;
        continue;
      }
      const destination = new PublicKey(payout.address);
      const mint = new PublicKey(config.usdcMint);
      const destinationAta = getAssociatedTokenAddressSync(mint, destination, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
      const amountBaseUnits = claimed.seller_net_amount_base_units != null
        ? sellerSettlementBaseUnits(claimed.seller_net_amount_base_units)
        : sellerSettlementUsdcToBaseUnits(claimed.seller_net_amount);
      const expectedPayout = {
        feePayer: treasuryPublicKey.toBase58(),
        sourceTokenAccount: treasuryAta,
        destinationOwner: destination.toBase58(),
        destinationTokenAccount: destinationAta.toBase58(),
        mint: mint.toBase58(),
        amountBaseUnits: amountBaseUnits.toString(),
        settlementId: claimed.id,
      };
      if (claimed.status === "settlement_broadcast_pending") {
        const state = await resumeSellerSettlementBroadcast(storage, claimed, connection, expectedPayout);
        if (state === "settled") result.settled += 1;
        else if (state === "failed" || state === "review_required") result.failed += 1;
        continue;
      }
      const latest = await connection.getLatestBlockhash("finalized");
      const transaction = new Transaction({ recentBlockhash: latest.blockhash, feePayer: treasuryPublicKey });
      transaction.add(
        createAssociatedTokenAccountIdempotentInstruction(treasuryPublicKey, destinationAta, destination, mint, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID),
        createTransferCheckedInstruction(new PublicKey(treasuryAta), mint, destinationAta, treasuryPublicKey, amountBaseUnits, USDC_DECIMALS, [], TOKEN_PROGRAM_ID),
        new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: treasuryPublicKey, isSigner: true, isWritable: false }], data: Buffer.from(`PDAO_SETTLEMENT:${claimed.id}`) }),
      );
      const signer = payoutKeypair(config);
      try { transaction.sign(signer); }
      finally { signer.secretKey.fill(0); }
      const wire = transaction.serialize();
      const signature = bs58.encode(transaction.signature);
      const pending = {
        payout_signature: signature,
        signed_transaction_base64: Buffer.from(wire).toString("base64"),
        last_valid_blockhash: latest.blockhash,
        last_valid_block_height: latest.lastValidBlockHeight,
      };
      const prepared = await storage.prepareSellerSettlementBroadcast({ id: candidate.id, claimInstallationId, payout: pending });
      const state = await resumeSellerSettlementBroadcast(storage, prepared, connection, expectedPayout);
      if (state === "settled") result.settled += 1;
      else if (state === "failed" || state === "review_required") result.failed += 1;
    } catch (error) {
      result.failed += 1;
      result.failures.push({ settlement_id: candidate.id, reason: error.message });
    }
  }
  return result;
}
