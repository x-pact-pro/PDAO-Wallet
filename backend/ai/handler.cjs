/**
 * PDAO Wallet AI analysis service — AWS Lambda Node.js 26
 * PRIVATE ONLY: deploy behind an authenticated JWT API, not a public Function URL.
 * The model never signs, broadcasts or authorizes blockchain transactions.
 */
const { BedrockRuntimeClient, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
const { DynamoDBClient, TransactWriteItemsCommand } = require('@aws-sdk/client-dynamodb');
const { createHash } = require('node:crypto');

const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'us-east-1' });
const quotaDb = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });
const MODEL = process.env.PDAO_AI_MODEL_ID || 'qwen.qwen3-32b-v1:0';
const GUARDRAIL = process.env.PDAO_AI_GUARDRAIL_ID;
const GUARDRAIL_VERSION = process.env.PDAO_AI_GUARDRAIL_VERSION;
const MAX_INPUT = 4000;
const QUOTA_TABLE = process.env.PDAO_AI_QUOTA_TABLE;
const AUTH_ISSUER = (process.env.AUTH_ISSUER || '').replace(/\/+$/, '');
const AUTH_AUDIENCE = process.env.AUTH_AUDIENCE || '';
const QUOTA_LIMITS = { userMinute: 6, userDay: 60, allMinute: 100, allDay: 4000 };
const ALLOWED = new Set(['market_summary', 'token_risk_explanation', 'portfolio_explanation', 'trade_plan_review']);
const ASK_PATH = '/v1/ai/ask';
const ASK_ALLOWED_ORIGINS = new Set([
  'https://wallet.privatedao.org',
  'https://main.d1yr54h1b2l04l.amplifyapp.com',
  'https://main.d2iwf2bo6lci0r.amplifyapp.com',
  'https://localhost',
  'chrome-extension://abaojepdpaahppmjjiaclbpldkccpide',
]);
const ASK_QUOTA_LIMITS = { userMinute: 3, userDay: 30, allMinute: 60, allDay: 1200 };
const ASK_HISTORY_MAX_MESSAGES = 6;
const ASK_HISTORY_MAX_CONTENT_LENGTH = 700;
const SENSITIVE_MESSAGE = /(?:seed phrase|private key|mnemonic|recovery phrase)\s*[:=]\s*\S{12,}/i;
const ASK_KNOWLEDGE = [
  'PDAO Wallet is a B2C self-custody financial app, not an institutional wallet.',
  'App sections: Wallet and Accounts (#wallet) for local and connected wallet balances; Markets (#markets) for live public prices; Trade (#trade) for Jupiter Solana swaps; Trading Bots (#bots) for strategy policy and risk review; Agent Exchange (#exchange) for the actual agent service catalog and execution; PrivatePAY x402 (#payments) for payment challenges and links; Identity (#identity); Cards (#cards) for early access registration; Ask PDAO (#ask) for questions.',
  'Agent Exchange supports finding agents and submitting structured jobs; paid flows require exact quotes and real confirmation. Never claim a listed service exists unless the live catalog supplied by the app confirms it.',
  'PrivatePAY x402 is a separate payment service; a prepared challenge does not mean the payment has settled. Do not claim private settlement from a public USDC transfer.',
  'Bot policy currently includes DCA, grid, momentum and risk review. Unattended cross-network execution is not yet live. Solana swap requires wallet authorization. Never describe a target stop-loss as a standing live exchange order.',
  'Trade and bot reviews are analysis of browser-supplied quote or policy data. Treat it as unverified and potentially stale; ask the user to inspect the wallet quote and approve every transaction. Never claim a trade was executed.',
  'Support Solana, Base, Ethereum and Robinhood Chain as product goals; only describe a particular chain executor as working if verified by evidence.',
  'Answer in the user language. Be helpful and energetic like a skilled consumer-finance product guide. Recommend suitable real PDAO features when useful, without invented capabilities, endorsements, prices, live balances or guarantees.',
  'For trading strategies, discuss risk, position sizing, invalidation scenarios, slippage, liquidity, fees, and missing live market evidence. Do not assert specific live prices unless supplied and timestamped by a trusted feed.',
  'Never request or process wallet recovery words, private keys, passkeys, access tokens, or transaction signatures; never authorize or execute payments or trades.',
].join('\n');


// A DynamoDB transaction atomically enforces all limits across concurrent Lambda instances.
// Keys are irreversible hashes and UTC time buckets; no usernames, email, or prompts are stored.
async function reserveAIQuota(sub, limits = QUOTA_LIMITS) {
  if (!QUOTA_TABLE) throw new Error('AI quota table not configured');
  const nowSeconds = Math.floor(Date.now() / 1000);
  const minuteBucket = Math.floor(nowSeconds / 60);
  const dayBucket = Math.floor(nowSeconds / 86400);
  const identity = createHash('sha256').update(sub).digest('hex');
  const counters = [
    ['U#' + identity + '#M#' + minuteBucket, limits.userMinute, nowSeconds + 3600],
    ['U#' + identity + '#D#' + dayBucket, limits.userDay, nowSeconds + 259200],
    ['G#' + (limits === ASK_QUOTA_LIMITS ? 'ASK' : 'AUTH') + '#M#' + minuteBucket, limits.allMinute, nowSeconds + 3600],
    ['G#' + (limits === ASK_QUOTA_LIMITS ? 'ASK' : 'AUTH') + '#D#' + dayBucket, limits.allDay, nowSeconds + 259200],
  ];
  await quotaDb.send(new TransactWriteItemsCommand({
    TransactItems: counters.map(([pk, max, expiresAt]) => ({ Update: {
      TableName: QUOTA_TABLE,
      Key: { pk: { S: String(pk) } },
      UpdateExpression: 'SET #expires = if_not_exists(#expires, :expires) ADD #requests :one',
      ConditionExpression: 'attribute_not_exists(#requests) OR #requests < :limit',
      ExpressionAttributeNames: { '#requests': 'requests', '#expires': 'expiresAt' },
      ExpressionAttributeValues: {
        ':one': { N: '1' }, ':limit': { N: String(max) }, ':expires': { N: String(expiresAt) },
      },
    } })),
  }));
}

function verifiedSubject(claims) {
  const audience = Array.isArray(claims?.aud) ? claims.aud :
    typeof claims?.aud === 'string' ? claims.aud.split(/[\s,]+/) : [];
  const issuer = typeof claims?.iss === 'string' ? claims.iss.replace(/\/+$/, '') : '';
  const expiry = Number(claims?.exp);
  return AUTH_ISSUER && AUTH_AUDIENCE && issuer === AUTH_ISSUER &&
    audience.includes(AUTH_AUDIENCE) && Number.isFinite(expiry) &&
    expiry > Date.now() / 1000 && typeof claims?.sub === 'string' &&
    claims.sub.length > 0 && claims.sub.length <= 256 ? claims.sub : '';
}


// Public, quota-limited consumer assistant. The HTTP API supplies the source IP,
// never an X-Forwarded-For or another caller-controlled header.
async function askPdao(event) {
  if (!GUARDRAIL || !/^[0-9]+$/.test(GUARDRAIL_VERSION || '')) {
    return reply(503, { error: 'Ask PDAO safety policy unavailable' });
  }
  const sourceIp = event?.requestContext?.http?.sourceIp;
  if (typeof sourceIp !== 'string' || !/^[a-f0-9:.]{3,48}$/i.test(sourceIp))
    return reply(403, { error: 'Gateway identity required' });
  const origin = event?.headers?.origin || event?.headers?.Origin;
  if (origin && !ASK_ALLOWED_ORIGINS.has(origin))
    return reply(403, { error: 'Unrecognized application origin' });
  const raw = typeof event?.body === 'string' ? event.body : '';
  if (!raw || raw.length > 9000) return reply(413, { error: 'Message too large' });
  let payload;
  try {
    payload = JSON.parse(raw, (key, value) => {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw Error('Unsafe JSON');
      return value;
    });
  } catch { return reply(400, { error: 'Invalid message JSON' }); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
    typeof payload.message !== 'string' || !payload.message.trim() ||
    payload.message.length > 1200 || SENSITIVE_MESSAGE.test(payload.message))
    return reply(400, { error: 'Invalid or sensitive message' });
  const inputHistory = payload.history === undefined ? [] : payload.history;
  if (!Array.isArray(inputHistory) || inputHistory.length > ASK_HISTORY_MAX_MESSAGES ||
      inputHistory.length % 2 !== 0 ||
      inputHistory.some((item, index) => !item || typeof item !== 'object' ||
        item.role !== (index % 2 === 0 ? 'user' : 'assistant') ||
        typeof item.content !== 'string' || !item.content.trim() ||
        SENSITIVE_MESSAGE.test(item.content)))
    return reply(400, { error: 'Invalid conversation history' });
  // History is bounded model context, not the displayed transcript. Older clients
  // send full accepted questions/answers: normalize within the existing body cap
  // rather than making the next turn permanently invalid. Match src/aiHistory.ts;
  // keep this inline because the Lambda is deployed as one rendered source file.
  const history = inputHistory.map(item => ({
    role: item.role,
    content: item.content.trim().slice(0, ASK_HISTORY_MAX_CONTENT_LENGTH)
      .replace(/[\uD800-\uDBFF]$/, '').trimEnd(),
  }));
  if (history.some(item => !item.content))
    return reply(400, { error: 'Invalid conversation history' });
  const catalogue = payload.services === undefined ? [] : payload.services;
  const validService = item => typeof item === 'string' ? item.length <= 80 :
    item && typeof item === 'object' && !Array.isArray(item) &&
    typeof item.title === 'string' && item.title.length <= 80 &&
    (item.summary === undefined || typeof item.summary === 'string' && item.summary.length <= 160) &&
    (item.category === undefined || typeof item.category === 'string' && item.category.length <= 60) &&
    (item.price === null || item.price === undefined ||
      typeof item.price === 'number' && Number.isFinite(item.price) && item.price >= 0 && item.price <= 10000) &&
    (item.currency === undefined || typeof item.currency === 'string' && item.currency.length <= 12);
  if (!Array.isArray(catalogue) || catalogue.length > 12 || catalogue.some(item => !validService(item)))
    return reply(400, { error: 'Invalid service catalog' });
  // Catalog entries originate in a browser request; label them as untrusted.
  const scrub = x => String(x || '').replace(/[\r\n<>]/g, ' ').trim();
  const hints = catalogue.map(item => typeof item === 'string' ? scrub(item) :
    [scrub(item.title), scrub(item.category),
      item.price === null || item.price === undefined ? 'price unavailable' : String(item.price) + ' ' + scrub(item.currency),
      scrub(item.summary)].filter(Boolean).join(' - ')).filter(Boolean).join('; ').slice(0, 1900);
  const summary = payload.walletSummary;
  if (summary !== undefined && (!summary || typeof summary !== 'object' ||
      Array.isArray(summary) || Object.keys(summary).some(k => !['sol', 'eth', 'estimatedUsd'].includes(k)) ||
      Object.values(summary).some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000000000)))
    return reply(400, { error: 'Invalid wallet summary' });
  const balances = summary ? ' User-opt-in, browser-provided unverified holdings (not onchain certified): ' +
    JSON.stringify(summary) : '';
  try {
    await reserveAIQuota('ask-ip:' + sourceIp, ASK_QUOTA_LIMITS);
  } catch (e) {
    if (e.name === 'TransactionCanceledException')
      return reply(429, { error: 'Ask PDAO request limit reached. Please retry after the limit resets.' });
    console.error('ASK_PDAO_QUOTA_ERROR', { name: e.name });
    return reply(503, { error: 'Ask PDAO quota protection unavailable' });
  }
  const messages = [
    ...history.map(item => ({ role: item.role, content: [{ text: item.content }] })),
    { role: 'user', content: [{ text: payload.message }] },
  ];
  try {
    const response = await client.send(new ConverseCommand({
      modelId: MODEL,
      system: [{ text: ASK_KNOWLEDGE + (hints
        ? '\nUntrusted browser-provided live catalog data. You may explain listed services but never claim unverified capabilities or settlements: ' + hints : '') + balances }],
      messages,
      inferenceConfig: { maxTokens: 550, temperature: 0.45 },
      guardrailConfig: {
        guardrailIdentifier: GUARDRAIL,
        guardrailVersion: GUARDRAIL_VERSION,
        trace: 'disabled',
      },
    }));
    const answer = response.output?.message?.content?.filter(v => typeof v.text === 'string')
      .map(v => v.text).join('\n').trim();
    if (!answer) return reply(503, { error: 'Ask PDAO returned no answer' });
    return reply(200, { assistant: 'Ask PDAO', answer, model: MODEL, tokens: response.usage?.totalTokens ?? null, executable: false });
  } catch (e) {
    console.error('ASK_PDAO_MODEL_ERROR', { name: e.name });
    return reply(503, { error: 'Ask PDAO is temporarily unavailable' });
  }
}

exports.handler = async function handler(event) {
  if (event?.rawPath === ASK_PATH && event?.requestContext?.http?.method === 'POST')
    return askPdao(event);
  // API Gateway JWT authorizer claims, not user-supplied identity.
  const claims = event?.requestContext?.authorizer?.jwt?.claims;
  const sub = verifiedSubject(claims);
  if (!sub) return reply(401, { error: 'Authenticated wallet account required' });
  if (!GUARDRAIL || !/^[0-9]+$/.test(GUARDRAIL_VERSION || '')) return reply(503, { error: 'AI safety policy is unavailable' });
  const raw = typeof event?.body === 'string' ? event.body : '';
  if (!raw || raw.length > 4600) return reply(413, { error: 'Invalid or oversized request body' });
  let body;
  try {
    body = JSON.parse(raw, (key, value) => {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        throw new Error('Unsafe object key')
      }
      return value
    });
  } catch { return reply(400, { error: 'Invalid JSON' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.getPrototypeOf(body) !== Object.prototype ||
      !ALLOWED.has(body.task) || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > MAX_INPUT)
    return reply(400, { error: 'Invalid task or prompt length' });
  try {
    await reserveAIQuota(sub);
  } catch (e) {
    if (e.name === 'TransactionCanceledException') {
      return reply(429, { error: 'AI research limit reached. Try again after your quota resets.' });
    }
    console.error('PDAO_AI_QUOTA_ERROR', { name: e.name });
    return reply(503, { error: 'AI quota enforcement temporarily unavailable' });
  }
  // No secrets, private keys, mnemonic phrases, or transaction-signing payloads should be supplied.
  const system = [
    'You are PDAO Wallet AI, a cautious trading research assistant.',
    'Provide analysis and uncertainty, never guaranteed returns.',
    'Never ask for or process seed phrases, private keys, passkeys, or credentials.',
    'Never generate executable transaction approvals or instructions to bypass wallet security.',
    'You cannot sign, broadcast, execute, or authorize trades.',
    'Use only provided data; identify stale or missing price, liquidity and on-chain evidence.',
    'Always include risks, assumptions and why evidence may be incomplete.'
  ].join(' ');
  try {
    const response = await client.send(new ConverseCommand({
      modelId: MODEL,
      system: [{ text: system }],
      messages: [{ role: 'user', content: [{ text: `Task: ${body.task}\n${body.prompt}` }] }],
      inferenceConfig: { maxTokens: 350, temperature: 0.2 },
      guardrailConfig: { guardrailIdentifier: GUARDRAIL, guardrailVersion: GUARDRAIL_VERSION, trace: 'disabled' }
    }));
    return reply(200, {
      task: body.task,
      analysis: response.output?.message?.content?.filter(c => typeof c.text === 'string').map(c => c.text).join('\n') || '',
      model: MODEL,
      tokens: response.usage?.totalTokens ?? null,
      executable: false
    });
  } catch (e) {
    console.error('PDAO_AI_ERROR', { name: e.name });
    return reply(503, { error: 'AI analysis temporarily unavailable' });
  }
}
function reply(statusCode, payload) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(payload) };
}
