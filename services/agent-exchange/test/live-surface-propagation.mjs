import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("live verifier waits for the public Autopilot contract to propagate", async (t) => {
  let autopilotRequests = 0;
  const server = createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    if (request.url === "/api/health") {
      response.end(JSON.stringify({ status: "ok", marketplace: "active", paymentVerification: "finalized-usdc" }));
    } else if (request.url === "/api/services") {
      const independent = Array.from({ length: 26 }, (_, index) => ({ id: `service.${index}` }));
      const privatePay = {
        id: "privatepay.x402",
        status: "operational",
        container: true,
        marketplace: { service_count: 26, x402_available_for_paid_services: Array.from({ length: 23 }, (_, index) => `service.${index}`) },
      };
      response.end(JSON.stringify({ services: [...independent, privatePay], payment: { methods: ["direct_usdc", "privatepay_x402"] } }));
    } else if (request.url === "/api/privatepay/status") {
      response.end(JSON.stringify({
        payment_ingress_configured: true,
        merchant_accounts_delegated: true,
        merchant_account_delegation: { accounts: ["merchant", "payment_ingress"].map((role) => ({ role, delegated: true, status: "delegated" })) },
      }));
    } else if (request.url === "/api/privatepay/autopilot/status") {
      autopilotRequests += 1;
      response.end(JSON.stringify(autopilotRequests === 1
        ? { enabled: false, configured: false, blockers: ["configuration required"] }
        : { enabled: false, configured: false, storage_available: false, blockers: ["configuration required"] }));
    } else if (request.url === "/api/providers/status") {
      response.end(JSON.stringify({ providers: [{ provider: "mongodb", role: "visitor-accounts-favorites-cart", status: "configured" }] }));
    } else if (request.url === "/api/marketplace/policy") {
      response.end(JSON.stringify({ seller_tiers: { free: { listing_fee_usd: 0 }, basic: {}, pro: {} } }));
    } else if (request.url === "/sellers") {
      response.end('<select><option value="free"></option><option value="basic"></option><option value="pro"></option></select>');
    } else if (request.url === "/robots.txt") {
      response.end("User-agent: *\nAllow: /sellers\n");
    } else if (request.url === "/sitemap.xml") {
      response.end("<urlset><loc>https://example.test/sellers</loc></urlset>");
    } else {
      response.statusCode = 404;
      response.end("not found");
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const verifierPath = fileURLToPath(new URL("../scripts/verify-live-surface.mjs", import.meta.url));
  const child = spawn(process.execPath, [verifierPath], {
    env: { ...process.env, AGENT_EXCHANGE_PUBLIC_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const [exitCode] = await once(child, "close");

  assert.equal(exitCode, 0, `${stdout}\n${stderr}`);
  assert.ok(autopilotRequests >= 2, "verifier should retry the old status contract");
  assert.match(stdout, /"status":"pass"/);
});
