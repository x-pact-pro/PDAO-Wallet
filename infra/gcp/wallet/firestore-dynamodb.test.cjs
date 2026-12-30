'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  FirestoreDynamoClient, PutItemCommand, GetItemCommand, UpdateItemCommand, TransactWriteItemsCommand,
} = require('./firestore-dynamodb.cjs')

class FakeFirestore {
  constructor() { this.rows = new Map() }
  collection(name) {
    return { doc: id => ({ key: `${name}/${id}`, get: async () => this.snapshot(`${name}/${id}`) }) }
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
  await assert.rejects(db.send(new TransactWriteItemsCommand({ TransactItems: [] })), error => error.name === 'ShadowReadOnlyError')
})
