'use strict'

const { digest, fail } = require('./contract.cjs')
const prefix = 'BILLING_SIM_V1#'

// Same low-level DynamoDB SDK and pk schema as the wallet backend. No default
// client, credentials, endpoint, table creation, TTL or production namespace.
function createDynamoBillingStore({ client, table, commands }) {
  if (typeof client?.send !== 'function' || typeof table !== 'string' ||
      !/^[A-Za-z0-9_.-]{3,255}$/.test(table)) fail('billing_store_configuration_required', 503)
  const { GetItemCommand, TransactWriteItemsCommand } = commands ?? require('@aws-sdk/client-dynamodb')
  const key = value => {
    if (typeof value !== 'string' || !/^(ACCOUNT|ORDER|RECEIPT|USAGE)#[a-f0-9]{64}$/.test(value))
      fail('invalid_billing_key')
    return prefix + value
  }
  return {
    async get(name) {
      const result = await client.send(new GetItemCommand({
        TableName: table, Key: { pk: { S: key(name) } }, ConsistentRead: true,
      }), { abortSignal: AbortSignal.timeout(6000) })
      if (!result.Item) return null
      const version = Number(result.Item.revision?.N)
      if (!Number.isSafeInteger(version) || version < 1 || typeof result.Item.document?.S !== 'string')
        fail('billing_corrupt_record', 503)
      let value
      try { value = JSON.parse(result.Item.document.S) } catch { fail('billing_corrupt_record', 503) }
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail('billing_corrupt_record', 503)
      return { version, value }
    },
    async transact(changes) {
      if (!Array.isArray(changes) || !changes.length || changes.length > 4 ||
          new Set(changes.map(change => change.key)).size !== changes.length) fail('invalid_billing_transaction')
      const items = changes.map(change => {
        const pk = key(change.key)
        if (change.version !== null && (!Number.isSafeInteger(change.version) || change.version < 1))
          fail('invalid_billing_revision')
        const document = JSON.stringify(change.value)
        if (!document || !change.value || typeof change.value !== 'object' || Array.isArray(change.value) ||
            Buffer.byteLength(document) > 250_000) fail('billing_record_too_large')
        return { Put: {
          TableName: table,
          Item: { pk: { S: pk }, revision: { N: String((change.version ?? 0) + 1) }, document: { S: document } },
          ConditionExpression: change.version === null ? 'attribute_not_exists(#pk)' : '#revision = :expected',
          ExpressionAttributeNames: change.version === null ? { '#pk': 'pk' } : { '#revision': 'revision' },
          ...(change.version === null ? {} : { ExpressionAttributeValues: { ':expected': { N: String(change.version) } } }),
        } }
      })
      try {
        await client.send(new TransactWriteItemsCommand({
          TransactItems: items, ClientRequestToken: digest(items).slice(0, 36),
        }), { abortSignal: AbortSignal.timeout(6000) })
      } catch (error) {
        if (error.name === 'TransactionConflictException' ||
            error.name === 'TransactionCanceledException' && error.CancellationReasons?.some(reason =>
              ['ConditionalCheckFailed', 'TransactionConflict'].includes(reason.Code))) {
          throw Object.assign(Error('billing_conflict'), { code: 'billing_conflict' })
        }
        throw error
      }
    },
  }
}

module.exports = { createDynamoBillingStore }
