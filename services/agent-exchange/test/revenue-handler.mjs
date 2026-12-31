import assert from "node:assert/strict";
import test from "node:test";
import { handler, resetForTests } from "../src/handler.mjs";
import { MemoryStore } from "../src/storage.mjs";

const request = (path, method = "GET", body, headers = {}) => handler({
  requestContext: { http: { method, path } }, headers,
  body: body === undefined ? undefined : JSON.stringify(body),
});

test("paid first-party execution writes exact revenue once and exposes totals only to the existing admin", async () => {
  const oldAdmin = process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN;
  process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN = "revenue-test-admin";
  const storage = new MemoryStore();
  resetForTests({storage});
  const originalFetch = globalThis.fetch;
  let intent;
  let paymentReads = 0;
  globalThis.fetch = async (_url, options = {}) => {
    const payload = JSON.parse(options.body || "{}");
    let result;
    if (payload.method === "getAccountInfo") result = {value: intent ? {data:{parsed:{info:{mint:intent.mint,owner:intent.treasuryOwner}}}} : null};
    else if (payload.method === "getTransaction") {
      paymentReads++;
      result = { slot: 42, blockTime: Math.floor(Date.now()/1000), meta: {err:null,fee:5000},
        transaction: {message:{instructions:[
          {program:"spl-memo",parsed:intent.paymentReference},
          {program:"spl-token",parsed:{type:"transferChecked",info:{mint:intent.mint,
            destination:intent.treasuryTokenAccount,tokenAmount:{amount:intent.amountBaseUnits}}}},
        ]}} };
    } else throw new Error(`Unexpected fixture RPC: ${payload.method}`);
    return new Response(JSON.stringify({jsonrpc:"2.0",id:payload.id,result}),{status:200,headers:{"content-type":"application/json"}});
  };
  try {
    const created = await request("/api/jobs","POST",{service_id:"agent.match",input:{capabilities:["chains"],network:"solana-mainnet-beta"}});
    assert.equal(created.statusCode,402,created.body);
    intent = JSON.parse(created.body).payment_intent;
    const signature = "2".repeat(88);
    const paid = await request(`/api/jobs/${intent.jobId}/payment`,"POST",{signature});
    assert.equal(paid.statusCode,200,paid.body);
    assert.equal(JSON.parse(paid.body).status,"completed");
    const rows = await storage.list("Revenue");
    assert.equal(rows.length,1);
    assert.equal(rows[0].treasuryRevenueBaseUnits,intent.amountBaseUnits);
    assert.equal(rows[0].sellerNetBaseUnits,"0");
    assert.equal(rows[0].accountingStatus,"balanced");
    const replay = await request(`/api/jobs/${intent.jobId}/payment`,"POST",{signature});
    assert.equal(replay.statusCode,200,replay.body);
    assert.equal((await storage.list("Revenue")).length,1);
    assert.equal(paymentReads,1);
    assert.equal((await request("/api/revenue")).statusCode,404);
    const summary = await request("/api/revenue","GET",undefined,{"x-pdao-admin-smoke":"revenue-test-admin"});
    assert.equal(summary.statusCode,200,summary.body);
    assert.equal(JSON.parse(summary.body).accounting.balances[0].treasuryRevenueBaseUnits,intent.amountBaseUnits);
    assert.equal(JSON.parse(summary.body).accounting.legacyRecords,0);
    assert.equal(JSON.parse(summary.body).accounting.reconciliationRecords,0);
    const legacy = { id: rows[0].id, jobId: rows[0].jobId, paymentSignature: signature,
      asset: "USDC", protocolFee: 0, timestamp: rows[0].timestamp };
    await storage.put("Revenue", legacy.id, legacy);
    const reconciliationBody = { sourceId: legacy.id };
    for (const path of ["/api/treasury/revenue/preview", "/api/treasury/revenue/reconcile"])
      assert.equal((await request(path, "POST", reconciliationBody)).statusCode, 404);
    assert.equal(paymentReads, 1);
    const preview = await request("/api/treasury/revenue/preview", "POST", reconciliationBody, {"x-pdao-admin-smoke":"revenue-test-admin"});
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(JSON.parse(preview.body).preview, true);
    assert.deepEqual(await storage.get("Revenue", legacy.id), legacy);
    const reconciled = await request("/api/treasury/revenue/reconcile", "POST", reconciliationBody, {"x-pdao-admin-smoke":"revenue-test-admin"});
    assert.equal(reconciled.statusCode, 201, reconciled.body);
    assert.equal(JSON.parse(reconciled.body).record.treasuryRevenueBaseUnits, intent.amountBaseUnits);
    assert.equal(JSON.parse(reconciled.body).record.networkFeeBaseUnits, "5000");
    assert.equal(paymentReads, 3);
    const reconciledReplay = await request("/api/treasury/revenue/reconcile", "POST", reconciliationBody, {"x-pdao-admin-smoke":"revenue-test-admin"});
    assert.equal(reconciledReplay.statusCode, 200, reconciledReplay.body);
    assert.equal(JSON.parse(reconciledReplay.body).replay, true);
    assert.equal(paymentReads, 3);
    const conversionBody = { idempotencyKey: "handler_revenue_batch_0001", sourceIds: [rows[0].id] };
    assert.equal((await request("/api/treasury/conversions", "POST", conversionBody)).statusCode, 404);
    assert.equal(paymentReads, 3);
    const reserved = await request("/api/treasury/conversions", "POST", conversionBody, {"x-pdao-admin-smoke":"revenue-test-admin"});
    assert.equal(reserved.statusCode, 201, reserved.body);
    const batch = JSON.parse(reserved.body).batch;
    assert.equal(batch.inputAmountBaseUnits, intent.amountBaseUnits);
    assert.equal(batch.destination, intent.treasuryOwner);
    assert.equal(batch.outputMint, "9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump");
    assert.equal(batch.signingAuthorized, false);
    assert.equal(paymentReads, 4);
    const reservationReplay = await request("/api/treasury/conversions", "POST", conversionBody, {"x-pdao-admin-smoke":"revenue-test-admin"});
    assert.equal(reservationReplay.statusCode, 200, reservationReplay.body);
    assert.equal(JSON.parse(reservationReplay.body).replay, true);
    assert.equal(paymentReads, 4);
    assert.equal((await request(`/api/treasury/conversions/${batch.id}`)).statusCode, 404);
    const recovered = await request(`/api/treasury/conversions/${batch.id}`, "GET", undefined, {"x-pdao-admin-smoke":"revenue-test-admin"});
    assert.deepEqual(JSON.parse(recovered.body).batch, batch);
    for (const action of ["prepare", "signed", "finalize", "funding"]) {
      const path = `/api/treasury/conversions/${batch.id}/${action}`;
      for (const headers of [{}, { authorization: "Bearer fixture-human-token" },
        { "x-pdao-admin-smoke": "different-fixture-admin" }]) {
        const denied = await request(path, "POST", {}, headers);
        assert.equal(denied.statusCode, 404);
        assert.deepEqual(JSON.parse(denied.body), { error: "not_found" });
      }
      const invalid = await request(path, "POST", {}, { "x-pdao-admin-smoke": "revenue-test-admin" });
      assert.equal(invalid.statusCode, action === "finalize" ? 409 : 400, invalid.body);
      assert.match(JSON.parse(invalid.body).code, /^TREASURY_/);
      assert.deepEqual(await storage.get("Registry", batch.id), batch);
    }
    assert.equal(paymentReads, 4, "invalid and unauthorized executions perform no payment RPC");
    await storage.put("Registry", batch.id, { ...batch, state: "signed", executionRecord: { signature: "3".repeat(88) } });
    globalThis.fetch = async (_url, options) => Response.json({ jsonrpc: "2.0", id: JSON.parse(options.body).id, result: null });
    const pending = await request(`/api/treasury/conversions/${batch.id}/finalize`, "POST", {}, { "x-pdao-admin-smoke": "revenue-test-admin" });
    assert.equal(pending.statusCode, 503);
    assert.equal(JSON.parse(pending.body).code, "TREASURY_RECEIPT_PENDING");
    assert.equal((await request("/api/treasury/conversions/treasury_conversion_" + "0".repeat(64), "GET", undefined, {"x-pdao-admin-smoke":"revenue-test-admin"})).statusCode, 404);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldAdmin === undefined) delete process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN;
    else process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN = oldAdmin;
    resetForTests();
  }
});

test("an ambiguous atomic payment reservation acknowledgement executes only for its original claim", async () => {
  class CommitThenThrowReservationStore extends MemoryStore {
    reserveCalls = 0;
    async reservePaymentForJob(input) {
      this.reserveCalls += 1;
      await super.reservePaymentForJob(input);
      throw new Error("simulated reservation acknowledgement loss");
    }
  }
  const storage = new CommitThenThrowReservationStore();
  resetForTests({ storage });
  const originalFetch = globalThis.fetch;
  let intent;
  let paymentReads = 0;
  globalThis.fetch = async (_url, options = {}) => {
    const payload = JSON.parse(options.body || "{}");
    let result;
    if (payload.method === "getAccountInfo") result = { value: intent ? { data: { parsed: { info: { mint: intent.mint, owner: intent.treasuryOwner } } } } : null };
    else if (payload.method === "getTransaction") {
      paymentReads += 1;
      result = { slot: 43, blockTime: Math.floor(Date.now() / 1000), meta: { err: null, fee: 5000 },
        transaction: { message: { instructions: [
          { program: "spl-memo", parsed: intent.paymentReference },
          { program: "spl-token", parsed: { type: "transferChecked", info: { mint: intent.mint,
            destination: intent.treasuryTokenAccount, tokenAmount: { amount: intent.amountBaseUnits } } } },
        ] } } };
    } else throw new Error(`Unexpected fixture RPC: ${payload.method}`);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const created = await request("/api/jobs", "POST", { service_id: "agent.match", input: { capabilities: ["chains"], network: "solana-mainnet-beta" } });
    assert.equal(created.statusCode, 402, created.body);
    intent = JSON.parse(created.body).payment_intent;
    const paid = await request(`/api/jobs/${intent.jobId}/payment`, "POST", { signature: "6".repeat(88) });
    assert.equal(paid.statusCode, 200, paid.body);
    assert.equal(JSON.parse(paid.body).status, "completed");
    assert.equal(storage.reserveCalls, 1);
    assert.equal(paymentReads, 1);
    assert.equal((await storage.list("Payments")).length, 1);
    assert.equal((await storage.list("Revenue")).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a free execution and legacy reconciliation add no synthetic collected revenue", async () => {
  const oldAdmin = process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN;
  process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN = "revenue-test-admin";
  const storage = new MemoryStore();
  resetForTests({storage});
  try {
    const result = await request("/api/jobs","POST",{service_id:"verify.basic",input:{record:{fixture:true}}});
    assert.equal(result.statusCode,200,result.body);
    const rows = await storage.list("Revenue");
    assert.equal(rows.length,1);
    assert.equal(rows[0].treasuryRevenueBaseUnits,"0");
    assert.equal(rows[0].buyerAmountBaseUnits,"0");
    const current = rows[0], legacy = { id: current.id, jobId: current.jobId, service: current.service,
      grossAmount: 0, providerAmount: 0, protocolFee: 0, asset: "USDC", paymentSignature: null, timestamp: current.timestamp };
    await storage.put("Revenue", legacy.id, legacy);
    const body = { sourceId: legacy.id }, admin = { "x-pdao-admin-smoke": "revenue-test-admin" };
    for (const path of ["/api/treasury/revenue/preview", "/api/treasury/revenue/reconcile"])
      assert.equal((await request(path, "POST", body)).statusCode, 404);
    assert.deepEqual(await storage.get("Revenue", legacy.id), legacy);
    const preview = await request("/api/treasury/revenue/preview", "POST", body, admin);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.deepEqual(await storage.get("Revenue", legacy.id), legacy);
    const committed = await request("/api/treasury/revenue/reconcile", "POST", body, admin);
    assert.equal(committed.statusCode, 201, committed.body);
    assert.equal(JSON.parse(committed.body).record.treasuryRevenueBaseUnits, "0");
    assert.equal((await request("/api/treasury/revenue/reconcile", "POST", body, admin)).statusCode, 200);
    const refused = await request("/api/treasury/conversions", "POST", {
      idempotencyKey: "zero_service_not_spendable_01", sourceIds: [legacy.id],
    }, admin);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(JSON.parse(refused.body).code, "TREASURY_SOURCE_INVALID");
  } finally {
    if (oldAdmin === undefined) delete process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN;
    else process.env.AGENT_EXCHANGE_TEST_ADMIN_TOKEN = oldAdmin;
    resetForTests();
  }
});
