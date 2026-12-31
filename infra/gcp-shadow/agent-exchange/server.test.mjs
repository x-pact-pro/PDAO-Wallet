import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

async function request(port, path, method = "GET", body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path,
      method,
      headers: {
        ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
        ...headers,
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("Cloud Run adapter serves Agent Exchange health through the Lambda handler", async () => {
  process.env.AGENT_EXCHANGE_TEST_MODE = "true";
  process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
  process.env.AGENT_EXCHANGE_STORAGE_PROVIDER = "firestore";
  process.env.AGENT_EXCHANGE_MCP_FETCH_FIXTURE = "true";
  process.env.AGENT_EXCHANGE_RPC_FIXTURE = "true";
  const { createServer } = await import("./server.mjs");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const result = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/api/health`, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      }).on("error", reject);
    });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.body).status, "ok");
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Cloud Run adapter serves bundled wallet transaction modules", async () => {
  process.env.AGENT_EXCHANGE_TEST_MODE = "true";
  process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
  process.env.AGENT_EXCHANGE_STORAGE_PROVIDER = "firestore";
  const { createServer } = await import("./server.mjs");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    for (const path of [
      "/assets/browser/solana-web3.mjs",
      "/assets/browser/spl-token.mjs",
      "/assets/browser/8004-solana.mjs",
    ]) {
      const result = await request(port, path);
      assert.equal(result.status, 200, `${path} ${result.body.slice(0, 120)}`);
      assert.match(result.headers["content-type"], /^text\/javascript; charset=utf-8$/, path);
      assert.match(result.body, /(?:export|class|function)/, path);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("read-only shadow rejects state-changing requests before the handler", async () => {
  process.env.AGENT_EXCHANGE_SHADOW_READ_ONLY = "true";
  const { createServer } = await import("./server.mjs");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const result = await new Promise((resolve, reject) => {
      const request = http.request({ hostname: "127.0.0.1", port, path: "/api/jobs", method: "POST", headers: { "content-type": "application/json" } }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      request.on("error", reject);
      request.end(JSON.stringify({ service_id: "verify.basic", input: {} }));
    });
    assert.equal(result.status, 503);
    assert.equal(JSON.parse(result.body).error, "shadow_read_only");
  } finally {
    delete process.env.AGENT_EXCHANGE_SHADOW_READ_ONLY;
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("isolated canary permits only idempotent free record verification", async () => {
  process.env.AGENT_EXCHANGE_TEST_MODE = "true";
  process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
  process.env.AGENT_EXCHANGE_SHADOW_READ_ONLY = "true";
  process.env.AGENT_EXCHANGE_CANARY_MODE = "true";
  const { resetForTests } = await import("../../../services/agent-exchange/src/handler.mjs");
  resetForTests();
  const { createServer } = await import("./server.mjs");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const key = "550e8400-e29b-41d4-a716-446655440004";
  const headers = { "idempotency-key": key };
  const body = { service_id: "verify.basic", input: { record: { canary: true, funded: false } } };
  try {
    const first = await request(port, "/api/jobs", "POST", body, headers);
    assert.equal(first.status, 200, first.body);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.status, "completed");
    assert.match(firstBody.job_id, /^job_/);
    assert.match(firstBody.receipt.receipt_id, /^rvr_/);
    assert.deepEqual(firstBody.result.provider_provenance.slice(0, 2), [
      { provider: "gcp-cloud-run", role: "job-execution" },
      { provider: "memory", role: "job-persistence" },
    ]);

    const replay = await request(port, "/api/jobs", "POST", body, headers);
    assert.equal(replay.status, 200, replay.body);
    const replayBody = JSON.parse(replay.body);
    assert.equal(replayBody.id, firstBody.job_id);
    assert.equal(replayBody.receipt_id, firstBody.receipt.receipt_id);

    const conflict = await request(port, "/api/jobs", "POST", {
      service_id: "verify.basic",
      input: { record: { canary: false, funded: false } },
    }, headers);
    assert.equal(conflict.status, 409, conflict.body);
    assert.equal(JSON.parse(conflict.body).code, "JOB_CREATE_CONFLICT");

    for (const blocked of [
      ["/api/jobs", { service_id: "verify.basic", input: { record: { missing_key: true } } }, {}],
      ["/api/jobs", { service_id: "agent.research.report", input: { asset: "fixture" } }, headers],
      [`/api/jobs/${firstBody.job_id}/payment`, { signature: "fixture" }, headers],
      [`/api/jobs/${firstBody.job_id}/privatepay`, {}, headers],
      ["/api/registry/register", { name: "fixture" }, headers],
    ]) {
      const response = await request(port, blocked[0], "POST", blocked[1], blocked[2]);
      assert.equal(response.status, 503, `${blocked[0]} ${response.body}`);
      assert.equal(JSON.parse(response.body).error, "shadow_read_only");
    }
  } finally {
    delete process.env.AGENT_EXCHANGE_CANARY_MODE;
    delete process.env.AGENT_EXCHANGE_SHADOW_READ_ONLY;
    resetForTests();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("isolated paid quote canary permits one exact unfunded direct quote shape", async () => {
  process.env.AGENT_EXCHANGE_TEST_MODE = "true";
  process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
  process.env.AGENT_EXCHANGE_SHADOW_READ_ONLY = "true";
  process.env.AGENT_EXCHANGE_CANARY_MODE = "true";
  process.env.AGENT_EXCHANGE_PAID_QUOTE_CANARY_MODE = "true";
  process.env.AGENT_EXCHANGE_CANARY_PAYER = "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6";
  const { resetForTests } = await import("../../../services/agent-exchange/src/handler.mjs");
  resetForTests();
  const { createServer } = await import("./server.mjs");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const key = "550e8400-e29b-41d4-a716-446655440013";
  const headers = { "idempotency-key": key };
  const body = {
    service_id: "verify.deep",
    payer: process.env.AGENT_EXCHANGE_CANARY_PAYER,
    input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
  };
  try {
    const first = await request(port, "/api/jobs", "POST", body, headers);
    assert.equal(first.status, 402, first.body);
    const firstIntent = JSON.parse(first.body).payment_intent;
    assert.match(firstIntent.jobId, /^job_/);
    assert.match(firstIntent.quoteId, /^q_/);

    const replay = await request(port, "/api/jobs", "POST", body, headers);
    assert.equal(replay.status, 402, replay.body);
    assert.deepEqual(JSON.parse(replay.body).payment_intent, firstIntent);

    for (const blocked of [
      { ...body, payer: "11111111111111111111111111111111" },
      { ...body, payment_mode: "privatepay" },
      { ...body, service_id: "agent.match" },
      { ...body, input: { ...body.input, extra: true } },
    ]) {
      const response = await request(port, "/api/jobs", "POST", blocked, headers);
      assert.equal(response.status, 503, response.body);
      assert.equal(JSON.parse(response.body).error, "shadow_read_only");
    }
  } finally {
    delete process.env.AGENT_EXCHANGE_CANARY_PAYER;
    delete process.env.AGENT_EXCHANGE_PAID_QUOTE_CANARY_MODE;
    delete process.env.AGENT_EXCHANGE_CANARY_MODE;
    delete process.env.AGENT_EXCHANGE_SHADOW_READ_ONLY;
    resetForTests();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
