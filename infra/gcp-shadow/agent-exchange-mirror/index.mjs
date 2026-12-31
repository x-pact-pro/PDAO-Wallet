import { Firestore } from '@google-cloud/firestore'
import { DynamoDBClient, ScanCommand } from '@aws-sdk/client-dynamodb'
import { unmarshall } from '@aws-sdk/util-dynamodb'
import { documentId, firestoreSafe, parseTableMap, shouldApplyStreamRecord, tableFromArn } from './codec.mjs'

const projectId = process.env.GOOGLE_CLOUD_PROJECT
const databaseId = process.env.PDAO_WALLET_FIRESTORE_DATABASE || 'pdao-wallet-shadow'
if (!projectId) throw new Error('GOOGLE_CLOUD_PROJECT is required')
const tableMap = parseTableMap(process.env.AGENT_EXCHANGE_TABLE_MAP_JSON)
const firestore = new Firestore({ projectId, databaseId })
const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' })
const collection = firestore.collection('agentExchangeItems')

function decoded(image) {
  const item = firestoreSafe(unmarshall(image, { wrapNumbers: true }))
  if (typeof item.id !== 'string' || item.id.length < 1 || item.id.length > 1024) throw new Error('invalid_item_id')
  return item
}

function refFor(logical, item) {
  return collection.doc(documentId(logical, item.id))
}

function recordFor(logical, physical, item, sequence) {
  return { table: logical, sourceTable: physical, sourceAuthority: 'aws', item, sourceSequence: sequence, updatedAt: new Date().toISOString() }
}

async function applyRecord(record) {
  const physical = tableFromArn(record.eventSourceARN)
  const logical = tableMap.get(physical)
  if (!logical) return
  const event = record.eventName
  const image = event === 'REMOVE' ? record.dynamodb?.OldImage : record.dynamodb?.NewImage
  if (!image) throw new Error('missing_image')
  const sequence = record.dynamodb?.SequenceNumber
  if (typeof sequence !== 'string' || !/^\d+$/.test(sequence)) throw new Error('invalid_sequence')
  const item = decoded(image)
  const ref = refFor(logical, item)
  await firestore.runTransaction(async tx => {
    const snapshot = await tx.get(ref)
    const previous = snapshot.exists ? snapshot.data() : undefined
    if (!shouldApplyStreamRecord(previous, sequence)) return
    if (event === 'REMOVE') tx.delete(ref)
    else if (event === 'INSERT' || event === 'MODIFY') tx.set(ref, recordFor(logical, physical, item, sequence))
    else throw new Error('unsupported_event')
  })
}

async function backfillTable(physical) {
  const logical = tableMap.get(physical)
  if (!logical) throw new Error('unsupported_backfill_table')
  const writer = firestore.bulkWriter()
  let created = 0
  let existing = 0
  writer.onWriteError(error => {
    if (error.code === 6) return false
    return error.failedAttempts < 4
  })
  let ExclusiveStartKey
  let scanned = 0
  do {
    const page = await dynamodb.send(new ScanCommand({
      TableName: physical,
      ConsistentRead: true,
      ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
    }))
    const writes = []
    for (const image of page.Items || []) {
      const item = decoded(image)
      writes.push(writer.create(refFor(logical, item), recordFor(logical, physical, item, '0'))
        .then(() => { created += 1 })
        .catch(error => {
          if (error.code === 6) { existing += 1; return }
          throw error
        }))
    }
    // Bound memory for large tables and observe every rejected create. Streams
    // can legitimately win this race, in which case ALREADY_EXISTS is success.
    await writer.flush()
    await Promise.all(writes)
    scanned += page.Count || 0
    ExclusiveStartKey = page.LastEvaluatedKey
  } while (ExclusiveStartKey)
  await writer.close()
  return { physical, logical, scanned, created, existing }
}

export async function handler(event) {
  if (event?.probe === true) {
    const sample = await collection.limit(1).get()
    return { status: 'ok', configuredTables: tableMap.size, sampleDocuments: sample.size }
  }
  if (event?.backfill === true) {
    const physical = event.table
    if (typeof physical === 'string') return backfillTable(physical)
    const results = []
    for (const table of tableMap.keys()) results.push(await backfillTable(table))
    return { status: 'ok', results }
  }
  const failures = []
  for (const record of event?.Records || []) {
    try { await applyRecord(record) }
    catch (error) {
      console.error('PDAO_AGENT_EXCHANGE_DDB_MIRROR_RECORD_FAILED', {
        eventID: record?.eventID || 'unknown', error: error?.name || 'Error',
      })
      failures.push({ itemIdentifier: record?.eventID })
    }
  }
  return { batchItemFailures: failures }
}
