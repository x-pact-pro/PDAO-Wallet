import assert from "node:assert/strict";
import test from "node:test";
import { buildRevenueRecord, persistRevenueRecord, summarizeRevenueAccounting } from "../src/revenue.mjs";
import { MemoryStore } from "../src/storage.mjs";

const input = {
  job: { id: "job_revenue", service_id: "verify.deep", quote_id: "quote_revenue" },
  quote: { currency: "USDC", gross_amount: "0.01", amount: "0.01", amountAtomic: "10000", platform_fee_bps: 0, platform_fee_amount: 0 },
  payment: { currency: "USDC", amount: 0.01, signature: "fixture-signature", feeLamports: 5000 },
  policy: { platform_fee_bps: 1000, processing_fee_bps: 500 },
  treasury: "treasury-fixture", usdcMint: "usdc-fixture", timestamp: "2026-12-21T00:00:00.000Z",
};
const firstParty = overrides => buildRevenueRecord({ ...input, ...overrides });
const externalInput = {
  ...input,
  job: { ...input.job, seller_agent_id: "seller", platform_fee_bps: 2000 },
  quote: { currency: "USDC", gross_amount_base_units: "1000000", platform_fee_base_units: "100000",
    platform_fee_bps: 1000, processing_fee_base_units: "20000", processing_fee_bps: 200,
    privatepay_fee_base_units: "50000", privatepay_fee_bps: 250,
    seller_net_amount_base_units: "1000000", amountAtomic: "1170000" },
  payment: { currency: "USDC", payment_mode: "privatepay", amount: 0, accounting_amount: 1.17 },
};

test("first-party USDC revenue includes the service price, without seller or inherited processing charges", () => {
  const row = firstParty();
  assert.equal(row.treasuryRevenueBaseUnits, "10000");
  assert.equal(row.treasuryRevenueAmount, 0.01);
  assert.equal(row.sellerNetBaseUnits, "0");
  assert.equal(row.processingFeeBaseUnits, "0");
  assert.equal(row.feeBps, 0);
  assert.equal(row.accountingStatus, "balanced");
  assert.equal(row.networkFeeBaseUnits, "5000");
});

test("private first-party revenue includes the quote-bound service and commercial fee despite redacted payment", () => {
  const row = firstParty({ quote: { ...input.quote, gross_amount: "0.1", privatepay_fee_amount: "0.05", amountAtomic: "150000" },
    payment: { currency: "PRIVATEPAY", amount: 0, accounting_amount: 0.15, payment_mode: "privatepay" } });
  assert.equal(row.treasuryRevenueBaseUnits, "150000");
  assert.equal(row.privatePayFeeBaseUnits, "50000");
  assert.equal(row.accountingStatus, "balanced");
  assert.equal(row.paymentMode, "privatepay");
  assert.equal(row.networkFeePolicy, "private_rail_fee_payer_not_public");
  assert.equal(row.asset, "USDC");
});

test("seller principal and processing reserve remain separate from project revenue", () => {
  const row = buildRevenueRecord(externalInput);
  assert.equal(row.buyerAmountBaseUnits, "1170000");
  assert.equal(row.sellerNetBaseUnits, "1000000");
  assert.equal(row.processingFeeBaseUnits, "20000");
  assert.equal(row.treasuryRevenueBaseUnits, "150000");
  assert.equal(row.feeBps, 1000, "the quote fixes the fee, not a later job or policy value");
  assert.equal(row.accountingStatus, "balanced");
});

test("SOL revenue uses nine decimals, including a single lamport represented as a JSON number", () => {
  const row = firstParty({ quote: { currency: "SOL", gross_amount: 1e-9, amountAtomic: "1" }, payment: { currency: "SOL", amount: 1e-9 } });
  assert.equal(row.grossAmountBaseUnits, "1");
  assert.equal(row.treasuryRevenueBaseUnits, "1");
  assert.equal(row.buyerAmountBaseUnits, "1");
  assert.equal(row.decimals, 9);
  assert.equal(row.mint, null);
  assert.equal(row.accountingStatus, "balanced");
});

test("authoritative atomic values survive beyond the JavaScript safe integer limit", () => {
  const exact = "18446744073709551615";
  const row = firstParty({ quote: { ...input.quote, gross_amount_base_units: exact, amountAtomic: exact }, payment: { currency: "USDC" } });
  assert.equal(row.grossAmountBaseUnits, exact);
  assert.equal(row.buyerAmountBaseUnits, exact);
  assert.equal(row.treasuryRevenueBaseUnits, exact);
  assert.equal(row.accountingStatus, "balanced");
});

test("fallback fee calculation rounds half-up with integers and retains the exact units", () => {
  const row = buildRevenueRecord({ ...externalInput, quote: { currency: "USDC", gross_amount_base_units: "5", platform_fee_bps: 1000,
    processing_fee_bps: 0, amountAtomic: "6" }, payment: { currency: "USDC" } });
  assert.equal(row.protocolFeeBaseUnits, "1");
  assert.equal(row.treasuryRevenueBaseUnits, "1");
  assert.equal(row.accountingStatus, "balanced");
});

test("free and fully covered service access records no collected revenue", () => {
  const row = firstParty({ quote: null, payment: { currency: "USDC", amount: 0 } });
  assert.equal(row.treasuryRevenueBaseUnits, "0");
  assert.equal(row.accountingStatus, "balanced");
});

for (const bad of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "-1", "1.2", "1e6", "18446744073709551616", {}, "9".repeat(101)]) {
  test(`invalid atomic quote is rejected: ${String(bad).slice(0,30)}`, () => {
    assert.throws(() => firstParty({ quote: { ...input.quote, amountAtomic: bad } }), /revenue/);
  });
}

test("excess fractional precision is not rounded into a different amount", () => {
  assert.throws(() => firstParty({ quote: { ...input.quote, gross_amount: "0.0000001" } }), /precision/);
  assert.throws(() => firstParty({ quote: { ...input.quote, gross_amount: "1e-200" } }), /range/);
});

test("asset mismatches and invalid fees cannot produce a revenue row", () => {
  assert.throws(() => firstParty({ payment: { currency: "SOL" } }), /asset/);
  assert.throws(() => firstParty({ quote: { ...input.quote, currency: "ETH" } }), /asset/);
  assert.throws(() => firstParty({ payment: { currency: "PRIVATEPAY" } }), /asset/);
  for (const bps of [-1, 10001, 0.1, NaN])
    assert.throws(() => buildRevenueRecord({ ...externalInput, quote: { ...externalInput.quote, platform_fee_bps: bps } }), /basis points/);
});

test("an inconsistent quote is recorded for reconciliation and excluded from exact totals", () => {
  const row = firstParty({ quote: { ...input.quote, amountAtomic: "9999" } });
  assert.equal(row.accountingStatus, "needs_reconciliation");
  assert.deepEqual(summarizeRevenueAccounting([row]), {version:2,legacyRecords:0,reconciliationRecords:1,balances:[]});
});

test("concurrent and repeated record writes credit one job once", async () => {
  const store = new MemoryStore();
  const row = firstParty();
  const records = await Promise.all(Array.from({length:10},(_,index)=>persistRevenueRecord(store,{...row,timestamp:`time-${index}`})));
  assert.equal((await store.list("Revenue")).length, 1);
  assert.ok(records.every(item=>item.timestamp === "time-0"));
  assert.equal(summarizeRevenueAccounting(await store.list("Revenue")).balances[0].treasuryRevenueBaseUnits, "10000");
});

test("a replay cannot replace the amount, owner, asset, quote or payment identity", async () => {
  const store = new MemoryStore();
  const row = firstParty();
  await persistRevenueRecord(store,row);
  for (const change of [{treasuryRevenueBaseUnits:"10001"},{treasury:"other"},{mint:"other"},{quoteId:"other"},{paymentSignature:"other"},{seller_agent_id:"other"}])
    await assert.rejects(persistRevenueRecord(store,{...row,...change}), /conflicts/);
  assert.deepEqual(await store.get("Revenue", row.id), row);
});

test("a failed storage write is not silently treated as a recorded credit", async () => {
  await assert.rejects(persistRevenueRecord({put:async()=>{throw new Error("unavailable");},get:async()=>null},firstParty()),/unavailable/);
});

test("exact totals separate treasury, network and mint without combining SOL and USDC", () => {
  const usdc = firstParty();
  const sol = firstParty({ job: {...input.job,id:"sol"},quote:{currency:"SOL",gross_amount:"0.000000001",amountAtomic:"1"},payment:{currency:"SOL"} });
  const anotherTreasury = firstParty({treasury:"another-treasury"});
  const result = summarizeRevenueAccounting([usdc, sol, anotherTreasury]);
  assert.equal(result.balances.length,3);
  assert.deepEqual(result.balances.map(row=>row.treasuryRevenueAmount),["0.01","0.000000001","0.01"]);
});

test("legacy or malformed rows are reported separately and never guessed into exact totals", () => {
  const row = firstParty();
  const cases = [{...row,accountingVersion:undefined},{...row,treasuryRevenueBaseUnits:"10001"},
    {...row,decimals:9},{...row,mint:null},{...row,network:"ethereum-mainnet"}];
  const result = summarizeRevenueAccounting(cases);
  assert.equal(result.legacyRecords,1);
  assert.equal(result.reconciliationRecords,4);
  assert.deepEqual(result.balances,[]);
});

test("aggregate totals remain exact even when combined receipts exceed a single transfer's u64 bound", () => {
  const maximum = "18446744073709551615";
  const row = firstParty({quote:{...input.quote,gross_amount_base_units:maximum,amountAtomic:maximum}});
  const result = summarizeRevenueAccounting([row,{...row,id:"second",jobId:"second"}]);
  assert.equal(result.balances[0].treasuryRevenueBaseUnits,"36893488147419103230");
  assert.equal(result.balances[0].treasuryRevenueAmount,"36893488147419.10323");
});
