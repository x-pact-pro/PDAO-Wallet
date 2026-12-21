import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.AGENT_EXCHANGE_TEST_MODE = "true";
process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
process.env.PRIVATEPAY_ENABLED = "true";
process.env.PRIVATEPAY_PRIVACY_RAIL = "magicblock-private-ephemeral-rollup";
process.env.PRIVATEPAY_FACILITATOR_URL = "https://payments.example";
process.env.PRIVATEPAY_FACILITATOR_API_KEY = "fixture-merchant-key";
process.env.PRIVATEPAY_MERCHANT_CHECKOUT_ENABLED = "true";
process.env.PRIVATEPAY_MERCHANT_ACCOUNTS_DELEGATED = "true";
process.env.PRIVATEPAY_PDAO_GATE_ENABLED = "false";
process.env.PRIVATEPAY_CONFIDENTIAL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
process.env.PRIVATEPAY_CONFIDENTIAL_MINT_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
process.env.PRIVATEPAY_CONFORMANCE_VERIFIED = "true";
process.env.PRIVATEPAY_MAINNET_VERIFIED = "true";
process.env.PRIVATEPAY_RELATIONSHIP_PRIVACY_VERIFIED = "true";
process.env.PRIVATEPAY_AMOUNT_PRIVACY_VERIFIED = "true";
process.env.PRIVATEPAY_TIMING_PRIVACY_VERIFIED = "true";
process.env.PRIVATEPAY_E2E_VERIFIED = "true";
process.env.PRIVATEPAY_TREASURY_SPLIT_VERIFIED = "true";
process.env.PRIVATEPAY_PUBLIC_TRACE_VERIFIED = "true";
process.env.PRIVATEPAY_PROVIDER_METADATA_DISCLOSURE_VERIFIED = "true";
process.env.PRIVATEPAY_PROVIDER_HANDLE = "provider@magicblock.id";
process.env.PRIVATEPAY_PROVIDER_HANDLE_VERIFIED = "true";
process.env.PRIVATEPAY_PAYMENT_INGRESS = "So11111111111111111111111111111111111111112";

const { handler, resetForTests } = await import("../src/handler.mjs");

async function request(path, method, body = undefined) {
  const result = await handler({
    version: "2.0",
    routeKey: method + " " + path,
    rawPath: path,
    rawQueryString: "",
    headers: { "content-type": "application/json", host: "agents.pdaowallet.com" },
    requestContext: {
      stage: "$default",
      requestId: "privatepay-mcp-unit",
      http: { method, path, sourceIp: "127.0.0.1", userAgent: "unit-test" },
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body), isBase64Encoded: false }),
  });
  return { status: result.statusCode, body: result.body ? JSON.parse(result.body) : null };
}

test("dedicated PrivatePAY MCP discovers only scoped tools with real schemas", async () => {
  resetForTests();
  const init = await request("/mcp/privatepay", "POST", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, "pdao-privatepay-x402");
  const listed = await request("/mcp/privatepay", "POST", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal(listed.status, 200);
  const tools = listed.body.result.tools;
  assert.ok(tools.length >= 9);
  assert.ok(tools.every((tool) => tool.name.startsWith("privatepay_")));
  for (const name of ["privatepay_status", "privatepay_wallet_challenge", "privatepay_private_balance", "privatepay_checkout", "privatepay_verify", "privatepay_settle"]) {
    const tool = tools.find((item) => item.name === name);
    assert.ok(tool, "Missing " + name);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.outputSchema.type, "object");
  }
  const checkout = tools.find((item) => item.name === "privatepay_checkout");
  assert.equal(checkout.annotations.idempotentHint, false);
  assert.match(checkout.inputSchema.properties.external_reference.description, /not a retry-safe idempotency key/);
  assert.match(checkout.inputSchema.description, /Do not retry a create after an uncertain response/);
  assert.deepEqual(checkout.inputSchema.allOf[0].then.required, ["payment_id"]);
  assert.deepEqual(checkout.inputSchema.allOf[0].else.required,
    ["payer", "resource", "amount_base_units", "external_reference"]);
  assert.deepEqual(tools.find((tool) => tool.name === "privatepay_private_balance").inputSchema.required,
    ["wallet", "challenge", "signature"]);
  assert.equal(tools.find((tool) => tool.name === "privatepay_settle").annotations.readOnlyHint, false);
  const general = await request("/mcp", "POST", { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  assert.ok(general.body.result.tools.some((tool) => tool.name === "list_catalog"));
  assert.ok(general.body.result.tools.some((tool) => tool.name === "privatepay_private_balance"));
});

test("PrivatePAY MCP checkout rejects an undelegated payer before creating a provider payment", async () => {
  const originalFetch = globalThis.fetch;
  const originalPreflight = process.env.PRIVATEPAY_BALANCE_PREFLIGHT;
  let providerCheckoutCalls = 0;
  process.env.PRIVATEPAY_BALANCE_PREFLIGHT = "true";
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("/v1/spl/balance?")) {
      assert.equal(new URL(target).searchParams.get("address"), "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6");
      return Response.json({ delegation: { status: "undelegated" } });
    }
    if (target.endsWith("/v1/payments")) {
      providerCheckoutCalls += 1;
      throw new Error("provider checkout must not be reached for an undelegated payer");
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const response = await request("/mcp/privatepay", "POST", {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "privatepay_checkout",
        arguments: {
          payer: " BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6 ",
          resource: "https://agents.example/api/privatepay-test",
          amount_base_units: "1000",
          external_reference: "privatepay-mcp-preflight-test",
        },
      },
    });
    assert.equal(response.body.result.isError, true);
    assert.equal(response.body.result.structuredContent.code, "PRIVATEPAY_PAYER_DELEGATION_REQUIRED");
    assert.equal(providerCheckoutCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPreflight === undefined) delete process.env.PRIVATEPAY_BALANCE_PREFLIGHT;
    else process.env.PRIVATEPAY_BALANCE_PREFLIGHT = originalPreflight;
  }
});

test("dedicated PrivatePAY MCP forbids general tools and refuses unsigned private reads", async () => {
  resetForTests();
  const forbidden = await request("/mcp/privatepay", "POST", {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "list_catalog", arguments: {} },
  });
  assert.equal(forbidden.body.result.isError, true);
  assert.equal(forbidden.body.result.structuredContent.code, "PRIVATEPAY_MCP_TOOL_NOT_ALLOWED");
  const unsigned = await request("/mcp/privatepay", "POST", {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: {
      name: "privatepay_private_balance",
      arguments: {
        wallet: "4iS7L9jZMzCMZKFXLTkh5xXXxSJYJZfeibmPjoHwbEk9",
        challenge: "signed-by-wallet-in-real-client",
        signature: "not-a-signature",
      },
    },
  });
  assert.equal(unsigned.body.result.isError, true);
  assert.equal(unsigned.body.result.structuredContent.code, "PRIVATEPAY_AUTH_SIGNATURE_INVALID");
  assert.equal(unsigned.body.result.structuredContent.statusCode, 400);
  assert.doesNotMatch(JSON.stringify(unsigned.body), /Bearer |private-bearer/);
});

test("dedicated PrivatePAY MCP publishes machine-readable onboarding instructions", async () => {
  const metadata = await request("/mcp/privatepay", "GET");
  assert.equal(metadata.status, 200);
  assert.equal(metadata.body.endpoint, "https://agents.pdaowallet.com/mcp/privatepay");
  assert.match(metadata.body.authentication, /wallet-signed/);
  assert.match(metadata.body.payment_authorization, /separate signed wallet transaction/);
});
