import assert from "node:assert/strict";
import test from "node:test";
import bs58 from "bs58";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { MemoryStore } from "../src/storage.mjs";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "../src/spl-token.mjs";
import { resumeSellerSettlementBroadcast, runScheduledSellerSettlements, settleSellerBatch, sellerSettlementBaseUnits, sellerSettlementUsdcToBaseUnits } from "../src/settlement.mjs";

const baseConfig = {
  cluster: "mainnet-beta",
  treasury: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
  usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  rpcPrimary: "https://api.mainnet-beta.solana.com",
  rpcSecondary: "",
  rpcFallback: "https://api.mainnet-beta.solana.com",
  payoutBatchLimit: 20,
};

test("scheduled settlement fails closed when the payout signer is not configured", async () => {
  const result = await runScheduledSellerSettlements({ ...baseConfig, payoutSecretId: "", payoutSignerSecret: "" }, new MemoryStore());
  assert.deepEqual(result, { status: "disabled", reason: "payout signer secret is not configured", scanned: 0, settled: 0, failed: 0 });
});

test("scheduled settlement rejects a signer that is not the configured treasury", async () => {
  const signer = Keypair.generate();
  const storage = new MemoryStore();
  await storage.put("Registry", "wrong-signer-fixture", {
    id: "wrong-signer-fixture", kind: "seller_settlement", status: "payable_pending_scheduled_settlement",
    seller_net_amount_base_units: "1",
    payout: { address: Keypair.generate().publicKey.toBase58(), network: "solana-mainnet-beta", asset: "USDC" },
  });
  const result = await settleSellerBatch({ ...baseConfig, payoutSignerSecret: JSON.stringify([...signer.secretKey]) }, storage, {
    async getLatestBlockhash() { return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 123 }; },
  });
  assert.equal(result.failed, 1);
  assert.match(result.failures[0].reason, /payout signer does not match the configured treasury/);
});

test("scheduled payouts sign valid bytes, persist before broadcasting, and clear owned key buffers", async (t) => {
  for (const [secretLength, broadcastFails, encoding] of [[64, false, "json"], [32, false, "json"], [64, true, "json"], [64, false, "base58"]]) {
    await t.test(`${secretLength}-byte ${encoding} input; broadcast failure=${broadcastFails}`, async (t) => {
      const seed = new Uint8Array(32).fill(7);
      seed[0] = 0;
      const payer = Keypair.fromSeed(seed);
      const recipient = Keypair.generate();
      const storage = new MemoryStore();
      const id = "seller_settlement_signing_fixture";
      await storage.put("Registry", id, {
        id, kind: "seller_settlement", status: "payable_pending_scheduled_settlement",
        seller_net_amount_base_units: "9007199254740993",
        payout: { address: recipient.publicKey.toBase58(), network: "solana-mainnet-beta", asset: "USDC" },
      });
      let ownedSecret;
      let broadcastCount = 0;
      const originalSign = Transaction.prototype.sign;
      t.mock.method(Transaction.prototype, "sign", function (...signers) {
        ownedSecret = signers[0].secretKey;
        return originalSign.apply(this, signers);
      });
      const connection = {
        async getLatestBlockhash() { return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 123 }; },
        async getSignatureStatuses() {
          assert.ok(ownedSecret?.every((byte) => byte === 0), "clear the signer before any post-sign RPC call");
          return { value: [null] };
        },
        async getBlockHeight() { return 100; },
        async sendRawTransaction(wire) {
        broadcastCount += 1;
        const decoded = Transaction.from(wire);
        assert.equal(decoded.verifySignatures(), true);
        assert.equal(decoded.instructions[1].data.readBigUInt64LE(1), 9007199254740993n);
        const saved = await storage.get("Registry", id);
        assert.equal(saved.signed_transaction_base64, Buffer.from(wire).toString("base64"));
        assert.equal(saved.payout_signature, bs58.encode(decoded.signature));
        if (broadcastFails) throw new Error("fixture ambiguous RPC timeout");
        return saved.payout_signature;
        },
        async confirmTransaction() { return { value: { err: null } }; },
        async getTransaction() { return { meta: { err: null, fee: 5000 } }; },
      };
      const result = await settleSellerBatch({ ...baseConfig,
        treasury: payer.publicKey.toBase58(), payoutSecretId: "fixture-only",
        payoutSignerSecret: encoding === "base58" ? bs58.encode(payer.secretKey) : JSON.stringify([...payer.secretKey.subarray(0, secretLength)]),
      }, storage, connection);
      assert.equal(broadcastCount, 1);
      assert.equal(result.settled, broadcastFails ? 0 : 1);
      assert.equal(result.failed, broadcastFails ? 1 : 0);
      assert.ok(ownedSecret?.every((byte) => byte === 0), "the signer buffer must be cleared on success and failure");
      assert.equal((await storage.get("Registry", id)).status, broadcastFails ? "settlement_broadcast_pending" : "settled");
    });
  }
});

test("a payout key with an inconsistent public-key suffix is rejected before signing", async () => {
  const payer = Keypair.generate();
  const malformed = payer.secretKey;
  malformed[63] ^= 1;
  const storage = new MemoryStore();
  await storage.put("Registry", "invalid-key-fixture", {
    id: "invalid-key-fixture", kind: "seller_settlement", status: "payable_pending_scheduled_settlement",
    seller_net_amount_base_units: "1",
    payout: { address: Keypair.generate().publicKey.toBase58(), network: "solana-mainnet-beta", asset: "USDC" },
  });
  const result = await settleSellerBatch({ ...baseConfig,
    treasury: payer.publicKey.toBase58(), payoutSignerSecret: JSON.stringify([...malformed]),
  }, storage, { async getLatestBlockhash() { return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 123 }; } });
  assert.equal(result.failed, 1);
  assert.match(result.failures[0].reason, /payout signer secret is invalid/);
});

test("USDC payout conversion is exact and enforces six decimals and the SPL u64 limit", () => {
  assert.equal(sellerSettlementUsdcToBaseUnits("0.000001"), 1n);
  assert.equal(sellerSettlementUsdcToBaseUnits("12.340050"), 12_340_050n);
  assert.equal(sellerSettlementUsdcToBaseUnits(0.1), 100_000n);
  assert.equal(sellerSettlementUsdcToBaseUnits("1.2300000"), 1_230_000n);
  for (const invalid of ["0", "-1", "1e-7", "0.0000001", "Infinity", "1.2.3", null, {}, "18446744073709.551616"]) {
    assert.throws(() => sellerSettlementUsdcToBaseUnits(invalid), undefined, `rejects ${String(invalid)}`);
  }
  assert.equal(sellerSettlementBaseUnits("9007199254740993"), 9_007_199_254_740_993n);
  for (const invalid of [0, 0n, -1n, "1.5", "18446744073709551616", null])
    assert.throws(() => sellerSettlementBaseUnits(invalid), undefined, `rejects base units ${String(invalid)}`);
});

function signedSettlementFixture() {
  const payer = Keypair.generate();
  const recipient = Keypair.generate();
  const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const sourceTokenAccount = Keypair.generate().publicKey;
  const destinationTokenAccount = getAssociatedTokenAddressSync(mint, recipient.publicKey);
  const settlementId = "settlement-fixture";
  const amountBaseUnits = "1234567";
  const blockhash = Keypair.generate().publicKey.toBase58();
  const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash });
  transaction.add(
    createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, destinationTokenAccount, recipient.publicKey, mint, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID),
    createTransferCheckedInstruction(sourceTokenAccount, mint, destinationTokenAccount, payer.publicKey, BigInt(amountBaseUnits), 6, [], TOKEN_PROGRAM_ID),
    new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(`PDAO_SETTLEMENT:${settlementId}`) }),
  );
  transaction.sign(payer);
  const wire = transaction.serialize();
  return {
    signature: bs58.encode(transaction.signature),
    wire: wire.toString("base64"),
    blockhash,
    lastValidBlockHeight: 123,
    expected: {
      feePayer: payer.publicKey.toBase58(),
      sourceTokenAccount: sourceTokenAccount.toBase58(),
      destinationOwner: recipient.publicKey.toBase58(),
      destinationTokenAccount: destinationTokenAccount.toBase58(),
      mint: mint.toBase58(),
      amountBaseUnits,
      settlementId,
    },
  };
}

test("broadcast recovery reconciles an already-finalized payout without resending", async () => {
  const fixture = signedSettlementFixture();
  const storage = new MemoryStore();
  const record = { id: fixture.expected.settlementId, status: "settlement_broadcast_pending", payout_signature: fixture.signature,
    signed_transaction_base64: fixture.wire, last_valid_blockhash: fixture.blockhash, last_valid_block_height: fixture.lastValidBlockHeight };
  await storage.put("Registry", record.id, record);
  const calls = [];
  const connection = {
    async getSignatureStatuses(signatures, options) { calls.push(["status", signatures, options]); return { value: [{ confirmationStatus: "finalized", err: null }] }; },
    async getTransaction(signature, options) { calls.push(["transaction", signature, options]); return { meta: { fee: 5000, err: null } }; },
    async sendRawTransaction() { calls.push(["send"]); throw new Error("must not rebroadcast a finalized payout"); },
  };

  assert.equal(await resumeSellerSettlementBroadcast(storage, record, connection, fixture.expected), "settled");
  assert.equal((await storage.get("Registry", record.id)).status, "settled");
  assert.equal((await storage.get("Registry", record.id)).payout_network_fee_lamports, 5000);
  assert.deepEqual(calls.map(([kind]) => kind), ["status", "transaction"]);
});

test("broadcast recovery reuses the identical signed payout while its blockhash is valid", async () => {
  const fixture = signedSettlementFixture();
  const storage = new MemoryStore();
  const record = { id: fixture.expected.settlementId, status: "settlement_broadcast_pending", payout_signature: fixture.signature,
    signed_transaction_base64: fixture.wire, last_valid_blockhash: fixture.blockhash, last_valid_block_height: fixture.lastValidBlockHeight };
  await storage.put("Registry", record.id, record);
  const calls = [];
  const connection = {
    async getSignatureStatuses() { calls.push("status"); return { value: [null] }; },
    async getBlockHeight() { calls.push("height"); return 120; },
    async sendRawTransaction(wire) { calls.push("send"); assert.equal(Buffer.from(wire).toString("base64"), fixture.wire); return fixture.signature; },
    async confirmTransaction(strategy, commitment) { calls.push("confirm"); assert.deepEqual(strategy, { signature: fixture.signature, blockhash: fixture.blockhash, lastValidBlockHeight: 123 }); assert.equal(commitment, "finalized"); return { value: { err: null } }; },
    async getTransaction() { calls.push("transaction"); return { meta: { fee: 5000, err: null } }; },
  };

  assert.equal(await resumeSellerSettlementBroadcast(storage, record, connection, fixture.expected), "settled");
  assert.equal((await storage.get("Registry", record.id)).status, "settled");
  assert.deepEqual(calls, ["status", "height", "send", "confirm", "transaction"]);
});

test("broadcast recovery stops for manual review when the blockhash expires without a verifiable status", async () => {
  const fixture = signedSettlementFixture();
  const storage = new MemoryStore();
  const record = { id: fixture.expected.settlementId, status: "settlement_broadcast_pending", payout_signature: fixture.signature,
    signed_transaction_base64: fixture.wire, last_valid_blockhash: fixture.blockhash, last_valid_block_height: fixture.lastValidBlockHeight };
  await storage.put("Registry", record.id, record);
  let sends = 0;
  const connection = {
    async getSignatureStatuses() { return { value: [null] }; },
    async getBlockHeight() { return 124; },
    async sendRawTransaction() { sends += 1; return fixture.signature; },
  };

  assert.equal(await resumeSellerSettlementBroadcast(storage, record, connection, fixture.expected), "review_required");
  assert.equal((await storage.get("Registry", record.id)).status, "settlement_review_required");
  assert.equal(sends, 0);
});

test("broadcast recovery keeps non-finalized success and error observations pending without resending", async () => {
  const fixture = signedSettlementFixture();
  for (const [name, observedStatus] of [
    ["confirmed-success", { confirmationStatus: "confirmed", err: null }],
    ["confirmed-error", { confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } }],
  ]) {
    const storage = new MemoryStore();
    const record = { id: fixture.expected.settlementId, status: "settlement_broadcast_pending", payout_signature: fixture.signature,
      signed_transaction_base64: fixture.wire, last_valid_blockhash: fixture.blockhash, last_valid_block_height: fixture.lastValidBlockHeight };
    await storage.put("Registry", record.id, record);
    const calls = [];
    const connection = {
      async getSignatureStatuses() { calls.push("status"); return { value: [observedStatus] }; },
      async sendRawTransaction() { calls.push("send"); throw new Error("a visible non-finalized transaction must not be rebroadcast"); },
      async getBlockHeight() { calls.push("height"); throw new Error("a visible transaction does not need block-height recovery"); },
    };

    assert.equal(await resumeSellerSettlementBroadcast(storage, record, connection, fixture.expected), "pending");
    const saved = await storage.get("Registry", record.id);
    assert.equal(saved.status, "settlement_broadcast_pending");
    assert.equal(saved.signed_transaction_base64, fixture.wire);
    assert.deepEqual(calls, ["status"]);
  }
});

test("broadcast recovery rejects a stored wire whose signature differs from the recorded payout", async () => {
  const fixture = signedSettlementFixture();
  const storage = new MemoryStore();
  const record = { id: "settlement-tampered", status: "settlement_broadcast_pending", payout_signature: bs58.encode(Keypair.generate().secretKey.slice(0, 64)),
    signed_transaction_base64: fixture.wire, last_valid_blockhash: fixture.blockhash, last_valid_block_height: fixture.lastValidBlockHeight };
  await storage.put("Registry", record.id, record);
  let rpcCalls = 0;
  const connection = { async getSignatureStatuses() { rpcCalls += 1; return { value: [null] }; } };

  assert.equal(await resumeSellerSettlementBroadcast(storage, record, connection, fixture.expected), "review_required");
  assert.equal((await storage.get("Registry", record.id)).status, "settlement_review_required");
  assert.equal(rpcCalls, 0);
});

test("broadcast recovery refuses a correctly signed payout that does not match the stored settlement intent", async () => {
  const fixture = signedSettlementFixture();
  const storage = new MemoryStore();
  const record = { id: fixture.expected.settlementId, status: "settlement_broadcast_pending", payout_signature: fixture.signature,
    signed_transaction_base64: fixture.wire, last_valid_blockhash: fixture.blockhash, last_valid_block_height: fixture.lastValidBlockHeight };
  await storage.put("Registry", record.id, record);
  let rpcCalls = 0;
  const connection = { async getSignatureStatuses() { rpcCalls += 1; return { value: [null] }; } };

  assert.equal(await resumeSellerSettlementBroadcast(storage, record, connection, { ...fixture.expected, amountBaseUnits: "1234568" }), "review_required");
  assert.equal((await storage.get("Registry", record.id)).status, "settlement_review_required");
  assert.equal(rpcCalls, 0);
});

test("broadcast recovery rejects invalid signature bytes even if the recorded signature matches", async () => {
  const fixture = signedSettlementFixture();
  const wire = Buffer.from(fixture.wire, "base64");
  wire[1] ^= 1;
  const changed = Transaction.from(wire);
  const record = { id: fixture.expected.settlementId, status: "settlement_broadcast_pending",
    payout_signature: bs58.encode(changed.signature), signed_transaction_base64: wire.toString("base64"),
    last_valid_blockhash: fixture.blockhash, last_valid_block_height: fixture.lastValidBlockHeight };
  const storage = new MemoryStore();
  await storage.put("Registry", record.id, record);
  let rpcCalls = 0;
  assert.equal(await resumeSellerSettlementBroadcast(storage, record, {
    async getSignatureStatuses() { rpcCalls += 1; return { value: [null] }; },
  }, fixture.expected), "review_required");
  assert.equal(rpcCalls, 0);
});

test("seller settlement broadcast persistence rejects a stale worker after another worker takes the lease", async () => {
  const storage = new MemoryStore();
  const now = Date.now();
  const id = "settlement-stale-worker";
  await storage.put("Registry", id, {
    id,
    kind: "seller_settlement",
    status: "payable_pending_scheduled_settlement",
    claim_installation_id: "worker-old",
    claim_expires_at: new Date(now - 1).toISOString(),
  });
  await storage.claim("Registry", id, {
    claim_started_at: new Date(now).toISOString(),
    claim_expires_at: new Date(now + 120000).toISOString(),
    claim_installation_id: "worker-current",
  });

  const signedPayout = {
    payout_signature: "signature",
    signed_transaction_base64: "wire",
    last_valid_blockhash: "blockhash",
    last_valid_block_height: 123,
  };
  await assert.rejects(
    () => storage.prepareSellerSettlementBroadcast({ id, claimInstallationId: "worker-old", payout: signedPayout }),
    /conditional seller settlement preparation failed/,
  );
  assert.equal((await storage.get("Registry", id)).status, "payable_pending_scheduled_settlement");
  assert.equal((await storage.get("Registry", id)).signed_transaction_base64, undefined);

  const prepared = await storage.prepareSellerSettlementBroadcast({ id, claimInstallationId: "worker-current", payout: signedPayout });
  assert.equal(prepared.status, "settlement_broadcast_pending");
  assert.equal(prepared.signed_transaction_base64, "wire");
});
