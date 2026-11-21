import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'

const issuer = 'https://issuer.example/'
const audience = 'https://wallet.privatedao.org/api'
type Counter = { requests: number; expiresAt: number }

function testRuntime(env: Record<string, string> = {}) {
  const counters = new Map<string, Counter>()
  const bedrockCalls: { input: unknown }[] = []
  class TransactWriteItemsCommand { constructor(public input: any) {} }
  class ConverseCommand { constructor(public input: any) {} }
  class DynamoDBClient {
    async send(command: TransactWriteItemsCommand) {
      const transactions = command.input.TransactItems.map((entry: any) => entry.Update)
      const checks = transactions.map((value: any) => {
        const key = value.Key.pk.S as string
        const count = counters.get(key)?.requests ?? 0
        return count < Number(value.ExpressionAttributeValues[':limit'].N)
      })
      if (checks.some((pass: boolean) => !pass)) {
        const e = new Error('Quota exceeded') as Error & { CancellationReasons: { Code: string }[] }
        e.name = 'TransactionCanceledException'
        e.CancellationReasons = checks.map((pass: boolean) =>
          ({ Code: pass ? 'None' : 'ConditionalCheckFailed' }))
        throw e
      }
      for (const v of transactions) {
        const key = v.Key.pk.S as string
        counters.set(key, {
          requests: (counters.get(key)?.requests ?? 0) + 1,
          expiresAt: Number(v.ExpressionAttributeValues[':expires'].N),
        })
      }
      return {}
    }
  }
  class BedrockRuntimeClient {
    async send(command: ConverseCommand) {
      bedrockCalls.push({ input: command.input })
      return { output: { message: { content: [{ text: 'Test answer only' }] } },
        usage: { totalTokens: 12 } }
    }
  }
  let source = readFileSync(new URL('./handler.cjs', import.meta.url), 'utf8')
  const exports: { handler?: (event: unknown) => Promise<{ statusCode: number; body: string }> } = {}
  runInNewContext(source, {
    exports,
    process: { env: {
      AWS_REGION: 'us-east-1',
      AUTH_ISSUER: issuer,
      AUTH_AUDIENCE: audience,
      PDAO_AI_GUARDRAIL_ID: 'vig4cgkhvaan',
      PDAO_AI_GUARDRAIL_VERSION: '1',
      PDAO_AI_MODEL_ID: 'qwen.qwen3-32b-v1:0',
      PDAO_AI_QUOTA_TABLE: 'synthetic-only',
      ...env,
    } },
    Date,
    console,
    require: (name: string) => {
      if (name === '@aws-sdk/client-bedrock-runtime') return { BedrockRuntimeClient, ConverseCommand }
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, TransactWriteItemsCommand }
      if (name === 'node:crypto') return { createHash }
      throw new Error('Unexpected import: ' + name)
    },
  }, { filename: 'ai-handler.cjs' })
  return { handler: exports.handler!, counters, bedrockCalls }
}
function event(sub: string, overrides: Record<string, unknown> = {}) {
  return {
    requestContext: { authorizer: { jwt: { claims: {
      sub, iss: issuer, aud: audience,
      exp: String(Math.floor(Date.now() / 1000) + 3600),
      ...overrides,
    } } } },
    body: JSON.stringify({ task: 'trade_plan_review', prompt: 'Describe DCA risk, no live data' }),
  }
}
describe('Bedrock AI hardened quotas and authorization', () => {
  it('rejects incorrect issuer, audience and expired tokens before quota consumption', async () => {
    const { handler, counters, bedrockCalls } = testRuntime()
    expect((await handler(event('a', { iss: 'https://other.example/' }))).statusCode).toBe(401)
    expect((await handler(event('a', { aud: 'https://other.example/' }))).statusCode).toBe(401)
    expect((await handler(event('a', { exp: '1' }))).statusCode).toBe(401)
    expect(counters.size).toBe(0)
    expect(bedrockCalls).toHaveLength(0)
  })
  it('enforces six atomic requests per user per minute without blocking another user', async () => {
    const { handler, counters, bedrockCalls } = testRuntime()
    for (let i = 0; i < 6; i++) expect((await handler(event('auth0|A'))).statusCode).toBe(200)
    expect((await handler(event('auth0|A'))).statusCode).toBe(429)
    expect((await handler(event('auth0|B'))).statusCode).toBe(200)
    expect(bedrockCalls).toHaveLength(7)
    expect([...counters.keys()].some(key => key.includes('auth0|A'))).toBe(false)
  })
  it('fails closed without a quota table before invoking a model', async () => {
    const { handler, bedrockCalls } = testRuntime({ PDAO_AI_QUOTA_TABLE: '' })
    expect((await handler(event('auth0|A'))).statusCode).toBe(503)
    expect(bedrockCalls).toHaveLength(0)
  })
  it('pins immutable Guardrail version 1 on all real model invocations', async () => {
    const { handler, bedrockCalls } = testRuntime()
    expect((await handler(event('auth0|A'))).statusCode).toBe(200)
    const command = bedrockCalls[0].input as { guardrailConfig?: { guardrailVersion?: string } }
    expect(command.guardrailConfig?.guardrailVersion).toBe('1')
  })
})


function askEvent(ip = '203.0.113.10', message = 'Explain how Agent Exchange works', history: unknown[] = []) {
  return {
    rawPath: '/v1/ai/ask',
    headers: { origin: 'https://wallet.privatedao.org' },
    requestContext: { http: { method: 'POST', sourceIp: ip } },
    body: JSON.stringify({ message, history, services: ['Agent Exchange service'] }),
  }
}
describe('Ask PDAO real Bedrock consumer assistant API', () => {
  it('answers a public wallet visitor without requiring broken social login', async () => {
    const { handler, bedrockCalls } = testRuntime()
    const response = await handler(askEvent())
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body).assistant).toBe('Ask PDAO')
    expect(JSON.parse(response.body).executable).toBe(false)
    expect(bedrockCalls).toHaveLength(1)
    const payload = bedrockCalls[0].input as { system: { text: string }[] }
    expect(payload.system[0].text).toContain('PrivatePAY')
    expect(payload.system[0].text).toContain('Trading Bots')
  })
  it('rejects untrusted origins and missing gateway identity without invoking the model', async () => {
    const { handler, bedrockCalls } = testRuntime()
    const wrongOrigin = askEvent()
    wrongOrigin.headers.origin = 'https://evil.example'
    expect((await handler(wrongOrigin)).statusCode).toBe(403)
    const noSource = askEvent()
    noSource.requestContext.http.sourceIp = ''
    expect((await handler(noSource)).statusCode).toBe(403)
    expect(bedrockCalls).toHaveLength(0)
  })
  it('allows only the exact wallet production and Amplify origins', async () => {
    const { handler, bedrockCalls } = testRuntime()
    for (const [index, origin] of [
      'https://wallet.privatedao.org',
      'https://main.d1yr54h1b2l04l.amplifyapp.com',
      'https://main.d2iwf2bo6lci0r.amplifyapp.com',
      'https://localhost',
    ].entries()) {
      const request = askEvent(`203.0.113.${22 + index}`)
      request.headers.origin = origin
      expect((await handler(request)).statusCode).toBe(200)
    }
    const request = askEvent('203.0.113.27')
    request.headers.origin = 'https://attacker.example'
    expect((await handler(request)).statusCode).toBe(403)
    expect(bedrockCalls).toHaveLength(4)
  })
  it('enforces three public questions per IP per minute with an atomic quota', async () => {
    const { handler, bedrockCalls } = testRuntime()
    for (let i = 0; i < 3; i++) expect((await handler(askEvent())).statusCode).toBe(200)
    expect((await handler(askEvent())).statusCode).toBe(429)
    expect((await handler(askEvent('203.0.113.11'))).statusCode).toBe(200)
    expect(bedrockCalls).toHaveLength(4)
  })
  it('uses priced live catalog hints and requires explicit validated wallet context', async () => {
    const { handler, bedrockCalls } = testRuntime()
    const event = askEvent('203.0.113.79', 'What PDAO service could help me?')
    event.body = JSON.stringify({
      message: 'Which agent service is useful for token research?',
      services: [{ title: 'Token Intelligence', category: 'Research', price: 0.2, currency: 'USDC', summary: 'Token screening and reports' }],
      walletSummary: { sol: 1.25, eth: 0, estimatedUsd: 100 },
    })
    expect((await handler(event)).statusCode).toBe(200)
    const prompt = (bedrockCalls[0].input as { system: {text:string}[] }).system[0].text
    expect(prompt).toContain('Token Intelligence')
    expect(prompt).toContain('0.2 USDC')
    expect(prompt).toContain('browser-provided unverified holdings')
    expect(prompt).not.toContain('privateKey')
    const bad = askEvent('203.0.113.80', 'Hello')
    bad.body = JSON.stringify({ message: 'Hello', walletSummary: { privateKey: 'never', sol: 2 } })
    expect((await handler(bad)).statusCode).toBe(400)
  })
  it('does not accept oversized or malformed histories and blocks sensitive content', async () => {
    const { handler, bedrockCalls } = testRuntime()
    expect((await handler(askEvent('203.0.113.10', ''))).statusCode).toBe(400)
    expect((await handler(askEvent('203.0.113.10', 'Hello', Array(9).fill({role:'user',content:'hi'})))).statusCode).toBe(400)
    expect((await handler(askEvent('203.0.113.10', 'My seed phrase: neverevereverever'))).statusCode).toBe(400)
    expect(bedrockCalls).toHaveLength(0)
  })
})
