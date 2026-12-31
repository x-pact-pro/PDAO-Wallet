import test from "node:test";
import assert from "node:assert/strict";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { assertPrivatePayPaymentPayload, auditPrivatePayTrace, auditPreparedPrivatePayTransfer, buildPrivatePayPdaoFeeTransaction, createPrivatePayChallenge, createPrivatePayCheckout, createPrivatePayPaymentLinkCheckout, createPrivatePayRequirements, decodePrivatePaySignature, preparePrivatePayDeposit, preparePrivatePayTransfer, preparePrivatePayWithdrawal, privatePayFacilitatorRequest, privatePayMagicBlockFacilitatorRequest, privatePayStatus, probePrivatePayMerchantDelegation, probePrivatePayRail, probePrivatePayStealthHandle, publicPrivatePayFacilitatorResult, requestPrivatePayCheckoutChallenge } from "../src/privatepay.mjs";
import { assertPrivatePayNetworkAdapter } from "../src/privatepay-networks.mjs";

const TEST_CONFIDENTIAL_MINT = new PublicKey(new Uint8Array(32).fill(7)).toBase58();
const TEST_TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TEST_REQUEST_ID = "pp_0123456789abcdef0123456789abcdef";
const TEST_PROVIDER_COMMITMENT = "a".repeat(64);
const TEST_PAYER = new PublicKey(new Uint8Array(32).fill(8)).toBase58();
const TEST_PAYMENT_ID = "c".repeat(64);
const MAGICBLOCK_TEE_VALIDATOR = "MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo";

function magicBlockCheckoutConfig(overrides = {}) {
  return {
    privatePayEnabled: true,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayFacilitatorUrl: "https://payments.example",
    privatePayFacilitatorApiKey: "merchant-api-key-fixture",
    privatePayProviderUrl: "https://payments.example",
    privatePayMerchantId: "merchant-fixture",
    privatePayMerchantCheckoutEnabled: true,
    privatePayConformanceVerified: true,
    privatePayMainnetVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: true,
    privatePayE2eVerified: true,
    privatePayPublicTraceVerified: true,
    privatePayProviderMetadataDisclosureVerified: true,
    privatePayMerchantAccountsDelegated: true,
    privatePayTreasurySplitVerified: true,
    privatePayConfidentialMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    privatePayProviderHandle: "provider-handle-fixture",
    privatePayProviderHandleVerified: true,
    privatePayPaymentIngress: new PublicKey(new Uint8Array(32).fill(6)).toBase58(),
    ...overrides,
  };
}

function response(status, payload, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name] || headers[name.toLowerCase()] || null },
    async json() { return payload; },
  };
}

function validFacilitatorPayload() {
  const accepted = {
    scheme: "privatepay",
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: TEST_CONFIDENTIAL_MINT,
    amount: "1000",
    payTo: "privatepay:test-provider",
    maxTimeoutSeconds: 300,
    extra: { request_id: TEST_REQUEST_ID, provider_commitment: TEST_PROVIDER_COMMITMENT },
  };
  return {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: "api://example" },
      accepted,
      payload: {
        signature: "fixture-signature",
        request_id: TEST_REQUEST_ID,
        provider_commitment: TEST_PROVIDER_COMMITMENT,
        amount_commitment: "b".repeat(64),
      },
    },
    paymentRequirements: accepted,
  };
}

test("PrivatePAY is fail-closed without a reviewed privacy rail", async () => {
  const config = { privatePayEnabled: false };
  const status = privatePayStatus(config);
  assert.equal(status.status, "not_ready");
  assert.equal(status.enabled, false);
  assert.deepEqual(status.supported_payment_networks, ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
  assert.equal(status.network_scope, "solana_only_pending_independent_multichain_conformance");
  assert.ok(status.activation_blockers.includes("privacy rail is not configured"));
  await assert.rejects(
    () => createPrivatePayChallenge(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000" }),
    (error) => error.code === "PRIVATEPAY_NOT_READY" && error.statusCode === 503,
  );
});

test("PrivatePAY exposes Base and Robinhood identities without enabling unverified rails", () => {
  const status = privatePayStatus({ privatePayNetwork: "base", privatePayEnabled: false });
  assert.equal(status.network_matrix.base.caip2, "eip155:8453");
  assert.equal(status.network_matrix.base.activation_status, "adapter_contract_only");
  assert.equal(status.network_matrix.robinhood.caip2, "eip155:4663");
  assert.throws(() => assertPrivatePayNetworkAdapter({ privatePayNetwork: "base" }), (error) => error.code === "PRIVATEPAY_NETWORK_RAIL_UNVERIFIED");
  assert.throws(() => assertPrivatePayNetworkAdapter({ privatePayNetwork: "robinhood" }), (error) => error.code === "PRIVATEPAY_NETWORK_RAIL_UNVERIFIED");
});

test("PrivatePAY status exposes one activation-gated buyer checkout path", () => {
  const status = privatePayStatus(magicBlockCheckoutConfig({ privatePayEnabled: false }));
  assert.deepEqual(status.payment_link_buyer_checkout, {
    supported: true,
    route: "/api/privatepay/x402/checkout",
    phase: "buyer",
    requires_idempotency_key: true,
    idempotency_key_format: "uuidv4",
    funded_execution: "activation_gated",
  });
});

test("PrivatePAY status reports funded checkout only when all payment gates pass", async () => {
  const config = magicBlockCheckoutConfig({ privatePayMerchantId: TEST_PAYER });
  const staticStatus = privatePayStatus(config);
  assert.equal(staticStatus.enabled, true);
  assert.equal(staticStatus.payment_link_buyer_checkout.funded_execution, "enabled");

  const liveStatus = await probePrivatePayRail(config, async (url) => {
    const target = String(url);
    if (target.endsWith("/health")) return response(200, { status: "ok" });
    if (target.endsWith("/v1/x402/supported")) {
      return response(200, {
        kinds: [{
          x402Version: 2,
          scheme: "exact-magicblock",
          network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          extra: { cluster: "mainnet-private" },
        }],
      });
    }
    if (target.includes("/v1/spl/stealth-pool")) return response(200, { exists: true });
    if (target.includes("/v1/spl/balance")) {
      return response(200, {
        delegation: { status: "delegated", validator: MAGICBLOCK_TEE_VALIDATOR },
        location: "base",
      });
    }
    throw new Error(`unexpected provider probe ${url}`);
  });
  assert.equal(liveStatus.operational, true);
  assert.equal(liveStatus.payment_link_buyer_checkout.funded_execution, "enabled");

  const unavailableStatus = await probePrivatePayRail(config, async (url) => {
    const target = String(url);
    if (target.endsWith("/health")) return response(503, {});
    if (target.endsWith("/v1/x402/supported")) return response(503, {});
    if (target.includes("/v1/spl/stealth-pool")) return response(200, { exists: true });
    if (target.includes("/v1/spl/balance")) {
      return response(200, {
        delegation: { status: "delegated", validator: MAGICBLOCK_TEE_VALIDATOR },
        location: "base",
      });
    }
    throw new Error(`unexpected provider probe ${url}`);
  });
  assert.equal(unavailableStatus.operational, false);
  assert.equal(unavailableStatus.payment_link_buyer_checkout.funded_execution, "activation_gated");
});

test("MagicBlock merchant checkout follows the official payments contract", async () => {
  const calls = [];
  const result = await createPrivatePayCheckout(magicBlockCheckoutConfig(), {
    payer: TEST_PAYER,
    amount_base_units: "1000",
    resource: "https://agents.example/api/service/verify",
    external_reference: "job_fixture_1",
  }, async (url, options) => {
    calls.push({ url, options });
    return response(201, {
      id: TEST_PAYMENT_ID,
      status: "created",
      expiresAt: "2026-10-21T12:00:00.000Z",
      externalReference: "job_fixture_1",
      cluster: "mainnet-private",
      resource: "https://agents.example/api/service/verify",
    });
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://payments.example/v1/payments");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.authorization, "Bearer merchant-api-key-fixture");
  assert.equal(calls[0].options.headers["X-Merchant-Id"], "merchant-fixture");
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual({ amount: body.amount, cluster: body.cluster, payer: body.payer, externalReference: body.externalReference }, {
    amount: "1000", cluster: "mainnet-private", payer: TEST_PAYER, externalReference: "job_fixture_1",
  });
  assert.match(body.requestHash, /^[a-f0-9]{64}$/);
  assert.equal(result.payment_id, TEST_PAYMENT_ID);
  assert.doesNotMatch(JSON.stringify(result), /merchant-api-key-fixture|payer/);
});

test("MagicBlock checkout trims payer before its delegation preflight", async () => {
  const calls = [];
  await assert.rejects(
    createPrivatePayCheckout(magicBlockCheckoutConfig(), {
      payer: ` ${TEST_PAYER} `,
      amount_base_units: "1000",
      resource: "https://agents.example/api/service/verify",
      external_reference: "job_fixture_trimmed_payer",
    }, async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v1/spl/balance?")) {
        assert.equal(new URL(target).searchParams.get("address"), TEST_PAYER);
        return response(200, { delegation: { status: "undelegated" } });
      }
      throw new Error("provider checkout must not be reached after an undelegated payer");
    }, { preflightPayerDelegation: true }),
    (error) => error.code === "PRIVATEPAY_PAYER_DELEGATION_REQUIRED" && error.statusCode === 422,
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/v1\/spl\/balance\?/);
});

test("MagicBlock checkout writes the Quotes table's id partition key", async () => {
  const originalTable = process.env.AGENT_EXCHANGE_QUOTES_TABLE;
  const originalSend = DynamoDBClient.prototype.send;
  const commands = [];
  process.env.AGENT_EXCHANGE_QUOTES_TABLE = "fixture-quotes";
  DynamoDBClient.prototype.send = async function (command) {
    commands.push(command);
    return {};
  };
  try {
    const result = await createPrivatePayCheckout(magicBlockCheckoutConfig(), {
      payer: TEST_PAYER,
      amount_base_units: "1000",
      resource: "https://agents.example/api/service/verify",
      external_reference: "job_fixture_dynamodb_key",
    }, async () => response(201, { id: TEST_PAYMENT_ID, status: "created" }));
    assert.equal(result.payment_id, TEST_PAYMENT_ID);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].input.TableName, "fixture-quotes");
    assert.deepEqual(commands[0].input.Item.id, { S: TEST_PAYMENT_ID });
    assert.deepEqual(commands[0].input.Item.quoteId, { S: TEST_PAYMENT_ID });
    assert.equal(commands[0].input.Item.createdAt.S.length > 0, true);
  } finally {
    DynamoDBClient.prototype.send = originalSend;
    if (originalTable === undefined) delete process.env.AGENT_EXCHANGE_QUOTES_TABLE;
    else process.env.AGENT_EXCHANGE_QUOTES_TABLE = originalTable;
  }
});

test("MagicBlock checkout create is attempted once when its response is uncertain", async () => {
  let calls = 0;
  await assert.rejects(createPrivatePayCheckout(magicBlockCheckoutConfig(), {
    payer: TEST_PAYER,
    amount_base_units: "1000",
    resource: "https://agents.example/api/service/verify",
    external_reference: "job_uncertain_create",
  }, async () => {
    calls += 1;
    throw new Error("connection reset after request dispatch");
  }), (error) => error.code === "PRIVATEPAY_PROVIDER_UNAVAILABLE" && error.statusCode === 503);
  assert.equal(calls, 1);
});

test("MagicBlock merchant checkout rejects the merchant wallet as payer before the provider call", async () => {
  let providerCalled = false;
  await assert.rejects(
    createPrivatePayCheckout(magicBlockCheckoutConfig({ privatePayMerchantId: TEST_PAYER }), {
      payer: TEST_PAYER,
      amount_base_units: "1000",
      resource: "https://agents.example/api/service/verify",
      external_reference: "job_same_payer_merchant",
    }, async () => {
      providerCalled = true;
      return response(200, { id: TEST_PAYMENT_ID, status: "created" });
    }),
    (error) => error.code === "PRIVATEPAY_PAYER_EQUALS_MERCHANT" && error.statusCode === 400,
  );
  assert.equal(providerCalled, false);
});

test("MagicBlock payment-link buyer checkout binds UUIDv4 idempotency to the provider header", async () => {
  const calls = [];
  const idempotencyKey = "550e8400-e29b-41d4-a716-446655440000";
  const linkId = "a".repeat(64);
  const result = await createPrivatePayPaymentLinkCheckout(magicBlockCheckoutConfig(), {
    merchant_id: TEST_PAYER,
    link_id: linkId,
    payer: TEST_PAYER,
    idempotency_key: idempotencyKey,
  }, async (url, options) => {
    calls.push({ url, options });
    return response(202, { checkoutId: TEST_PAYMENT_ID, status: "pending" });
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://payments.example/v1/payment-links/${TEST_PAYER}/${linkId}/checkouts`);
  assert.equal(calls[0].options.headers["idempotency-key"], idempotencyKey);
  assert.equal(calls[0].options.headers["X-Merchant-Id"], TEST_PAYER);
  assert.deepEqual(JSON.parse(calls[0].options.body), { payer: TEST_PAYER });
  assert.equal(result.status, "pending");
  assert.equal(result.provider_status, 202);
  assert.equal(result.checkoutId, TEST_PAYMENT_ID);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(idempotencyKey));
});

test("MagicBlock merchant checkout accepts the provider's nested payment response", async () => {
  const result = await createPrivatePayCheckout(magicBlockCheckoutConfig(), {
    payer: TEST_PAYER,
    amount_base_units: "1000",
    resource: "https://agents.example/api/service/verify",
    external_reference: "job_fixture_nested",
  }, async () => response(200, {
    accessToken: "redacted-by-test",
    payment: {
      id: TEST_PAYMENT_ID,
      status: "created",
      expiresAt: "2026-10-21T12:00:00.000Z",
      externalReference: "job_fixture_nested",
      cluster: "mainnet-private",
      resource: "https://agents.example/api/service/verify",
    },
    paymentUrls: {},
  }));
  assert.equal(result.payment_id, TEST_PAYMENT_ID);
  assert.equal(result.status, "created");
  assert.equal(result.cluster, "mainnet-private");
  assert.doesNotMatch(JSON.stringify(result), /accessToken|redacted-by-test|payer/);
});

test("MagicBlock merchant adapter preserves documented provider status classes", async () => {
  for (const [providerStatus, expectedStatus] of [[202, 202], [400, 400], [401, 401], [409, 409], [500, 503], [503, 503]]) {
    const request = createPrivatePayCheckout(magicBlockCheckoutConfig(), {
        payer: TEST_PAYER,
        amount_base_units: "1000",
        resource: "https://agents.example/api/service/verify",
        external_reference: `job_status_${providerStatus}`,
      }, async () => response(providerStatus, providerStatus === 202 ? { id: TEST_PAYMENT_ID, status: "pending" } : { error: { code: "fixture" } }));
    if (providerStatus === 202) {
      const pending = await request;
      assert.deepEqual({ status: pending.status, provider_status: pending.provider_status, payment_id: pending.payment_id }, { status: "pending", provider_status: expectedStatus, payment_id: TEST_PAYMENT_ID });
      continue;
    }
    await assert.rejects(request, (error) => error.code === "PRIVATEPAY_CHECKOUT_REJECTED"
      && error.statusCode === expectedStatus
      && error.provider_status === providerStatus);
  }
});

test("MagicBlock provider conflict exposes only a bounded diagnostic code", async () => {
  const config = magicBlockCheckoutConfig();
  const request = {
    payer: TEST_PAYER,
    amount_base_units: "1000",
    resource: "https://agents.example/api/service/verify",
    external_reference: "diagnostic-409",
  };
  await assert.rejects(
    createPrivatePayCheckout(config, request, async () => response(409, {
      error: { code: "order_conflict", message: "private provider details must not leak" },
      accessToken: "secret-fixture",
    })),
    (error) => error.code === "PRIVATEPAY_CHECKOUT_REJECTED"
      && error.statusCode === 409
      && error.provider_status === 409
      && error.provider_error_code === "order_conflict"
      && !JSON.stringify({ message: error.message, code: error.code, diagnostic: error.provider_error_code }).includes("secret-fixture"),
  );
  await assert.rejects(
    requestPrivatePayCheckoutChallenge(config, { payment_id: TEST_PAYMENT_ID }, async () =>
      response(409, { error: { code: "invalid value containing secrets and spaces" } })),
    (error) => error.code === "PRIVATEPAY_CHALLENGE_REJECTED"
      && error.provider_error_code === null
      && error.statusCode === 409,
  );
});

test("MagicBlock checkout challenge preserves pending status without requiring a header", async () => {
  const result = await requestPrivatePayCheckoutChallenge(magicBlockCheckoutConfig(), { payment_id: TEST_PAYMENT_ID }, async () => response(202, { status: "pending" }));
  assert.deepEqual(result, { payment_id: TEST_PAYMENT_ID, status: "pending", provider_status: 202, retry_after_seconds: 2 });
});

test("MagicBlock checkout challenge returns the provider PAYMENT-REQUIRED header without signing", async () => {
  const calls = [];
  const header = "eyJ4NDAyVmVyc2lvbiI6Mn0=";
  const result = await requestPrivatePayCheckoutChallenge(magicBlockCheckoutConfig(), { payment_id: TEST_PAYMENT_ID }, async (url, options) => {
    calls.push({ url, options });
    return response(402, {}, { "PAYMENT-REQUIRED": header });
  });
  assert.equal(calls[0].url, `https://payments.example/v1/x402/payments/${TEST_PAYMENT_ID}/pay`);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers["X-Merchant-Id"], "merchant-fixture");
  assert.deepEqual(result, { payment_id: TEST_PAYMENT_ID, status: "payment_required", payment_required_header: header });
  assert.doesNotMatch(JSON.stringify(result), /privateKey|signature|transaction/);
});

test("MagicBlock checkout challenge retries transient provider outages", async () => {
  const calls = [];
  const header = "eyJ4NDAyVmVyc2lvbiI6Mn0=";
  const result = await requestPrivatePayCheckoutChallenge(magicBlockCheckoutConfig(), { payment_id: TEST_PAYMENT_ID }, async (url) => {
    calls.push(url);
    return calls.length === 1
      ? response(503, { error: { code: "temporary_unavailable" } })
      : response(402, {}, { "PAYMENT-REQUIRED": header });
  });
  assert.equal(calls.length, 2);
  assert.equal(result.status, "payment_required");
  assert.equal(result.payment_required_header, header);
});

test("MagicBlock transient challenge failure exposes a bounded retry hint", async () => {
  let calls = 0;
  await assert.rejects(
    requestPrivatePayCheckoutChallenge(magicBlockCheckoutConfig(), { payment_id: TEST_PAYMENT_ID }, async () => {
      calls += 1;
      return response(503, { error: { code: "temporary_unavailable" } });
    }),
    (error) => error.code === "PRIVATEPAY_CHALLENGE_REJECTED"
      && error.statusCode === 503
      && error.retryAfterSeconds === 2
      && calls === 3,
  );
});

test("MagicBlock SPL builder preserves documented 403 and 422 provider statuses", async () => {
  for (const [providerStatus, expectedStatus] of [[403, 403], [422, 422], [500, 503]]) {
    await assert.rejects(
      preparePrivatePayTransfer(magicBlockCheckoutConfig({ privatePayRequireGasless: false }), {
        payer: TEST_PAYER,
        request_id: TEST_REQUEST_ID,
        amount_base_units: "1000",
        gasless: false,
      }, async () => response(providerStatus, { error: { code: "fixture" } })),
      (error) => error.code === "PRIVATEPAY_PROVIDER_REJECTED"
        && error.statusCode === expectedStatus
        && error.provider_status === providerStatus,
    );
  }
});

test("MagicBlock facilitator exposes 202 verify and settle as pending", async () => {
  const accepted = {
    scheme: "exact-magicblock",
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    amount: "1000",
    payTo: TEST_PROVIDER_COMMITMENT.slice(0, 44),
    extra: { paymentId: TEST_PAYMENT_ID, cluster: "mainnet-private", settlement: "ephemeral-rollup" },
  };
  const payload = { x402Version: 2, accepted, payload: { transaction: "AQ==" } };
  for (const operation of ["verify", "settle"]) {
    const result = await privatePayMagicBlockFacilitatorRequest(magicBlockCheckoutConfig(), operation, payload, async () => response(202, { status: "pending" }));
    assert.deepEqual({ status: result.status, provider_status: result.provider_status, payment_id: result.payment_id }, { status: "pending", provider_status: 202, payment_id: TEST_PAYMENT_ID });
  }
});

test("MagicBlock merchant checkout never calls the provider while its explicit gate is off", async () => {
  let called = false;
  await assert.rejects(
    createPrivatePayCheckout(magicBlockCheckoutConfig({ privatePayMerchantCheckoutEnabled: false }), { payer: TEST_PAYER, amount_base_units: "1000", resource: "https://agents.example/api/service", external_reference: "job_fixture_2" }, async () => { called = true; }, { preflightPayerDelegation: true }),
    (error) => error.code === "PRIVATEPAY_CHECKOUT_DISABLED" && error.statusCode === 503,
  );
  assert.equal(called, false);
});

test("MagicBlock merchant checkout rejects non-HTTPS resources before the provider call", async () => {
  let called = false;
  await assert.rejects(
    createPrivatePayCheckout(magicBlockCheckoutConfig(), {
      payer: TEST_PAYER,
      amount_base_units: "1000",
      resource: "api://service",
      external_reference: "job_fixture_invalid_resource",
    }, async () => { called = true; }),
    (error) => error.code === "PRIVATEPAY_INVALID_RESOURCE" && error.statusCode === 400,
  );
  assert.equal(called, false);
});

test("PrivatePAY rejects ordinary public USDC as the confidential asset", () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "reviewed-private-rail",
    privatePayFacilitatorUrl: "https://facilitator.example/",
    privatePayConfidentialMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  };
  const status = privatePayStatus(config);
  assert.equal(status.enabled, false);
  assert.equal(status.confidential_mint_configured, false);
  assert.ok(status.activation_blockers.includes("ordinary public USDC cannot be used as the confidential payment asset"));
});

test("PrivatePAY challenge has commitments only and no payment metadata", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "token-2022-confidential-balances",
    privatePayFacilitatorUrl: "https://facilitator.example/",
    privatePayConformanceVerified: true,
    privatePayMainnetVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: true,
    privatePayE2eVerified: true,
    privatePayPublicTraceVerified: true,
    privatePayProviderMetadataDisclosureVerified: true,
    privatePayMerchantAccountsDelegated: true,
    privatePayTreasurySplitVerified: true,
    privatePayPdaoGateEnabled: false,
    privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
  };
  const result = await createPrivatePayChallenge(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000", nonce: "n1" });
  assert.equal(result.x402Version, 2);
  assert.equal(result.scheme, "privatepay");
  assert.deepEqual(result.supported_payment_networks, ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
  assert.equal(result.network_scope, "solana_only_pending_independent_multichain_conformance");
  assert.match(result.request_id, /^pp_[a-f0-9]{32}$/);
  assert.equal(result.resource_commitment.length, 35);
  assert.equal(result.provider_commitment.length, 64);
  assert.equal(result.amount_base_units, "1000");
  const requirements = await createPrivatePayRequirements(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000", nonce: "n1" });
  assert.equal(requirements.requirements.accepts[0].scheme, "privatepay");
  assert.equal(decodePaymentRequiredHeader(requirements.header).accepts[0].amount, "1000");
  const sameRetry = await createPrivatePayRequirements(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000", nonce: "n1" });
  const nextPayment = await createPrivatePayRequirements(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000", nonce: "n2" });
  assert.equal(sameRetry.requirements.accepts[0].extra.paymentId, requirements.requirements.accepts[0].extra.paymentId);
  assert.notEqual(nextPayment.requirements.accepts[0].extra.paymentId, requirements.requirements.accepts[0].extra.paymentId);
  for (const key of [
    "payer", "recipient", "amount", "fee_payer", "payment_signature", "purchase_description",
    "deposit_signature", "withdrawal_signature", "deposit_at", "withdrawal_at", "network_fee",
    "fee_payer_address", "payer_address", "recipient_address",
  ]) assert.equal(Object.hasOwn(result, key), false);
  const publicJson = JSON.stringify({ result, requirements });
  for (const forbidden of ["deposit_signature", "withdrawal_signature", "fee_payer_address", "payer_address", "recipient_address", "network_fee"]) {
    assert.equal(publicJson.includes(forbidden), false);
  }
});

test("PrivatePAY rejects malformed payment signatures before any settlement", () => {
  assert.throws(() => decodePrivatePaySignature("not-base64"), (error) => error.code === "PRIVATEPAY_INVALID_PAYMENT_HEADER");
});

test("PrivatePAY binds the proof and rejects public payer metadata", () => {
  const payload = validFacilitatorPayload();
  assert.equal(assertPrivatePayPaymentPayload(payload), true);
  payload.paymentPayload.payload.payer = "public-payer-address";
  assert.throws(() => assertPrivatePayPaymentPayload(payload), (error) => error.code === "PRIVATEPAY_PUBLIC_METADATA");
});

test("PrivatePAY rejects a PaymentRequired wrapper in facilitator requests", () => {
  const payload = validFacilitatorPayload();
  payload.paymentRequirements = {
    x402Version: 2,
    resource: { url: "api://example" },
    accepts: [payload.paymentRequirements],
  };
  assert.throws(() => assertPrivatePayPaymentPayload(payload), (error) => error.code === "PRIVATEPAY_INVALID_FACILITATOR_PAYLOAD");
});

test("PrivatePAY binds the accepted destination to the quoted payTo", () => {
  const payload = validFacilitatorPayload();
  payload.paymentPayload.accepted = { ...payload.paymentPayload.accepted, payTo: "privatepay:attacker" };
  assert.throws(() => assertPrivatePayPaymentPayload(payload), (error) => error.code === "PRIVATEPAY_PAYMENT_MISMATCH");
});

test("PrivatePAY facilitator responses redact public settlement metadata", () => {
  const result = publicPrivatePayFacilitatorResult("settle", {
    success: true,
    transaction: "raw-chain-transaction",
    payer: "public-payer",
    amount: "1000",
    feePayer: "public-fee-payer",
  }, TEST_REQUEST_ID);
  assert.equal(result.success, true);
  assert.match(result.transaction, /^privatepay:[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(result), /raw-chain-transaction|public-payer|1000|feePayer/);
});

test("MagicBlock payment binds cluster and settlement mode to the quote", () => {
  const accepted = {
    scheme: "exact-magicblock",
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    amount: "1000",
    payTo: "So11111111111111111111111111111111111111112",
    maxTimeoutSeconds: 300,
    extra: { request_id: TEST_REQUEST_ID, paymentId: TEST_PAYMENT_ID, cluster: "mainnet-private", settlement: "ephemeral-rollup" },
  };
  const payload = {
    x402Version: 2,
    paymentPayload: { x402Version: 2, accepted, payload: { paymentId: TEST_PAYMENT_ID, transaction: "AQ==" } },
    paymentRequirements: accepted,
  };
  assert.equal(assertPrivatePayPaymentPayload(payload), true);
  payload.paymentPayload.payload = { transaction: "AQ==" };
  assert.throws(() => assertPrivatePayPaymentPayload(payload), (error) => error.code === "PRIVATEPAY_INVALID_PAYMENT_PROOF");
  payload.paymentPayload.payload = { paymentId: TEST_PAYMENT_ID, transaction: "AQ==" };
  payload.paymentPayload.accepted = { ...accepted, extra: { ...accepted.extra, cluster: "mainnet-beta" } };
  assert.throws(() => assertPrivatePayPaymentPayload(payload), (error) => error.code === "PRIVATEPAY_PAYMENT_MISMATCH");
});

test("MagicBlock payment binds checkout identity fields and timeout to the original quote", () => {
  const accepted = {
    scheme: "exact-magicblock",
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    amount: "1000",
    payTo: "So11111111111111111111111111111111111111112",
    maxTimeoutSeconds: 300,
    extra: {
      request_id: TEST_REQUEST_ID,
      paymentId: TEST_PAYMENT_ID,
      payer: TEST_PAYER,
      merchantId: "So11111111111111111111111111111111111111112",
      resource: "https://agents.example/api/privatepay",
      cluster: "mainnet-private",
      settlement: "ephemeral-rollup",
      paymentFlow: "upfront",
      transaction: "AQID",
    },
  };
  const base = {
    x402Version: 2,
    paymentPayload: { x402Version: 2, accepted, payload: { paymentId: TEST_PAYMENT_ID, transaction: "AQ==" } },
    paymentRequirements: accepted,
  };
  assert.equal(assertPrivatePayPaymentPayload(base), true);

  for (const [field, value] of [
    ["paymentId", "d".repeat(64)],
    ["payer", new PublicKey(new Uint8Array(32).fill(9)).toBase58()],
    ["merchantId", TEST_PAYER],
    ["resource", "https://agents.example/api/other"],
    ["paymentFlow", "deferred"],
    ["transaction", "BAUG"],
  ]) {
    const candidate = structuredClone(base);
    candidate.paymentRequirements = {
      ...accepted,
      extra: { ...accepted.extra, [field]: value },
    };
    assert.throws(() => assertPrivatePayPaymentPayload(candidate), (error) => error.code === "PRIVATEPAY_PAYMENT_MISMATCH");
  }

  const timeoutMismatch = structuredClone(base);
  timeoutMismatch.paymentRequirements = { ...accepted, maxTimeoutSeconds: 301 };
  assert.throws(() => assertPrivatePayPaymentPayload(timeoutMismatch), (error) => error.code === "PRIVATEPAY_PAYMENT_MISMATCH");
});

test("PrivatePAY remains fail-closed when x402 conformance is not verified", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "reviewed-private-rail",
    privatePayFacilitatorUrl: "https://facilitator.example/",
    privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
    privatePayConformanceVerified: false,
  };
  const status = privatePayStatus(config);
  assert.equal(status.conformance_verified, false);
  assert.equal(status.enabled, false);
  await assert.rejects(
    () => createPrivatePayRequirements(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000" }),
    (error) => error.code === "PRIVATEPAY_NOT_READY" && error.statusCode === 503,
  );
});

test("PrivatePAY requirements honor live rail readiness over stale activation flags", async () => {
  const config = magicBlockCheckoutConfig();
  const liveStatus = {
    ...privatePayStatus(config),
    status: "not_ready",
    enabled: false,
    operational: false,
    merchant_accounts_delegated: false,
    activation_blockers: ["MagicBlock merchant payment accounts are not currently delegated to the selected validator"],
  };
  await assert.rejects(
    () => createPrivatePayRequirements(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000" }, liveStatus),
    (error) => error.code === "PRIVATEPAY_NOT_READY" && error.statusCode === 503 && error.status.activation_blockers.length === 1,
  );
});

test("PrivatePAY rejects a rail that has not independently passed Mainnet conformance", () => {
  const status = privatePayStatus({
    privatePayEnabled: true,
    privatePayPrivacyRail: "experimental-rail",
    privatePayFacilitatorUrl: "https://facilitator.example/",
    privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
    privatePayConformanceVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: true,
    privatePayE2eVerified: true,
    privatePayPublicTraceVerified: true,
    privatePayProviderMetadataDisclosureVerified: true,
    privatePayMerchantAccountsDelegated: true,
    privatePayTreasurySplitVerified: true,
    privatePayMainnetVerified: false,
  });
  assert.equal(status.enabled, false);
  assert.ok(status.activation_blockers.includes("Mainnet privacy-rail conformance is not independently verified"));
});

test("PrivatePAY remains fail-closed until relationship, amount, timing, and E2E privacy evidence exist", () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "reviewed-private-rail",
    privatePayFacilitatorUrl: "https://facilitator.example/",
    privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
    privatePayConformanceVerified: true,
    privatePayMainnetVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: false,
    privatePayE2eVerified: false,
  };
  const status = privatePayStatus(config);
  assert.equal(status.conformance_verified, true);
  assert.equal(status.privacy_audit_verified, false);
  assert.equal(status.privacy_checks.public_trace, false);
  assert.equal(status.privacy_checks.e2e, false);
  assert.equal(status.enabled, false);
  assert.ok(status.activation_blockers.includes("public settlement trace evidence is missing"));
  assert.ok(status.activation_blockers.includes("funded deposit/private-transfer/withdrawal E2E evidence is missing"));
});

test("PrivatePAY facilitator adapter rejects verify and settle before making a network call", async () => {
  let calls = 0;
  const payload = validFacilitatorPayload();
  await assert.rejects(
    () => privatePayFacilitatorRequest({ privatePayEnabled: true, privatePayPrivacyRail: "rail", privatePayFacilitatorUrl: "https://facilitator.example", privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM }, "verify", payload, async () => { calls += 1; }),
    (error) => error.code === "PRIVATEPAY_NOT_READY" && error.statusCode === 503,
  );
  await assert.rejects(
    () => privatePayFacilitatorRequest({ privatePayEnabled: true, privatePayPrivacyRail: "rail", privatePayFacilitatorUrl: "https://facilitator.example", privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM }, "settle", payload, async () => { calls += 1; }),
    (error) => error.code === "PRIVATEPAY_NOT_READY" && error.statusCode === 503,
  );
  assert.equal(calls, 0);
});

test("PrivatePAY facilitator adapter forwards only after the explicit conformance gate", async () => {
  const seen = [];
  const payload = validFacilitatorPayload();
  const result = await privatePayFacilitatorRequest({ privatePayEnabled: true, privatePayConformanceVerified: true, privatePayMainnetVerified: true, privatePayRelationshipPrivacyVerified: true, privatePayAmountPrivacyVerified: true, privatePayTimingPrivacyVerified: true, privatePayE2eVerified: true, privatePayPublicTraceVerified: true, privatePayProviderMetadataDisclosureVerified: true, privatePayMerchantAccountsDelegated: true, privatePayTreasurySplitVerified: true, privatePayPrivacyRail: "rail", privatePayFacilitatorUrl: "https://facilitator.example/", privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM }, "verify", payload, async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, async json() { return { isValid: true }; } };
  });
  assert.deepEqual(result, { operation: "verify", isValid: true });
  assert.equal(seen[0].url, "https://facilitator.example/verify");
  assert.deepEqual(seen[0].body, payload);
});

test("public facilitator settlement preserves signed MagicBlock terms and provider outcomes", async () => {
  const accepted = {
    scheme: "exact-magicblock",
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: magicBlockCheckoutConfig().usdcMint,
    amount: "1000",
    payTo: TEST_PAYER,
    maxTimeoutSeconds: 300,
    extra: { paymentId: TEST_PAYMENT_ID, payer: TEST_PAYER, cluster: "mainnet-private", settlement: "ephemeral-rollup" },
  };
  const payload = {
    x402Version: 2,
    paymentPayload: { x402Version: 2, accepted, payload: { paymentId: TEST_PAYMENT_ID, transaction: "AQ==" } },
    paymentRequirements: accepted,
  };
  const config = magicBlockCheckoutConfig();
  for (const statusCode of [200, 202]) {
    const calls = [];
    const result = await privatePayFacilitatorRequest(config, "settle", payload, async (url, options) => {
      calls.push({ url, options });
      return response(statusCode, statusCode === 200 ? { success: true, transaction: "provider-signature" } : { status: "pending" });
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://payments.example/v1/x402/settle");
    assert.deepEqual(JSON.parse(calls[0].options.body), payload);
    assert.equal(calls[0].options.headers.authorization, "Bearer merchant-api-key-fixture");
    if (statusCode === 200) assert.equal(result.success, true);
    else assert.deepEqual({ status: result.status, provider_status: result.provider_status }, { status: "pending", provider_status: 202 });
  }
  let invalidCalls = 0;
  const changed = structuredClone(payload);
  changed.paymentPayload.accepted = { ...changed.paymentPayload.accepted, amount: "999" };
  await assert.rejects(
    () => privatePayFacilitatorRequest(config, "settle", changed, async () => { invalidCalls += 1; }),
    (error) => error.code === "PRIVATEPAY_PAYMENT_MISMATCH",
  );
  assert.equal(invalidCalls, 0);
});

test("PrivatePAY remains unavailable when the provider health or confidential mint check fails", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "token-2022-confidential-balances",
    privatePayFacilitatorUrl: "https://facilitator.example/",
    privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
    privatePayProviderUrl: "https://payments.example",
    privatePayCluster: "mainnet-beta",
  };
  const result = await probePrivatePayRail(config, async (url) => ({
    ok: url.endsWith("/health"),
    status: url.endsWith("/health") ? 200 : 500,
    async json() { return { initialized: false, kinds: [] }; },
  }));
  assert.equal(result.provider_health, "ok");
  assert.equal(result.mint_status, "http_500");
  assert.equal(result.facilitator_status, "http_500");
  assert.equal(result.operational, false);
  assert.equal(result.status, "not_ready");
});

test("PrivatePAY requires facilitator support for the exact custom scheme and network", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "token-2022-confidential-balances",
    privatePayFacilitatorUrl: "https://facilitator.example/",
    privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
    privatePayProviderUrl: "https://payments.example",
    privatePayCluster: "mainnet-beta",
  };
  const result = await probePrivatePayRail(config, async (url) => ({
    ok: true,
    status: 200,
    async json() {
      if (url.endsWith("/health")) return {};
      if (url.includes("is-mint-initialized")) return { initialized: true, tokenProgram: TEST_TOKEN_2022_PROGRAM, confidentialTransfer: true };
      return { kinds: [{ x402Version: 2, scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }] };
    },
  }));
  assert.equal(result.mint_status, "initialized_confidential_token2022");
  assert.equal(result.facilitator_status, "privatepay_not_supported");
  assert.equal(result.operational, false);
});

test("PrivatePAY probes an initialized MagicBlock stealth pool read-only", async () => {
  const seen = [];
  const result = await probePrivatePayStealthHandle({
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayProviderUrl: "https://payments.example",
    privatePayProviderHandle: "provider@magicblock.id",
    privatePayStealthPoolToken: "bearer-fixture",
  }, async (url, init) => {
    seen.push({ url, init });
    return { ok: true, status: 200, async json() { return { exists: true }; } };
  });
  assert.equal(result.status, "initialized");
  assert.equal(result.exists, true);
  assert.equal(seen[0].url, "https://payments.example/v1/spl/stealth-pool?handle=provider%40magicblock.id&cluster=mainnet-private");
  assert.equal(seen[0].init.headers.authorization, "Bearer bearer-fixture");
});

test("PrivatePAY probes a public MagicBlock stealth pool without a bearer token", async () => {
  const result = await probePrivatePayStealthHandle({
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayProviderUrl: "https://payments.example",
    privatePayProviderHandle: "provider@magicblock.id",
  }, async (url, init) => {
    assert.equal(url, "https://payments.example/v1/spl/stealth-pool?handle=provider%40magicblock.id&cluster=mainnet-private");
    assert.equal(init.headers, undefined);
    return { ok: true, status: 200, async json() { return { exists: true }; } };
  });
  assert.equal(result.status, "initialized");
  assert.equal(result.exists, true);
});

test("PrivatePAY probes MagicBlock mainnet-private x402 support without a Token-2022 mint probe", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayFacilitatorUrl: "https://facilitator.example",
    privatePayConfidentialMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    privatePayProviderUrl: "https://payments.example",
    privatePayCluster: "mainnet-beta",
  };
  const seen = [];
  await probePrivatePayRail(config, async (url) => {
    seen.push(url);
    return { ok: true, status: 200, async json() {
      if (url.endsWith("/health")) return { status: "ok" };
      return { kinds: [{ x402Version: 2, scheme: "exact-magicblock", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", extra: { cluster: "mainnet-private" } }] };
    } };
  });
  assert.ok(seen.includes("https://facilitator.example/v1/x402/supported"));
  assert.ok(!seen.some((url) => url.includes("is-mint-initialized")));
});

test("PrivatePAY readiness requires both merchant USDC accounts to be delegated", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayFacilitatorUrl: "https://facilitator.example",
    privatePayFacilitatorApiKey: "test-magicblock-key",
    privatePayProviderUrl: "https://payments.example",
    privatePayMerchantId: "11111111111111111111111111111111",
    privatePayProviderHandle: "provider@magicblock.id",
    privatePayProviderHandleVerified: true,
    privatePayPaymentIngress: "So11111111111111111111111111111111111111112",
    privatePayConfidentialMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    privatePayConformanceVerified: true,
    privatePayMainnetVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: true,
    privatePayE2eVerified: true,
    privatePayPublicTraceVerified: true,
    privatePayProviderMetadataDisclosureVerified: true,
    privatePayMerchantAccountsDelegated: true,
    privatePayTreasurySplitVerified: true,
    privatePayPdaoGateEnabled: false,
  };
  const delegation = await probePrivatePayMerchantDelegation(config, async (url) => {
    const isMerchant = String(url).includes("address=11111111111111111111111111111111");
    return { ok: true, status: 200, async json() { return { location: "base", delegation: isMerchant ? { status: "delegated", validator: "validator-1" } : { status: "undelegated" } }; } };
  });
  assert.deepEqual(delegation, {
    status: "not_delegated",
    delegated: false,
    validator: null,
    location: "base",
    accounts: [
      { role: "merchant", status: "delegated", delegated: true, validator: "validator-1", location: "base" },
      { role: "payment_ingress", status: "not_delegated", delegated: false, validator: null, location: "base" },
    ],
  });
  const status = await probePrivatePayRail(config, async (url) => {
    const target = String(url);
    if (target.includes("/v1/spl/stealth-pool")) return { ok: true, status: 200, async json() { return { exists: true }; } };
    if (target.endsWith("/health")) return { ok: true, status: 200, async json() { return { status: "ok" }; } };
    if (target.includes("/v1/spl/balance")) return { ok: true, status: 200, async json() { return { location: "base", delegation: { status: "not_delegated" } }; } };
    return { ok: true, status: 200, async json() { return { kinds: [{ x402Version: 2, scheme: "exact-magicblock", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", extra: { cluster: "mainnet-private" } }] }; } };
  });
  assert.equal(status.merchant_accounts_delegated, false);
  assert.equal(status.merchant_account_delegation.status, "not_delegated");
  assert.equal(status.operational, false);
  assert.equal(status.status, "not_ready");
});

test("PrivatePAY emits the real MagicBlock x402 scheme and private-rollup requirements", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayFacilitatorUrl: "https://payments.magicblock.app",
    privatePayFacilitatorApiKey: "test-magicblock-key",
    privatePayProviderWallet: "4Nd1mYx6x8vJ1c6b4mP9bYxQm8mJ3WfGxqk9dYhT6pR2",
    privatePayProviderHandle: "provider@magicblock.id",
    privatePayProviderHandleVerified: true,
    privatePayPaymentIngress: "So11111111111111111111111111111111111111112",
    privatePayConfidentialMint: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    privatePayConformanceVerified: true,
    privatePayMainnetVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: true,
    privatePayE2eVerified: true,
    privatePayPublicTraceVerified: true,
    privatePayProviderMetadataDisclosureVerified: true,
    privatePayMerchantAccountsDelegated: true,
    privatePayTreasurySplitVerified: true,
    privatePayPdaoGateEnabled: false,
  };
  const result = await createPrivatePayRequirements(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000" });
  const accepted = result.requirements.accepts[0];
  assert.equal(accepted.scheme, "exact-magicblock");
  assert.equal(accepted.network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
  assert.equal(accepted.asset, config.privatePayConfidentialMint);
  assert.equal(accepted.payTo, config.privatePayPaymentIngress);
  assert.notEqual(accepted.payTo, config.privatePayProviderWallet);
  assert.equal(JSON.stringify(result).includes(config.privatePayProviderWallet), false);
  assert.equal(accepted.extra.cluster, "mainnet-private");
  assert.equal(accepted.extra.settlement, "ephemeral-rollup");
});

test("PrivatePAY challenge has one explicit payment_required object and honest privacy wording", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayFacilitatorUrl: "https://payments.magicblock.app",
    privatePayFacilitatorApiKey: "test-magicblock-key",
    privatePayProviderWallet: "11111111111111111111111111111111",
    privatePayProviderHandle: "provider@magicblock.id",
    privatePayProviderHandleVerified: true,
    privatePayPaymentIngress: "So11111111111111111111111111111111111111112",
    privatePayConfidentialMint: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    privatePayConformanceVerified: true,
    privatePayMainnetVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: true,
    privatePayE2eVerified: true,
    privatePayPublicTraceVerified: true,
    privatePayProviderMetadataDisclosureVerified: true,
    privatePayMerchantAccountsDelegated: true,
    privatePayTreasurySplitVerified: true,
    privatePayPdaoGateEnabled: false,
  };
  const challenge = await createPrivatePayChallenge(config, { resource: "api://example", provider_id: "provider-1", amount_base_units: "1000" });
  assert.equal(typeof challenge.payment_required, "object");
  assert.notEqual(challenge.payment_required, true);
  assert.match(challenge.public_disclosure, /does not hide payment metadata from the authenticated provider/);
});

test("PrivatePAY never requires PDAO holdings for ordinary x402 execution", async () => {
  const result = await createPrivatePayRequirements(magicBlockCheckoutConfig({ privatePayPdaoGateEnabled: true }), {
    resource: "https://agents.example/api/service/verify",
    provider_id: "provider-fixture",
    amount_base_units: "1000",
  }, { enabled: true });
  const extra = result.requirements.accepts[0].extra;
  assert.equal(result.pdao.required, false);
  assert.equal(result.pdao.selected, false);
  assert.equal(extra.pdao_required, false);
  assert.equal(extra.pdao_optional, true);
  assert.equal(Object.hasOwn(extra, "pdao_fee_base_units"), false);
});

test("MagicBlock x402 checkout binds to the configured treasury recipient, not private transfer ingress", async () => {
  const config = magicBlockCheckoutConfig({
    privatePayPaymentIngress: "H2qTahnGPy83GZ3H29eHk5sG6bGZLPRATUPvVKfCrqsi",
    privatePayX402PayTo: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
    privatePayTreasury: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
    privatePayPdaoGateEnabled: false,
  });
  const result = await createPrivatePayRequirements(config, {
    resource: "https://agents.example/services/privatepay-x402",
    provider_id: "privatepay.x402",
    amount_base_units: "500000",
  }, { enabled: true });
  assert.equal(result.requirements.accepts[0].payTo, config.privatePayX402PayTo);
  assert.notEqual(result.requirements.accepts[0].payTo, config.privatePayPaymentIngress);
});

test("PrivatePAY forwards MagicBlock verify to its versioned facilitator endpoint", async () => {
  const accepted = {
    scheme: "exact-magicblock",
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    amount: "1000",
    payTo: "11111111111111111111111111111111",
    maxTimeoutSeconds: 300,
    extra: { request_id: TEST_REQUEST_ID, paymentId: TEST_PAYMENT_ID, cluster: "mainnet-private", settlement: "ephemeral-rollup" },
  };
  const payload = {
    x402Version: 2,
    paymentPayload: { x402Version: 2, accepted, payload: { paymentId: TEST_PAYMENT_ID, transaction: "AQ==" } },
    paymentRequirements: accepted,
  };
  const seen = [];
  const result = await privatePayFacilitatorRequest({
    privatePayEnabled: true,
    privatePayConformanceVerified: true,
    privatePayMainnetVerified: true,
    privatePayRelationshipPrivacyVerified: true,
    privatePayAmountPrivacyVerified: true,
    privatePayTimingPrivacyVerified: true,
    privatePayE2eVerified: true,
    privatePayPublicTraceVerified: true,
    privatePayProviderMetadataDisclosureVerified: true,
    privatePayMerchantAccountsDelegated: true,
    privatePayTreasurySplitVerified: true,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayFacilitatorUrl: "https://payments.magicblock.app",
    privatePayFacilitatorApiKey: "test-magicblock-key",
    privatePayMerchantId: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
    privatePayProviderHandle: "provider@magicblock.id",
    privatePayProviderHandleVerified: true,
    privatePayPaymentIngress: "So11111111111111111111111111111111111111112",
    privatePayConfidentialMint: accepted.asset,
    usdcMint: accepted.asset,
  }, "verify", payload, async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, async json() { return { isValid: true }; } };
  });
  assert.equal(result.isValid, true);
  assert.equal(seen[0].url, "https://payments.magicblock.app/v1/x402/verify");
  assert.equal(seen[0].headers.authorization, "Bearer test-magicblock-key");
  assert.equal(seen[0].headers["x-merchant-id"], "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL");
  assert.deepEqual(seen[0].body, payload);
});

test("PrivatePAY sends a MagicBlock stealth handle instead of the provider wallet", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayRequireGasless: false,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayProviderWallet: "4Nd1mYx6x8vJ1c6b4mP9bYxQm8mJ3WfGxqk9dYhT6pR2",
    privatePayProviderHandle: "provider@magicblock.id",
    privatePayProviderHandleVerified: true,
    privatePayConfidentialMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  };
  let requestBody;
  await preparePrivatePayTransfer(config, {
    request_id: "pp_0123456789abcdef0123456789abcdef",
    payer: "11111111111111111111111111111111",
    amount_base_units: "10000",
    gasless: false,
  }, async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return { ok: true, async json() { return { kind: "transfer", version: "v0", transactionBase64: "AQ==", requiredSigners: [], sendTo: "ephemeral" }; } };
  });
  assert.equal(requestBody.to, config.privatePayProviderHandle);
  assert.notEqual(requestBody.to, config.privatePayProviderWallet);
  assert.equal(requestBody.visibility, "private");
  assert.equal(requestBody.fromBalance, "base");
  assert.equal(requestBody.toBalance, "base");
  assert.equal(requestBody.validator, MAGICBLOCK_TEE_VALIDATOR);
});

test("PrivatePAY refuses a MagicBlock transfer without a stealth handle", async () => {
  await assert.rejects(
    () => preparePrivatePayTransfer({
      privatePayEnabled: true,
      privatePayRequireGasless: false,
      privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
      privatePayProviderWallet: "11111111111111111111111111111111",
      privatePayConfidentialMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    }, {
      request_id: "pp_0123456789abcdef0123456789abcdef",
      payer: "11111111111111111111111111111111",
      amount_base_units: "1",
      gasless: false,
    }, async () => { throw new Error("network must not be reached"); }),
    (error) => error.code === "PRIVATEPAY_PROVIDER_HANDLE_NOT_CONFIGURED" && error.statusCode === 503,
  );
});

test("PrivatePAY prepares a real provider transaction without exposing provider internals to the client contract", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayRequireGasless: false,
    privatePayProviderUrl: "https://payments.magicblock.app",
    privatePayProviderWallet: "4Nd1mYx6x8vJ1c6b4mP9bYxQm8mJ3WfGxqk9dYhT6pR2",
    privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
    privatePayCluster: "mainnet",
    privatePayMinDelayMs: 120000,
    privatePayMaxDelayMs: 300000,
  };
  let requestBody;
  const result = await preparePrivatePayTransfer(config, {
    request_id: "pp_0123456789abcdef0123456789abcdef",
    payer: "11111111111111111111111111111111",
    amount_base_units: "10000",
  }, async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return {
    ok: true,
    async json() { return { kind: "transfer", version: "v0", transactionBase64: "AQ==", requiredSigners: ["11111111111111111111111111111111"], validator: "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57", fees: { lamports: "2039280", tokens: "10" } }; },
    };
  });
  assert.equal(result.request_id, "pp_0123456789abcdef0123456789abcdef");
  assert.equal(result.required_signers[0], "11111111111111111111111111111111");
  assert.equal(result.provider_fees.lamports, "2039280");
  assert.equal(result.privacy_audit.status, "not_audited");
  assert.equal(result.privacy_audit.release_ready, false);
  assert.equal(requestBody.minDelayMs, "120000");
  assert.equal(requestBody.maxDelayMs, "300000");
});

test("MagicBlock PrivatePAY never prepares the public mainnet cluster", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayRequireGasless: false,
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayProviderHandle: "provider@magicblock.id",
    privatePayProviderHandleVerified: true,
    privatePayProviderUrl: "https://payments.magicblock.app",
    privatePayConfidentialMint: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    privatePayCluster: "mainnet-beta",
  };
  let requestBody;
  await preparePrivatePayTransfer(config, {
    request_id: TEST_REQUEST_ID,
    payer: "11111111111111111111111111111111",
    amount_base_units: "1",
    gasless: false,
  }, async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return { ok: true, async json() { return { kind: "transfer", version: "legacy", transactionBase64: "AQ==", requiredSigners: [] }; } };
  });
  assert.equal(requestBody.cluster, "mainnet-private");
  assert.equal(requestBody.visibility, "private");
  assert.equal(requestBody.validator, MAGICBLOCK_TEE_VALIDATOR);
});

test("PrivatePAY prepares deposit and withdrawal as separate unsigned audit legs", async () => {
  const config = {
    privatePayEnabled: true,
    privatePayProviderUrl: "https://payments.magicblock.app",
    privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
    privatePayConfidentialMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    privatePayCluster: "mainnet-beta",
  };
  const seen = [];
  const fetcher = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    const kind = url.endsWith("/deposit") ? "deposit" : "withdraw";
    return { ok: true, async json() { return { kind, version: "legacy", transactionBase64: "AQ==", requiredSigners: ["11111111111111111111111111111111"], sendTo: "base" }; } };
  };
  const input = { request_id: TEST_REQUEST_ID, owner: "11111111111111111111111111111111", amount_base_units: "10000" };
  const deposit = await preparePrivatePayDeposit(config, input, fetcher);
  const withdrawal = await preparePrivatePayWithdrawal(config, input, fetcher);
  assert.equal(deposit.phase, "deposit");
  assert.equal(withdrawal.phase, "withdraw");
  assert.deepEqual(seen.map((item) => item.url), ["https://payments.magicblock.app/v1/spl/deposit", "https://payments.magicblock.app/v1/spl/withdraw"]);
  assert.equal(seen[0].body.owner, input.owner);
  assert.equal(seen[0].body.amount, 10000);
  assert.equal(seen[0].body.cluster, "mainnet-private");
  assert.equal(seen[0].body.validator, MAGICBLOCK_TEE_VALIDATOR);
  assert.equal(seen[1].body.idempotent, true);
  assert.equal(seen[1].body.cluster, "mainnet-private");
  assert.equal(seen[1].body.validator, MAGICBLOCK_TEE_VALIDATOR);
  assert.equal(Object.hasOwn(deposit, "private_key"), false);
  assert.equal(Object.hasOwn(withdrawal, "private_key"), false);
});

test("PrivatePAY refuses a payer-funded prepare by default", async () => {
  await assert.rejects(
    () => preparePrivatePayTransfer({
      privatePayEnabled: true,
      privatePayProviderWallet: "11111111111111111111111111111111",
      privatePayConfidentialMint: TEST_CONFIDENTIAL_MINT, privatePayConfidentialMintProgram: TEST_TOKEN_2022_PROGRAM,
      privatePayProviderUrl: "https://payments.example",
    }, {
      request_id: "pp_0123456789abcdef0123456789abcdef",
      payer: "11111111111111111111111111111111",
      amount_base_units: "1",
      gasless: false,
    }, async () => { throw new Error("network must not be reached"); }),
    (error) => error.code === "PRIVATEPAY_GASLESS_REQUIRED" && error.statusCode === 503,
  );
});

test("PrivatePAY privacy audit marks the base fee payer and unproven amount as release blockers", () => {
  const payer = "11111111111111111111111111111111";
  const provider = "So11111111111111111111111111111111111111112";
  const message = new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: payer, instructions: [] }).compileToV0Message();
  const transaction = new VersionedTransaction(message);
  const audit = auditPreparedPrivatePayTransfer({ transaction_base64: Buffer.from(transaction.serialize()).toString("base64"), provider_fees: { lamports: "1" } }, { payer, provider });
  assert.equal(audit.status, "audited_boundary_only");
  assert.equal(audit.fee_payer, payer);
  assert.equal(audit.fee_payer_role, "payer");
  assert.equal(audit.payer_account_visible, true);
  assert.equal(audit.provider_account_visible, false);
  assert.equal(audit.relationship_protected, false);
  assert.equal(audit.amount_protected, false);
  assert.equal(audit.release_ready, false);
});

test("PrivatePAY trace audit covers deposit, transfer, withdrawal, timing, and network-fee leakage", () => {
  const payer = "11111111111111111111111111111111";
  const message = new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: payer, instructions: [] }).compileToV0Message();
  const encoded = Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
  const leg = {
    transaction_base64: encoded,
    last_valid_block_height: 123,
    provider_fees: { lamports: "5000" },
    submitted_at: "2026-10-20T12:00:00.000Z",
    amount_base_units: "1000",
  };
  const audit = auditPrivatePayTrace({ deposit: leg, transfer: leg, withdrawal: leg });
  assert.equal(audit.status, "audited_boundary_only");
  assert.equal(audit.release_ready, false);
  assert.equal(audit.legs.length, 3);
  assert.deepEqual(audit.legs.map((item) => item.label), ["deposit", "transfer", "withdrawal"]);
  assert.equal(audit.legs[0].fee_payer, payer);
  assert.equal(audit.legs[2].expiry_visible, true);
  assert.equal(audit.legs[1].network_fee_visibility, "quoted_fee_visible");
  assert.equal(audit.relationship_protected, false);
  assert.equal(audit.amount_protected, false);
  assert.equal(audit.timing_protected, false);
  assert.equal(audit.fee_payer_reused, true);
  assert.equal(audit.timing_correlation_detected, true);
  assert.ok(audit.linkability_signals.includes("fee_payer_reused_across_legs"));
  assert.ok(audit.linkability_signals.includes("legs_observed_within_five_minutes"));
  assert.ok(audit.linkability_signals.includes("amount_metadata_visible_in_trace"));
  assert.equal(audit.shared_account_counts["deposit:transfer"] >= 1, true);
});

test("PrivatePAY PDAO fee transaction rejects a client fee that differs from the server quote", async () => {
  const originalFetch = globalThis.fetch;
  const previousFixture = process.env.AGENT_EXCHANGE_RPC_FIXTURE;
  const rpcMethods = [];
  const mint = "9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump";
  const blockhash = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
  process.env.AGENT_EXCHANGE_RPC_FIXTURE = "true";
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("api.mainnet-beta.solana.com")) {
      const request = JSON.parse(options.body);
      rpcMethods.push(request.method);
      const result = request.method === "getTokenAccountsByOwner"
        ? { value: [{ account: { data: { parsed: { info: { mint, tokenAmount: { amount: "1000000000", decimals: 6 } } } } } }] }
        : request.method === "getLatestBlockhash"
          ? { value: { blockhash, lastValidBlockHeight: 12345 } }
          : null;
      return { ok: true, async json() { return { result }; } };
    }
    return {
      ok: true,
      async json() {
        return { pairs: [{ chainId: "solana", baseToken: { address: mint }, priceUsd: "0.25", liquidity: { usd: 100000 } }] };
      },
    };
  };
  const config = {
    cluster: "mainnet-beta",
    treasury: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    pdaoMint: mint,
    rpcPrimary: "https://api.mainnet-beta.solana.com",
    marketDataUrl: "https://api.dexscreener.com/latest/dex",
    privatePayPdaoGateEnabled: true,
    privatePayPdaoMinHoldUsd: 25,
    privatePayPdaoFeeBps: 100,
    privatePayPdaoFeeFloorUsd: 0.01,
    privatePayPdaoFeeSplit: "50_burn_50_treasury",
    privatePayPdaoTreasury: "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
  };
  const input = {
    payer: "BkNcuvQZr6392aZCwcGnB6SQptV6vhWa7syJs5fgLz6",
    request_id: TEST_REQUEST_ID,
    amount_base_units: "1000000",
    pdao_benefits: true,
  };
  try {
    await assert.rejects(
      () => buildPrivatePayPdaoFeeTransaction(config, { ...input, pdao_fee_base_units: "40001" }),
      (error) => error.code === "PRIVATEPAY_PDAO_FEE_QUOTE_MISMATCH" && error.statusCode === 409,
    );
    assert.deepEqual(rpcMethods, ["getTokenAccountsByOwner"]);

    const transaction = await buildPrivatePayPdaoFeeTransaction(config, { ...input, pdao_fee_base_units: "40000" });
    assert.equal(transaction.fee_base_units, "40000");
    assert.equal(transaction.burn_base_units, "20000");
    assert.equal(transaction.treasury_base_units, "20000");
    assert.deepEqual(rpcMethods, ["getTokenAccountsByOwner", "getTokenAccountsByOwner", "getLatestBlockhash"]);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousFixture === undefined) delete process.env.AGENT_EXCHANGE_RPC_FIXTURE;
    else process.env.AGENT_EXCHANGE_RPC_FIXTURE = previousFixture;
  }
});
