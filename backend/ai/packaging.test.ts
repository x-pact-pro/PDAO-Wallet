import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../../', import.meta.url))

it('renders the real collector into one Lambda and preserves origin and explicit-public-topic boundaries', async () => {
  const rendered = JSON.parse(execFileSync(process.execPath, [
    'scripts/render-cloudformation.mjs', 'infra/stacks/pdao-wallet-ai-backend.template.json',
  ], { cwd: root, encoding: 'utf8' }))
  const source = rendered.Resources.WalletAI.Properties.Code.ZipFile
  expect(source).not.toContain("require('./research.cjs')")
  expect(source).toContain('async function researchSources(')
  expect(source).not.toContain('__PDAO_SOURCE_FILE__')

  const quota = vi.fn(async () => ({}))
  const model = vi.fn(async () => ({
    output: { message: { content: [{ text: 'Fixture source-backed explanation [1].' }] } },
    usage: { totalTokens: 12 },
  }))
  const network = vi.fn(async () => new Response(
    '<html><h1>PDAO Wallet source fixture</h1><p>The wallet fixture describes design goals, not a deployed execution result.</p></html>',
    { headers: { 'Content-Type': 'text/html' } },
  ))
  class DynamoDBClient { send = quota }
  class BedrockRuntimeClient { send = model }
  class TransactWriteItemsCommand { constructor(public input: unknown) {} }
  class ConverseCommand { constructor(public input: unknown) {} }
  const exports: any = {}
  runInNewContext(source, {
    exports, Buffer, URL, URLSearchParams, AbortSignal, Date, fetch: network, console,
    process: { env: { AWS_REGION: 'us-east-1', PDAO_AI_QUOTA_TABLE: 'fixture-only',
      PDAO_AI_GUARDRAIL_ID: 'fixture-guardrail', PDAO_AI_GUARDRAIL_VERSION: '1' } },
    require: (name: string) => {
      if (name === 'node:crypto' || name === 'node:net') return nodeRequire(name)
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, TransactWriteItemsCommand }
      if (name === '@aws-sdk/client-bedrock-runtime') return { BedrockRuntimeClient, ConverseCommand }
      throw new Error('Unexpected packaged dependency: ' + name)
    },
  })
  const request = {
    rawPath: '/v1/ai/ask',
    headers: { origin: 'https://wallet.privatedao.org', authorization: 'Bearer fixture-not-forwarded' },
    requestContext: { http: { method: 'POST', sourceIp: '203.0.113.123' } },
    body: JSON.stringify({ message: 'Explain using my private planning context.',
      research: true, researchQuery: 'PDAO wallet', responseLanguage: 'en-US' }),
  }
  expect((await exports.handler({ ...request, headers: { origin: 'https://attacker.example' } })).statusCode).toBe(403)
  expect((await exports.handler({ ...request, requestContext: { http: { method: 'GET' } } })).statusCode).toBe(401)
  expect(network).not.toHaveBeenCalled()
  expect(quota).not.toHaveBeenCalled()

  const response = await exports.handler(request)
  expect(response.statusCode).toBe(200)
  expect(JSON.parse(response.body)).toMatchObject({
    executable: false, sources: [{ title: 'PrivateDAO', url: 'https://privatedao.org/' }],
  })
  expect(quota).toHaveBeenCalledTimes(1)
  expect(model).toHaveBeenCalledTimes(1)
  expect(network).toHaveBeenCalledTimes(1)
  const [url, options] = network.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe('https://privatedao.org')
  expect(options.headers).not.toHaveProperty('authorization')
  expect(JSON.stringify(network.mock.calls)).not.toContain('private planning')
  expect(JSON.stringify(network.mock.calls)).not.toContain('fixture-not-forwarded')
  expect(options.redirect).toBe('error')
})
