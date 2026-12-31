import http from 'node:http';
import { createRequire } from 'node:module';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Firestore } from '@google-cloud/firestore';
import { trustedGatewayClientIp } from './trusted-client-ip.mjs';

const require = createRequire(import.meta.url);
const { handler } = require('../../backend/wallet/handler.cjs');
const { FirestoreDynamoClient } = require('./wallet/firestore-dynamodb.cjs');
const projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
const databaseId = process.env.PDAO_WALLET_FIRESTORE_DATABASE || 'pdao-wallet-shadow';
if (process.env.PDAO_STORAGE_BACKEND !== 'firestore' || !projectId) throw new Error('Wallet shadow storage is not configured');
const storage = new FirestoreDynamoClient({
  firestore: new Firestore({ projectId, databaseId }),
  readOnly: process.env.PDAO_API_SHADOW_READ_ONLY === 'true',
});
const issuers = [...new Set([process.env.AUTH_ISSUER || '', ...(process.env.AUTH_ISSUER_ALIASES || '').split(',')]
  .map(value => value.trim().replace(/\/+$/, '')).filter(Boolean))];
const audience = process.env.AUTH_AUDIENCE || 'https://wallet.privatedao.org/api';
const configuredPublicOrigin = process.env.PDAO_WALLET_API_ORIGIN || '';
let publicApiHostname = '';
try {
  const publicApiUrl = new URL(configuredPublicOrigin);
  if (publicApiUrl.protocol !== 'https:' || publicApiUrl.username || publicApiUrl.password ||
      publicApiUrl.pathname !== '/' || publicApiUrl.search || publicApiUrl.hash) throw new Error('invalid origin');
  publicApiHostname = publicApiUrl.hostname;
} catch {
  throw new Error('Wallet public API origin is not configured');
}
const keySets = new Map();
const MAX_BODY_BYTES = 200_000;
const CORS_ORIGINS = new Set([
  'https://wallet.privatedao.org',
  'https://localhost',
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
]);
const CORS_METHODS = new Set(['GET', 'POST']);
const CORS_HEADERS = new Set(['authorization', 'content-type']);

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !CORS_ORIGINS.has(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-max-age': '300',
    vary: 'Origin',
  };
}

function sendJson(res, status, body, req) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(req ? corsHeaders(req) : {}),
  });
  res.end(JSON.stringify(body));
}

function bearer(value) {
  if (typeof value !== 'string' || value.length > 8192) return '';
  return /^Bearer ([A-Za-z0-9._~-]+)$/.exec(value)?.[1] || '';
}

async function verifyClaims(header) {
  const token = bearer(header);
  if (!token || !audience || !issuers.length) return null;
  for (const issuer of issuers) {
    try {
      let keys = keySets.get(issuer);
      if (!keys) {
        keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
        keySets.set(issuer, keys);
      }
      const { payload } = await jwtVerify(token, keys, { issuer: `${issuer}/`, audience, clockTolerance: 5 });
      return payload;
    } catch {
      // Only explicitly configured issuer aliases are tried.
    }
  }
  return null;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const SHADOW_QUERY_POSTS = new Set([
  '/v1/market/assets', '/v1/market/prices', '/v1/market/top-prices', '/v1/market/transfers',
  '/v1/trade/lifi/quote', '/v1/trade/lifi/status',
]);
function shadowWriteBlocked(_pathname, method) {
  if (process.env.PDAO_API_SHADOW_READ_ONLY !== 'true') return false;
  if (method === 'GET') return false;
  return !(method === 'POST' && SHADOW_QUERY_POSTS.has(_pathname));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url?.split('?')[0] === '/health')
    return sendJson(res, 200, { status: 'ok', service: 'pdao-wallet-api-shadow' }, req);
  let parsed;
  try { parsed = new URL(req.url || '/', 'http://localhost'); }
  catch { return sendJson(res, 400, { error: 'Invalid request path' }, req); }
  const pathname = parsed.pathname;
  const method = String(req.method || '').toUpperCase();
  if (method === 'OPTIONS') {
    const requestedMethod = String(req.headers['access-control-request-method'] || '').toUpperCase();
    const requestedHeaders = String(req.headers['access-control-request-headers'] || '')
      .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
    if (!CORS_ORIGINS.has(req.headers.origin) || !CORS_METHODS.has(requestedMethod) ||
        requestedHeaders.some(header => !CORS_HEADERS.has(header)))
      return sendJson(res, 403, { error: 'cors_preflight_rejected' }, req);
    res.writeHead(204, { ...corsHeaders(req), 'cache-control': 'no-store' });
    return res.end();
  }
  const isSupplyPath = pathname === '/api/supply/total.txt' ||
    pathname === '/api/supply/circulating.txt';
  if (!pathname.startsWith('/v1/') && !isSupplyPath)
    return sendJson(res, 404, { error: 'Not found' }, req);
  let body = '';
  try { body = await readBody(req); }
  catch (error) { return sendJson(res, error.statusCode || 400, { error: error.statusCode === 413 ? 'Request body too large' : 'Invalid request body' }, req); }
  if (shadowWriteBlocked(pathname, method)) return sendJson(res, 409, { error: 'wallet_api_shadow_read_only' }, req);
  // API Gateway moves the client Authorization header to this reserved header
  // when it authenticates to Cloud Run with its backend service account.
  const clientAuthorization = req.headers['x-forwarded-authorization'];
  const claims = await verifyClaims(clientAuthorization);
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([, value]) => typeof value === 'string'));
  delete headers.authorization;
  delete headers['x-forwarded-authorization'];
  if (typeof clientAuthorization === 'string') headers.authorization = clientAuthorization;
  const sourceIp = trustedGatewayClientIp(
    req.headers['x-forwarded-for'], req.headers.forwarded, req.headers['x-pdao-client-ip'],
  );
  if (pathname === '/v1/trade/solana-rpc/public' && !sourceIp) {
    console.warn('PDAO_PUBLIC_TRADE_CLIENT_IP_UNAVAILABLE', {
      edgeHeaderPresent: typeof req.headers['x-pdao-client-ip'] === 'string',
      forwardedPresent: typeof req.headers.forwarded === 'string',
      xForwardedForPresent: typeof req.headers['x-forwarded-for'] === 'string',
    });
  }
  const event = {
    rawPath: pathname,
    path: pathname,
    rawQueryString: parsed.search.slice(1),
    queryStringParameters: Object.fromEntries(parsed.searchParams.entries()),
    headers,
    body,
    isBase64Encoded: false,
    requestContext: {
      domainName: publicApiHostname,
      http: {
        method,
        sourceIp,
      },
      ...(claims ? { authorizer: { jwt: { claims } } } : {}),
    },
  };
  try {
    const result = await handler(event, { db: storage });
    const responseHeaders = result?.headers || {};
    const outputHeaders = {
      'content-type': responseHeaders['content-type'] || responseHeaders['Content-Type'] || 'application/json; charset=utf-8',
      'cache-control': responseHeaders['cache-control'] || responseHeaders['Cache-Control'] || 'no-store',
      'x-content-type-options': responseHeaders['x-content-type-options'] || 'nosniff',
      'referrer-policy': responseHeaders['referrer-policy'] || 'no-referrer',
      ...corsHeaders(req),
    };
    if (typeof responseHeaders.location === 'string') outputHeaders.location = responseHeaders.location;
    if (Array.isArray(result?.cookies)) outputHeaders['set-cookie'] = result.cookies;
    res.writeHead(Number(result?.statusCode) || 500, outputHeaders);
    res.end(typeof result?.body === 'string' ? result.body : JSON.stringify({ error: 'Invalid wallet response' }));
  } catch (error) {
    console.error('PDAO_WALLET_API_SHADOW_ERROR', { name: error?.name || 'Error' });
    sendJson(res, 503, { error: 'PDAO Wallet API is temporarily unavailable' });
  }
});

server.listen(Number(process.env.PORT || 8080), '0.0.0.0');

