import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.AGENT_EXCHANGE_TEST_MODE = "true";
process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
process.env.AGENT_EXCHANGE_RPC_FIXTURE = "true";
process.env.AGENT_EXCHANGE_TELEMETRY_DISABLED = "true";

const { handler, resetForTests } = await import("../src/handler.mjs");
const { MemoryStore } = await import("../src/storage.mjs");

test("a read-only migration runtime does not add provider-local telemetry", async () => {
  const storage = new MemoryStore();
  resetForTests({ storage });

  const response = await handler({
    requestContext: { http: { method: "GET", path: "/marketplace" } },
    headers: {},
  });
  assert.equal(response.statusCode, 200);

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await storage.list("Telemetry"), []);
});
