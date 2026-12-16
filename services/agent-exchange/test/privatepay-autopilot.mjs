import test from "node:test";
import assert from "node:assert/strict";
import { assertAutopilotOperationFresh, assertAutopilotTargetAllowed, decodeAutopilotSignature, privatePayAutopilotStatus, publicPrivatePayAutopilotStatus } from "../src/privatepay-autopilot.mjs";

test("PrivatePAY Autopilot stays disabled without explicit activation and MongoDB", () => {
  const status = privatePayAutopilotStatus({
    privatePayAutopilotEnabled: false,
    mongoUri: "",
  });

  assert.equal(status.enabled, false);
  assert.equal(status.configured, false);
  assert.equal(status.storage, "unavailable");
  assert.deepEqual(status.blockers, [
    "explicit autopilot activation is disabled",
    "MongoDB storage is not configured",
  ]);
  assert.equal(status.reusable_x402_credentials, false);
});

test("PrivatePAY Autopilot reports MongoDB readiness separately from activation", () => {
  const status = privatePayAutopilotStatus({
    privatePayAutopilotEnabled: false,
    mongoUri: "mongodb://test-only",
  });

  assert.equal(status.enabled, false);
  assert.equal(status.storage, "mongodb");
  assert.deepEqual(status.blockers, ["explicit autopilot activation is disabled"]);
  assert.equal(status.policy_limits.max_operations, 10000);
});



test("public Autopilot readiness hides provider and infrastructure names", () => {
  const unavailable = publicPrivatePayAutopilotStatus({ privatePayAutopilotEnabled: false, mongoUri: "" });
  assert.deepEqual(unavailable, {
    enabled: false,
    configured: false,
    storage_available: false,
    blockers: ["Autopilot is not available right now"],
  });
  assert.doesNotMatch(JSON.stringify(unavailable), /MongoDB|mongodb/i);
  const available = publicPrivatePayAutopilotStatus({ privatePayAutopilotEnabled: true, mongoUri: "mongodb://test-only" });
  assert.deepEqual(available, {
    enabled: true,
    configured: true,
    storage_available: true,
    blockers: [],
  });
  assert.doesNotMatch(JSON.stringify(available), /MongoDB|mongodb/i);
});

test("PrivatePAY Autopilot accepts canonical signatures and rejects malformed encodings", () => {
  const valid = Buffer.alloc(64, 7).toString("base64");
  assert.equal(decodeAutopilotSignature(valid).length, 64);
  assert.throws(() => decodeAutopilotSignature(valid.slice(0, -1), "session_signature"), /canonical base64/);
  assert.throws(() => decodeAutopilotSignature(`${valid.slice(0, -2)}!!`, "session_signature"), /canonical base64/);
});

test("PrivatePAY Autopilot rejects an expired reserved operation", () => {
  assert.throws(() => assertAutopilotOperationFresh({ expires_at: "2026-01-01T00:00:00.000Z" }, Date.parse("2026-01-02T00:00:00.000Z")), (error) => {
    assert.equal(error.code, "PRIVATEPAY_AUTOPILOT_OPERATION_EXPIRED");
    assert.equal(error.statusCode, 403);
    return true;
  });
  assert.doesNotThrow(() => assertAutopilotOperationFresh({ expires_at: "2026-01-02T00:00:00.000Z" }, Date.parse("2026-01-01T00:00:00.000Z")));
});

test("PrivatePAY Autopilot requires an exact network, asset, and recipient allowlist", () => {
  const policy = {
    allowed_networks: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"],
    allowed_assets: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
    allowed_pay_to: ["11111111111111111111111111111111"],
  };
  assert.equal(assertAutopilotTargetAllowed(policy, {
    network: policy.allowed_networks[0],
    asset: policy.allowed_assets[0],
    payTo: policy.allowed_pay_to[0],
  }), true);
  assert.throws(() => assertAutopilotTargetAllowed(policy, { network: "eip155:8453", asset: policy.allowed_assets[0], payTo: policy.allowed_pay_to[0] }), /network is not allowed/);
  assert.throws(() => assertAutopilotTargetAllowed(policy, { network: policy.allowed_networks[0], asset: "So11111111111111111111111111111111111111112", payTo: policy.allowed_pay_to[0] }), /asset is not allowed/);
  assert.throws(() => assertAutopilotTargetAllowed(policy, { network: policy.allowed_networks[0], asset: policy.allowed_assets[0], payTo: "11111111111111111111111111111112" }), /recipient is not allowed/);
});

test("PrivatePAY Autopilot policy cancellation requires an owner authorization path", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) => readFile(new URL("../src/privatepay-autopilot.mjs", import.meta.url), "utf8"));
  assert.match(source, /export async function revokePrivatePayAutopilotPolicy/);
  assert.match(source, /verifySignedMessage\(policy\.owner, message, input\.owner_signature, "owner_signature"\)/);
  assert.match(source, /status: "revoked"/);
});
