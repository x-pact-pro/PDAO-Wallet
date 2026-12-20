import assert from "node:assert/strict";
import { handler, resetForTests } from "../src/handler.mjs";
import { getConfig } from "../src/config.mjs";
import { withSolanaRpcFixture } from "./solana-rpc-fixture.mjs";

process.env.NODE_ENV = "test";
resetForTests();
assert.equal(getConfig({}).domain, "agents.pdaowallet.com");

async function request(path, method = "GET", body) {
  return handler({
    requestContext: { http: { method, path } },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const health = await request("/api/health");
assert.equal(health.statusCode, 200);
assert.equal(JSON.parse(health.body).status, "ok");

const services = await request("/api/services");
assert.equal(services.statusCode, 200);
const serviceList = JSON.parse(services.body).services;
assert.ok(serviceList.some((service) => service.id === "agent.research.report"));
assert.ok(serviceList.some((service) => service.id === "transaction.simulate"));
assert.deepEqual(serviceList.find((service) => service.id === "verify.basic").supported_target_networks, ["solana-mainnet-beta", "ethereum-mainnet", "base-mainnet", "arbitrum-mainnet"]);
assert.deepEqual(serviceList.find((service) => service.id === "github.repository").supported_target_networks, []);
for (const serviceId of ["token.intelligence", "risk.score", "wallet.intelligence", "wallet.bot.classify", "contract.inspect", "launch.check", "research.asset", "research.wallet", "contract.explain", "transaction.explain", "anomaly.detect", "agent.research.report", "portfolio.intelligence", "transaction.simulate", "forensics.trace"]) {
  const service = serviceList.find((item) => item.id === serviceId);
  assert.deepEqual(service.supported_target_networks, ["solana-mainnet-beta", "ethereum-mainnet", "base-mainnet", "arbitrum-mainnet", "robinhood-mainnet"], serviceId);
}
for (const serviceId of ["market.snapshot", "swap.quote", "privatepay.x402"]) {
  assert.equal(serviceList.find((service) => service.id === serviceId).supported_target_networks.includes("robinhood-mainnet"), false, serviceId);
}
for (const serviceId of ["verify.deep", "decision.context", "receipt.verify", "agent.match", "intelligence.synthesize", "sponsored.discovery"]) {
  const service = serviceList.find((item) => item.id === serviceId);
  assert.deepEqual(service.supported_target_networks, ["solana-mainnet-beta", "ethereum-mainnet", "base-mainnet", "arbitrum-mainnet"], serviceId);
}

for (const path of ["/.well-known/agent-card.json", "/.well-known/mcp.json", "/openapi.json", "/mcp", "/a2a"]) {
  const response = await request(path);
  assert.equal(response.statusCode, 200, path);
}

const mcpDiscovery = JSON.parse((await request("/.well-known/mcp.json")).body);
assert.equal(mcpDiscovery.url, "https://agents.pdaowallet.com/mcp");
assert.equal(mcpDiscovery.transport, "streamable-http");
const mcpPage = await request("/mcp");
assert.match(mcpPage.body, /https:\/\/agents\.pdaowallet\.com\/mcp/);
assert.doesNotMatch(mcpPage.body, /https:\/\/agent\.pdaowallet\.com\/mcp/);
const privatePayPage = await request("/services/privatepay-x402");
assert.match(privatePayPage.body, /https:\/\/agents\.pdaowallet\.com\/api\/privatepay\/x402/);
assert.match(privatePayPage.body, /https:\/\/agents\.pdaowallet\.com\/services\/privatepay-x402/);
assert.doesNotMatch(privatePayPage.body, /https:\/\/agent\.pdaowallet\.com\//);
const homePage = await request("/");
assert.doesNotMatch(homePage.body, /Limited-time PDAO Holder Promotion|Promotion window ended|Ends <time datetime="2026-11/);
const holderPage = await request("/holder-benefits");
assert.doesNotMatch(holderPage.body, /30-Day PDAO Holder Promotion|19 Nov 2026|2026-11-20T00:00:00\.000Z/);
assert.match(holderPage.body, /Separate Holder Rewards/);
const marketplacePage = await request("/marketplace");
assert.doesNotMatch(marketplacePage.body, /PDAO eligible|through 19 Nov 2026/);

const free = await request("/api/jobs", "POST", {
  service_id: "verify.basic",
  input: { record: { smoke: true } },
});
assert.equal(free.statusCode, 200);
assert.equal(JSON.parse(free.body).status, "completed");

const paid = await withSolanaRpcFixture(() => request("/api/jobs", "POST", {
  service_id: "agent.research.report",
  input: { network: "ethereum-mainnet", asset: "0x0000000000000000000000000000000000000001" },
}));
assert.equal(paid.statusCode, 402);
assert.equal(JSON.parse(paid.body).payment_intent.target_network, "ethereum-mainnet");

const invalid = await request("/api/jobs", "POST", {
  service_id: "agent.research.report",
  input: { network: "unsupported-mainnet", asset: "0x0000000000000000000000000000000000000001" },
});
assert.equal(invalid.statusCode, 400);
assert.doesNotMatch(invalid.body, /payment_intent/);

console.log("Agent Exchange smoke: PASS");
