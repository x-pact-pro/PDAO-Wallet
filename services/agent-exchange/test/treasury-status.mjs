import assert from "node:assert/strict";
import test from "node:test";
import { handler, resetForTests } from "../src/handler.mjs";
import { MemoryStore } from "../src/storage.mjs";
import { config } from "./fixtures/treasury-source.mjs";
import { readTreasuryStatus } from "../src/treasury-status.mjs";

const ata = "5RyKShQxSkbUJ9vA2MZ1Qf2TKgnwhhS3m7mj2ZZaVh6t";
const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const admin = "treasury-status-test-admin";
const snapshot = () => ({ context: { slot: 4242 }, value: [
  { owner: "11111111111111111111111111111111", executable: false, lamports: 10550467 },
  { owner: tokenProgram, executable: false, data: { program: "spl-token", parsed: {
    type: "account", info: { owner: config.treasury, mint: config.usdcMint, state: "initialized",
      tokenAmount: { amount: "2730000", decimals: 6, uiAmount: 999, uiAmountString: "999" } },
  } } },
] });

test("minimum payout slot is carried to the bank read and stale responses are rejected", async t => {
  const calls = [], accounts = snapshot();
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const request = JSON.parse(options.body); calls.push(request);
    return Response.json({ jsonrpc: "2.0", id: request.id,
      result: request.method === "getMultipleAccounts" ? accounts : [] });
  });
  // The standard test environment supplies a public fixture endpoint only.
  const fixtureConfig = { ...config, cluster: "mainnet-beta", rpcPrimary: "https://api.mainnet-beta.solana.com" };
  const r = await readTreasuryStatus(fixtureConfig, { minContextSlot: 4242 });
  assert.equal(r.balanceContext.slot, 4242);
  assert.equal(calls.find(call => call.method === "getMultipleAccounts").params[1].minContextSlot, 4242);
  accounts.context.slot = 4241;
  await assert.rejects(readTreasuryStatus(fixtureConfig, { minContextSlot: 4242 }), { code: "TREASURY_BALANCE_UNAVAILABLE" });
  const count = calls.length;
  await assert.rejects(readTreasuryStatus(fixtureConfig, { minContextSlot: -1 }), { code: "TREASURY_BALANCE_UNAVAILABLE" });
  assert.equal(calls.length, count);
});

async function run({ accounts = snapshot(), unavailable = false, authorized = true, activity = [], historyLag = false } = {}) {
  const priorAdmin = process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN;
  const priorFetch = globalThis.fetch;
  process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN = admin;
  const storage = new MemoryStore();
  resetForTests({ storage });
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    let result;
    if (body.method === "getMultipleAccounts") {
      if (unavailable) throw new Error("fixture provider unavailable");
      result = accounts;
    } else if (body.method === "getBalance") result = { context: { slot: 4242 }, value: 10550467 };
    else if (body.method === "getTokenAccountBalance") throw new Error("fixture provider unavailable");
    else if (body.method === "getSignaturesForAddress") {
      if (historyLag) return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id,
        error: { code: -32016, message: "Minimum context slot has not been reached" } }), { status: 200 });
      result = activity;
    }
    else throw new Error("Unexpected read-only treasury RPC");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
  };
  try {
    const response = await handler({ requestContext: { http: { method: "GET", path: "/api/treasury/status" } },
      headers: authorized ? { "x-pdao-admin-smoke": admin } : {} });
    assert.equal((await storage.list("Registry")).length, 0);
    assert.equal((await storage.list("Revenue")).length, 0);
    return { response, body: JSON.parse(response.body), calls };
  } finally {
    globalThis.fetch = priorFetch;
    if (priorAdmin === undefined) delete process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN;
    else process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN = priorAdmin;
    resetForTests();
  }
}

test("unavailable treasury RPC never masquerades as an uninitialized USDC account", async () => {
  const { response, body } = await run({ unavailable: true });
  assert.equal(response.statusCode, 503);
  assert.equal(body.usdcStatus, undefined);
  assert.equal(body.solLamports, undefined);
  assert.doesNotMatch(response.body, /fixture provider/);
});

test("treasury balances use one finalized account snapshot and exact USDC units", async () => {
  const { response, body, calls } = await run();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(body.solLamportsBaseUnits, "10550467");
  assert.equal(body.usdcBalanceBaseUnits, "2730000");
  assert.equal(body.usdc.uiAmountString, "2.73");
  assert.equal(body.usdcStatus, "ready");
  assert.equal(body.historyStatus, "available");
  assert.deepEqual(body.recentSignatures, []);
  assert.deepEqual(body.balanceContext, { slot: 4242, commitment: "finalized" });
  assert.deepEqual(calls.map(({ method }) => method), ["getMultipleAccounts", "getSignaturesForAddress"]);
  assert.deepEqual(calls[0].params, [[config.treasury, ata], { commitment: "finalized", encoding: "jsonParsed" }]);
  assert.deepEqual(calls[1].params, [ata, { limit: 10, commitment: "finalized", minContextSlot: 4242 }]);
});

test("an explicitly absent ATA is distinguished from an empty initialized ATA", async () => {
  const accounts = snapshot();
  accounts.value[1] = null;
  const absent = await run({ accounts });
  assert.equal(absent.response.statusCode, 200);
  assert.equal(absent.body.usdcStatus, "ATA_NOT_INITIALIZED");
  assert.equal(absent.body.usdc, null);
  assert.equal(absent.body.usdcBalanceBaseUnits, "0");
  const empty = snapshot();
  empty.value[1].data.parsed.info.tokenAmount.amount = "0";
  const initialized = await run({ accounts: empty });
  assert.equal(initialized.body.usdcStatus, "ready");
  assert.equal(initialized.body.usdcBalanceBaseUnits, "0");
});

test("a frozen token account reports its balance without claiming readiness", async () => {
  const accounts = snapshot();
  accounts.value[1].data.parsed.info.state = "frozen";
  const { response, body } = await run({ accounts });
  assert.equal(response.statusCode, 200);
  assert.equal(body.usdcStatus, "FROZEN");
  assert.equal(body.usdcBalanceBaseUnits, "2730000");
});

const invalidSnapshots = {
  "missing result": () => null,
  "missing slot": a => { delete a.context; },
  "unsafe slot": a => { a.context.slot = Number.MAX_SAFE_INTEGER + 1; },
  "missing account array": a => { delete a.value; },
  "truncated accounts": a => { a.value.pop(); },
  "unsafe SOL balance": a => { a.value[0].lamports = Number.MAX_SAFE_INTEGER + 1; },
  "negative SOL balance": a => { a.value[0].lamports = -1; },
  "missing SOL balance": a => { delete a.value[0].lamports; },
  "wrong token program": a => { a.value[1].owner = config.treasury; },
  "executable token account": a => { a.value[1].executable = true; },
  "wrong token owner": a => { a.value[1].data.parsed.info.owner = ata; },
  "wrong mint": a => { a.value[1].data.parsed.info.mint = config.pdaoMint; },
  "wrong decimals": a => { a.value[1].data.parsed.info.tokenAmount.decimals = 9; },
  "numeric token amount": a => { a.value[1].data.parsed.info.tokenAmount.amount = 2730000; },
  "fractional token amount": a => { a.value[1].data.parsed.info.tokenAmount.amount = "2.73"; },
  "u64 overflow": a => { a.value[1].data.parsed.info.tokenAmount.amount = "18446744073709551616"; },
  "missing state": a => { delete a.value[1].data.parsed.info.state; },
  "wrong account type": a => { a.value[1].data.parsed.type = "mint"; },
  "unparsed account data": a => { a.value[1].data = ["AA==", "base64"]; },
  "wrong native owner": a => { a.value[0].owner = tokenProgram; },
};
for (const [label, mutate] of Object.entries(invalidSnapshots)) test(`treasury status rejects ${label}`, async () => {
  let accounts = snapshot();
  if (label === "missing result") accounts = null;
  else mutate(accounts);
  const { response, body } = await run({ accounts });
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(body.usdcStatus, undefined);
});

test("maximum u64 token balance retains every digit", async () => {
  const accounts = snapshot();
  accounts.value[1].data.parsed.info.tokenAmount.amount = "18446744073709551615";
  const { body, response } = await run({ accounts });
  assert.equal(response.statusCode, 200);
  assert.equal(body.usdcBalanceBaseUnits, "18446744073709551615");
  assert.equal(body.usdc.uiAmountString, "18446744073709.551615");
  assert.equal(body.usdc.uiAmount, null);
});

test("anonymous treasury status does not read balances", async () => {
  const { response, calls } = await run({ authorized: false });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(calls, []);
});

test("explicitly absent native account preserves a verified zero SOL observation", async () => {
  const accounts = snapshot();
  accounts.value[0] = null;
  const { response, body } = await run({ accounts });
  assert.equal(response.statusCode, 200);
  assert.equal(body.solLamportsBaseUnits, "0");
});

test("finalized history includes successful and both forms of failed transactions", async () => {
  const activity = [null, "AccountNotFound", { InstructionError: [0, { Custom: 1 }] }].map((err, index) =>
    ({ signature: String(index + 2).repeat(88), slot: 4240, err, blockTime: null }));
  const { response, body } = await run({ activity });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(body.recentSignatures.map(row => row.status), ["finalized", "failed", "failed"]);
});

test("missing history is unavailable rather than an invented empty transaction list", async () => {
  const { response, body } = await run({ activity: null });
  assert.equal(response.statusCode, 200);
  assert.equal(body.historyStatus, "unavailable");
  assert.equal(body.recentSignatures, null);
  assert.equal(body.usdcBalanceBaseUnits, "2730000");
});

test("a lagging history node preserves the independently finalized balance observation", async () => {
  const { response, body } = await run({ historyLag: true });
  assert.equal(response.statusCode, 200);
  assert.equal(body.historyStatus, "unavailable");
  assert.equal(body.recentSignatures, null);
  assert.equal(body.solLamportsBaseUnits, "10550467");
  assert.equal(body.usdcBalanceBaseUnits, "2730000");
  assert.deepEqual(body.balanceContext, { slot: 4242, commitment: "finalized" });
  assert.doesNotMatch(response.body, /Minimum context|-32016/);
});
