import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'

type Item = Record<string, { S: string }>
function loadHandler() {
  const stored = new Map<string, Item>()
  class PutItemCommand {
    constructor(public input: { Item: Item; ConditionExpression?: string }) {}
  }
  class GetItemCommand {
    constructor(public input: { Key: Item }) {}
  }
  class DynamoDBClient {
    async send(command: PutItemCommand | GetItemCommand) {
      if (command instanceof PutItemCommand) {
        const pk = command.input.Item.pk.S
        if (stored.has(pk) && command.input.ConditionExpression) {
          const e = new Error('Item exists')
          e.name = 'ConditionalCheckFailedException'
          throw e
        }
        stored.set(pk, command.input.Item)
        return {}
      }
      return { Item: stored.get(command.input.Key.pk.S) }
    }
  }
  const exports: { handler?: (event: unknown) => Promise<{ statusCode: number; body: string }> } = {}
  const source = readFileSync(new URL('./handler.cjs', import.meta.url), 'utf8')
  runInNewContext(source, {
    exports,
    process: { env: { TABLE_NAME: 'synthetic-test-only' } },
    console,
    require: (name: string) => {
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, PutItemCommand, GetItemCommand }
      if (name === 'node:crypto') return { createHash }
      throw new Error('Unexpected dependency ' + name)
    }
  }, { filename: 'handler.cjs' })
  return { handler: exports.handler!, stored }
}
function makeEvent(method: string, path: string, sub?: string, body?: object) {
  return {
    rawPath: path,
    requestContext: {
      http: { method },
      ...(sub ? { authorizer: { jwt: { claims: { sub } } } } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  }
}
function syntheticWallet(sub: string, vaultId = 'v'.repeat(48)) {
  return {
    id: 'test-wallet', label: 'Synthetic ciphertext', mode: 'account', ownerSub: sub,
    ethereumAddress: '0x' + '1'.repeat(40),
    solanaAddress: '11111111111111111111111111111111',
    encrypted: 'aGVsbG8tc3ludGhldGljLWFlcy1nY20tY2lwaGVydGV4dA==',
    iv: 'AAAAAAAAAAAAAAAA', salt: '', createdAt: '2026-11-17T00:00:00Z',
    version: 2, protection: 'passkey', credentialId: 'b'.repeat(32), vaultId
  }
}
describe('owner-bound encrypted backup API (pure in-memory contract, no AWS traffic)', () => {
  it('requires a JWT owner subject for both operations', async () => {
    const { handler } = loadHandler()
    const record = syntheticWallet('auth0|A')
    expect((await handler(makeEvent('POST', '/v1/vaults', undefined, { vaultId: record.vaultId, wallet: record }))).statusCode).toBe(401)
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId))).statusCode).toBe(401)
  })
  it('binds stored ciphertext to the authenticated owner and blocks cross-account retrieval', async () => {
    const { handler, stored } = loadHandler()
    const record = syntheticWallet('auth0|A')
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: record.vaultId, wallet: record }))).statusCode).toBe(201)
    expect(stored.get('VAULT#' + record.vaultId)?.ownerSub.S).toBe('auth0|A')
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId, 'auth0|A'))).statusCode).toBe(200)
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId, 'auth0|B'))).statusCode).toBe(404)
  })
  it('rejects unowned ciphertext, unknown plaintext fields and duplicate cloud vaults', async () => {
    const { handler } = loadHandler()
    const good = syntheticWallet('auth0|A')
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|B', { vaultId: good.vaultId, wallet: good }))).statusCode).toBe(400)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: good.vaultId, wallet: { ...good, mnemonic: 'never store me' } }))).statusCode).toBe(400)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: good.vaultId, wallet: good }))).statusCode).toBe(201)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: good.vaultId, wallet: good }))).statusCode).toBe(409)
  })
  it('keeps legacy records without verified owner metadata inaccessible', async () => {
    const { handler, stored } = loadHandler()
    const record = syntheticWallet('auth0|A')
    stored.set('VAULT#' + record.vaultId, { pk: { S: 'VAULT#' + record.vaultId }, record: { S: JSON.stringify(record) } })
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId, 'auth0|A'))).statusCode).toBe(404)
  })
})
