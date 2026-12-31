import assert from 'node:assert/strict'
import test from 'node:test'
import { documentId, firestoreSafe, parseTableMap, shouldApplyStreamRecord, tableFromArn } from './codec.mjs'

test('maps only explicit Agent Exchange tables', () => {
  const map = parseTableMap(JSON.stringify({
    'PrivateDAOAgentExchange-JobsTable-ABC123': 'Jobs',
    'PrivateDAOAgentExchange-QuestlineCompletions': 'QuestlineCompletions',
  }))
  assert.equal(map.get('PrivateDAOAgentExchange-JobsTable-ABC123'), 'Jobs')
  assert.equal(map.size, 2)
  assert.throws(() => parseTableMap('{"other":"Jobs"}'), /invalid_table_map_entry/)
})

test('derives stable document ids and physical table names', () => {
  assert.equal(documentId('Jobs', 'job_1'), documentId('Jobs', 'job_1'))
  assert.notEqual(documentId('Jobs', 'job_1'), documentId('Quotes', 'job_1'))
  assert.equal(tableFromArn('arn:aws:dynamodb:us-east-1:1:table/PrivateDAOAgentExchange-JobsTable-X/stream/2026'), 'PrivateDAOAgentExchange-JobsTable-X')
})

test('normalizes DynamoDB values for Firestore', () => {
  assert.deepEqual(firestoreSafe({ tags: new Set(['a', 'b']), amount: 3, nested: [true, 4n] }), {
    tags: ['a', 'b'], amount: 3, nested: [true, '4'],
  })

  class NumberValue {
    constructor(value) { this.value = value }
  }
  assert.deepEqual(firestoreSafe({
    atomicAmount: new NumberValue('900719925474099312345'),
    exactRate: new NumberValue('0.123456789012345678'),
  }), {
    atomicAmount: '900719925474099312345',
    exactRate: '0.123456789012345678',
  })
})

test('never lets a delayed AWS stream overwrite GCP authority', () => {
  assert.equal(shouldApplyStreamRecord(undefined, '10'), true)
  assert.equal(shouldApplyStreamRecord({ sourceAuthority: 'aws', sourceSequence: '9' }, '10'), true)
  assert.equal(shouldApplyStreamRecord({ sourceAuthority: 'aws', sourceSequence: '10' }, '10'), false)
  assert.equal(shouldApplyStreamRecord({ sourceAuthority: 'aws', sourceSequence: '11' }, '10'), false)
  assert.equal(shouldApplyStreamRecord({ sourceAuthority: 'gcp', sourceSequence: '0' }, '999999999999999999'), false)
})
