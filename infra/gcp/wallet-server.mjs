import http from 'node:http';
import { createRequire } from 'node:module';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Firestore } from '@google-cloud/firestore';

const require = createRequire(import.meta.url);
const { handler } = require('../../backend/wallet/handler.cjs');
const { FirestoreDynamoClient } = require('./wallet/firestore-dynamodb.cjs');
const projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
const databaseId = process.env.PDAO_WALLET_FIRESTORE_DATABASE || 'pdao-wallet-shadow';
if (process.env.PDAO_STORAGE_BACKEND !== 'firestore' || !projectId) throw new Error('Wallet shadow storage is not configured');
const storage = new FirestoreDynamoClient({ firestore: new Firestore({ projectId, databaseId }) });
const issuers = [...new Set([process.env.AUTH_ISSUER || '', ...(process.env.AUTH_ISSUER_ALIASES || '').split(',')]
  .map(value => value.trim().replace(/\/+$/, '')).filter(Boolean))];
const audience = process.env.AUTH_AUDIENCE || 'https://wallet.privatedao.org/api';
const keySets = new Map();
const MAX_BODY_BYTES = 200_000;

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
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

function shadowWriteBlocked(pathname, method, body) {
  if (process.env.PDAO_API_SHADOW_READ_ONLY !== 'true' || method !== 'POST') return false;
  if (pathname === '/v1/vaults' || pathname === '/v1/cards/early-access' || pathname === '/v1/early-access' ||
      pathname.startsWith('/v1/exchange/coinbase/')) return true;
  if (pathname === '/v1/trade/solana-rpc' || pathname === '/v1/trade/solana-rpc/public') {
    try { return JSON.parse(body).method === 'sendTransaction'; } catch { return true; }
  }
  if (pathname === '/v1/trade/evm-rpc') {
    try { return ['eth_sendRawTransaction', 'eth_sendTransaction', 'wallet_sendCalls'].includes(JSON.parse(body).method); }
    catch { return true; }
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url?.split('?')[0] === '/health')
    return sendJson(res, 200, { status: 'ok', service: 'pdao-wallet-api-shadow' });
  let parsed;
  try { parsed = new URL(req.url || '/', 'http://localhost'); }
  catch { return sendJson(res, 400, { error: 'Invalid request path' }); }
  const pathname = parsed.pathname;
  const method = String(req.method || '').toUpperCase();
  if (!pathname.startsWith('/v1/')) return sendJson(res, 404, { error: 'Not found' });
  let body = '';
  try { body = await readBody(req); }
  catch (error) { return sendJson(res, error.statusCode || 400, { error: error.statusCode === 413 ? 'Request body too large' : 'Invalid request body' }); }
  if (shadowWriteBlocked(pathname, method, body)) return sendJson(res, 409, { error: 'wallet_api_shadow_read_only' });
  const claims = await verifyClaims(req.headers.authorization);
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([, value]) => typeof value === 'string'));
  const event = {
    rawPath: pathname,
    path: pathname,
    rawQueryString: parsed.search.slice(1),
    queryStringParameters: Object.fromEntries(parsed.searchParams.entries()),
    headers,
    body,
    isBase64Encoded: false,
    requestContext: {
      http: { method, sourceIp: '' },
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
