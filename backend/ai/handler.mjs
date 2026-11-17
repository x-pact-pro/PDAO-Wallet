/**
 * PDAO Wallet AI analysis service — AWS Lambda Node.js 22
 * PRIVATE ONLY: deploy behind an authenticated JWT API, not a public Function URL.
 * The model never signs, broadcasts or authorizes blockchain transactions.
 */
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';

const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'us-east-1' });
const MODEL = process.env.PDAO_AI_MODEL_ID || 'qwen.qwen3-32b-v1:0';
const GUARDRAIL = process.env.PDAO_AI_GUARDRAIL_ID;
const GUARDRAIL_VERSION = process.env.PDAO_AI_GUARDRAIL_VERSION;
const MAX_INPUT = 4000;
const ALLOWED = new Set(['market_summary', 'token_risk_explanation', 'portfolio_explanation', 'trade_plan_review']);

export async function handler(event) {
  // API Gateway JWT authorizer claims, not user-supplied identity.
  const claims = event?.requestContext?.authorizer?.jwt?.claims;
  if (!claims?.sub) return reply(401, { error: 'Authenticated wallet account required' });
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
