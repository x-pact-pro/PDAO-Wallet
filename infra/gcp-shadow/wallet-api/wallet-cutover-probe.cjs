'use strict'

const assert = require('node:assert/strict')
const { Firestore } = require('@google-cloud/firestore')
const { handler } = require('../../backend/wallet/handler.cjs')
const { FirestoreDynamoClient } = require('./wallet/firestore-dynamodb.cjs')

const projectId = process.env.GOOGLE_CLOUD_PROJECT
const databaseId = process.env.PDAO_WALLET_FIRESTORE_DATABASE
if (!projectId || !databaseId || process.env.PDAO_API_SHADOW_READ_ONLY === 'true')
  throw new Error('Cutover probe requires an isolated writable Firestore database')

const db = new FirestoreDynamoClient({
  firestore: new Firestore({ projectId, databaseId }),
  readOnly: false,
})
const subject = 'auth0|gcp-wallet-cutover-probe'
const claims = sub => ({
  sub,
  iss: 'https://auth.pdaowallet.com/',
  aud: 'https://wallet.privatedao.org/api',
  exp: String(Math.floor(Date.now() / 1000) + 300),
})
const event = (method, path, body, sub = subject) => ({
  rawPath: path,
  path,
  rawQueryString: '',
  queryStringParameters: {},
  headers: {},
  body: body === undefined ? '' : JSON.stringify(body),
  isBase64Encoded: false,
  requestContext: { http: { method, sourceIp: '' }, authorizer: { jwt: { claims: claims(sub) } } },
})

async function call(method, path, body, sub) {
  return handler(event(method, path, body, sub), { db })
}

async function main() {
  const cardWrite = await call('POST', '/v1/cards/early-access')
  const cardRead = await call('GET', '/v1/cards/early-access')
  assert.equal(cardWrite.statusCode, 200)
  assert.deepEqual(JSON.parse(cardWrite.body), { enrolled: true })
  assert.equal(cardRead.statusCode, 200)
  assert.deepEqual(JSON.parse(cardRead.body), { enrolled: true })

  const vaultId = 'gcpCutoverProbeVault00000000000001'
  const record = {
    id: 'gcp-cutover-probe',
    mode: 'passkey',
    ownerSub: subject,
    ethereumAddress: `0x${'0'.repeat(40)}`,
    solanaAddress: '11111111111111111111111111111111',
    encrypted: Buffer.alloc(32, 7).toString('base64'),
    iv: Buffer.alloc(12, 9).toString('base64'),
    version: 2,
    protection: 'passkey',
    credentialId: 'gcpProbeCredential',
    vaultId,
  }
  const vaultWrite = await call('POST', '/v1/vaults', { vaultId, record })
  assert.ok([201, 409].includes(vaultWrite.statusCode))
  const vaultRead = await call('GET', `/v1/vaults/${vaultId}`)
  assert.equal(vaultRead.statusCode, 200)
  assert.deepEqual(JSON.parse(vaultRead.body), { wallet: record })
  const crossOwner = await call('GET', `/v1/vaults/${vaultId}`, undefined, 'auth0|other-cutover-probe')
  assert.equal(crossOwner.statusCode, 404)

  process.stdout.write(JSON.stringify({
    status: 'ok',
    database: databaseId,
    cardWrite: cardWrite.statusCode,
    cardRead: cardRead.statusCode,
    vaultWrite: vaultWrite.statusCode,
    vaultRead: vaultRead.statusCode,
    crossOwner: crossOwner.statusCode,
  }))
}

main().catch(error => {
  console.error('PDAO_WALLET_CUTOVER_PROBE_FAILED', { name: error?.name || 'Error' })
  process.exitCode = 1
})
