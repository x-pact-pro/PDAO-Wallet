import assert from "node:assert/strict";
import test from "node:test";

import { getConfig, hydrateConfig } from "../src/config.mjs";

test("Cloud Run inline secret bundles hydrate without AWS secret identifiers", async () => {
  const config = getConfig({});
  await hydrateConfig(config, {
    AGENT_EXCHANGE_SOLANA_RPC_SECRET: JSON.stringify({
      AGENT_GATEWAY_SOLANA_RPC_PRIMARY: "https://rpc.invalid",
      AGENT_GATEWAY_SOLANA_WS_PRIMARY: "wss://rpc.invalid",
      PDAO_JUPITER_API_KEY: "jupiter-test",
    }),
    AGENT_EXCHANGE_ADMIN_SECRET: "admin-test",
    AGENT_EXCHANGE_MONGODB_SECRET: "MONGODB_URI=mongodb://example.invalid\nMONGODB_DATABASE=pdao",
    AGENT_EXCHANGE_GITHUB_SECRET: JSON.stringify({
      GITHUB_APP_ID: "1234",
      GITHUB_APP_PRIVATE_KEY: "private-key-test",
      GITHUB_WEBHOOK_SECRET: "webhook-test",
    }),
    AGENT_EXCHANGE_PAYOUT_SECRET: JSON.stringify({ SOLANA_PAYOUT_PRIVATE_KEY: "payout-test" }),
    AGENT_EXCHANGE_PRIVATEPAY_SECRET: JSON.stringify({
      PRIVATEPAY_FACILITATOR_API_KEY: "privatepay-test",
      PRIVATEPAY_MERCHANT_ID: "merchant-test",
    }),
  });

  assert.equal(config.rpcPrimary, "https://rpc.invalid");
  assert.equal(config.rpcWsPrimary, "wss://rpc.invalid");
  assert.equal(config.jupiterApiKey, "jupiter-test");
  assert.equal(config.adminSmokeToken, "admin-test");
  assert.equal(config.mongoUri, "mongodb://example.invalid");
  assert.equal(config.mongoDatabase, "pdao");
  assert.equal(config.githubAppId, 1234);
  assert.equal(config.githubAppPrivateKey, "private-key-test");
  assert.equal(config.githubWebhookSecret, "webhook-test");
  assert.equal(config.payoutSignerSecret, "payout-test");
  assert.equal(config.privatePayFacilitatorApiKey, "privatepay-test");
  assert.equal(config.privatePayMerchantId, "merchant-test");
});
