import assert from "node:assert/strict";
import test from "node:test";
import { encodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";

process.env.NODE_ENV = "test";
process.env.AGENT_EXCHANGE_TEST_MODE = "true";
process.env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE = "true";
process.env.AGENT_EXCHANGE_RPC_FIXTURE = "true";
process.env.PRIVATEPAY_ENABLED = "true";
process.env.PRIVATEPAY_PRIVACY_RAIL = "magicblock-private-ephemeral-rollup";
process.env.PRIVATEPAY_FACILITATOR_URL = "https://privatepay-fixture.example";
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
process.env.PRIVATEPAY_MERCHANT_ACCOUNTS_DELEGATED = "true";
process.env.PRIVATEPAY_PDAO_GATE_ENABLED = "false";
process.env.PRIVATEPAY_REQUIRE_ONCHAIN_SETTLEMENT_PROOF = "false";
process.env.PRIVATEPAY_MERCHANT_CHECKOUT_ENABLED = "true";
process.env.PRIVATEPAY_FACILITATOR_API_KEY = "fixture-merchant-key";
process.env.PRIVATEPAY_PROVIDER_HANDLE = "provider@magicblock.id";
process.env.PRIVATEPAY_PROVIDER_HANDLE_VERIFIED = "true";
process.env.PRIVATEPAY_PAYMENT_INGRESS = "So11111111111111111111111111111111111111112";

const { handler, resetForTests } = await import("../src/handler.mjs");
const { MemoryStore } = await import("../src/storage.mjs");

function request(path, method = "GET", body, headers = {}) {
  return handler({
    requestContext: { http: { method, path } },
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("PrivatePAY product page separates free demo, live pricing, privacy scope, and x402 API flow", async () => {
  resetForTests();
  const response = await request("/services/privatepay-x402");
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /Free demo/);
  assert.match(response.body, /no wallet.*no charge/i);
  assert.match(response.body, /Live payment/);
  assert.match(response.body, /2\.5% fee/);
  assert.match(response.body, /PAYMENT-SIGNATURE/);
  assert.match(response.body, /payment_id/);
  assert.match(response.body, /evidence_hash/);
  assert.match(response.body, /What PrivatePAY keeps private/);
  assert.match(response.body, /MagicBlock.s private rail/);
  assert.match(response.body, /Choose wallet and pay/);
  assert.match(response.body, /id="privatePayWallets"/);
  assert.match(response.body, /Open Phantom Mobile/);
  assert.match(response.body, /Open Solflare Mobile/);
  assert.match(response.body, /Choose the wallet you want to use/);
  assert.match(response.body, /typeof provider\.signTransaction==='function'/);
  assert.match(response.body, /Solflare/);
  assert.match(response.body, /Phantom/);
  assert.match(response.body, /wallet-standard:register-wallet/);
  assert.match(response.body, /VersionedTransaction\.deserialize/);
  assert.match(response.body, /Transaction\.from/);
  assert.match(response.body, /const encode=.*return btoa\(binary\)}/);
  assert.doesNotMatch(response.body, /const encode=.*replace\(\/\\\\\+\/g,'-'\)/);
  assert.match(response.body, /checkoutNonce=crypto\.randomUUID\(\)/);
  assert.match(response.body, /nonce:checkoutNonce/);
  assert.match(response.body, /PDAO benefits remain optional/);
  assert.match(response.body, /USDC settlement/);
  assert.match(response.body, /temporarily unavailable|HTTP/);
  assert.doesNotMatch(response.body, /claim.*example/i);
});

test("first-party PrivatePAY publishes its keyed v1 checkout capability", async () => {
  resetForTests();
  const response = await request("/api/jobs/privatepay/idempotency");
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {
    version: 1,
    scope: "privatepay",
    idempotency_key_format: "uuidv4",
    payer_scoped: true,
    replay: "original_quote_or_status",
  });
});

test("PrivatePAY wallet balance lookup is read-only and rejects invalid wallets", async () => {
  resetForTests();
  const response = await handler({
    requestContext: { http: { method: "GET", path: "/api/privatepay/wallet-balance" } },
    queryStringParameters: { wallet: "not-a-solana-wallet" },
    headers: {},
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.body, /valid Solana wallet|invalid Solana wallet/i);
});

test("PrivatePAY preflight directs an undelegated payer to Shield before provider checkout", async () => {
  const originalFetch = globalThis.fetch;
  const originalPreflight = process.env.PRIVATEPAY_BALANCE_PREFLIGHT;
  let providerCheckoutCalls = 0;
  process.env.PRIVATEPAY_BALANCE_PREFLIGHT = "true";
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v1/spl/balance?")) {
      const params = new URL(target).searchParams;
      assert.equal(params.get("mint"), process.env.PRIVATEPAY_CONFIDENTIAL_MINT);
      assert.equal(params.get("cluster"), "mainnet-private");
      assert.equal(params.get("address"), "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6");
      return Response.json({ delegation: { status: "undelegated" } });
    }
    if (target.endsWith("/v1/payments")) {
      providerCheckoutCalls += 1;
      throw new Error("provider checkout must not be reached for an unfunded payer");
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const response = await request("/api/privatepay/x402", "POST", {
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
      resource: "https://agents.example/api/unfunded",
      provider_id: "provider-1",
      amount_base_units: "1000",
    });
    assert.equal(response.statusCode, 422);
    assert.equal(JSON.parse(response.body).code, "PRIVATEPAY_PAYER_DELEGATION_REQUIRED");
    assert.equal(providerCheckoutCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPreflight === undefined) delete process.env.PRIVATEPAY_BALANCE_PREFLIGHT;
    else process.env.PRIVATEPAY_BALANCE_PREFLIGHT = originalPreflight;
  }
});

test("direct PrivatePAY checkout rejects an undelegated payer before creating a provider payment", async () => {
  const originalFetch = globalThis.fetch;
  const originalPreflight = process.env.PRIVATEPAY_BALANCE_PREFLIGHT;
  let providerCheckoutCalls = 0;
  process.env.PRIVATEPAY_BALANCE_PREFLIGHT = "true";
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("/v1/spl/balance?"))
      return Response.json({ delegation: { status: "undelegated" } });
    if (target.endsWith("/v1/payments")) {
      providerCheckoutCalls += 1;
      throw new Error("provider checkout must not be reached for an undelegated payer");
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const response = await request("/api/privatepay/x402/checkout", "POST", {
      payer: " BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6 ",
      resource: "https://agents.example/api/privatepay-test",
      amount_base_units: "1000",
      external_reference: "privatepay-direct-preflight-test",
    });
    assert.equal(response.statusCode, 422);
    assert.equal(JSON.parse(response.body).code, "PRIVATEPAY_PAYER_DELEGATION_REQUIRED");
    assert.equal(providerCheckoutCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPreflight === undefined) delete process.env.PRIVATEPAY_BALANCE_PREFLIGHT;
    else process.env.PRIVATEPAY_BALANCE_PREFLIGHT = originalPreflight;
  }
});

test("PrivatePAY checkout OpenAPI schema requires phase-specific fields", async () => {
  resetForTests();
  const response = await request("/openapi.json");
  assert.equal(response.statusCode, 200);
  const schema = JSON.parse(response.body).paths["/api/privatepay/x402/checkout"].post
    .requestBody.content["application/json"].schema;
  assert.deepEqual(schema.allOf[0].then.required, ["payment_id"]);
  assert.deepEqual(schema.allOf[0].else.required,
    ["payer", "resource", "amount_base_units", "external_reference"]);
});
for (const checkoutMode of ["keyed", "unkeyed", "legacy-unkeyed"]) {
test(`PrivatePAY ${checkoutMode} job verifies, settles, executes once, and redacts public payment data`, async (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let checkoutCreates = 0;
  let checkoutRequest;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutCreates += 1;
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: "b".repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: checkoutRequest.amount,
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "b".repeat(64), payer: checkoutRequest.payer, merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource, description: "fixture" }, accepts: [accepted] }) } });
    }
    if (target.endsWith("/verify")) {
      calls.push("verify");
      return new Response(JSON.stringify({ isValid: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith("/settle")) {
      calls.push("settle");
      return new Response(JSON.stringify({ success: true, transaction: "private-settlement-fixture" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const payload = JSON.parse(init.body || "{}");
    if (payload.method === "getAccountInfo")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: {
        owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        data: { parsed: { type: "mint", info: { mintAuthority: null, freezeAuthority: null, decimals: 9, supply: "1000000000" } } },
      } } }), { status: 200, headers: { "content-type": "application/json" } });
    if (payload.method === "getTokenSupply")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { amount: "1000000000", decimals: 9, uiAmountString: "1" } } }), { status: 200, headers: { "content-type": "application/json" } });
    if (payload.method === "getTokenLargestAccounts")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: [] } }), { status: 200, headers: { "content-type": "application/json" } });
    if (payload.method === "getSignaturesForAddress")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const idempotencyKey = "550e8400-e29b-41d4-a716-446655440000";
    const createBody = {
      service_id: "verify.deep",
      payment_mode: "privatepay",
      input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
    };
    const createHeaders = checkoutMode === "keyed" ? { "Idempotency-Key": idempotencyKey } : {};
    const created = await request("/api/jobs", "POST", createBody, createHeaders);
    assert.equal(created.statusCode, 402);
    assert.match(created.headers["PAYMENT-REQUIRED"], /^[A-Za-z0-9+/=_-]+$/);
    const challenge = JSON.parse(created.body);
    assert.equal(challenge.error, "payment_required");
    assert.equal(challenge.payment_required.accepts[0].scheme, "exact-magicblock");
    assert.equal(challenge.payment_required.accepts[0].amount, "550000");
    assert.equal(challenge.payment_required.accepts[0].extra.transaction, "AQID");
    assert.match(challenge.job_id, /^job_[A-Za-z0-9-]+$/);
    assert.match(challenge.request_id, /^pp_[a-f0-9]{32}$/);
    assert.equal(challenge.payment_id, "b".repeat(64));
    assert.equal(challenge.quote.quote_id, challenge.quote.buyer_pricing.quote_id);
    assert.equal(challenge.quote.buyer_pricing.job_id, challenge.job_id);
    assert.equal(challenge.quote.buyer_pricing.request_id, challenge.request_id);
    assert.equal(challenge.quote.buyer_pricing.payment_id, challenge.payment_id);
    assert.match(challenge.quote.buyer_pricing.challenge_hash, /^[a-f0-9]{64}$/);
    assert.match(challenge.quote.buyer_pricing.pricing_digest, /^[a-f0-9]{64}$/);
    assert.equal(
      BigInt(challenge.quote.buyer_pricing.service_subtotal_base_units)
        + BigInt(challenge.quote.buyer_pricing.platform_fee_base_units)
        + BigInt(challenge.quote.buyer_pricing.processing_fee_base_units)
        + BigInt(challenge.quote.buyer_pricing.privatepay_fee_base_units),
      BigInt(challenge.quote.buyer_pricing.total_base_units),
    );
    if (checkoutMode === "keyed") {
      const replayCreate = await request("/api/jobs", "POST", createBody, createHeaders);
      assert.equal(replayCreate.statusCode, 402);
      const replayBody = JSON.parse(replayCreate.body);
      assert.equal(replayBody.job_id, challenge.job_id);
      assert.equal(replayBody.request_id, challenge.request_id);
      assert.equal(replayBody.payment_id, challenge.payment_id);
      assert.equal(replayBody.quote.quote_id, challenge.quote.quote_id);
      assert.equal(replayBody.quote.buyer_pricing.pricing_digest, challenge.quote.buyer_pricing.pricing_digest);
      assert.equal(checkoutCreates, 1);
      const conflict = await request("/api/jobs", "POST", { ...createBody, input: { network: "solana-mainnet-beta", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" } }, createHeaders);
      assert.equal(conflict.statusCode, 409);
      assert.equal(JSON.parse(conflict.body).code, "JOB_CREATE_CONFLICT");
      assert.equal(checkoutCreates, 1);
    }
    assert.equal(checkoutRequest.payer, "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6");
    assert.equal(Object.hasOwn(challenge.payment_required.accepts[0].extra, "pdao_fee_base_units"), false);
    assert.equal(Object.hasOwn(challenge, "payment_intent"), false);
    const jobId = challenge.payment_required.resource.url.split("/api/jobs/")[1].split("/")[0];

    if (checkoutMode === "legacy-unkeyed") {
      const originalGet = MemoryStore.prototype.get;
      t.mock.method(MemoryStore.prototype, "get", async function (collection, key) {
        const value = await originalGet.call(this, collection, key);
        if (collection === "Jobs" && key === jobId && value) {
          delete value.privatepay_payer;
          delete value.privatepay_local_requirements;
          delete value.privatepay_buyer_pricing;
        }
        return value;
      });
    }

    const intent = await request(`/api/jobs/${jobId}/payment-intent`);
    assert.equal(intent.statusCode, 200);
    const privateIntent = JSON.parse(intent.body);
    assert.equal(privateIntent.paymentMode, "privatepay");
    assert.equal(Object.hasOwn(privateIntent, "paymentIntent"), false);
    assert.match(privateIntent.submitPaymentUrl, /\/privatepay$/);

    const paymentSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: challenge.payment_required.resource,
      accepted: challenge.payment_required.accepts[0],
      payload: {
        paymentId: challenge.payment_required.accepts[0].extra.paymentId,
        transaction: "AQID",
      },
    });
    const alteredSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: challenge.payment_required.resource,
      accepted: { ...challenge.payment_required.accepts[0], amount: "1" },
      payload: { paymentId: challenge.payment_id, transaction: "AQID" },
    });
    const alteredPayment = await request(`/api/jobs/${jobId}/privatepay`, "POST", undefined, { "PAYMENT-SIGNATURE": alteredSignature });
    assert.equal(alteredPayment.statusCode, 409, alteredPayment.body);
    assert.deepEqual(calls, [], "changed signed terms must not reach the facilitator in any checkout mode");

    const crossPayerReplay = await request(`/api/jobs/${jobId}/privatepay`, "POST", { payer: "11111111111111111111111111111111" }, { "PAYMENT-SIGNATURE": paymentSignature });
    assert.equal(crossPayerReplay.statusCode, 409, crossPayerReplay.body);
    assert.equal(JSON.parse(crossPayerReplay.body).code, "PRIVATEPAY_CHECKOUT_BINDING_MISMATCH");
    assert.deepEqual(calls, [], "payer-mismatched signatures must be rejected before facilitator verify or settlement");

    const completed = await request(`/api/jobs/${jobId}/privatepay`, "POST", undefined, { "PAYMENT-SIGNATURE": paymentSignature });
    assert.equal(completed.statusCode, 200, completed.body);
    assert.match(completed.headers["PAYMENT-RESPONSE"], /^[A-Za-z0-9+/=_-]+$/);
    const result = JSON.parse(completed.body);
    assert.equal(result.status, "completed");
    assert.equal(result.receipt.status, "VERIFIED");
    assert.equal(result.receipt.payment_mode, "privatepay");
    assert.equal(result.receipt.amount, 0);
    assert.equal(result.receipt.gross_amount, 0);
    assert.equal(result.receipt.payment_signature, null);
    assert.deepEqual(calls, ["verify", "settle"]);

    const publicJob = await request(`/api/jobs/${jobId}`);
    assert.equal(publicJob.statusCode, 200);
    assert.doesNotMatch(publicJob.body, /privatepay_requirements|privatepay_payment_required_header|private-settlement-fixture/);
    const publicJobBody = JSON.parse(publicJob.body);
    assert.equal(publicJobBody.payment_mode, "privatepay");
    assert.equal(publicJobBody.privacy_boundary, "service_identity_and_purchase_timing_redacted_from_public_job_status");
    assert.equal(Object.hasOwn(publicJobBody, "service_id"), false);
    assert.equal(Object.hasOwn(publicJobBody, "created_at"), false);

    const publicReceipt = await request(`/api/receipts/${result.receipt.receipt_id}`);
    assert.equal(publicReceipt.statusCode, 200);
    const publicReceiptBody = JSON.parse(publicReceipt.body);
    assert.equal(publicReceiptBody.service, "privatepay.x402");
    assert.equal(publicReceiptBody.job_id, null);
    assert.equal(publicReceiptBody.created_at, null);
    assert.equal(publicReceiptBody.completed_at, null);
    assert.equal(publicReceiptBody.target_network, null);
    assert.equal(publicReceiptBody.seller_agent_id, null);
    assert.equal(publicReceiptBody.evidence_hash, null);

    const mcpReceipt = await request("/mcp", "POST", {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "get_receipt", arguments: { receipt_id: result.receipt.receipt_id } },
    });
    assert.equal(mcpReceipt.statusCode, 200);
    const mcpReceiptBody = JSON.parse(mcpReceipt.body).result.structuredContent;
    assert.equal(mcpReceiptBody.service, "privatepay.x402");
    assert.equal(mcpReceiptBody.job_id, null);
    assert.equal(mcpReceiptBody.created_at, null);
    assert.equal(mcpReceiptBody.evidence_hash, null);

    const humanReceipt = await request(`/receipts/${result.receipt.receipt_id}`);
    assert.equal(humanReceipt.statusCode, 200);
    assert.match(humanReceipt.body, /privatepay\.x402/);
    assert.doesNotMatch(humanReceipt.body, /verify\.deep|privatepay-fixture|solana-mainnet-beta|2026-/);
    const humanVerification = await request(`/verify/receipt/${result.receipt.receipt_id}`);
    assert.equal(humanVerification.statusCode, 200);
    assert.match(humanVerification.body, /privatepay\.x402/);
    assert.doesNotMatch(humanVerification.body, /verify\.deep|privatepay-fixture|solana-mainnet-beta|2026-/);

    const replay = await request(`/api/jobs/${jobId}/privatepay`, "POST", undefined, { "PAYMENT-SIGNATURE": paymentSignature });
    assert.equal(replay.statusCode, 200);
    assert.equal(JSON.parse(replay.body).receipt.receipt_id, result.receipt.receipt_id);
    assert.equal(replay.headers["PAYMENT-RESPONSE"], completed.headers["PAYMENT-RESPONSE"]);
    assert.deepEqual(calls, ["verify", "settle"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
}

test("PrivatePAY pending settlement is never resubmitted and a second signature cannot settle the same job", async () => {
  const originalFetch = globalThis.fetch;
  const storage = new MemoryStore();
  const checkoutPaymentId = "e".repeat(64);
  let checkoutRequest;
  let verifyCalls = 0;
  let settleCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: checkoutPaymentId, status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes(`/v1/x402/payments/${checkoutPaymentId}/pay`)) {
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: checkoutRequest.amount,
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: checkoutPaymentId, payer: checkoutRequest.payer, merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource, description: "fixture" }, accepts: [accepted] }) } });
    }
    if (target.endsWith("/verify")) {
      verifyCalls += 1;
      return new Response(JSON.stringify({ isValid: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith("/settle")) {
      settleCalls += 1;
      return new Response(JSON.stringify({ status: "pending", paymentId: checkoutPaymentId }), { status: 202, headers: { "content-type": "application/json", "retry-after": "2" } });
    }
    const payload = JSON.parse(init.body || "{}");
    if (payload.method === "getAccountInfo")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests({ storage });
    const created = await request("/api/jobs", "POST", {
      service_id: "verify.deep",
      payment_mode: "privatepay",
      input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
    }, { "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440012" });
    assert.equal(created.statusCode, 402, created.body);
    const challenge = JSON.parse(created.body);
    const checkoutReference = await storage.get("Quotes", checkoutPaymentId);
    assert.equal(checkoutReference.id, checkoutPaymentId);
    assert.equal(checkoutReference.quoteId, checkoutPaymentId);
    const paymentSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: challenge.payment_required.resource,
      accepted: challenge.payment_required.accepts[0],
      payload: { paymentId: checkoutPaymentId, transaction: "AQID" },
    });
    const first = await request(`/api/jobs/${challenge.job_id}/privatepay`, "POST", undefined, { "PAYMENT-SIGNATURE": paymentSignature });
    assert.equal(first.statusCode, 202, first.body);
    const replay = await request(`/api/jobs/${challenge.job_id}/privatepay`, "POST", undefined, { "PAYMENT-SIGNATURE": paymentSignature });
    assert.equal(replay.statusCode, 202, replay.body);

    const secondSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: challenge.payment_required.resource,
      accepted: challenge.payment_required.accepts[0],
      payload: { paymentId: checkoutPaymentId, transaction: "AQIE" },
    });
    const second = await request(`/api/jobs/${challenge.job_id}/privatepay`, "POST", undefined, { "PAYMENT-SIGNATURE": secondSignature });
    assert.equal(second.statusCode, 409, second.body);
    assert.equal(settleCalls, 1);
    assert.equal(verifyCalls, 2);
    const payments = (await storage.list("Payments")).filter(item => item.job_id === challenge.job_id);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].state, "settlement_pending");
    const job = await storage.get("Jobs", challenge.job_id);
    assert.equal(job.payment_id, payments[0].id);
    assert.equal(job.payment_phase, "settlement_pending");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
for (const scenario of ["unkeyed", "keyed", "amount", "payer", "recipient", "payment_id", "resource", "legacy-pending"]) {
test(`PrivatePAY deferred challenge retains original checkout binding: ${scenario}`, async (t) => {
  const originalFetch = globalThis.fetch;
  let checkoutCreates = 0;
  let challengeRequests = 0;
  const checkoutPayment = "d".repeat(64);
  let checkoutRequest;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const payload = JSON.parse(init.body || "{}");
    if (payload.method === "getAccountInfo")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }), { status: 200, headers: { "content-type": "application/json" } });
    if (target.endsWith("/v1/payments")) {
      checkoutCreates += 1;
      checkoutRequest = payload;
      return new Response(JSON.stringify({ id: checkoutPayment, status: "pending" }), { status: 202, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith(`/v1/x402/payments/${checkoutPayment}/pay`)) {
      challengeRequests += 1;
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "550000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: checkoutPayment, payer: checkoutRequest.payer, merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      const requirements = { x402Version: 2, resource: { url: checkoutRequest.resource }, accepts: [accepted] };
      if (scenario === "amount") accepted.amount = "1";
      if (scenario === "payer") accepted.extra.payer = "11111111111111111111111111111111";
      if (scenario === "recipient") accepted.payTo = "11111111111111111111111111111111";
      if (scenario === "payment_id") accepted.extra.paymentId = "e".repeat(64);
      if (scenario === "resource") requirements.resource.url += "/another-job";
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader(requirements) } });
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const created = await request("/api/jobs", "POST", {
      service_id: "verify.deep",
      payment_mode: "privatepay",
      input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
    }, scenario === "keyed" ? { "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440002" } : {});
    assert.equal(created.statusCode, 202);
    const pending = JSON.parse(created.body);
    assert.equal(pending.code, "PRIVATEPAY_CHECKOUT_PENDING");
    assert.equal(pending.payment_id, checkoutPayment);
    assert.equal(checkoutCreates, 1);
    const jobId = pending.job_id;
    if (scenario === "legacy-pending") {
      const originalGet = MemoryStore.prototype.get;
      t.mock.method(MemoryStore.prototype, "get", async function (collection, key) {
        const value = await originalGet.call(this, collection, key);
        if (collection === "Jobs" && key === jobId && value) {
          delete value.privatepay_payer;
          delete value.privatepay_local_requirements;
        }
        return value;
      });
    }
    const intent = await request(`/api/jobs/${jobId}/payment-intent`);
    assert.equal(intent.statusCode, 202);
    assert.equal(JSON.parse(intent.body).paymentId, checkoutPayment);
    const challenge = await request(`/api/jobs/${jobId}/privatepay`, "POST");
    if (!["keyed", "unkeyed"].includes(scenario)) {
      assert.equal(challenge.statusCode, scenario === "legacy-pending" ? 409 : 503, challenge.body);
      assert.equal(JSON.parse(challenge.body).code, scenario === "legacy-pending"
        ? "PRIVATEPAY_CHECKOUT_RECOVERY_REQUIRED" : "PRIVATEPAY_PROVIDER_QUOTE_MISMATCH");
      assert.equal(challengeRequests, scenario === "legacy-pending" ? 0 : 1);
      const unchanged = await request(`/api/jobs/${jobId}/payment-intent`);
      assert.equal(unchanged.statusCode, 202, "unvalidated terms must not become a signable payment intent");
      assert.equal(JSON.parse(unchanged.body).paymentId, checkoutPayment);
      assert.equal(checkoutCreates, 1, "recovery must retain the original checkout");
      return;
    }
    assert.equal(challenge.statusCode, 402);
    assert.equal(JSON.parse(challenge.body).payment_required.accepts[0].extra.paymentId, checkoutPayment);
    assert.equal(challengeRequests, 1);
    const retryIntent = await request(`/api/jobs/${jobId}/payment-intent`);
    assert.equal(retryIntent.statusCode, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
}

test("PrivatePAY keyed checkout does not create a second provider payment after an uncertain create response", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutCreates = 0;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const payload = JSON.parse(init.body || "{}");
    if (payload.method === "getAccountInfo")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }), { status: 200, headers: { "content-type": "application/json" } });
    if (target.endsWith("/v1/payments")) {
      checkoutCreates += 1;
      throw new Error("connection reset after provider accepted the request");
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const key = "550e8400-e29b-41d4-a716-446655440001";
    const body = {
      service_id: "verify.deep",
      payment_mode: "privatepay",
      input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
    };
    const headers = { "Idempotency-Key": key };
    const first = await request("/api/jobs", "POST", body, headers);
    assert.equal(first.statusCode, 202);
    const pending = JSON.parse(first.body);
    assert.equal(pending.code, "PRIVATEPAY_CHECKOUT_PENDING");
    assert.match(pending.job_id, /^job_[a-f0-9]{32}$/);
    assert.match(pending.request_id, /^pp_[a-f0-9]{32}$/);
    assert.equal(pending.payment_id, undefined);
    const replay = await request("/api/jobs", "POST", body, headers);
    assert.equal(replay.statusCode, 202);
    const replayed = JSON.parse(replay.body);
    assert.equal(replayed.job_id, pending.job_id);
    assert.equal(replayed.request_id, pending.request_id);
    assert.equal(replayed.payment_id, undefined);
    assert.equal(checkoutCreates, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("PrivatePAY job rejects a provider challenge whose amount differs from the local quote", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutRequest;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: "e".repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: String(Number(checkoutRequest.amount) + 1),
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "e".repeat(64), cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource, description: "fixture" }, accepts: [accepted] }) } });
    }
    const payload = JSON.parse(init.body || "{}");
    if (payload.method === "getAccountInfo")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const response = await request("/api/jobs", "POST", {
      service_id: "verify.deep",
      payment_mode: "privatepay",
      input: { network: "solana-mainnet-beta", mint: "So11111111111111111111111111111111111111112" },
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
    });
    assert.equal(response.statusCode, 503);
    assert.match(response.body, /PRIVATEPAY_PROVIDER_QUOTE_MISMATCH/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("PrivatePAY job rejects a provider challenge whose recipient differs from the local ingress", async () => {
  const originalFetch = globalThis.fetch;
  let verifyCalls = 0;
  let settleCalls = 0;
  let checkoutRequest;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: "f".repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: String(checkoutRequest.amount),
        payTo: "11111111111111111111111111111111",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "f".repeat(64), cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource, description: "fixture" }, accepts: [accepted] }) } });
    }
    if (target.endsWith("/verify")) {
      verifyCalls += 1;
      return new Response(JSON.stringify({ isValid: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith("/settle")) {
      settleCalls += 1;
      return new Response(JSON.stringify({ success: true, transaction: "should-not-settle" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const payload = JSON.parse(init.body || "{}");
    if (payload.method === "getAccountInfo")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const response = await request("/api/privatepay/x402", "POST", {
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
      resource: "https://agents.example/api/recipient-mismatch",
      provider_id: "provider-1",
      amount_base_units: "1000",
    });
    assert.equal(response.statusCode, 502);
    assert.match(response.body, /PRIVATEPAY_CHECKOUT_BINDING_MISMATCH/);
    assert.equal(verifyCalls, 0);
    assert.equal(settleCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("PrivatePAY job rejects a provider challenge for a different resource", async () => {
  const originalFetch = globalThis.fetch;
  let verifyCalls = 0;
  let checkoutRequest;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: "0".repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: String(checkoutRequest.amount),
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "0".repeat(64), cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: "https://agents.example/api/other-resource" }, accepts: [accepted] }) } });
    }
    if (target.endsWith("/verify")) {
      verifyCalls += 1;
      return new Response(JSON.stringify({ isValid: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const payload = JSON.parse(init.body || "{}");
    if (payload.method === "getAccountInfo")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const response = await request("/api/privatepay/x402", "POST", {
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
      resource: "https://agents.example/api/resource-binding",
      provider_id: "provider-1",
      amount_base_units: "1000",
    });
    assert.equal(response.statusCode, 502);
    assert.match(response.body, /PRIVATEPAY_CHECKOUT_BINDING_MISMATCH/);
    assert.equal(verifyCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic PrivatePAY x402 endpoint performs verify and settle with a redacted response", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let facilitatorPayloads = [];
  let checkoutRequest;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: "a".repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "1000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "a".repeat(64), payer: checkoutRequest.payer, merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource }, accepts: [accepted] }) } });
    }
    if (target.endsWith("/verify")) {
      calls.push("verify");
      facilitatorPayloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ isValid: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith("/settle")) {
      calls.push("settle");
      facilitatorPayloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ success: true, transaction: "raw-private-settlement", payer: "public-payer" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const input = { payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", resource: "https://agents.example/api/generic", provider_id: "provider-1", amount_base_units: "1000" };
    const unpaid = await request("/api/privatepay/x402", "POST", input);
    assert.equal(unpaid.statusCode, 402);
    assert.match(checkoutRequest.externalReference, /^privatepay-x402-[a-f0-9]{32}$/);
    const challenge = JSON.parse(unpaid.body);
    const paymentRequired = JSON.parse(Buffer.from(unpaid.headers["PAYMENT-REQUIRED"], "base64url").toString("utf8"));
    const unboundSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: paymentRequired.resource,
      accepted: { ...paymentRequired.accepts[0], extra: { ...paymentRequired.accepts[0].extra, paymentId: "b".repeat(64) } },
      payload: { transaction: "AQID" },
    });
    const unbound = await request("/api/privatepay/x402", "POST", input, { "PAYMENT-SIGNATURE": unboundSignature });
    assert.equal(unbound.statusCode, 409);
    assert.equal(JSON.parse(unbound.body).code, "PRIVATEPAY_CHECKOUT_BINDING_MISMATCH");
    assert.deepEqual(calls, []);
    const signature = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: paymentRequired.resource,
      accepted: paymentRequired.accepts[0],
      payload: {
        transaction: "AQID",
      },
    });
    const paid = await request("/api/privatepay/x402", "POST", input, { "PAYMENT-SIGNATURE": signature });
    assert.equal(paid.statusCode, 200);
    const body = JSON.parse(paid.body);
    assert.equal(body.status, "paid");
    assert.match(body.payment_response.transaction, /^privatepay:[a-f0-9]{32}$/);
    assert.doesNotMatch(paid.body, /raw-private-settlement|public-payer|1000/);
    assert.match(paid.headers["PAYMENT-RESPONSE"], /^[A-Za-z0-9+/=_-]+$/);
    assert.deepEqual(calls, ["verify", "settle"]);
    assert.equal(Object.hasOwn(facilitatorPayloads[0].paymentRequirements, "accepts"), false);
    assert.equal(facilitatorPayloads[0].paymentRequirements.amount, "1000");
    const unpaidReplay = await request("/api/privatepay/x402", "POST", input);
    assert.equal(unpaidReplay.statusCode, 409);
    assert.equal(JSON.parse(unpaidReplay.body).code, "PRIVATEPAY_CHECKOUT_ALREADY_PAID");
    assert.deepEqual(calls, ["verify", "settle"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic PrivatePAY refuses a pending facilitator result bound to a different payment", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutRequest;
  let settleCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: "a".repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "1000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "a".repeat(64), payer: checkoutRequest.payer, merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource }, accepts: [accepted] }) } });
    }
    if (target.endsWith("/verify"))
      return new Response(JSON.stringify({ status: "pending", payment_id: "b".repeat(64), retry_after_seconds: 2 }), { status: 202, headers: { "content-type": "application/json" } });
    if (target.endsWith("/settle")) { settleCalls += 1; return new Response(JSON.stringify({ success: true }), { status: 200 }); }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const input = { payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", resource: "https://agents.example/api/pending-mismatch", provider_id: "provider-1", amount_base_units: "1000" };
    const unpaid = await request("/api/privatepay/x402", "POST", input);
    assert.equal(unpaid.statusCode, 402);
    const required = JSON.parse(Buffer.from(unpaid.headers["PAYMENT-REQUIRED"], "base64url").toString("utf8"));
    const signature = encodePaymentSignatureHeader({ x402Version: 2, resource: required.resource, accepted: required.accepts[0], payload: { transaction: "AQID" } });
    const result = await request("/api/privatepay/x402", "POST", input, { "PAYMENT-SIGNATURE": signature });
    assert.equal(result.statusCode, 502, result.body);
    assert.equal(JSON.parse(result.body).code, "PRIVATEPAY_CHECKOUT_BINDING_MISMATCH");
    assert.equal(settleCalls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("generic PrivatePAY x402 recovers a MagicBlock checkout 409 with a fresh challenge", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutCreates = 0;
  const externalReferences = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutCreates += 1;
      const payload = JSON.parse(init.body || "{}");
      externalReferences.push(payload.externalReference);
      return new Response(JSON.stringify({ id: (checkoutCreates === 1 ? "b" : "c").repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      if (checkoutCreates === 1) return new Response(JSON.stringify({ error: { code: "order_conflict" } }), { status: 409, headers: { "content-type": "application/json" } });
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "1000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "c".repeat(64), payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: "https://agents.example/api/retry", cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: "https://agents.example/api/retry" }, accepts: [accepted] }) } });
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const input = { payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", resource: "https://agents.example/api/retry", provider_id: "provider-1", amount_base_units: "1000", nonce: "retryable-409" };
    const recovered = await request("/api/privatepay/x402", "POST", input);
    assert.equal(recovered.statusCode, 402);
    assert.equal(JSON.parse(recovered.body).payment_id, "c".repeat(64));
    assert.equal(checkoutCreates, 2);
    assert.notEqual(externalReferences[0], externalReferences[1]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic PrivatePAY x402 recovers when the retry includes the failed payment id", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutCreates = 0;
  let challengeAttempts = 0;
  const externalReferences = [];
  const paymentIds = ["d", "e", "f"].map((value) => value.repeat(64));
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      const payload = JSON.parse(init.body || "{}");
      externalReferences.push(payload.externalReference);
      const paymentId = paymentIds[checkoutCreates];
      checkoutCreates += 1;
      return new Response(JSON.stringify({ id: paymentId, status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      challengeAttempts += 1;
      if (challengeAttempts <= 2) return new Response(JSON.stringify({ error: { code: "PAYMENT_ORDER_CONFLICT" } }), { status: 409, headers: { "content-type": "application/json" } });
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "1000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: paymentIds[2], payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: "https://agents.example/api/retry-with-id", cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: "https://agents.example/api/retry-with-id" }, accepts: [accepted] }) } });
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const input = { payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", resource: "https://agents.example/api/retry-with-id", provider_id: "provider-1", amount_base_units: "1000", nonce: "retryable-409-with-id" };
    const originalConsoleError = console.error;
    let conflictLog = null;
    try {
      console.error = (line) => {
        if (typeof line !== "string" || !line.includes("PRIVATEPAY_CHECKOUT_RETRYABLE_CONFLICT")) return;
        conflictLog = JSON.parse(line);
      };
      const failed = await request("/api/privatepay/x402", "POST", input);
      assert.equal(failed.statusCode, 409);
      assert.doesNotMatch(failed.body, /PAYMENT_ORDER_CONFLICT/);
    } finally {
      console.error = originalConsoleError;
    }
    assert.equal(conflictLog?.providerErrorCode, "PAYMENT_ORDER_CONFLICT");
    assert.equal(conflictLog?.providerStatus, 409);
    const retry = await request("/api/privatepay/x402", "POST", { ...input, payment_id: paymentIds[0] });
    assert.equal(retry.statusCode, 402);
    assert.equal(JSON.parse(retry.body).payment_id, paymentIds[2]);
    assert.equal(checkoutCreates, 3);
    assert.notEqual(externalReferences[0], externalReferences[1]);
    assert.notEqual(externalReferences[1], externalReferences[2]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic PrivatePAY returns a receipt if payment settles while its challenge is being created", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutCreates = 0;
  let checkoutRequest;
  const storage = new MemoryStore();
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutCreates += 1;
      checkoutRequest = JSON.parse(init.body || "{}");
      return new Response(JSON.stringify({ id: "d".repeat(64), status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith(`/v1/x402/payments/${"d".repeat(64)}/pay`)) {
      const paymentResponse = {
        success: true,
        transaction: `privatepay:${"e".repeat(32)}`,
        extensions: { pdao_fee: { required: false, status: "not_required" } },
      };
      for (const [key, record] of storage.map("Payments")) {
        if (record.payment_id === "d".repeat(64)) await storage.put("Payments", key, { ...record, state: "paid", payment_response: paymentResponse });
      }
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "1000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: "d".repeat(64), payer: checkoutRequest.payer, merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource }, accepts: [accepted] }) } });
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests({ storage });
    const response = await request("/api/privatepay/x402", "POST", {
      payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
      resource: "https://agents.example/api/paid-during-challenge",
      provider_id: "provider-1",
      amount_base_units: "1000",
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = JSON.parse(response.body);
    assert.equal(body.status, "paid");
    assert.equal(body.payment_response.transaction, `privatepay:${"e".repeat(32)}`);
    assert.deepEqual(body.pdao_fee, { required: false, status: "not_required" });
    assert.equal(checkoutCreates, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic PrivatePAY x402 resumes a pending checkout by payment id", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutCreates = 0;
  let challengeRequests = 0;
  let checkoutPayment;
  let checkoutRequest;
  const storage = new MemoryStore();
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/payments")) {
      checkoutCreates += 1;
      checkoutRequest = JSON.parse(init.body || "{}");
      checkoutPayment = "c".repeat(64);
      return new Response(JSON.stringify({ id: checkoutPayment, status: "pending" }), { status: 202, headers: { "content-type": "application/json", "retry-after": "1" } });
    }
    if (target.endsWith(`/v1/x402/payments/${checkoutPayment}/pay`)) {
      challengeRequests += 1;
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "1000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId: checkoutPayment, payer: checkoutRequest.payer, merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource }, accepts: [accepted] }) } });
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests({ storage });
    const input = { payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", resource: "https://agents.example/api/resume", provider_id: "provider-1", amount_base_units: "1000" };
    const first = await request("/api/privatepay/x402", "POST", input);
    assert.equal(first.statusCode, 202);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.payment_id, checkoutPayment);

    const originalKeys = [...storage.map("Payments").entries()]
      .filter(([, record]) => record.payment_id === checkoutPayment)
      .map(([key]) => key);
    assert.equal(originalKeys.length, 2);
    for (const key of originalKeys) {
      const record = await storage.get("Payments", key);
      await storage.put("Payments", key, { ...record, state: "settlement_pending", retry_after_seconds: 3, checkout_expires_at: new Date(Date.now() - 1000).toISOString() });
    }
    const retryAfterExpiry = await request("/api/privatepay/x402", "POST", input);
    assert.equal(retryAfterExpiry.statusCode, 202);
    assert.equal(JSON.parse(retryAfterExpiry.body).payment_id, checkoutPayment);
    assert.equal(JSON.parse(retryAfterExpiry.body).status, "pending");
    assert.equal(checkoutCreates, 1);
    assert.equal(challengeRequests, 0);

    for (const key of originalKeys) {
      const record = await storage.get("Payments", key);
      await storage.put("Payments", key, { ...record, state: "payment_required", checkout_expires_at: new Date(Date.now() + 60_000).toISOString() });
    }
    const resumed = await request("/api/privatepay/x402", "POST", { ...input, payment_id: checkoutPayment });
    assert.equal(resumed.statusCode, 402);
    assert.equal(JSON.parse(resumed.body).payment_id, checkoutPayment);
    const resumedWithoutId = await request("/api/privatepay/x402", "POST", input);
    assert.equal(resumedWithoutId.statusCode, 402);
    assert.equal(JSON.parse(resumedWithoutId.body).payment_id, checkoutPayment);
    const foreign = await request("/api/privatepay/x402", "POST", { ...input, payment_id: "e".repeat(64) });
    assert.equal(foreign.statusCode, 409);
    assert.equal(checkoutCreates, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic PrivatePAY x402 isolates checkout bindings per payer", async () => {
  const originalFetch = globalThis.fetch;
  let checkoutCreates = 0;
  let checkoutRequest;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const payload = JSON.parse(init.body || "{}");
    if (target.endsWith("/v1/payments")) {
      checkoutCreates += 1;
      checkoutRequest = payload;
      const paymentId = ["f", "e"][checkoutCreates - 1].repeat(64);
      return new Response(JSON.stringify({ id: paymentId, status: "created" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/v1/x402/payments/") && target.endsWith("/pay")) {
      const paymentId = target.split("/v1/x402/payments/")[1].split("/")[0];
      const accepted = {
        scheme: "exact-magicblock",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "1000",
        payTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
        maxTimeoutSeconds: 60,
        extra: { paymentId, payer: paymentId === "f".repeat(64) ? "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6" : "H2qTahnGPy83GZ3H29eHk5sG6bGZLPRATUPvVKfCrqsi", merchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL", resource: checkoutRequest.resource, cluster: "mainnet-private", settlement: "ephemeral-rollup", transaction: "AQID" },
      };
      return new Response(JSON.stringify({}), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: checkoutRequest.resource }, accepts: [accepted] }) } });
    }
    throw new Error(`unexpected fixture request: ${target}`);
  };
  try {
    resetForTests();
    const firstInput = { payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6", resource: "https://agents.example/api/per-payer", provider_id: "provider-1", amount_base_units: "1000" };
    const secondInput = { ...firstInput, payer: "H2qTahnGPy83GZ3H29eHk5sG6bGZLPRATUPvVKfCrqsi" };
    const first = await request("/api/privatepay/x402", "POST", firstInput);
    const second = await request("/api/privatepay/x402", "POST", secondInput);
    assert.equal(first.statusCode, 402);
    assert.equal(second.statusCode, 402);
    assert.notEqual(JSON.parse(first.body).payment_id, JSON.parse(second.body).payment_id);
    assert.equal(checkoutCreates, 2);
    const firstRetry = await request("/api/privatepay/x402", "POST", firstInput);
    assert.equal(firstRetry.statusCode, 402);
    assert.equal(checkoutCreates, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
