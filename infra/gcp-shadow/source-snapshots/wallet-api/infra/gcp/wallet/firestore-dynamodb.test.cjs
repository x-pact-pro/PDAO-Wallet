'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  FirestoreDynamoClient, PutItemCommand, GetItemCommand, UpdateItemCommand, DeleteItemCommand, QueryCommand, TransactWriteItemsCommand,
} = require('./firestore-dynamodb.cjs')

class FakeFirestore {
  constructor() { this.rows = new Map() }
  collection(name) {
    return {
      doc: id => ({
        key: `${name}/${id}`,
        get: async () => this.snapshot(`${name}/${id}`),
        set: async value => this.rows.set(`${name}/${id}`, structuredClone(value)),
        delete: async () => this.rows.delete(`${name}/${id}`),
      }),
      where: (field, operator, value) => new FakeQuery(this, name).where(field, operator, value),
    }
  }
  snapshot(key) {
    const value = this.rows.get(key)
    return { exists: value !== undefined, data: () => structuredClone(value) }
  }
  async runTransaction(work) {
    const writes = new Map()
    const tx = {
      get: async ref => this.snapshot(ref.key),
      set: (ref, value) => writes.set(ref.key, structuredClone(value)),
      create: (ref, value) => {
        if (this.rows.has(ref.key)) throw new Error('already exists')
        writes.set(ref.key, structuredClone(value))
      },
    }
    const result = await work(tx)
    for (const [key, value] of writes) this.rows.set(key, value)
    return result
  }
}

class FakeQuery {
  constructor(db, collection, filters = [], cursor, pageSize = Infinity, sortField) {
    Object.assign(this, { db, collection, filters, cursor, pageSize, sortField })
  }
  where(field, operator, value) {
    return new FakeQuery(this.db, this.collection, [...this.filters, [field, operator, value]], this.cursor, this.pageSize, this.sortField)
  }
  orderBy(field) { return new FakeQuery(this.db, this.collection, this.filters, this.cursor, this.pageSize, field) }
  startAfter(value) { return new FakeQuery(this.db, this.collection, this.filters, value, this.pageSize, this.sortField) }
  limit(value) { return new FakeQuery(this.db, this.collection, this.filters, this.cursor, value, this.sortField) }
  async get() {
    const read = (obj, field) => field.split('.').reduce((node, key) => node?.[key], obj)
    let docs = [...this.db.rows.entries()]
      .filter(([key]) => key.startsWith(`${this.collection}/`))
      .map(([key, value]) => ({ key, data: () => structuredClone(value) }))
      .filter(doc => this.filters.every(([field, operator, expected]) => {
        const actual = read(doc.data(), field)
        if (operator === '==') return actual === expected
        if (operator === '>=') return actual >= expected
        if (operator === '<') return actual < expected
        return false
      }))
    if (this.sortField) docs.sort((a, b) => read(a.data(), this.sortField).localeCompare(read(b.data(), this.sortField)))
    if (this.cursor !== undefined && this.sortField) docs = docs.filter(doc => read(doc.data(), this.sortField) > this.cursor)
    return { docs: docs.slice(0, this.pageSize) }
  }
}

const item = (pk, fields = {}) => ({ pk: { S: pk }, ...fields })

test('Firestore shadow creates once and reads the typed item', async () => {
  const db = new FirestoreDynamoClient({ firestore: new FakeFirestore() })
  const command = new PutItemCommand({ TableName: 'wallet', Item: item('vault-a'), ConditionExpression: 'attribute_not_exists(pk)' })
  await db.send(command)
  await assert.rejects(db.send(command), error => error.name === 'ConditionalCheckFailedException')
  assert.deepEqual((await db.send(new GetItemCommand({ TableName: 'wallet', Key: item('vault-a') }))).Item, item('vault-a'))
})

test('Firestore shadow enforces atomic public-rate and SPR quota limits', async () => {
  const db = new FirestoreDynamoClient({ firestore: new FakeFirestore() })
  const update = (pk, field, condition, limit) => new UpdateItemCommand({
    TableName: 'limits', Key: item(pk),
    UpdateExpression: 'SET expiresAt = :ttl ADD #count :one',
    ConditionExpression: condition,
    ExpressionAttributeNames: { '#count': field },
    ExpressionAttributeValues: { ':ttl': { N: '2000000000' }, ':one': { N: '1' }, ':limit': { N: String(limit) } },
  })
  const publicUpdate = update('ip-hash', 'requests', 'attribute_not_exists(#count) OR #count < :limit', 2)
  await db.send(publicUpdate)
  await db.send(publicUpdate)
  await assert.rejects(db.send(publicUpdate), error => error.name === 'ConditionalCheckFailedException')
  const quota = new UpdateItemCommand({
    TableName: 'limits', Key: item('owner'), UpdateExpression: 'SET expiresAt = :ttl ADD #count :weight',
    ConditionExpression: 'attribute_not_exists(#count) OR #count <= :remaining',
    ExpressionAttributeNames: { '#count': 'usedUnits' },
    ExpressionAttributeValues: { ':ttl': { N: '2000000000' }, ':weight': { N: '2' }, ':remaining': { N: '2' } },
  })
  await db.send(quota)
  await db.send(quota)
  await assert.rejects(db.send(quota), error => error.name === 'ConditionalCheckFailedException')
})

test('Firestore shadow transaction token prevents duplicate counter charges', async () => {
  const db = new FirestoreDynamoClient({ firestore: new FakeFirestore() })
  const update = pk => ({ Update: {
    TableName: 'limits', Key: item(pk), UpdateExpression: 'SET expiresAt = :ttl ADD #used :weight',
    ConditionExpression: 'attribute_not_exists(#used) OR #used <= :remaining',
    ExpressionAttributeNames: { '#used': 'usedUnits' },
    ExpressionAttributeValues: { ':ttl': { N: '2000000000' }, ':weight': { N: '1' }, ':remaining': { N: '4' } },
  } })
  const command = new TransactWriteItemsCommand({ ClientRequestToken: 'stable-test-token', TransactItems: [update('owner'), update('global')] })
  await db.send(command)
  await db.send(command)
  const owner = (await db.send(new GetItemCommand({ TableName: 'limits', Key: item('owner') }))).Item
  assert.equal(owner.usedUnits.N, '1')
})


test('read-only shadow rejects adapter writes even through a read route', async () => {
  const db = new FirestoreDynamoClient({ firestore: new FakeFirestore(), readOnly: true })
  await assert.rejects(db.send(new PutItemCommand({ TableName: 'wallet', Item: item('blocked') })), error => error.name === 'ShadowReadOnlyError')
  await assert.rejects(db.send(new UpdateItemCommand({ TableName: 'wallet', Key: item('blocked') })), error => error.name === 'ShadowReadOnlyError')
  await assert.rejects(db.send(new DeleteItemCommand({ TableName: 'wallet', Key: item('blocked') })), error => error.name === 'ShadowReadOnlyError')
  await assert.rejects(db.send(new TransactWriteItemsCommand({ TransactItems: [] })), error => error.name === 'ShadowReadOnlyError')
})

test('agent config uses composite keys, prefix queries and delete semantics', async () => {
  const db = new FirestoreDynamoClient({ firestore: new FakeFirestore() })
  const row = (agentSub, resourceKey, value) => ({
    agentSub: { S: agentSub }, resourceKey: { S: resourceKey }, value: { S: value },
  })
  const write = async record => db.send(new PutItemCommand({ TableName: 'pdao-wallet-agent-bot-config', Item: record }))
  await write(row('agent-a', 'wallet#b', 'two'))
  await write(row('agent-a', 'wallet#a', 'one'))
  await write(row('agent-a', 'other#x', 'skip'))
  await write(row('agent-b', 'wallet#c', 'skip'))
  const query = new QueryCommand({
    TableName: 'pdao-wallet-agent-bot-config',
    KeyConditionExpression: '#agent = :agent AND begins_with(#resource, :prefix)',
    ExpressionAttributeNames: { '#agent': 'agentSub', '#resource': 'resourceKey' },
    ExpressionAttributeValues: { ':agent': { S: 'agent-a' }, ':prefix': { S: 'wallet#' } },
    Limit: 1,
  })
  const first = await db.send(query)
  assert.deepEqual(first.Items, [row('agent-a', 'wallet#a', 'one')])
  assert.deepEqual(first.LastEvaluatedKey, { agentSub: { S: 'agent-a' }, resourceKey: { S: 'wallet#a' } })
  const second = await db.send(new QueryCommand({ ...query.input, ExclusiveStartKey: first.LastEvaluatedKey }))
  assert.deepEqual(second.Items, [row('agent-a', 'wallet#b', 'two')])
  assert.equal(second.LastEvaluatedKey, undefined)
  assert.deepEqual((await db.send(new GetItemCommand({ TableName: 'pdao-wallet-agent-bot-config', Key: { agentSub: { S: 'agent-a' }, resourceKey: { S: 'wallet#a' } } }))).Item, row('agent-a', 'wallet#a', 'one'))
  assert.deepEqual((await db.send(new DeleteItemCommand({ TableName: 'pdao-wallet-agent-bot-config', Key: { agentSub: { S: 'agent-a' }, resourceKey: { S: 'wallet#a' } } }))).Attributes, row('agent-a', 'wallet#a', 'one'))
  await assert.rejects(db.send(new GetItemCommand({ TableName: 'pdao-wallet-agent-bot-config', Key: item('wrong-key-shape') })), /Invalid key/)
  await assert.rejects(db.send(new GetItemCommand({ TableName: 'pdao-wallet-agent-bot-config', Key: {
    agentSub: { S: 'agent-a' }, resourceKey: { S: 'wallet#a' }, pk: { S: 'wrong-key-shape' },
  } })), /Invalid key/)
  await assert.rejects(db.send(new QueryCommand({ ...query.input, ExclusiveStartKey: {
    agentSub: { S: 'agent-a' }, resourceKey: { S: 'other#x' },
  } })), /Invalid query cursor/)
})
