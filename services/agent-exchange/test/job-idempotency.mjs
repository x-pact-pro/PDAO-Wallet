import assert from "node:assert/strict";
import test from "node:test";
import { withSolanaRpcFixture } from "./solana-rpc-fixture.mjs";

process.env.NODE_ENV = "test";
process.env.AGENT_EXCHANGE_TEST_MODE = "true";
process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
process.env.AGENT_EXCHANGE_MCP_FETCH_FIXTURE = "true";
process.env.AGENT_EXCHANGE_RPC_FIXTURE = "true";
const { handler, resetForTests } = await import("../src/handler.mjs");
const { MemoryStore } = await import("../src/storage.mjs");

const request = (path, method = "GET", body, headers = {}) => handler({
  requestContext: { http: { method, path } },
  headers,
  body: body === undefined ? undefined : JSON.stringify(body),
});

test("direct first-party capability replays the same quote and rejects changed terms", async () => {
  resetForTests();
  const capability = await request("/api/jobs/idempotency");
  assert.equal(capability.statusCode, 200);
  assert.deepEqual(JSON.parse(capability.body), {
    version: 1,
    scope: "direct",
    idempotency_key_format: "uuidv4",
    payer_binding: "included_when_supplied",
    replay: "original_quote_or_status",
  });

  const key = "550e8400-e29b-41d4-a716-446655440000";
  const headers = { "Idempotency-Key": key };
  const body = {
    service_id: "verify.deep",
    input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
    payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
  };
  const first = await withSolanaRpcFixture(() => request("/api/jobs", "POST", body, headers));
  assert.equal(first.statusCode, 402);
  const firstQuote = JSON.parse(first.body).payment_intent;
  const replay = await request("/api/jobs", "POST", body, headers);
  assert.equal(replay.statusCode, 402);
  const replayQuote = JSON.parse(replay.body).payment_intent;
  assert.equal(replayQuote.jobId, firstQuote.jobId);
  assert.equal(replayQuote.quoteId, firstQuote.quoteId);
  assert.equal(replayQuote.paymentReference, firstQuote.paymentReference);
  assert.equal(replayQuote.amountBaseUnits, firstQuote.amountBaseUnits);

  const conflict = await request("/api/jobs", "POST", {
    ...body,
    input: { network: "solana-mainnet-beta", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  }, headers);
  assert.equal(conflict.statusCode, 409);
  assert.equal(JSON.parse(conflict.body).code, "JOB_CREATE_CONFLICT");

  const invalidKey = await request("/api/jobs", "POST", body, { "Idempotency-Key": "not-a-uuid" });
  assert.equal(invalidKey.statusCode, 400);
  assert.equal(JSON.parse(invalidKey.body).code, "JOB_INVALID_IDEMPOTENCY_KEY");
});

test("direct first-party free requests replay their completed job", async () => {
  resetForTests();
  const key = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
  const headers = { "Idempotency-Key": key };
  const body = { service_id: "verify.basic", input: { record: { claim: "idempotency-fixture" } } };
  const first = await request("/api/jobs", "POST", body, headers);
  assert.equal(first.statusCode, 200);
  const original = JSON.parse(first.body);
  const replay = await request("/api/jobs", "POST", body, headers);
  assert.equal(replay.statusCode, 200);
  const replayed = JSON.parse(replay.body);
  assert.equal(replayed.id ?? replayed.job_id, original.id ?? original.job_id);
  assert.equal(replayed.receipt_id ?? replayed.receipt?.receipt_id, original.receipt_id ?? original.receipt?.receipt_id);
  assert.deepEqual(replayed.result, original.result);
});

test("paid first-party creation commits Job and Quote through one atomic storage call", async () => {
  class AtomicProbeStore extends MemoryStore {
    atomicCalls = 0;
    committed = false;
    async put(collection, key, value, condition = false) {
      if (!this.committed && ["Jobs", "Quotes"].includes(collection))
        throw new Error(`partial ${collection} write before atomic commit`);
      return super.put(collection, key, value, condition);
    }
    async putJobAndQuote(job, quote) {
      this.atomicCalls += 1;
      const result = await super.putJobAndQuote(job, quote);
      this.committed = true;
      return result;
    }
  }

  const storage = new AtomicProbeStore();
  resetForTests({ storage });
  const key = "550e8400-e29b-41d4-a716-446655440009";
  const body = {
    service_id: "verify.deep",
    input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
    payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
  };
  const first = await withSolanaRpcFixture(() => request("/api/jobs", "POST", body, { "Idempotency-Key": key }));
  assert.equal(first.statusCode, 402, first.body);
  assert.equal(storage.atomicCalls, 1);
  const jobs = await storage.list("Jobs"), quotes = await storage.list("Quotes");
  assert.equal(jobs.length, 1);
  assert.equal(quotes.length, 1);
  assert.equal(jobs[0].quote_id, quotes[0].quote_id);
  assert.equal(quotes[0].job_id, jobs[0].id);

  const replay = await request("/api/jobs", "POST", body, { "Idempotency-Key": key });
  assert.equal(replay.statusCode, 402, replay.body);
  assert.equal(storage.atomicCalls, 1);
  assert.equal((await storage.list("Jobs")).length, 1);
  assert.equal((await storage.list("Quotes")).length, 1);
});

test("paid first-party creation recovers the original quote after an ambiguous atomic acknowledgement", async () => {
  class CommitThenThrowStore extends MemoryStore {
    atomicCalls = 0;
    async putJobAndQuote(job, quote) {
      this.atomicCalls += 1;
      await super.putJobAndQuote(job, quote);
      throw new Error("simulated transport acknowledgement loss");
    }
  }

  const storage = new CommitThenThrowStore();
  resetForTests({ storage });
  const key = "550e8400-e29b-41d4-a716-446655440010";
  const body = {
    service_id: "verify.deep",
    input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
    payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
  };
  const first = await withSolanaRpcFixture(() => request("/api/jobs", "POST", body, { "Idempotency-Key": key }));
  assert.equal(first.statusCode, 402, first.body);
  const firstIntent = JSON.parse(first.body).payment_intent;
  assert.equal(storage.atomicCalls, 1);
  assert.equal((await storage.list("Jobs")).length, 1);
  assert.equal((await storage.list("Quotes")).length, 1);

  const replay = await request("/api/jobs", "POST", body, { "Idempotency-Key": key });
  assert.equal(replay.statusCode, 402, replay.body);
  assert.deepEqual(JSON.parse(replay.body).payment_intent, firstIntent);
  assert.equal(storage.atomicCalls, 1);
});

test("paid first-party quote failure leaves no partial Job or Quote", async () => {
  const storage = new MemoryStore();
  resetForTests({ storage });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  try {
    const response = await request("/api/jobs", "POST", {
      service_id: "verify.deep",
      input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
    }, { "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440011" });
    assert.equal(response.statusCode, 502, response.body);
    assert.equal((await storage.list("Jobs")).length, 0);
    assert.equal((await storage.list("Quotes")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const paidBatchBody = () => ({
  items: [
    { service_id: "forensics.trace", input: { network: "solana-mainnet-beta", wallet: "11111111111111111111111111111111", limit: 2 } },
    { service_id: "agent.research.report", input: { network: "ethereum-mainnet", asset: "0x0000000000000000000000000000000000000001" } },
  ],
});

test("paid batch creation replays the exact original quote and rejects changed ordered terms", async () => {
  const storage = new MemoryStore();
  resetForTests({ storage });
  const headers = { "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440020" };
  const body = paidBatchBody();
  const first = await withSolanaRpcFixture(() => request("/api/checkout/batch", "POST", body, headers));
  assert.equal(first.statusCode, 402, first.body);
  const firstIntent = JSON.parse(first.body).payment_intent;
  const replay = await request("/api/checkout/batch", "POST", body, headers);
  assert.equal(replay.statusCode, 402, replay.body);
  assert.deepEqual(JSON.parse(replay.body).payment_intent, firstIntent);
  assert.equal(firstIntent.kind, "batch");
  assert.equal(firstIntent.items.length, 2);
  assert.equal((await storage.list("Jobs")).length, 1);
  assert.equal((await storage.list("Quotes")).length, 1);
  assert.equal((await storage.list("Payments")).length, 0);

  const conflict = await request("/api/checkout/batch", "POST", {
    items: [...body.items].reverse(),
  }, headers);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal(JSON.parse(conflict.body).code, "JOB_CREATE_CONFLICT");
  assert.equal((await storage.list("Jobs")).length, 1);
  assert.equal((await storage.list("Quotes")).length, 1);
});

test("paid batch rejects an invalid idempotency key before quote preparation", async () => {
  const storage = new MemoryStore();
  resetForTests({ storage });
  const response = await request("/api/checkout/batch", "POST", paidBatchBody(), { "Idempotency-Key": "not-a-uuid" });
  assert.equal(response.statusCode, 400, response.body);
  assert.equal(JSON.parse(response.body).code, "JOB_INVALID_IDEMPOTENCY_KEY");
  assert.equal((await storage.list("Jobs")).length, 0);
  assert.equal((await storage.list("Quotes")).length, 0);
  assert.equal((await storage.list("Payments")).length, 0);
});

test("paid batch recovers the original quote after an ambiguous atomic acknowledgement", async () => {
  class CommitThenThrowStore extends MemoryStore {
    atomicCalls = 0;
    async putJobAndQuote(job, quote) {
      this.atomicCalls += 1;
      await super.putJobAndQuote(job, quote);
      throw new Error("simulated transport acknowledgement loss");
    }
  }
  const storage = new CommitThenThrowStore();
  resetForTests({ storage });
  const headers = { "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440021" };
  const first = await withSolanaRpcFixture(() => request("/api/checkout/batch", "POST", paidBatchBody(), headers));
  assert.equal(first.statusCode, 402, first.body);
  const firstIntent = JSON.parse(first.body).payment_intent;
  const replay = await request("/api/checkout/batch", "POST", paidBatchBody(), headers);
  assert.equal(replay.statusCode, 402, replay.body);
  assert.deepEqual(JSON.parse(replay.body).payment_intent, firstIntent);
  assert.equal(storage.atomicCalls, 1);
  assert.equal((await storage.list("Jobs")).length, 1);
  assert.equal((await storage.list("Quotes")).length, 1);
  assert.equal((await storage.list("Payments")).length, 0);
});

test("paid product quotes reuse their keyed batch and retain product metadata", async () => {
  const storage = new MemoryStore();
  resetForTests({ storage });
  const headers = { "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440022" };
  const body = { input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" } };
  const first = await withSolanaRpcFixture(() => request("/api/products/token-safety-brief/quote", "POST", body, headers));
  assert.equal(first.statusCode, 402, first.body);
  const firstIntent = JSON.parse(first.body).payment_intent;
  const replay = await request("/api/products/token-safety-brief/quote", "POST", body, headers);
  assert.equal(replay.statusCode, 402, replay.body);
  assert.deepEqual(JSON.parse(replay.body).payment_intent, firstIntent);
  assert.equal(firstIntent.product_id, "token-safety-brief");
  assert.equal((await storage.list("Jobs")).length, 1);
  assert.equal((await storage.list("Quotes")).length, 1);
  assert.equal((await storage.list("Payments")).length, 0);
});
