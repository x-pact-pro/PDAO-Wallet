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
      const Items = [...rows.values()].filter(item => item.agentSub.S === agentSub && item.resourceKey.S.startsWith(prefix)).slice(0, input.Limit)
      return { Items, ...(rows.size > Items.length ? { LastEvaluatedKey: { marker: true } } : {}) }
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
  process: { env: { BOT_CONFIG_TABLE: 'test-bot-config' } },
  Buffer,
  console: { error() {} },
  require(name) {
    assert.equal(name, '@aws-sdk/client-dynamodb')
    return { DynamoDBClient, GetItemCommand, PutItemCommand, DeleteItemCommand, QueryCommand }
  },
}
vm.runInNewContext(source.join('\n'), sandbox)
const handler = sandbox.exports.handler
const invoke = (method, rawPath, { agent = 'agent-one', scope = '', body, headers = { 'content-type': 'application/json' } } = {}) => handler({
  rawPath,
  headers,
  body: body === undefined ? undefined : JSON.stringify(body),
  isBase64Encoded: false,
  requestContext: { requestId: 'test-request', http: { method }, authorizer: { jwt: { claims: { sub: agent, scope } } } },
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
assert.equal((await invoke('GET', '/v1/bots/main%ZZ/settings', { scope: 'bots.config.read' })).statusCode, 400)

let response = await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: validSettings })
assert.equal(response.statusCode, 201)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: validSettings, headers: { 'content-type': 'text/plain' } })).statusCode, 415)
response = await invoke('GET', '/v1/bots/main/settings', { scope: 'bots.config.read' })
assert.equal(response.statusCode, 200)
assert.deepEqual(JSON.parse(JSON.stringify(json(response).settings)), validSettings)
assert.equal((await invoke('GET', '/v1/bots/main/settings', { agent: 'agent-two', scope: 'bots.config.read' })).statusCode, 404)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.read', body: validSettings })).statusCode, 403)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, apiKey: 'not-accepted' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, tokens: 'sk_live_example-secret-value' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, dailyBudget: '-1' } })).statusCode, 400)
assert.equal((await invoke('PUT', '/v1/bots/main/settings', { scope: 'bots.config.write', body: { ...validSettings, teamBots: [{ ...validSettings.teamBots[0], enabled: 'true' }] } })).statusCode, 400)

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
assert.match(template, /DeletionProtectionEnabled: true/)
assert.match(template, /AllowMethods:[\s\S]*?- PUT[\s\S]*?- DELETE/)

console.log('Descope bot-config authorization, validation, isolation and storage-boundary checks passed.')
