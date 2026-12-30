import http from "node:http";
import { createRequire } from "node:module";
import { createRemoteJWKSet, jwtVerify } from "jose";

const require = createRequire(import.meta.url);
const { handler } = require("../../backend/ai/handler.cjs");
const issuerList = [...new Set([
  process.env.AUTH_ISSUER || "",
  ...(process.env.AUTH_ISSUER_ALIASES || "").split(","),
].map(value => value.trim().replace(/\/+$/, "")).filter(Boolean))];
const audience = process.env.AUTH_AUDIENCE || "https://wallet.privatedao.org/api";
const jwks = new Map();
const MAX_BODY_BYTES = 10_000;

function json(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(JSON.stringify(body));
}

function bearerToken(value) {
  if (typeof value !== "string" || value.length > 8192) return "";
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(value);
  return match?.[1] || "";
}

async function verifiedClaims(authorization) {
  const token = bearerToken(authorization);
  if (!token || !audience || !issuerList.length) return null;
  for (const issuer of issuerList) {
    try {
      let keySet = jwks.get(issuer);
      if (!keySet) {
        keySet = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
        jwks.set(issuer, keySet);
      }
      const { payload } = await jwtVerify(token, keySet, {
        issuer: issuer + "/",
        audience,
        clockTolerance: 5,
      });
      return payload;
    } catch {
      // Try only the explicitly configured issuer aliases.
    }
  }
  return null;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url?.split("?")[0] === "/health") {
    return json(res, 200, { status: "ok", service: "pdao-wallet-ai-shadow" });
  }
  let pathname;
  try {
    pathname = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    return json(res, 400, { error: "Invalid request path" });
  }
  if (req.method !== "POST" || !pathname.startsWith("/v1/ai/")) {
    return json(res, 404, { error: "Not found" });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return json(res, error.statusCode || 400, { error: error.statusCode === 413 ? "Request body too large" : "Invalid request body" });
  }
  const claims = pathname === "/v1/ai/ask" ? null : await verifiedClaims(req.headers.authorization);
  const event = {
    rawPath: pathname,
    path: pathname,
    body,
    headers: {
      origin: req.headers.origin || "",
      "content-type": req.headers["content-type"] || "",
    },
    requestContext: {
      http: { method: req.method, sourceIp: "" },
      ...(claims ? { authorizer: { jwt: { claims } } } : {}),
    },
  };
  try {
    const result = await handler(event, { getRemainingTimeInMillis: () => 25_000 });
    const headers = result?.headers || {};
    res.writeHead(Number(result?.statusCode) || 500, {
      "content-type": headers["Content-Type"] || headers["content-type"] || "application/json; charset=utf-8",
      "cache-control": headers["Cache-Control"] || headers["cache-control"] || "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(typeof result?.body === "string" ? result.body : JSON.stringify({ error: "Invalid AI response" }));
  } catch (error) {
    console.error("PDAO_AI_SHADOW_ERROR", { name: error?.name || "Error" });
    json(res, 503, { error: "PDAO Wallet AI is temporarily unavailable" });
  }
});

server.listen(Number(process.env.PORT || 8080), "0.0.0.0");
