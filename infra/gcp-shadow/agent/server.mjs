import http from 'node:http'
import { Firestore } from '@google-cloud/firestore'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createHandler } = require('./handler.cjs')

const issuer = (process.env.DESCOPE_ISSUER || '').trim()
const audience = (process.env.DESCOPE_AUDIENCE || '').trim()
const jwksUri = (process.env.DESCOPE_JWKS_URI || '').trim()
if (!issuer || !audience || !jwksUri) throw new Error('Descope issuer, audience, and JWKS URI must be configured')

const jwks = createRemoteJWKSet(new URL(jwksUri))
const firestore = new Firestore({
  projectId: process.env.GOOGLE_CLOUD_PROJECT,
  databaseId: process.env.PDAO_WALLET_FIRESTORE_DATABASE || 'pdao-wallet-shadow',
})

async function verifyToken(token) {
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer, audience, clockTolerance: 5 })
    return payload
  } catch {
    return null
  }
}

const handler = createHandler({ firestore, verifyToken })
const server = http.createServer(handler)
server.listen(Number(process.env.PORT || 8080), '0.0.0.0')
