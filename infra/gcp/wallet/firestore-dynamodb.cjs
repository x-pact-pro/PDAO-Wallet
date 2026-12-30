'use strict'

const { createHash } = require('node:crypto')
const { Firestore, Timestamp } = require('@google-cloud/firestore')

class PutItemCommand { constructor(input) { this.input = input } }
class GetItemCommand { constructor(input) { this.input = input } }
class UpdateItemCommand { constructor(input) { this.input = input } }
class DeleteItemCommand { constructor(input) { this.input = input } }
class QueryCommand { constructor(input) { this.input = input } }
class TransactWriteItemsCommand { constructor(input) { this.input = input } }

const attribute = (item, name) => item?.[name]?.S ?? item?.[name]?.N ?? item?.[name]?.BOOL
const number = value => {
  const raw = value?.N
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) throw new Error('Unsupported Dynamo numeric value')
  return BigInt(raw)
}
const conditionalError = () => Object.assign(new Error('Conditional check failed'), { name: 'ConditionalCheckFailedException' })
const transactionError = () => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
})

class FirestoreDynamoClient {
  constructor({ firestore, readOnly = process.env.PDAO_API_SHADOW_READ_ONLY === 'true' } = {}) {
    this.readOnly = readOnly === true
    const projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT
    const databaseId = process.env.PDAO_WALLET_FIRESTORE_DATABASE || 'pdao-wallet-shadow'
    this.firestore = firestore || new Firestore({ projectId, databaseId })
  }

  _ref(table, key) {
    if (typeof table !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(table)) throw new Error('Invalid table')
    const pk = key?.pk?.S
    const agentSub = key?.agentSub?.S
    const resourceKey = key?.resourceKey?.S
    let identity
    if (table === 'pdao-wallet-agent-bot-config' &&
      typeof agentSub === 'string' && agentSub.length > 0 && agentSub.length <= 1024 &&
      typeof resourceKey === 'string' && resourceKey.length > 0 && resourceKey.length <= 1024) {
      if (key.pk !== undefined) throw new Error('Invalid key')
      identity = `${agentSub}\0${resourceKey}`
    } else if (table !== 'pdao-wallet-agent-bot-config' &&
      typeof pk === 'string' && pk.length > 0 && pk.length <= 1024) identity = pk
    else throw new Error('Invalid key')
    const id = createHash('sha256').update(table).update('\0').update(identity).digest('hex')
    return this.firestore.collection('walletItems').doc(id)
  }

  _record(table, item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid item')
    const record = { table, item: structuredClone(item) }
    const expiry = item.expiresAt?.N
    if (typeof expiry === 'string' && /^\d+$/.test(expiry)) {
      const seconds = Number(expiry)
      if (Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 8_640_000_000_000) {
        record.ttlExpiresAt = Timestamp.fromMillis(seconds * 1000)
      }
    }
    return record
  }

  _condition(expression, item, values = {}) {
    if (!expression) return true
    const normalized = expression.replace(/\s+/g, ' ').trim()
    if (normalized === 'attribute_not_exists(pk)') return item === undefined
    if (normalized === 'revision = :revision') return attribute(item, 'revision') === attribute(values, ':revision')
    if (normalized === 'attemptId = :id') return attribute(item, 'attemptId') === attribute(values, ':id')
    if (normalized === 'attribute_not_exists(pk) OR expiresAt <= :now') {
      return item === undefined || number(item.expiresAt) <= number(values[':now'])
    }
    throw new Error('Unsupported Firestore condition')
  }

  async _put(input) {
    const ref = this._ref(input.TableName, input.Item)
    if (!input.ConditionExpression) {
      await ref.set(this._record(input.TableName, input.Item))
      return {}
    }
    return this.firestore.runTransaction(async tx => {
      const snapshot = await tx.get(ref)
      const current = snapshot.exists ? snapshot.data().item : undefined
      if (!this._condition(input.ConditionExpression, current, input.ExpressionAttributeValues)) throw conditionalError()
      tx.set(ref, this._record(input.TableName, input.Item))
      return {}
    })
  }

  async _get(input) {
    const ref = this._ref(input.TableName, input.Key)
    const snapshot = await ref.get()
    return snapshot.exists ? { Item: structuredClone(snapshot.data().item) } : {}
  }

  async _delete(input) {
    const ref = this._ref(input.TableName, input.Key)
    const snapshot = await ref.get()
    if (!snapshot.exists) return {}
    await ref.delete()
    return { Attributes: structuredClone(snapshot.data().item) }
  }

  async _query(input) {
    if (input.TableName !== 'pdao-wallet-agent-bot-config') throw new Error('Unsupported Firestore query')
    const names = input.ExpressionAttributeNames || {}
    const values = input.ExpressionAttributeValues || {}
    const resolve = token => token.startsWith('#') ? names[token] : token
    const expression = (input.KeyConditionExpression || '').replace(/\s+/g, ' ').trim()
    const match = /^(#[A-Za-z0-9_]+|[A-Za-z][A-Za-z0-9_]*)\s*=\s*(:[A-Za-z0-9_]+)\s+AND\s+begins_with\(\s*(#[A-Za-z0-9_]+|[A-Za-z][A-Za-z0-9_]*)\s*,\s*(:[A-Za-z0-9_]+)\s*\)$/.exec(expression)
    if (!match || resolve(match[1]) !== 'agentSub' || resolve(match[3]) !== 'resourceKey') throw new Error('Unsupported Firestore query')
    const agentSub = values[match[2]]?.S
    const prefix = values[match[4]]?.S
    if (typeof agentSub !== 'string' || typeof prefix !== 'string') throw new Error('Invalid query values')
    const pageSize = input.Limit === undefined ? 100 : input.Limit
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new Error('Invalid query limit')
    const collection = this.firestore.collection('walletItems')
    let query = collection.where('table', '==', input.TableName)
      .where('item.agentSub.S', '==', agentSub)
      .where('item.resourceKey.S', '>=', prefix)
      .where('item.resourceKey.S', '<', `${prefix}\uf8ff`)
      .orderBy('item.resourceKey.S')
    let cursor = input.ExclusiveStartKey?.resourceKey?.S
    if (input.ExclusiveStartKey && (input.ExclusiveStartKey.agentSub?.S !== agentSub ||
      typeof cursor !== 'string' || !cursor.startsWith(prefix))) throw new Error('Invalid query cursor')
    if (cursor !== undefined) query = query.startAfter(cursor)
    const snapshot = await query.limit(pageSize + 1).get()
    const docs = snapshot.docs || []
    const visible = docs.slice(0, pageSize)
    const Items = visible.map(doc => structuredClone(doc.data().item))
    let LastEvaluatedKey
    if (docs.length > pageSize && visible.length) {
      const last = visible[visible.length - 1]
      LastEvaluatedKey = { agentSub: { S: agentSub }, resourceKey: structuredClone(last.data().item.resourceKey) }
    }
    return { Items, ...(LastEvaluatedKey ? { LastEvaluatedKey } : {}) }
  }

  _updateItem(current, input) {
    const match = /^SET\s+([#A-Za-z0-9_]+)\s*=\s*(:[A-Za-z0-9_]+)\s+ADD\s+([#A-Za-z0-9_]+)\s+(:[A-Za-z0-9_]+)$/.exec(input.UpdateExpression || '')
    if (!match) throw new Error('Unsupported Firestore update expression')
    const [, setToken, setValue, addToken, addValue] = match
    const names = input.ExpressionAttributeNames || {}
    const values = input.ExpressionAttributeValues || {}
    const field = token => token.startsWith('#') ? names[token] : token
    const setField = field(setToken), addField = field(addToken)
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(setField || '') || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(addField || ''))
      throw new Error('Unsupported Firestore field')
    const condition = /^attribute_not_exists\((#[A-Za-z0-9_]+)\) OR \1 (<|<=) (:[A-Za-z0-9_]+)$/.exec(input.ConditionExpression || '')
    if (!condition) throw new Error('Unsupported Firestore update condition')
    const conditionField = field(condition[1])
    const oldRaw = current?.[conditionField]?.N
    const withinLimit = oldRaw === undefined || (condition[2] === '<'
      ? BigInt(oldRaw) < number(values[condition[3]])
      : BigInt(oldRaw) <= number(values[condition[3]]))
    if (!withinLimit) return null
    const next = structuredClone(current || input.Key)
    next[setField] = structuredClone(values[setValue])
    const previous = current?.[addField]?.N || '0'
    if (!/^\d+$/.test(previous)) throw new Error('Invalid stored counter')
    next[addField] = { N: String(BigInt(previous) + number(values[addValue])) }
    return next
  }

  async _update(input) {
    const ref = this._ref(input.TableName, input.Key)
    return this.firestore.runTransaction(async tx => {
      const snapshot = await tx.get(ref)
      const current = snapshot.exists ? snapshot.data().item : undefined
      const next = this._updateItem(current, input)
      if (next === null) throw conditionalError()
      tx.set(ref, this._record(input.TableName, next))
      return {}
    })
  }

  async _transact(input) {
    if (!Array.isArray(input.TransactItems) || input.TransactItems.length < 1 || input.TransactItems.length > 20)
      throw new Error('Unsupported Firestore transaction')
    const token = input.ClientRequestToken
    if (typeof token !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(token)) throw new Error('Missing transaction token')
    const tokenId = createHash('sha256').update(token).digest('hex')
    const tokenRef = this.firestore.collection('walletTransactionTokens').doc(tokenId)
    return this.firestore.runTransaction(async tx => {
      const tokenSnapshot = await tx.get(tokenRef)
      if (tokenSnapshot.exists) return {}
      const operations = input.TransactItems.map(row => {
        if (!row?.Update || Object.keys(row).length !== 1) throw new Error('Unsupported Firestore transaction item')
        const update = row.Update
        return { update, ref: this._ref(update.TableName, update.Key) }
      })
      const snapshots = await Promise.all(operations.map(operation => tx.get(operation.ref)))
      const nextItems = operations.map((operation, index) => {
        const current = snapshots[index].exists ? snapshots[index].data().item : undefined
        const next = this._updateItem(current, operation.update)
        if (next === null) throw transactionError()
        return this._record(operation.update.TableName, next)
      })
      const expiresAt = Timestamp.fromMillis(Date.now() + 48 * 60 * 60 * 1000)
      tx.create(tokenRef, { ttlExpiresAt: expiresAt })
      operations.forEach((operation, index) => tx.set(operation.ref, nextItems[index]))
      return {}
    })
  }

  async send(command) {
    const input = command?.input
    const kind = command?.constructor?.name
    if (this.readOnly && ['PutItemCommand', 'UpdateItemCommand', 'DeleteItemCommand', 'TransactWriteItemsCommand'].includes(kind)) {
      throw Object.assign(new Error('wallet_api_shadow_read_only'), { name: 'ShadowReadOnlyError' })
    }
    switch (kind) {
      case 'PutItemCommand': return this._put(input)
      case 'GetItemCommand': return this._get(input)
      case 'DeleteItemCommand': return this._delete(input)
      case 'QueryCommand': return this._query(input)
      case 'UpdateItemCommand': return this._update(input)
      case 'TransactWriteItemsCommand': return this._transact(input)
      default: throw new Error('Unsupported Dynamo command in Firestore shadow')
    }
  }
}

module.exports = { FirestoreDynamoClient, PutItemCommand, GetItemCommand, UpdateItemCommand, DeleteItemCommand, QueryCommand, TransactWriteItemsCommand }
