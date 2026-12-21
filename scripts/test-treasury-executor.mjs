import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, chmod, symlink, rm, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createTreasuryExecutor } from "./lib/treasury-executor.mjs";
import { acquireOwnerLock, createOwnerJournal, signWithOwnerFile, requestJson } from "./treasury-convert.mjs";
import { decodeJupiterTransaction, jupiterMessageHash, SOL_MINT, USDC_MINT, CLASSIC_TOKEN_PROGRAM } from "../src/lib/jupiterOrder.ts";

// Public deterministic test seed only. No production key, RPC, API or funds.
const seed = new Uint8Array(32).fill(9), payer = new PublicKey(await getPublicKeyAsync(seed));
const id = `treasury_conversion_${"c".repeat(64)}`, clock = 1797825600000;
async function fixture() {
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: "11111111111111111111111111111112",
    instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey("11111111111111111111111111111112"), lamports: 1n })] }).compileToV0Message());
  const wire = Buffer.from(tx.serialize()).toString("base64"), hash = await jupiterMessageHash(tx);
  const state = { batch: { id, kind: "treasury_conversion_batch", network: "solana-mainnet-beta", treasury: payer.toBase58(),
    destination: payer.toBase58(), inputMint: SOL_MINT, outputMint: USDC_MINT, asset: "SOL", inputAmountBaseUnits: "1", state: "reserved" },
    local: null, time: clock, funding: "observed_available", cancelled: false, finalize: false, phase: [] };
  const order = { transaction: wire, requestId: "test-order", lastValidBlockHeight: "2000", inAmount: "1", outAmount: "1000",
    otherAmountThreshold: "990", inputMint: SOL_MINT, outputMint: USDC_MINT, taker: payer.toBase58(), router: "metis",
    swapMode: "ExactIn", signatureFeePayer: payer.toBase58(), signatureFeeLamports: 5000, prioritizationFeeLamports: 0,
    slippageBps: 100, feeBps: 0 };
  const mint = new Uint8Array(82); mint[44] = 6; mint[45] = 1;
  const dependencies = { treasury: payer.toBase58(), outputMint: USDC_MINT, now: () => state.time,
    connection: { getAccountInfo: async () => ({ owner: new PublicKey(CLASSIC_TOKEN_PROGRAM), data: mint, executable: false }),
      getBlockHeight: async () => 1000n },
    order: async () => { state.phase.push("order"); return structuredClone(order); },
    // Orchestration fixture only. Real Core inspection is tested separately and rejects this transfer below.
    inspect: async () => ({ messageHash: hash, maxNetworkFee: 5000n, maxAccountRent: 0n }),
    api: async (_id, operation, body) => {
      state.phase.push(operation || "read");
      if (!operation) return { batch: structuredClone(state.batch) };
      if (operation === "funding") return { batchId: id, treasury: payer.toBase58(), status: state.funding, unresolved: [],
        availableAfterRecordedObligations: { SOL: "1000000", USDC: "0" }, balanceContext: { slot: 1, commitment: "finalized" } };
      if (operation === "prepare") state.batch = { ...state.batch, state: "prepared", executionRecord: { ...body, messageHash: hash } };
      if (operation === "signed") {
        const signed = decodeJupiterTransaction(body.signedTransactionBase64);
        const bs58 = (await import("bs58")).default;
        state.batch = { ...state.batch, state: "signed", executionRecord: { ...state.batch.executionRecord,
          ...body, signature: bs58.encode(signed.signatures[0]) } };
      }
      if (operation === "finalize") {
        if (!state.finalize) throw Object.assign(Error("pending"), { code: "TREASURY_RECEIPT_PENDING" });
        state.batch.state = "finalized";
        state.batch.receipt = { signature: state.batch.executionRecord.signature, messageHash: hash,
          commitment: "finalized", successful: true };
      }
      return { batch: structuredClone(state.batch) };
    },
    load: async () => structuredClone(state.local), save: async (_id, record) => { state.phase.push("save"); state.local = structuredClone(record); },
    sign: async wire => { state.phase.push("key"); const signed = decodeJupiterTransaction(wire);
      signed.signatures[0] = await signAsync(signed.message.serialize(), seed); return Buffer.from(signed.serialize()).toString("base64"); },
    confirm: async () => { state.phase.push("confirm"); return !state.cancelled; },
    submit: async body => { state.phase.push("submit"); assert.equal(body.signedTransaction, state.local.signedTransactionBase64); return { status: "Success" }; },
  };
  return { state, dependencies, wire, owner: payer.toBase58(), executor: () => createTreasuryExecutor(dependencies) };
}
test("review and cancellation never read a private key or submit a transaction", async () => {
  const f = await fixture(); await f.executor().review(id, 100);
  f.state.cancelled = true; assert.equal((await f.executor().execute(id, 100)).cancelled, true);
  assert.ok(!f.state.phase.includes("key")); assert.ok(!f.state.phase.includes("submit"));
});
test("local signing persists exact bytes before backend acknowledgement and provider submission", async () => {
  const f = await fixture(); const r = await f.executor().execute(id, 100);
  assert.equal(r.pending, true); assert.equal(r.signature, f.state.local.signature);
  for (const [a, b] of [["confirm", "key"], ["key", "save"], ["save", "signed"], ["signed", "submit"]])
    assert.ok(f.state.phase.indexOf(a) < f.state.phase.indexOf(b));
  const first = structuredClone(f.state.local); f.state.phase = [];
  await f.executor().resume(id); assert.deepEqual(f.state.local, first);
  assert.ok(!f.state.phase.includes("key")); assert.ok(!f.state.phase.includes("order"));
});
test("reconciliation, insufficient funds, simulation failure and changed review stop before key access", async () => {
  for (const mode of ["needs_reconciliation", "insufficient_funds", "simulation", "changed", "expired", "corruptAck"]) {
    const f = await fixture();
    if (mode === "simulation") f.dependencies.inspect = async () => { throw Error("simulation failed"); };
    else if (mode === "changed") { let n = 0; const original = f.dependencies.inspect;
      f.dependencies.inspect = async () => ({ ...await original(), messageHash: ++n > 1 ? "changed" : await jupiterMessageHash(decodeJupiterTransaction(f.wire)) }); }
    else if (mode === "expired") f.dependencies.confirm = async () => { f.state.time += 60000; return true; };
    else if (mode === "corruptAck") { const api = f.dependencies.api;
      f.dependencies.api = async (...args) => { const result = await api(...args); if (args[1] === "prepare") result.batch.executionRecord.requestId = "wrong"; return result; }; }
    else f.state.funding = mode;
    await assert.rejects(f.executor().execute(id, 100));
    assert.ok(!f.state.phase.includes("key"), mode); assert.ok(!f.state.phase.includes("submit"), mode);
  }
});
test("the production Core inspector rejects the synthetic plain transfer", async () => {
  const f = await fixture(); delete f.dependencies.inspect;
  await assert.rejects(f.executor().execute(id, 100)); assert.ok(!f.state.phase.includes("key"));
});
test("a rent refund is disclosed and any changed refund stops before signing", async () => {
  const f = await fixture(), inspect = f.dependencies.inspect; let count = 0;
  f.dependencies.inspect = async args => {
    assert.equal(args.allowEmptyPumpVolumeClose, true);
    return { ...await inspect(args), reclaimedAccountRent: ++count === 1 ? 682375n : 682374n };
  };
  f.dependencies.confirm = async shown => { assert.equal(shown.reclaimedAccountRentLamports, "682375"); return true; };
  await assert.rejects(f.executor().execute(id, 100), /simulation changed/);
  assert.ok(!f.state.phase.includes("key")); assert.ok(!f.state.phase.includes("submit"));
});
test("unresolved backend acknowledgement never broadcasts; resume recovers locally saved bytes", async () => {
  const f = await fixture(), api = f.dependencies.api;
  f.dependencies.api = async (...args) => { if (args[1] === "signed") throw Error("offline"); return api(...args); };
  await assert.rejects(f.executor().execute(id, 100), /acknowledgement/);
  assert.ok(f.state.local); assert.ok(!f.state.phase.includes("submit"));
  f.dependencies.api = api; f.state.phase = [];
  await f.executor().resume(id); assert.ok(!f.state.phase.includes("key")); assert.ok(f.state.phase.includes("submit"));
});
test("lost write acknowledgement recovers the server's exact signature", async () => {
  const f = await fixture(), api = f.dependencies.api;
  f.dependencies.api = async (...args) => { const r = await api(...args); if (args[1] === "signed") throw Error("ack lost"); return r; };
  await f.executor().execute(id, 100); assert.ok(f.state.phase.includes("submit"));
});
test("disk failure, wrong signature and changed signed bytes stop submission", async () => {
  for (const mode of ["disk", "unsigned", "changed"]) {
    const f = await fixture();
    if (mode === "disk") f.dependencies.save = async () => { throw Error("disk full"); };
    else if (mode === "unsigned") f.dependencies.sign = async wire => wire;
    else f.dependencies.sign = async wire => { const tx = decodeJupiterTransaction(wire); tx.message.recentBlockhash = payer.toBase58();
      tx.signatures[0] = await signAsync(tx.message.serialize(), seed); return Buffer.from(tx.serialize()).toString("base64"); };
    await assert.rejects(f.executor().execute(id, 100)); assert.ok(!f.state.phase.includes("submit"));
  }
});
test("provider timeout keeps the same transaction and expiry does not generate a replacement", async () => {
  const f = await fixture(); f.dependencies.submit = async () => { f.state.phase.push("submit"); throw Error("lost response"); };
  assert.equal((await f.executor().execute(id, 100)).pending, true);
  f.dependencies.connection.getBlockHeight = async () => 2001n; f.state.phase = [];
  assert.equal((await f.executor().resume(id)).pending, true);
  assert.ok(!f.state.phase.includes("submit")); assert.ok(!f.state.phase.includes("key")); assert.ok(!f.state.phase.includes("order"));
});
test("a finalized original receipt completes resume without resubmission", async () => {
  const f = await fixture(); await f.executor().execute(id, 100); f.state.finalize = true; f.state.phase = [];
  assert.equal((await f.executor().resume(id)).batch.state, "finalized"); assert.ok(!f.state.phase.includes("submit"));
});
test("backend-only recovery restores the local durable copy before rebroadcast without accessing a key", async () => {
  const f = await fixture(); await f.executor().execute(id, 100);
  const original = f.state.local.signedTransactionBase64;
  f.state.local = null; f.state.phase = [];
  await f.executor().resume(id);
  assert.equal(f.state.local.signedTransactionBase64, original);
  assert.ok(f.state.phase.indexOf("save") < f.state.phase.indexOf("submit"));
  assert.ok(!f.state.phase.includes("key")); assert.ok(!f.state.phase.includes("order"));
});
test("one durable owner journal cannot overwrite a signed record", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pdao-treasury-test-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = await createOwnerJournal(directory), record = { signature: "fixture original", amount: "9007199254740993" };
  await journal.save(id, record); await journal.save(id, record);
  await assert.rejects(journal.save(id, { ...record, signature: "replacement" }), /cannot be replaced/);
  assert.deepEqual(await journal.load(id), record);
  assert.equal((await stat(join(directory, `${id}.json`))).mode & 0o777, 0o600);
});
test("normal umask preserves 0700 journal permissions; existing insecure directories and links are refused", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdao-treasury-mode-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "journal"), old = process.umask(0o022);
  try { await createOwnerJournal(directory); } finally { process.umask(old); }
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const alias = join(root, "alias"); await symlink(directory, alias);
  await assert.rejects(createOwnerJournal(alias), /owner-only/);
  await assert.rejects(acquireOwnerLock(alias));
  await chmod(directory, 0o755);
  await assert.rejects(createOwnerJournal(directory), /owner-only/);
  await assert.rejects(acquireOwnerLock(directory), /owner-only/);
  assert.equal((await stat(directory)).mode & 0o777, 0o755);
});
async function lockChild(t, directory) {
  const module = new URL("./treasury-convert.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireOwnerLock } from ${JSON.stringify(module)};
    try {
      const lock = await acquireOwnerLock(process.argv[1]);
      process.send("locked");
      process.on("message", async () => { await lock.close(); process.exit(0); });
    } catch { process.send("blocked"); process.exit(0); }
  `, directory], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const status = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Lock child timed out")); }, 10000);
    child.once("message", message => { clearTimeout(timeout); resolve(message); });
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("exit", () => { clearTimeout(timeout); reject(Error("Lock child exited before readiness")); });
  });
  return { child, status, exited };
}
test("kernel lock excludes live processes and recovers after SIGKILL with only one successor", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pdao-treasury-lock-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = await createOwnerJournal(directory), record = { signature: "fixture-original" };
  await journal.save(id, record);
  // A marker left by the old CLI is not a live lock and is never deleted.
  await writeFile(join(directory, "executor.lock"), "12345", { mode: 0o600 });
  const first = await lockChild(t, directory);
  assert.equal(first.status, "locked");
  await assert.rejects(acquireOwnerLock(directory), /Another treasury command/);
  first.child.kill("SIGKILL"); await first.exited;
  const contenders = await Promise.all([lockChild(t, directory), lockChild(t, directory)]);
  assert.deepEqual(contenders.map(child => child.status).sort(), ["blocked", "locked"]);
  const winner = contenders.find(child => child.status === "locked");
  await assert.rejects(acquireOwnerLock(directory), /Another treasury command/);
  winner.child.send("release"); await winner.exited;
  const recovered = await acquireOwnerLock(directory); await recovered.close();
  assert.deepEqual(await journal.load(id), record);
  assert.equal(await readFile(join(directory, "executor.lock"), "utf8"), "12345");
});
test("owner key reader signs only the matching payer and rejects public-readable files and symlinks", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pdao-treasury-key-test-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "fixture.json"), f = await fixture();
  await writeFile(path, JSON.stringify([...seed]), { mode: 0o600 });
  assert.ok(await signWithOwnerFile(path, f.wire, f.owner));
  await assert.rejects(signWithOwnerFile(path, f.wire, "11111111111111111111111111111112"));
  const alias = join(directory, "link"); await symlink(path, alias);
  await assert.rejects(signWithOwnerFile(alias, f.wire, f.owner));
  await chmod(path, 0o644); await assert.rejects(signWithOwnerFile(path, f.wire, f.owner));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [...seed]);
});
test("transport rejects redirects and redacts arbitrary provider error bodies", async t => {
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "error"); return Response.json({ code: "secret-value", message: "private fixture" }, { status: 503 });
  });
  await assert.rejects(requestJson("https://example.invalid"), error => !/secret-value|private fixture/.test(error.message));
});
