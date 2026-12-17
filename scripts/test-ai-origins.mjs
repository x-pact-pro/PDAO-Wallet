import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../backend/ai/handler.cjs', import.meta.url), 'utf8')
const moduleExports = {}
class TransactWriteItemsCommand { constructor(input) { this.input = input } }
class ConverseCommand { constructor(input) { this.input = input } }
class DynamoDBClient { async send() { return {} } }
class BedrockRuntimeClient {
  async send() {
    return { output: { message: { content: [{ text: 'Review only.' }] } }, usage: { totalTokens: 3 } }
  }
}

runInNewContext(source, {
  exports: moduleExports,
  process: { env: {
    AWS_REGION: 'us-east-1',
    PDAO_AI_GUARDRAIL_ID: 'synthetic-guardrail',
    PDAO_AI_GUARDRAIL_VERSION: '1',
    PDAO_AI_QUOTA_TABLE: 'synthetic-only',
  } },
  Date,
  console,
  require: name => {
    if (name === '@aws-sdk/client-bedrock-runtime') return { BedrockRuntimeClient, ConverseCommand }
    if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, TransactWriteItemsCommand }
    if (name === 'node:crypto') return { createHash }
    throw new Error(`Unexpected import: ${name}`)
  },
}, { filename: 'ai-handler.cjs' })

const manifest = JSON.parse(readFileSync(new URL('../platforms/chrome/manifest.json', import.meta.url), 'utf8'))
const manifestHash = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
const extensionId = Array.from(manifestHash.slice(0, 32), nibble => String.fromCharCode(97 + parseInt(nibble, 16))).join('')
const extensionOrigin = `chrome-extension://${extensionId}`
const stack = JSON.parse(readFileSync(new URL('../infra/stacks/pdao-wallet-beta-backend.template.json', import.meta.url), 'utf8'))
const gatewayOrigins = [
  'https://wallet.privatedao.org',
  'https://localhost',
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
]
assert.deepEqual([...stack.Resources.WalletHttpApi.Properties.CorsConfiguration.AllowOrigins].sort(), [...gatewayOrigins].sort())
// The managed HTTP API rejected chrome-extension origins. Ask still validates the
// canonical extension ID when the request reaches the Lambda through a supported path.
const firefoxExtensionOrigin = 'moz-extension://8f2d1a7c-34b9-4b72-9bc1-a8f4f5c7d012'
const allowedOrigins = [...gatewayOrigins, extensionOrigin, firefoxExtensionOrigin]
for (const [index, origin] of allowedOrigins.entries()) {
  const response = await moduleExports.handler({
    rawPath: '/v1/ai/ask',
    headers: { origin },
    requestContext: { http: { method: 'POST', sourceIp: `203.0.113.${index + 10}` } },
    body: JSON.stringify({ message: 'Review a proposed SOL to USDC swap. Analysis only.' }),
  })
  assert.equal(response.statusCode, 200, `expected the wallet origin ${origin} to be accepted`)
  assert.equal(JSON.parse(response.body).executable, false)
}

const rejected = await moduleExports.handler({
  rawPath: '/v1/ai/ask',
  headers: { origin: 'moz-extension://not-a-firefox-uuid' },
  requestContext: { http: { method: 'POST', sourceIp: '203.0.113.20' } },
  body: JSON.stringify({ message: 'Review a proposed swap.' }),
})
assert.equal(rejected.statusCode, 403, 'unexpected browser origin must be rejected')
for (const origin of [
  'https://main.d1yr54h1b2l04l.amplifyapp.com',
  'https://main.d2iwf2bo6lci0r.amplifyapp.com',
]) {
  const response = await moduleExports.handler({
    rawPath: '/v1/ai/ask', headers: { origin },
    requestContext: { http: { method: 'POST', sourceIp: '203.0.113.21' } },
    body: JSON.stringify({ message: 'Review a proposed swap.' }),
  })
  assert.equal(response.statusCode, 403, `retired hosting origin must be rejected: ${origin}`)
}
process.stdout.write('Ask PDAO origin allowlist: passed\n')
