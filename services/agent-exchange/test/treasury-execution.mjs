import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { MemoryStore } from "../src/storage.mjs";
import { config, clock, source, verified } from "./fixtures/treasury-source.mjs";
import { reserveTreasuryConversion } from "../src/treasury-conversion.mjs";
import { finalizeTreasuryExecution, prepareTreasuryExecution, recordSignedTreasuryExecution, treasuryExecutionTransaction } from "../src/treasury-execution.mjs";

// Public deterministic fixture only. No Mainnet key or network is used.
const owner = Keypair.fromSeed(new Uint8Array(32).fill(7));
const other = Keypair.fromSeed(new Uint8Array(32).fill(8));
const fixtureConfig = { ...config, treasury: owner.publicKey.toBase58() };
function offer(lamports = 1, payer = owner.publicKey) {
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer,
    recentBlockhash: other.publicKey.toBase58(), instructions: [SystemProgram.transfer({
      fromPubkey: payer, toPubkey: other.publicKey, lamports,
    })] }).compileToV0Message());
  return { requestId: "provider-order-1", transactionBase64: Buffer.from(tx.serialize()).toString("base64"),
    lastValidBlockHeight: "50000", minimumOutputBaseUnits: "10", maximumFeeLamports: "5000",
    maximumRentLamports: "2039280", expiresAt: clock + 60000 };
}
const signed = body => {
  const tx = VersionedTransaction.deserialize(Buffer.from(body.transactionBase64, "base64"));
  tx.sign([owner]);
  return { signedTransactionBase64: Buffer.from(tx.serialize()).toString("base64") };
};
async function fixture(n = 1, storage = new MemoryStore(), sourceOptions = {}) {
  const entry = await source(storage, n, sourceOptions);
  for (const [name, map] of storage.maps) for (const [key, item] of map) {
    if (name !== "Registry") await storage.put(name, key,
      JSON.parse(JSON.stringify(item).replaceAll(config.treasury, fixtureConfig.treasury)));
  }
  const { batch } = await reserveTreasuryConversion({ storage, config: fixtureConfig, verifyPayment: verified,
    body: { idempotencyKey: `journal_batch_000${n}`, sourceIds: [entry.record.id] }, now: () => clock });
  const args = { storage, config: fixtureConfig, id: batch.id, verifyPayment: verified, now: () => clock };
  return { storage, batch, args, prepare: body => prepareTreasuryExecution({ ...args, body }),
    record: body => recordSignedTreasuryExecution({ ...args, body }) };
}

test("execution journal keeps the reviewed message and persists the signature without signing authority", async () => {
  const f = await fixture(), order = offer();
  const prepared = await f.prepare(order);
  assert.equal(prepared.batch.state, "prepared");
  assert.equal(prepared.batch.signingAuthorized, false);
  const recorded = await f.record(signed(order));
  assert.equal(recorded.batch.state, "signed");
  assert.equal(recorded.batch.execution, "awaiting_finalized_receipt");
  assert.equal(recorded.batch.signingAuthorized, false);
  assert.equal(recorded.batch.executionRecord.messageHash, prepared.batch.executionRecord.messageHash);
  assert.ok(recorded.batch.executionRecord.signature);
  assert.equal((await f.storage.list("Registry")).filter(r => r.kind === "treasury_conversion_signature_claim").length, 1);
  assert.equal((await f.prepare(order)).replay, true);
  assert.equal((await f.record(signed(order))).replay, true);
});

test("different executors cannot prepare different messages for one batch", async () => {
  const f = await fixture();
  const results = await Promise.allSettled([f.prepare(offer()), f.prepare(offer(2))]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.code, "TREASURY_EXECUTION_CONFLICT");
});

test("parallel identical preparations remain idempotent even with different observation timestamps", async () => {
  const f = await fixture(); let tick = clock;
  const results = await Promise.all(Array.from({ length: 8 }, () => prepareTreasuryExecution({
    ...f.args, body: offer(), now: () => tick++,
  })));
  assert.equal(results.filter(r => !r.replay).length, 1);
  assert.equal(new Set(results.map(r => r.batch.executionRecord.preparedAt)).size, 1);
});

test("lost storage acknowledgement recovers the original signed transaction", async () => {
  const f = await fixture(); await f.prepare(offer());
  const write = f.storage.transitionTreasuryConversion.bind(f.storage);
  f.storage.transitionTreasuryConversion = async value => { await write(value); throw new Error("fixture lost response"); };
  const result = await f.record(signed(offer()));
  assert.equal(result.replay, true);
  assert.equal(result.batch.executionRecord.signedTransactionBase64, signed(offer()).signedTransactionBase64);
});

test("the same signature cannot settle two separate revenue batches", async () => {
  const storage = new MemoryStore(), a = await fixture(1, storage), b = await fixture(2, storage);
  await a.prepare(offer()); await b.prepare(offer());
  await a.record(signed(offer()));
  await assert.rejects(b.record(signed(offer())), { code: "TREASURY_EXECUTION_CONFLICT" });
  assert.equal((await storage.get("Registry", b.batch.id)).state, "prepared");
});

test("changed signed bytes, wrong signer and unsigned payloads are rejected", async () => {
  const f = await fixture(); await f.prepare(offer());
  await assert.rejects(f.record(signed(offer(2))), { code: "TREASURY_EXECUTION_INVALID" });
  await assert.rejects(f.record({ signedTransactionBase64: offer().transactionBase64 }), { code: "TREASURY_EXECUTION_INVALID" });
  const tx = VersionedTransaction.deserialize(Buffer.from(offer().transactionBase64, "base64"));
  tx.signatures[0].fill(1);
  await assert.rejects(f.record({ signedTransactionBase64: Buffer.from(tx.serialize()).toString("base64") }), { code: "TREASURY_EXECUTION_INVALID" });
});

test("expired unsigned reviews cannot become new signed executions, but signed retries remain recoverable", async () => {
  const f = await fixture(); await f.prepare(offer());
  await assert.rejects(recordSignedTreasuryExecution({ ...f.args, body: signed(offer()), now: () => clock + 60000 }),
    { code: "TREASURY_EXECUTION_EXPIRED" });
  await f.record(signed(offer()));
  const replay = await recordSignedTreasuryExecution({ ...f.args, body: signed(offer()), now: () => clock + 900000 });
  assert.equal(replay.replay, true);
});

test("changed source economics invalidate preparation before signing", async () => {
  const f = await fixture();
  const revenue = await f.storage.get("Revenue", "rev_job_1");
  await f.storage.put("Revenue", revenue.id, { ...revenue, treasuryRevenueBaseUnits: "1" });
  await assert.rejects(f.prepare(offer()), { code: "TREASURY_SOURCE_INVALID" });
  assert.equal((await f.storage.get("Registry", f.batch.id)).state, "reserved");
});

test("preparation requires finalized source slots instead of treating missing evidence as zero", async () => {
  const f = await fixture();
  await assert.rejects(prepareTreasuryExecution({ ...f.args, body: offer(), verifyPayment: async () => ({ ok: true }) }),
    { code: "TREASURY_RECEIPT_UNAVAILABLE" });
  assert.equal((await f.storage.get("Registry", f.batch.id)).state, "reserved");
});

for (const [label, change] of [
  ["zero floor", { minimumOutputBaseUnits: "0" }], ["float fee", { maximumFeeLamports: 0.1 }],
  ["overflow", { lastValidBlockHeight: "18446744073709551616" }],
  ["extra field", { destination: other.publicKey.toBase58() }], ["negative rent", { maximumRentLamports: "-1" }],
  ["non-canonical base64", { transactionBase64: offer().transactionBase64 + "\n" }],
  ["wrong payer", { transactionBase64: offer(1, other.publicKey).transactionBase64 }],
]) test(`preparation rejects ${label}`, async () => {
  const f = await fixture();
  await assert.rejects(f.prepare({ ...offer(), ...change }), { code: "TREASURY_EXECUTION_INVALID" });
});

test("DynamoDB journal replacement conditions the original batch and atomically claims the signature", () => {
  const batch = { id: "batch", state: "prepared", inputAmountBaseUnits: "9007199254740993" };
  const next = { ...batch, state: "signed" }, claims = [{ id: "signature-claim", batchId: batch.id }];
  const tx = treasuryExecutionTransaction({ batch, next, claims }, name => "test-" + name);
  assert.equal(tx.TransactItems.length, 2);
  assert.deepEqual(tx.TransactItems[0].Put.Item, next);
  assert.equal(tx.TransactItems[0].Put.Key, undefined);
  assert.equal(tx.TransactItems[0].Put.TableName, "test-Registry");
  assert.ok(Object.values(tx.TransactItems[0].Put.ExpressionAttributeValues).includes(batch.inputAmountBaseUnits));
  assert.equal(tx.TransactItems[1].Put.ConditionExpression, "attribute_not_exists(id)");
});

test("an expired unsigned quote can refresh; its old signature cannot replace the new review", async () => {
  const f = await fixture(), old = offer(); await f.prepare(old);
  const fresh = { ...offer(2), requestId: "provider-order-2", expiresAt: clock + 120000 };
  const prepared = await prepareTreasuryExecution({ ...f.args, body: fresh, now: () => clock + 60000 });
  assert.equal(prepared.batch.executionRecord.requestId, fresh.requestId);
  await assert.rejects(f.record(signed(old)), { code: "TREASURY_EXECUTION_INVALID" });
  await f.record(signed(fresh));
});

test("source changes between observation and atomic prepare cannot escape the snapshot", async () => {
  const f = await fixture();
  const write = f.storage.transitionTreasuryConversion.bind(f.storage);
  f.storage.transitionTreasuryConversion = async execution => {
    const row = await f.storage.get("Quotes", "q_1");
    await f.storage.put("Quotes", "q_1", { ...row, expected_payer: other.publicKey.toBase58() });
    return write(execution);
  };
  await assert.rejects(f.prepare(offer()), { code: "TREASURY_EXECUTION_CONFLICT" });
  assert.equal((await f.storage.get("Registry", f.batch.id)).state, "reserved");
});

const spl = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const jupiter = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const ata = (mint, program) => PublicKey.findProgramAddressSync([
  owner.publicKey.toBytes(), new PublicKey(program).toBytes(), new PublicKey(mint).toBytes(),
], new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"))[0];
const solMint = "So11111111111111111111111111111111111111112";
function swapOffer({ inputMint = config.usdcMint, encodedInput = 1000000n, quotedOutput = 1000n,
  slippage = 50, extra = false } = {}) {
  const data = Buffer.alloc(39);
  Buffer.from("bb64facc31c4af14", "hex").copy(data);
  data.writeBigUInt64LE(encodedInput, 8); data.writeBigUInt64LE(quotedOutput, 16); data.writeUInt16LE(slippage, 24);
  data.writeUInt32LE(1, 30);
  const keys = [owner.publicKey, ata(inputMint, spl), ata(config.pdaoMint, token2022),
    new PublicKey(inputMint), new PublicKey(config.pdaoMint), ...(extra ? [extra === true ? other.publicKey : extra] : [])].map((pubkey, index) => ({ pubkey,
      isSigner: index === 0, isWritable: index < 3 || index === 5 }));
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: owner.publicKey,
    recentBlockhash: other.publicKey.toBase58(), instructions: [new TransactionInstruction({ programId: jupiter, keys, data })],
  }).compileToV0Message());
  return { ...offer(), transactionBase64: Buffer.from(tx.serialize()).toString("base64"), minimumOutputBaseUnits: "995" };
}
function receipt(body, inputMint = config.usdcMint) {
  const wire = signed(body).signedTransactionBase64;
  const tx = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
  const keys = tx.message.staticAccountKeys.map(k => k.toBase58());
  const input = keys.indexOf(ata(inputMint, spl).toBase58()), output = keys.indexOf(ata(config.pdaoMint, token2022).toBase58());
  const preBalances = keys.map(() => 0), postBalances = keys.map(() => 0);
  preBalances[0] = 1000000000; postBalances[0] = 1000000000 - 5000 - 2039280;
  postBalances[output] = 2039280;
  if (inputMint !== solMint) preBalances[input] = postBalances[input] = 2039280;
  else postBalances[0] -= 1000000;
  const row = (accountIndex, mint, programId, amount) => ({ accountIndex, mint, programId,
    owner: fixtureConfig.treasury, uiTokenAmount: { amount, decimals: 6 } });
  return { slot: 50001, transaction: [wire, "base64"], meta: { err: null, fee: 5000,
    preBalances, postBalances, preTokenBalances: inputMint === solMint ? [] : [row(input, inputMint, spl, "2000000")],
    postTokenBalances: [...(inputMint === solMint ? [] : [row(input, inputMint, spl, "1000000")]), row(output, config.pdaoMint, token2022, "999")] } };
}
async function signedSwap(options = {}) {
  const f = await fixture(1, new MemoryStore(), options.inputMint === solMint ? { asset: "SOL" } : {});
  const order = swapOffer(options); await f.prepare(order); await f.record(signed(order));
  return { ...f, order, response: receipt(order, options.inputMint), finalize: (response, options = {}) => finalizeTreasuryExecution({
    ...f.args, body: {}, rpc: async (_config, method, params) => {
      assert.equal(method, "getTransaction"); assert.equal(params[1].commitment, "finalized");
      assert.equal(params[1].encoding, "base64"); return { result: response };
    }, ...options,
  }) };
}

test("only the original finalized transaction completes a conversion with attributable PDAO credit", async () => {
  const f = await signedSwap();
  const done = await f.finalize(f.response);
  assert.equal(done.batch.state, "finalized");
  assert.equal(done.batch.receipt.inputAmountBaseUnits, "1000000");
  assert.equal(done.batch.receipt.outputAmountBaseUnits, "999");
  assert.equal(done.batch.receipt.destination, fixtureConfig.treasury);
  assert.equal(done.batch.receipt.feeLamports, "5000");
  assert.equal((await f.finalize(null)).replay, true);
});

test("SOL input comes from the signed route while native debit includes actual gas and account rent", async () => {
  const f = await signedSwap({ inputMint: solMint });
  const done = await f.finalize(f.response);
  assert.equal(done.batch.receipt.inputAmountBaseUnits, "1000000");
  assert.equal(done.batch.receipt.outputAmountBaseUnits, "999");
});

for (const [name, options] of [["changed route input", { encodedInput: 999999n }],
  ["zero route minimum", { slippage: 10000 }], ["out-of-range slippage", { slippage: 10001 }],
  ["signed route floor below review", { quotedOutput: 999n }]])
  test(`the receipt rejects ${name} even when the response claims sufficient credit`, async () => {
    const f = await signedSwap(options);
    await assert.rejects(f.finalize(f.response), { code: "TREASURY_RECEIPT_INVALID" });
  });

function addExtraBalance(f, mint, decimals, amount) {
  const tx = VersionedTransaction.deserialize(Buffer.from(f.response.transaction[0], "base64"));
  const accountIndex = tx.message.staticAccountKeys.findIndex(k => k.equals(other.publicKey));
  const row = { accountIndex, mint, programId: spl, owner: fixtureConfig.treasury,
    uiTokenAmount: { amount, decimals } };
  f.response.meta.preBalances[accountIndex] = f.response.meta.postBalances[accountIndex] = 2039280;
  f.response.meta.preTokenBalances.push(row);
  f.response.meta.postTokenBalances.push({ ...row, uiTokenAmount: { amount: "0", decimals } });
}

test("a debit from another treasury USDC account cannot hide behind the canonical route debit", async () => {
  const f = await signedSwap({ extra: true }); addExtraBalance(f, config.usdcMint, 6, "1");
  await assert.rejects(f.finalize(f.response), { code: "TREASURY_RECEIPT_INVALID" });
});

test("WSOL and native SOL net together: an actual unwrap refund passes, a missing refund fails", async () => {
  const f = await signedSwap({ extra: true }); addExtraBalance(f, solMint, 9, "1000");
  await assert.rejects(f.finalize(f.response), { code: "TREASURY_RECEIPT_INVALID" });
  f.response.meta.postBalances[0] += 1000;
  assert.equal((await f.finalize(f.response)).batch.state, "finalized");
});

for (const inputMint of [solMint, config.usdcMint]) test(`Pump volume rent cannot hide an extra native debit for ${inputMint}`, async () => {
  const [volume] = PublicKey.findProgramAddressSync([Buffer.from("user_volume_accumulator"), owner.publicKey.toBytes()],
    new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"));
  const f = await signedSwap({ inputMint, extra: volume });
  const tx = VersionedTransaction.deserialize(Buffer.from(f.response.transaction[0], "base64"));
  const index = tx.message.staticAccountKeys.findIndex(key => key.equals(volume));
  f.response.meta.preBalances[index] = 682375; f.response.meta.postBalances[index] = 0;
  f.response.meta.postBalances[0] += 682374;
  await assert.rejects(f.finalize(f.response), { code: "TREASURY_RECEIPT_INVALID" });
  f.response.meta.postBalances[0]++;
  assert.equal((await f.finalize(f.response)).batch.state, "finalized");
});

test("lost acknowledgement of finalization recovers one receipt and preserves signed bytes", async () => {
  const f = await signedSwap();
  const write = f.storage.transitionTreasuryConversion.bind(f.storage);
  f.storage.transitionTreasuryConversion = async value => { await write(value); throw new Error("lost acknowledgement"); };
  const done = await f.finalize(f.response);
  assert.equal(done.replay, true);
  assert.equal(done.batch.state, "finalized");
  assert.equal(done.batch.executionRecord.signedTransactionBase64, f.response.transaction[0]);
});

test("failed storage recovery never exposes provider exception text", async () => {
  const f = await fixture(); await f.prepare(offer());
  f.storage.transitionTreasuryConversion = async () => {
    f.storage.get = async () => { throw new Error("fixture-sensitive-storage-url"); };
    throw new Error("fixture-sensitive-write-url");
  };
  await assert.rejects(f.record(signed(offer())), error =>
    error.code === "TREASURY_STORAGE_UNAVAILABLE" && !error.message.includes("fixture-sensitive"));
});

test("a failed finalized transaction is recorded as failure without fabricated conversion proceeds", async () => {
  const f = await signedSwap(); f.response.meta.err = { InstructionError: [0, "fixture"] };
  const done = await f.finalize(f.response);
  assert.equal(done.batch.state, "failed");
  assert.equal(done.batch.receipt.outputAmountBaseUnits, "0");
  assert.equal(done.batch.receipt.successful, false);
});

test("unavailable finality retains the signed transaction and never opens a second execution", async () => {
  const f = await signedSwap();
  await assert.rejects(f.finalize(null), { code: "TREASURY_RECEIPT_PENDING" });
  await assert.rejects(f.finalize(null, { rpc: async () => { throw new Error("fixture sensitive endpoint"); } }),
    e => e.code === "TREASURY_RECEIPT_UNAVAILABLE" && !e.message.includes("sensitive"));
  assert.equal((await f.storage.get("Registry", f.batch.id)).state, "signed");
  await assert.rejects(f.prepare(offer()), { code: "TREASURY_EXECUTION_CONFLICT" });
});

for (const [label, mutate] of [
  ["conversion before source payment", r => { r.slot = 1233; }],
  ["different signed wire", r => { r.transaction[0] = signed(offer(2)).signedTransactionBase64; }],
  ["missing outcome", r => { delete r.meta.err; }],
  ["unsafe native amount", r => { r.meta.preBalances[0] = Number.MAX_SAFE_INTEGER + 1; }],
  ["fee ceiling", r => { r.meta.fee = 5001; }],
  ["rent ceiling", r => { r.meta.postBalances[0] -= 1; }],
  ["extra input debit", r => { r.meta.postTokenBalances[0].uiTokenAmount.amount = "999999"; }],
  ["output below floor", r => { r.meta.postTokenBalances[1].uiTokenAmount.amount = "994"; }],
  ["wrong output owner", r => { r.meta.postTokenBalances[1].owner = other.publicKey.toBase58(); }],
  ["wrong output mint", r => { r.meta.postTokenBalances[1].mint = config.usdcMint; }],
  ["wrong output program", r => { r.meta.postTokenBalances[1].programId = spl; }],
  ["wrong decimals", r => { r.meta.postTokenBalances[1].uiTokenAmount.decimals = 9; }],
  ["missing token evidence", r => { delete r.meta.preTokenBalances; }],
  ["duplicate account evidence", r => { r.meta.postTokenBalances.push(r.meta.postTokenBalances[1]); }],
  ["invented lookup accounts", r => { r.meta.loadedAddresses = { writable: [other.publicKey.toBase58()], readonly: [] }; }],
]) test(`finalized receipt rejects ${label}`, async () => {
  const f = await signedSwap(); mutate(f.response);
  await assert.rejects(f.finalize(f.response), { code: "TREASURY_RECEIPT_INVALID" });
  assert.equal((await f.storage.get("Registry", f.batch.id)).state, "signed");
});

test("failed finalization storage is not mistaken for a successful signed-stage replay", async () => {
  const f = await signedSwap();
  f.storage.transitionTreasuryConversion = async () => { throw new Error("fixture storage timeout before write"); };
  await assert.rejects(f.finalize(f.response), { code: "TREASURY_STORAGE_UNAVAILABLE" });
  assert.equal((await f.storage.get("Registry", f.batch.id)).state, "signed");
});
