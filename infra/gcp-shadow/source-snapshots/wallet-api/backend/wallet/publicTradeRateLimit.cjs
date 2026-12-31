'use strict'

const { createHash } = require('node:crypto')
const { DynamoDBClient, UpdateItemCommand } = require('@aws-sdk/client-dynamodb')

const WINDOW_MS = 60_000
const LIMIT_PER_WINDOW = 120
let client

async function consumePublicTradeRateLimit(event, now = Date.now(), clientOverride) {
  const tableName = process.env.JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME
  const sourceIp = event?.requestContext?.http?.sourceIp
  if (!tableName || typeof sourceIp !== 'string' || !sourceIp || sourceIp.length > 64 || !Number.isSafeInteger(now)) {
    console.warn(JSON.stringify({
      type: 'PDAO_PUBLIC_TRADE_RATE_LIMIT_DIAGNOSTIC',
      reason: 'invalid_context',
      tableNamePresent: typeof tableName === 'string' && tableName.length > 0,
      sourceIpType: typeof sourceIp,
      sourceIpLength: typeof sourceIp === 'string' ? sourceIp.length : null,
      safeTimestamp: Number.isSafeInteger(now),
    }))
    return { state: 'unavailable' }
  }
  const window = Math.floor(now / WINDOW_MS)
  const ipHash = createHash('sha256').update(sourceIp).digest('hex')
  const pk = `PUBLIC_TRADE#${window}#${ipHash}`
  const database = clientOverride || (client ??= new DynamoDBClient({}))
  try {
    await database.send(new UpdateItemCommand({
      TableName: tableName,
      Key: { pk: { S: pk } },
      UpdateExpression: 'SET #expiresAt = :expiresAt ADD #requests :one',
      ConditionExpression: 'attribute_not_exists(#requests) OR #requests < :limit',
      ExpressionAttributeNames: { '#expiresAt': 'expiresAt', '#requests': 'requests' },
      ExpressionAttributeValues: {
        ':expiresAt': { N: String(window * 60 + 180) },
        ':one': { N: '1' },
        ':limit': { N: String(LIMIT_PER_WINDOW) },
      },
    }))
    return { state: 'allowed' }
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') return { state: 'limited' }
    console.warn(JSON.stringify({
      type: 'PDAO_PUBLIC_TRADE_RATE_LIMIT_DIAGNOSTIC',
      reason: typeof error?.name === 'string' ? error.name : 'Error',
    }))
    return { state: 'unavailable' }
  }
}

module.exports = { consumePublicTradeRateLimit }

