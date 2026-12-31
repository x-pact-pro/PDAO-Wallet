import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";

import { handler } from "../../../services/agent-exchange/src/handler.mjs";

const MAX_REQUEST_BYTES = Number(process.env.AGENT_EXCHANGE_MAX_BODY_BYTES || 262144);
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function trustedSourceIp(request) {
  if (process.env.AGENT_EXCHANGE_TRUST_PROXY_HEADERS !== "true") return undefined;
  const candidates = String(request.headers["x-forwarded-for"] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return candidates.find((value) => net.isIP(value)) || undefined;
}

async function readBody(request, limit = MAX_REQUEST_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("request body exceeds configured limit");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function toLambdaEvent(request) {
  const origin = `http://${request.headers.host || "localhost"}`;
  const url = new URL(request.url || "/", origin);
  const body = await readBody(request);
  const headers = Object.fromEntries(
    Object.entries(request.headers).flatMap(([key, value]) =>
      value == null ? [] : [[key.toLowerCase(), Array.isArray(value) ? value.join(",") : String(value)]],
    ),
  );
  const sourceIp = trustedSourceIp(request);
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: url.pathname,
    rawQueryString: url.searchParams.toString(),
    headers,
    queryStringParameters: Object.fromEntries(url.searchParams.entries()),
    requestContext: {
      requestId: request.headers["x-cloud-trace-context"] || crypto.randomUUID(),
      http: {
        method: request.method || "GET",
        path: url.pathname,
        protocol: `HTTP/${request.httpVersion || "1.1"}`,
        userAgent: headers["user-agent"] || "",
        ...(sourceIp ? { sourceIp } : {}),
      },
    },
    body: body.length ? body.toString("base64") : null,
    isBase64Encoded: body.length > 0,
  };
}

function decodedJsonBody(event) {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : String(event.body || "");
  return JSON.parse(raw);
}

function isolatedPaidQuoteCanaryAllowed(event, payload, idempotencyKey) {
  if (process.env.AGENT_EXCHANGE_PAID_QUOTE_CANARY_MODE !== "true") return false;
  const canaryPayer = String(process.env.AGENT_EXCHANGE_CANARY_PAYER || "").trim();
  if (!UUID_V4_PATTERN.test(idempotencyKey) || !canaryPayer || payload?.payer !== canaryPayer) return false;
  if (Object.keys(payload).some((key) => !["service_id", "input", "payer"].includes(key))) return false;
  if (payload.service_id !== "verify.deep") return false;
  const input = payload.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  if (Object.keys(input).some((key) => !["network", "mint"].includes(key))) return false;
  return input.network === "solana-mainnet-beta" &&
    input.mint === "So11111111111111111111111111111111111111112";
}

function isolatedCanaryWriteAllowed(event) {
  if (process.env.AGENT_EXCHANGE_CANARY_MODE !== "true") return false;
  const method = String(event?.requestContext?.http?.method || "GET").toUpperCase();
  if (method !== "POST" || event?.rawPath !== "/api/jobs") return false;
  const idempotencyKey = String(event?.headers?.["idempotency-key"] || "").trim();
  if (!UUID_V4_PATTERN.test(idempotencyKey)) return false;
  try {
    const payload = decodedJsonBody(event);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    if (isolatedPaidQuoteCanaryAllowed(event, payload, idempotencyKey)) return true;
    if (Object.keys(payload).some((key) => !["service_id", "input"].includes(key))) return false;
    if (payload.service_id !== "verify.basic") return false;
    const input = payload.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    if (Object.keys(input).some((key) => !["record", "expected_digest"].includes(key))) return false;
    return Boolean(input.record && typeof input.record === "object" && !Array.isArray(input.record));
  } catch {
    return false;
  }
}

function shadowWriteBlocked(event) {
  if (process.env.AGENT_EXCHANGE_SHADOW_READ_ONLY !== "true") return false;
  const method = String(event?.requestContext?.http?.method || "GET").toUpperCase();
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return false;
  if (isolatedCanaryWriteAllowed(event)) return false;
  if (method !== "POST" || !["/mcp", "/mcp/"].includes(event?.rawPath)) return true;
  try {
    const payload = decodedJsonBody(event);
    return !["initialize", "notifications/initialized", "tools/list"].includes(payload?.method);
  } catch {
    return true;
  }
}

export function writeLambdaResponse(response, result) {
  const statusCode = Number(result?.statusCode || 200);
  response.statusCode = Number.isInteger(statusCode) ? statusCode : 500;
  for (const [name, value] of Object.entries(result?.headers || {})) {
    if (value != null) response.setHeader(name, String(value));
  }
  for (const cookie of result?.cookies || []) response.appendHeader("set-cookie", cookie);
  const payload = result?.body == null
    ? Buffer.alloc(0)
    : result.isBase64Encoded
      ? Buffer.from(String(result.body), "base64")
      : Buffer.from(String(result.body));
  response.end(payload);
}

export function createServer() {
  return http.createServer(async (request, response) => {
    try {
      const event = await toLambdaEvent(request);
      if (shadowWriteBlocked(event)) {
        writeLambdaResponse(response, {
          statusCode: 503,
          headers: { "content-type": "application/json; charset=utf-8", "retry-after": "60" },
          body: JSON.stringify({ error: "shadow_read_only", message: "Production writes remain on AWS during migration validation." }),
        });
        return;
      }
      writeLambdaResponse(response, await handler(event));
    } catch (error) {
      const statusCode = Number(error?.statusCode || 500);
      response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: statusCode === 413 ? "request_too_large" : "internal_error" }));
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer().listen(Number(process.env.PORT || 8080), "0.0.0.0");
}
