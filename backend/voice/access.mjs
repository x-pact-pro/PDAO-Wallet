import { createHash } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { DynamoDBClient, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb'

const limits = { userMinute: 2, userDay: 12, allMinute: 12, allDay: 120 }

export function createAuthenticator(issuer, audience, keySource) {
  const url = new URL(issuer)
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash || !audience) {
    throw new Error('Configure the exact HTTPS Auth0 issuer and API audience')
  }
  const keys = keySource ?? createRemoteJWKSet(new URL('/.well-known/jwks.json', url), { timeoutDuration: 5000 })
  return async token => {
    const { payload } = await jwtVerify(token, keys, {
      issuer: url.href, audience, algorithms: ['RS256'], requiredClaims: ['sub', 'exp'],
    })
    if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255 ||
        payload.gty === 'client-credentials' || payload.sub.endsWith('@clients')) throw new Error('Human access token required')
    return { subject: payload.sub, expiry: payload.exp * 1000 }
  }
}

export function quotaCounters(subject, now = Date.now()) {
  const seconds = Math.floor(now / 1000)
  const hash = createHash('sha256').update(subject).digest('hex')
  const minute = Math.floor(seconds / 60)
  const day = Math.floor(seconds / 86400)
  return [
    [`VOICE#U#${hash}#M#${minute}`, limits.userMinute, seconds + 3600],
    [`VOICE#U#${hash}#D#${day}`, limits.userDay, seconds + 259200],
    [`VOICE#G#M#${minute}`, limits.allMinute, seconds + 3600],
    [`VOICE#G#D#${day}`, limits.allDay, seconds + 259200],
  ]
}

export function createQuota({ table, region, local = false }) {
  if (local) {
    const counts = new Map()
    return async subject => {
      const seconds = Math.floor(Date.now() / 1000)
      for (const [key, counter] of counts) if (counter.expiry <= seconds) counts.delete(key)
      const counters = quotaCounters(subject)
      if (counters.some(([key, limit]) => (counts.get(key)?.count ?? 0) >= limit)) return false
      for (const [key, , expiry] of counters) counts.set(key, { count: (counts.get(key)?.count ?? 0) + 1, expiry })
      return true
    }
  }
  if (!table) throw new Error('Configure VOICE_QUOTA_TABLE for shared quota enforcement')
  const db = new DynamoDBClient({ region })
  return async subject => {
    try {
      await db.send(new TransactWriteItemsCommand({ TransactItems: quotaCounters(subject).map(([key, limit, expiry]) => ({
        Update: {
          TableName: table, Key: { pk: { S: key } },
          UpdateExpression: 'SET #expiry = if_not_exists(#expiry, :expiry) ADD #count :one',
          ConditionExpression: 'attribute_not_exists(#count) OR #count < :limit',
          ExpressionAttributeNames: { '#expiry': 'expiresAt', '#count': 'requests' },
          ExpressionAttributeValues: { ':expiry': { N: String(expiry) }, ':one': { N: '1' }, ':limit': { N: String(limit) } },
        },
      })) }), { abortSignal: AbortSignal.timeout(6000) })
      return true
    } catch (error) {
      if (error.name === 'TransactionCanceledException' && error.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed')) return false
      throw error
    }
  }
}
