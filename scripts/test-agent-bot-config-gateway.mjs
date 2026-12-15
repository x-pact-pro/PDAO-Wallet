import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const template = readFileSync(new URL('../infra/template.yaml', import.meta.url), 'utf8')
const lines = template.split(/\r?\n/)
const marker = lines.findIndex(line => line.trim() === 'ZipFile: |')
assert.notEqual(marker, -1, 'CloudFormation inline Lambda source exists')
const source = []
for (const line of lines.slice(marker + 1)) {
  if (line.trim() && !line.startsWith('          ')) break
  source.push(line.startsWith('          ') ? line.slice(10) : '')
}
assert.ok(source.some(line => line.includes('exports.handler')), 'inline Lambda source was extracted')

const rows = new Map()
const keyOf = key => `${key.agentSub.S}\0${key.resourceKey.S}`
class Command { constructor(input) { this.input = input } }
class DynamoDBClient {
  async send(command) {
    const input = command.input
    if (command instanceof GetItemCommand) return { Item: rows.get(keyOf(input.Key)) }
    if (command instanceof PutItemCommand) { rows.set(keyOf(input.Item), structuredClone(input.Item)); return {} }
    if (command instanceof DeleteItemCommand) { rows.delete(keyOf(input.Key)); return {} }
    if (command instanceof QueryCommand) {
      const agentSub = input.ExpressionAttributeValues[':agent'].S
      const prefix = input.ExpressionAttributeValues[':prefix'].S
      const matching = [...rows.values()]
        .filter(item => item.agentSub.S === agentSub && item.resourceKey.S.startsWith(prefix))
        .sort((left, right) => left.resourceKey.S.localeCompare(right.resourceKey.S))
      const cursor = input.ExclusiveStartKey?.resourceKey?.S
      const remaining = cursor ? matching.filter(item => item.resourceKey.S > cursor) : matching
      const Items = remaining.slice(0, input.Limit)
      const hasMore = Items.length < remaining.length
      const LastEvaluatedKey = hasMore ? { agentSub: { S: agentSub }, resourceKey: Items.at(-1).resourceKey } : undefined
      return { Items, ...(LastEvaluatedKey ? { LastEvaluatedKey } : {}) }
    }
    throw new Error('Unexpected DynamoDB command')
  }
}
class GetItemCommand extends Command {}
class PutItemCommand extends Command {}
class DeleteItemCommand extends Command {}
class QueryCommand extends Command {}

const sandbox = {
  exports: {},
  process: { env: { BOT_CONFIG_TABLE: 'test-bot-config', BOT_CONFIG_CLIENT_ID: 'pdao-bot-client' } },
  Buffer,
  console: { error() {} },
  require(name) {
    assert.equal(name, '@aws-sdk/client-dynamodb')
    return { DynamoDBClient, GetItemCommand, PutItemCommand, DeleteItemCommand, QueryCommand }
  },
}
vm.runInNewContext(source.join('\n'), sandbox)
const handler = sandbox.exports.handler
const invoke = (method, rawPath, { agent = 'agent-one', azp = 'pdao-bot-client', scope = '', body, headers = { 'content-type': 'application/json' }, queryStringParameters } = {}) => handler({
  rawPath,
  headers,
  body: body === undefined ? undefined : JSON.stringify(body),
  isBase64Encoded: false,
  queryStringParameters,
  requestContext: { requestId: 'test-request', http: { method }, authorizer: { jwt: { claims: { sub: agent, ...(azp === null ? {} : { azp }), scope } } } },
})
const json = result => JSON.parse(result.body)
const validSettings = {
  name: 'Momentum bot',
  network: 'Solana Mainnet',
  strategy: 'Momentum',
  tokens: 'SOL, USDC',
  maxOrder: '25',
  dailyBudget: '100',
  slippage: '50',
  stopLoss: '8',
  takeProfit: '15',
  privacyMode: 'public_only',
  teamBots: [{ id: 'scout', name: 'Market Scout', role: 'Research', strategy: 'Momentum watch', scope: 'Public market signals', enabled: false }],
}

assert.equal((await handler({ rawPath: '/health' })).statusCode, 200)
assert.equal((await handler({ rawPath: '/v1/bots' })).statusCode, 401)
assert.equal((await invoke('GET', '/v1/agent/identity')).statusCode, 403)
assert.equal((await invoke('GET', '/v1/agent/identity', { scope: 'agent.identity.read' })).statusCode, 200)
assert.equal((await invoke('GET', '/v1/bots')).statusCode, 403)
assert.equal((await invoke('GET', '/v1/bots', { azp: 'different-client', scope: 'bots.config.read' })).statusCode, 403)
assert.equal((await invoke('GET', '/v1/bots', { azp: null, scope: 'bots.config.read' })).statusCode, 403)
assert.equal((await invoke('GET', '/v1/bots/main%ZZ/settings', { scope: 'bots.config.read' })).statusCode, 400)
assert.equal((await invoke('GET', '/v1/bots/sk_live_12345678/settings', { scope: 'bots.config.read' })).statusCode, 400)
assert.equal((await invoke('GET', `/v1/bots/${'a'.repeat(64)}/settings`, { scope: 'bots.config.read' })).statusCode, 400)
assert.equal((await invoke('GET', '/v1/bots/main/files/sk_live_12345678.json', { scope: 'bots.config.read' })).statusCode, 400)
for (const excludedBase58Character of ['I', 'O', 'l']) {
  const identifier = `${'a'.repeat(63)}${excludedBase58Character}`
  assert.equal((await invoke('GET', `/v1/bots/${identifier}/settings`, { scope: 'bots.config.read' })).statusCode, 404)
}
const validBase58Filename = `${'a'.repeat(63)}l.json`
assert.equal((await invoke('GET', `/v1/bots/main/files/${validBase58Filename}`, { scope: 'bots.config.read' })).statusCode, 404)
assert.equal((await invoke('GET', `/v1/bots/${'z'.repeat(64)}/settings`, { scope: 'bots.config.read' })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, tokens: 'public api_key=not-accepted' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, name: 'Bot\u0001name' } })).statusCode, 400)

let response = await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: validSettings })
assert.equal(response.statusCode, 201)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: validSettings, headers: { 'content-type': 'text/plain' } })).statusCode, 415)
response = await invoke('GET', '/v1/bots/main/settings', { scope: 'bots.config.read' })
assert.equal(response.statusCode, 200)
assert.deepEqual(JSON.parse(JSON.stringify(json(response).settings)), validSettings)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { azp: 'different-client', scope: 'bots.config.write', body: { name: 'Other client write' } })).statusCode, 403)
response = await invoke('GET', '/v1/bots/main/settings', { scope: 'bots.config.read' })
assert.deepEqual(JSON.parse(JSON.stringify(json(response).settings)), validSettings, 'a different OAuth client cannot overwrite bot settings')
assert.equal((await invoke('GET', '/v1/bots/main/settings', { agent: 'agent-two', scope: 'bots.config.read' })).statusCode, 404)
assert.equal((await invoke('GET', '/v1/bots', { scope: 'bots.config.read', queryStringParameters: { cursor: 'eyJvd25lciI6Im90aGVyIn0' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.read', body: validSettings })).statusCode, 403)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, apiKey: 'not-accepted' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, tokens: 'sk_live_example-secret-value' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, dailyBudget: '-1' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, teamBots: [{ ...validSettings.teamBots[0], enabled: 'true' }] } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, teamBots: [{ ...validSettings.teamBots[0], id: 'sk_live_12345678' }] } })).statusCode, 400)

const fileContent = { name: 'Risk bot', network: 'Base', strategy: 'Risk review', tokens: 'ETH, USDC', maxOrder: '10' }
response = await invoke('PUT', '/v1/bots/main/files/profile.json', { scope: 'bots.config.write', body: { content: fileContent } })
assert.equal(response.statusCode, 201)
response = await invoke('GET', '/v1/bots/main/files/profile.json', { scope: 'bots.config.read' })
assert.equal(response.statusCode, 200)
assert.deepEqual(JSON.parse(JSON.stringify(json(response).content)), fileContent)
assert.equal((await invoke('GET', '/v1/bots/main/files/profile.json', { agent: 'agent-two', scope: 'bots.config.read' })).statusCode, 404)
assert.equal((await invoke('GET', '/v1/bots/main/files/..%2Fsecrets.json', { scope: 'bots.config.read' })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/files/profile.json', { scope: 'bots.config.write', body: { content: { ...fileContent, accessToken: 'not-accepted' } } })).statusCode, 400)
response = await invoke('GET', '/v1/bots/main/files', { scope: 'bots.config.read' })
assert.equal(response.statusCode, 200)
assert.deepEqual(json(response).files.map(file => file.name), ['profile.json'])
assert.equal((await invoke('DELETE', '/v1/bots/main/files/profile.json', { scope: 'bots.config.write' })).statusCode, 204)
assert.equal((await invoke('GET', '/v1/bots/main/files/profile.json', { scope: 'bots.config.read' })).statusCode, 404)
assert.equal((await invoke('DELETE', '/v1/bots/main/settings', { scope: 'bots.config.write' })).statusCode, 204)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { name: 'x'.repeat(33000) } })).statusCode, 413)

for (let index = 0; index < 201; index++) {
  const fileName = `page-${String(index).padStart(3, '0')}.json`
  await invoke('PUT', `/v1/bots/main/files/${fileName}`, { scope: 'bots.config.write', body: { content: fileContent } })
  const botId = `bot-${String(index).padStart(3, '0')}`
  await invoke('PUT', `/v1/bots/${botId}/settings`, { scope: 'bots.config.write', body: validSettings })
}
response = await invoke('GET', '/v1/bots/main/files', { scope: 'bots.config.read' })
assert.equal(response.statusCode, 200)
const firstFilePage = json(response)
assert.equal(firstFilePage.files.length, 200)
assert.equal(firstFilePage.truncated, true)
assert.equal(typeof firstFilePage.nextCursor, 'string')
response = await invoke('GET', '/v1/bots/main/files', { scope: 'bots.config.read', queryStringParameters: { cursor: firstFilePage.nextCursor } })
assert.equal(response.statusCode, 200)
assert.equal(json(response).files.length, 1)
assert.equal(json(response).truncated, false)
assert.equal(json(response).nextCursor, undefined)

response = await invoke('GET', '/v1/bots', { scope: 'bots.config.read' })
assert.equal(response.statusCode, 200)
const firstBotPage = json(response)
assert.equal(firstBotPage.resources.length, 200)
assert.equal(firstBotPage.truncated, true)
let allResources = [...firstBotPage.resources]
let nextBotCursor = firstBotPage.nextCursor
while (nextBotCursor) {
  response = await invoke('GET', '/v1/bots', { scope: 'bots.config.read', queryStringParameters: { cursor: nextBotCursor } })
  assert.equal(response.statusCode, 200)
  const nextPage = json(response)
  allResources.push(...nextPage.resources)
  nextBotCursor = nextPage.nextCursor
  assert.ok(allResources.length <= 402, 'pagination terminates without duplicate or looping pages')
}
assert.equal(allResources.length, 402)
assert.equal(new Set(allResources.map(resource => resource.key)).size, 402)

for (const [route, scope] of [
  ['RouteKey: GET /v1/bots', 'bots.config.read'],
  ['RouteKey: GET /v1/bots/{botId}/settings', 'bots.config.read'],
  ['RouteKey: PUT /v1/bots/{botId}/settings', 'bots.config.write'],
  ['RouteKey: DELETE /v1/bots/{botId}/settings', 'bots.config.write'],
  ['RouteKey: GET /v1/bots/{botId}/files', 'bots.config.read'],
  ['RouteKey: GET /v1/bots/{botId}/files/{fileName}', 'bots.config.read'],
  ['RouteKey: PUT /v1/bots/{botId}/files/{fileName}', 'bots.config.write'],
  ['RouteKey: DELETE /v1/bots/{botId}/files/{fileName}', 'bots.config.write'],
]) {
  const start = template.indexOf(route)
  assert.notEqual(start, -1, `CloudFormation includes ${route}`)
  assert.ok(template.slice(start, start + 300).includes(`- ${scope}`), `${route} requires ${scope}`)
}
assert.match(template, /DeletionPolicy: Retain\s+UpdateReplacePolicy: Retain\s+Properties:\s+TableName: pdao-wallet-agent-bot-config/)
assert.match(template, /PointInTimeRecoveryEnabled: true/)
assert.match(template, /BOT_CONFIG_CLIENT_ID: !Ref BotConfigClientId/)
assert.ok(template.includes("AllowedPattern: '^[A-Za-z0-9._:-]+$'"), 'bot client ID parameter validates its format')
assert.match(template, /DeletionProtectionEnabled: true/)
assert.match(template, /AgentStage:[\s\S]*?DefaultRouteSettings:\s+ThrottlingBurstLimit: 40\s+ThrottlingRateLimit: 20/)
assert.match(template, /AllowMethods:[\s\S]*?- PUT[\s\S]*?- DELETE/)

console.log('Descope bot-config authorization, validation, isolation and storage-boundary checks passed.')
