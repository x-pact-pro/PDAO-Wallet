import assert from "node:assert/strict";
import test from "node:test";
import { verifyPayment } from "../src/solana.mjs";

const treasury = "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL";
const ata = "5RyKShQxSkbUJ9vA2MZ1Qf2TKgnwhhS3m7mj2ZZaVh6t";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const programId = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const config = { cluster: "mainnet-beta", treasury, usdcMint: mint,
  mainnetGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  rpcPrimary: "https://historical-proof.invalid" };

function fixture() {
  const balance = amount => ({ accountIndex: 1, mint, owner: treasury, programId,
    uiTokenAmount: { amount, decimals: 6, uiAmount: null, uiAmountString: "unused" } });
  return {
    quote: { network: "solana-mainnet-beta", currency: "USDC", mint, treasuryOwner: treasury,
      treasuryTokenAccount: ata, amountAtomic: "100", paymentReference: "PDAOJOB:historical",
      created_at: "2026-12-20T00:00:00.000Z" },
    account: null,
    tx: { slot: 400000000, blockTime: 1797724800,
      transaction: { message: { accountKeys: [{ pubkey: treasury, signer: true },
        { pubkey: ata, signer: false, writable: true, source: "lookupTable" }], instructions: [
        { program: "spl-token", programId, parsed: { type: "transferChecked", info: {
          destination: ata, mint, tokenAmount: { amount: "100", decimals: 6 } } } },
        { program: "spl-memo", parsed: "PDAOJOB:historical" },
      ] } }, meta: { err: null, fee: 5000, preBalances: [1000000, 2039280],
        preTokenBalances: [balance("9007199254740993")], postTokenBalances: [balance("9007199254741093")] } },
  };
}

async function verify(f) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    let result;
    if (request.method === "getGenesisHash") result = config.mainnetGenesisHash;
    else if (request.method === "getTransaction") {
      assert.equal(request.params[1].commitment, "finalized");
      assert.equal(request.params[1].encoding, "jsonParsed");
      result = f.tx;
    } else if (request.method === "getAccountInfo") {
      assert.equal(request.params[0], ata);
      if (f.accountError) throw new Error("RPC unavailable");
      result = { value: f.account };
    } else throw new Error("Unexpected RPC method");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
  };
  try { return await verifyPayment(config, { signature: "7".repeat(64) }, f.quote); }
  finally { globalThis.fetch = originalFetch; }
}

test("finalized USDC receipts remain verifiable after a later recipient account closure", async () => {
  const result = await verify(fixture());
  assert.equal(result.ok, true);
  assert.equal(result.slot, 400000000);
  assert.equal(result.feeLamports, 5000);
});

test("a recipient created by the payment has a provable zero opening balance", async () => {
  const f = fixture();
  f.tx.meta.preTokenBalances = [];
  f.tx.meta.preBalances[1] = 0;
  f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = "100";
  assert.equal((await verify(f)).ok, true);
});

test("legacy batch quotes retain safe integer distribution amounts", async () => {
  const f = fixture();
  f.quote.distribution = [{ destination: ata, amountAtomic: 100, role: "batch_total" }];
  assert.equal((await verify(f)).ok, true);
});

test("historical credit cannot substitute missing or conflicting payment evidence", async t => {
  const cases = {
    "wrong post owner": f => { f.tx.meta.postTokenBalances[0].owner = "other-owner"; },
    "wrong pre owner": f => { f.tx.meta.preTokenBalances[0].owner = "other-owner"; },
    "wrong mint": f => { f.tx.meta.postTokenBalances[0].mint = "other-mint"; },
    "wrong token program": f => { f.tx.meta.postTokenBalances[0].programId = "other-program"; },
    "missing token program": f => { delete f.tx.meta.postTokenBalances[0].programId; },
    "wrong decimals": f => { f.tx.meta.postTokenBalances[0].uiTokenAmount.decimals = 9; },
    "one unit short above Number safe range": f => { f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = "9007199254741092"; },
    "no net credit": f => { f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = "9007199254740993"; },
    "numeric rounded amount": f => { f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = 9007199254741093; },
    "u64 overflow": f => { f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = "18446744073709551616"; },
    "negative amount": f => { f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = "-1"; },
    "exponent amount": f => { f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = "1e20"; },
    "missing pre balance on existing account": f => { f.tx.meta.preTokenBalances = []; },
    "missing pre metadata": f => { delete f.tx.meta.preTokenBalances; },
    "missing post metadata": f => { delete f.tx.meta.postTokenBalances; },
    "wrong account index": f => { f.tx.meta.postTokenBalances[0].accountIndex = 0; },
    "string account index": f => { f.tx.meta.postTokenBalances[0].accountIndex = "1"; },
    "duplicate post balances": f => { f.tx.meta.postTokenBalances.push(structuredClone(f.tx.meta.postTokenBalances[0])); },
    "duplicate pre balances": f => { f.tx.meta.preTokenBalances.push(structuredClone(f.tx.meta.preTokenBalances[0])); },
    "duplicate account key": f => { f.tx.transaction.message.accountKeys.push({ pubkey: ata }); },
    "missing account key": f => { f.tx.transaction.message.accountKeys[1].pubkey = "other-account"; },
    "failed transaction": f => { f.tx.meta.err = { InstructionError: [0, "InvalidArgument"] }; },
    "missing execution status": f => { delete f.tx.meta.err; },
    "incorrect memo": f => { f.quote.paymentReference = "PDAOJOB:different"; },
    "incorrect instruction amount": f => { f.tx.transaction.message.instructions[0].parsed.info.tokenAmount.amount = "99"; },
    "transaction before quote": f => { f.quote.created_at = "2026-12-21T00:00:00.000Z"; },
    "missing required payer signature": f => { f.quote.expected_payer = "other-payer"; },
    "conflicting existing account": f => { f.account = { data: { parsed: { info: { mint, owner: "other-owner" } } } }; },
    "malformed current account": f => { f.account = {}; },
    "empty distribution": f => { f.quote.distribution = []; },
    "distribution not conserving quote amount": f => { f.quote.distribution = [{ destination: ata, amountAtomic: "99" }]; },
    "no treasury distribution": f => { f.quote.distribution = [{ destination: "seller-account", amountAtomic: "100" }]; },
    "fractional distribution amount": f => { f.quote.distribution = [{ destination: ata, amountAtomic: 100.5 }]; },
    "unsafe numeric distribution amount": f => { f.quote.distribution = [{ destination: ata, amountAtomic: 9007199254740993 }]; },
    "zero distribution amount": f => { f.quote.distribution = [{ destination: ata, amountAtomic: 0 }]; },
  };
  for (const [name, mutate] of Object.entries(cases)) await t.test(name, async () => {
    const f = fixture(); mutate(f);
    assert.equal((await verify(f)).ok, false);
  });
});

test("split payments prove the treasury share, while retaining each quoted transfer check", async () => {
  const f = fixture();
  f.quote.distribution = [{ destination: ata, amountAtomic: "10", mint },
    { destination: "seller-account", amountAtomic: "90", mint }];
  f.tx.transaction.message.instructions[0].parsed.info.tokenAmount.amount = "10";
  f.tx.transaction.message.instructions.push({ program: "spl-token", programId, parsed: {
    type: "transferChecked", info: { destination: "seller-account", mint, tokenAmount: { amount: "90", decimals: 6 } } } });
  f.tx.meta.postTokenBalances[0].uiTokenAmount.amount = "9007199254741003";
  assert.equal((await verify(f)).ok, true);
  f.tx.transaction.message.instructions.pop();
  assert.equal((await verify(f)).ok, false);
});

test("an account inspection outage remains retryable without guessing account closure", async () => {
  const f = fixture(); f.accountError = true;
  const result = await verify(f);
  assert.equal(result.ok, false);
  assert.equal(result.transient, true);
});
