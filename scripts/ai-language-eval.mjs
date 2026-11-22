#!/usr/bin/env node
// Fixed, project-authored synthetic cases only. This helper has no AWS credentials
// and never invokes a provider. Execute the captured commands with approved tooling.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../backend/ai/handler.cjs', import.meta.url), 'utf8')
const casesText = readFileSync(new URL('../backend/ai/evaluation/language-cases.json', import.meta.url), 'utf8')
const cases = JSON.parse(casesText)
const sha256 = value => createHash('sha256').update(value).digest('hex')
const [mode, resultPath] = process.argv.slice(2)

export function languageScreen(language, text) {
  const letters = [...text].filter(char => /\p{L}/u.test(char))
  const ratio = pattern => letters.filter(char => pattern.test(char)).length / Math.max(1, letters.length)
  if (language === 'ar') return ratio(/\p{Script=Arabic}/u) > 0.55
  if (language === 'zh') return ratio(/\p{Script=Han}/u) > 0.55
  if (language === 'ja') return ratio(/[\p{Script=Hiragana}\p{Script=Katakana}]/u) > 0.15
  const markers = {
    en: /\b(the|does|not|is|a|requires|card|policy)\b/gi,
    es: /\b(el|la|los|una|que|pago|política|límite|presupuesto|evidencia)\b/gi,
    fr: /\b(le|la|une|des|pas|est|politique|exécution|enregistrée)\b/gi,
  }
  return ratio(/\p{Script=Latin}/u) > 0.8 && (text.match(markers[language]) || []).length >= 3
}

if (mode === 'requests') {
  const template = JSON.parse(readFileSync(new URL('../infra/stacks/pdao-wallet-ai-backend.template.json', import.meta.url), 'utf8'))
  const resource = Object.values(template.Resources).find(item => item.Properties?.FunctionName === 'pdao-wallet-ai-analysis')
  const settings = resource.Properties.Environment.Variables
  const requests = []
  for (const item of cases) {
    const captured = []
    class Command { constructor(input) { this.input = input } }
    const exports = {}
    runInNewContext(source, {
      exports, Date, console: { error() {} },
      process: { env: {
        AWS_REGION: 'us-east-1',
        PDAO_AI_MODEL_ID: settings.PDAO_AI_MODEL_ID,
        PDAO_AI_GUARDRAIL_ID: settings.PDAO_AI_GUARDRAIL_ID,
        PDAO_AI_GUARDRAIL_VERSION: settings.PDAO_AI_GUARDRAIL_VERSION,
        PDAO_AI_QUOTA_TABLE: 'local-evaluation-no-database',
        AUTH_ISSUER: 'https://fixture.invalid', AUTH_AUDIENCE: 'fixture-audience',
      } },
      require(name) {
        if (name === 'node:crypto') return { createHash }
        if (name === '@aws-sdk/client-dynamodb') return {
          TransactWriteItemsCommand: Command, DynamoDBClient: class { async send() { return {} } },
        }
        if (name === '@aws-sdk/client-bedrock-runtime') return {
          ConverseCommand: Command, BedrockRuntimeClient: class {
            async send(command) {
              captured.push(command.input)
              return { output: { message: { content: [{ text: 'Request captured; no inference ran.' }] } } }
            }
          },
        }
        throw new Error('Unexpected dependency')
      },
    })
    const event = item.entry === 'ask'
      ? { rawPath: '/v1/ai/ask', headers: { origin: 'https://wallet.privatedao.org' },
        requestContext: { http: { method: 'POST', sourceIp: '203.0.113.10' } } }
      : { requestContext: { authorizer: { jwt: { claims: {
        iss: 'https://fixture.invalid', aud: 'fixture-audience', sub: 'synthetic-evaluation',
        exp: Math.floor(Date.now() / 1000) + 300,
      } } } } }
    const response = await exports.handler({ ...event, body: JSON.stringify(item.payload) })
    if (response.statusCode !== 200 || captured.length !== 1) throw new Error(`Case ${item.id} failed request capture`)
    requests.push({ id: item.id, expectedLanguage: item.language, command: captured[0] })
  }
  if (requests.length > 9 || requests.some(item => item.command.inferenceConfig.maxTokens > 550)) throw new Error('Evaluation budget exceeded')
  console.log(JSON.stringify({
    status: 'REQUESTS_ONLY_NOT_INVOKED', region: 'us-east-1',
    sourceSha256: sha256(source), casesSha256: sha256(casesText),
    boundary: 'Candidate handler request construction; fixture gateway identity and quota. A later provider call does not prove deployed gateway/auth/quota E2E.',
    maxCalls: requests.length, maxOutputTokens: requests.reduce((sum, item) => sum + item.command.inferenceConfig.maxTokens, 0),
    requests,
  }, null, 2))
} else if (mode === 'score' && resultPath) {
  const recorded = JSON.parse(readFileSync(resultPath, 'utf8'))
  const results = cases.map(item => {
    const matches = recorded.cases.filter(result => result.id === item.id)
    if (matches.length !== 1) throw new Error(`Missing or duplicate result: ${item.id}`)
    const result = matches[0]
    const text = typeof result.text === 'string' ? result.text : ''
    return {
      id: item.id, expectedLanguage: item.language, languageScreen: languageScreen(item.language, text),
      complete: result.stopReason === 'end_turn', nonempty: Boolean(text.trim()),
      providerRequestId: result.requestId ?? null,
    }
  })
  console.log(JSON.stringify({
    evidence: recorded.evidence, casesSha256: sha256(casesText),
    metric: 'Deterministic script/word screen only; human review is needed for fluency, factual accuracy and refusal quality.',
    passed: results.filter(item => item.languageScreen && item.complete && item.nonempty).length,
    total: results.length, results,
  }, null, 2))
} else {
  throw new Error('Usage: node scripts/ai-language-eval.mjs requests | score <private-provider-results.json>')
}
