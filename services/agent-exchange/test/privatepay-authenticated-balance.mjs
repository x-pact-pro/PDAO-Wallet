import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { requestPrivatePayWalletChallenge, readAuthenticatedPrivatePayBalance } from "../src/privatepay.mjs";

const wallet = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
const other = new PublicKey(new Uint8Array(32).fill(8)).toBase58();
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const cfg = {
  privatePayProviderUrl: "https://payments.example",
  privatePayConfidentialMint: mint,
  privatePayCluster: "mainnet-beta",
  privatePayPrivacyRail: "magicblock-private-ephemeral-rollup",
};
const signature = Buffer.alloc(64, 1).toString("base64");
function reply(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get(name) { return headers[name.toLowerCase()] || null; } },
    async json() { return body; },
  };
}

test("MagicBlock challenge is wallet-bound, read-only and Mainnet Private only", async () => {
  const challenge = await requestPrivatePayWalletChallenge(cfg, wallet, async (url) => {
    assert.equal(url.pathname, "/v1/spl/challenge");
    assert.equal(url.searchParams.get("pubkey"), wallet);
    assert.equal(url.searchParams.get("cluster"), "mainnet-private");
    return reply(200, { challenge: "nonce-123", message: "undocumented message must not override challenge", expiresAt: "2026-11-11T03:00:00Z" });
  });
  assert.deepEqual({ wallet: challenge.wallet, cluster: challenge.cluster, challenge: challenge.challenge, message: challenge.message, authorization_purpose: challenge.authorization_purpose }, {
    wallet, cluster: "mainnet-private", challenge: "nonce-123", message: "nonce-123", authorization_purpose: "read_shielded_balance",
  });
  assert.equal(challenge.payment_requires_separate_transaction_signature, true);
  assert.equal("read_only" in challenge, false);
});

test("wallet signing authorizes exact shielded USDC read and hides bearer token", async () => {
  const calls = [];
  const read = await readAuthenticatedPrivatePayBalance(cfg, { wallet, challenge: "nonce-123", signature }, async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/v1/spl/login")) {
      const body = JSON.parse(init.body);
      assert.deepEqual(body, { pubkey: wallet, challenge: "nonce-123", signature: bs58.encode(Buffer.from(signature, "base64")), cluster: "mainnet-private" });
      return reply(200, { token: "private-bearer-fixture", expiresAt: "2026-11-11T03:00:00Z" });
    }
    const parsed = new URL(url);
    assert.equal(parsed.pathname, "/v1/spl/private-balance");
    assert.equal(parsed.searchParams.get("address"), wallet);
    assert.equal(parsed.searchParams.get("mint"), mint);
    assert.equal(parsed.searchParams.get("cluster"), "mainnet-private");
    assert.equal(init.headers.authorization, "Bearer private-bearer-fixture");
    return reply(200, { address: wallet, mint, location: "ephemeral", balance: "1000000" });
  });
  assert.equal(calls.length, 2);
  assert.deepEqual({ wallet: read.wallet, amount_base_units: read.amount_base_units, amount_usdc: read.amount_usdc, authenticated: read.authenticated, source: read.source },
    { wallet, amount_base_units: "1000000", amount_usdc: "1.000000", authenticated: true, source: "magicblock_wallet_authorized_private_balance" });
  assert.doesNotMatch(JSON.stringify(read), /private-bearer-fixture|nonce-123|"signature":/);
  assert.equal(read.payment_requires_separate_transaction_signature, true);
  assert.equal("read_only" in read, false);
});

test("private account data from another wallet is rejected", async () => {
  await assert.rejects(
    readAuthenticatedPrivatePayBalance(cfg, { wallet, challenge: "nonce", signature }, async (url) =>
      String(url).endsWith("/v1/spl/login")
        ? reply(200, { token: "private-bearer-fixture" })
        : reply(200, { address: other, mint, location: "ephemeral", balance: "90000000" })),
    error => error.code === "PRIVATEPAY_PRIVATE_BALANCE_BINDING_MISMATCH",
  );
});

test("public base balance cannot masquerade as private balance", async () => {
  await assert.rejects(
    readAuthenticatedPrivatePayBalance(cfg, { wallet, challenge: "nonce", signature }, async url =>
      String(url).endsWith("/v1/spl/login")
        ? reply(200, { token: "private-bearer-fixture" })
        : reply(200, { address: wallet, mint, location: "base", balance: "20000000" })),
    error => error.code === "PRIVATEPAY_PRIVATE_BALANCE_BINDING_MISMATCH",
  );
});

test("invalid, unsigned and failed wallet logins never produce a private read", async () => {
  let calls = 0;
  await assert.rejects(readAuthenticatedPrivatePayBalance(cfg, { wallet, challenge: "nonce", signature: "not-a-signature" },
    async () => { calls += 1; throw Error("must not call provider"); }),
    error => error.code === "PRIVATEPAY_AUTH_SIGNATURE_INVALID");
  assert.equal(calls, 0);
  await assert.rejects(readAuthenticatedPrivatePayBalance(cfg, { wallet, challenge: "nonce", signature },
    async () => { calls += 1; return reply(401, { error: { code: "invalid_auth", message: "sensitive-provider-body" } }, { "x-request-id": "mb-req_123" }); }),
    error => error.code === "PRIVATEPAY_AUTH_LOGIN_REJECTED"
      && error.statusCode === 403
      && error.provider_status === 401
      && error.provider_error_code === "invalid_auth"
      && error.provider_request_id === "mb-req_123"
      && !JSON.stringify(error).includes("sensitive-provider-body"));
  assert.equal(calls, 1);
});

test("MagicBlock login diagnostics reject unsafe provider values", async () => {
  await assert.rejects(
    readAuthenticatedPrivatePayBalance(cfg, { wallet, challenge: "nonce", signature }, async () =>
      reply(401, { code: "secret value with spaces" }, { "x-request-id": "bad/request-id" })),
    error => error.provider_error_code === null && error.provider_request_id === null,
  );
});

test("merchant checkout validates treasury payTo before signing and surfaces private balance button", async () => {
  const source = await readFile(new URL("../src/handler.mjs", import.meta.url), "utf8");
  assert.match(source, /\/api\/privatepay\/route-audit/);
  assert.match(source, /merchant_pay_to_matches_treasury/);
  assert.match(source, /accepted\.payTo!==route\.privatepay_x402_pay_to/);
  assert.match(source, /accepted\.extra\?\.payer!==payer/);
  assert.match(source, /accepted\.extra\?\.merchantId!==route\.privatepay_x402_pay_to/);
  assert.match(source, /\["payer", provider\?\.extra\?\.payer, expectedPayer\]/);
  assert.match(source, /\["merchant_id", provider\?\.extra\?\.merchantId, local\?\.payTo\]/);
  assert.match(source, /\/api\/privatepay\/private-auth-challenge/);
  assert.match(source, /\/api\/privatepay\/private-balance/);
  assert.match(source, /challenge\.cluster!==\x27mainnet-private\x27/);
  assert.match(source, /provider_error_code===\x27RPC_ERROR\x27/);
  assert.match(source, /id="privatePayReadPrivateBalance"/);
  assert.match(source, /id="privatePayPrivateBalance"/);
  assert.doesNotMatch(source, /privatePayX402.*rawSecret/i);
});


test("provider 400 is actionable and exposes only safe error codes", async () => {
  await assert.rejects(
    readAuthenticatedPrivatePayBalance(cfg, { wallet, challenge: "nonce", signature }, async (url) =>
      String(url).endsWith("/v1/spl/login")
        ? reply(200, { token: "private-bearer-fixture" })
        : reply(400, { error: { code: "ACCOUNT_NOT_READY", message: "private user payload must never be logged" } })),
    (error) => error.statusCode === 422 && error.code === "PRIVATEPAY_PRIVATE_BALANCE_REJECTED"
      && error.provider_status === 400 && error.provider_error_code === "ACCOUNT_NOT_READY"
      && !String(error.message).includes("private user payload"),
  );
});
