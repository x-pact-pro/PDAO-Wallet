import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const originalTable = process.env.JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME

function loadLimiter() {
  class UpdateItemCommand { constructor(input) { this.input = input } }
  class DynamoDBClient {
    send() { throw new Error('provider-specific client must not be used') }
  }
  const module = { exports: {} }
  runInNewContext(readFileSync(new URL('./publicTradeRateLimit.cjs', import.meta.url), 'utf8'), {
    module,
    exports: module.exports,
    process,
    require(name) {
      if (name === 'node:crypto') return { createHash }
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, UpdateItemCommand }
      throw new Error(`Unexpected dependency ${name}`)
    },
  }, { filename: 'publicTradeRateLimit.cjs' })
  return module.exports.consumePublicTradeRateLimit
}

afterEach(() => {
  if (originalTable === undefined) delete process.env.JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME
  else process.env.JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME = originalTable
})

it('uses the injected storage adapter without constructing a provider-specific client', async () => {
  const consumePublicTradeRateLimit = loadLimiter()
  process.env.JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME = 'synthetic-public-trade-limits'
  const send = vi.fn(async command => {
    expect(command.input.TableName).toBe('synthetic-public-trade-limits')
    expect(command.input.Key.pk.S).toMatch(/^PUBLIC_TRADE#\d+#[a-f0-9]{64}$/)
    return {}
  })
  await expect(consumePublicTradeRateLimit({
    requestContext: { http: { sourceIp: '198.51.100.23' } },
  }, 1_798_694_400_000, { send })).resolves.toEqual({ state: 'allowed' })
  expect(send).toHaveBeenCalledOnce()
})

it('maps an injected quota conditional failure to a limited result', async () => {
  const consumePublicTradeRateLimit = loadLimiter()
  process.env.JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME = 'synthetic-public-trade-limits'
  const error = Object.assign(new Error('synthetic quota reached'), { name: 'ConditionalCheckFailedException' })
  const send = vi.fn(async () => { throw error })
  await expect(consumePublicTradeRateLimit({
    requestContext: { http: { sourceIp: '2001:db8::23' } },
  }, 1_798_694_400_000, { send })).resolves.toEqual({ state: 'limited' })
})
