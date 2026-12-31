'use strict'

const AWS_SECRET_ARN = /^arn:aws:secretsmanager:us-east-1:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/
const GOOGLE_SECRET_ID = /^[a-z][a-z0-9-]{1,254}$/
let awsClient

async function getSecretString(reference, { timeoutMs = 3000 } = {}) {
  if (process.env.PDAO_SECRET_BACKEND === 'google') {
    const projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT
    if (!projectId || !GOOGLE_SECRET_ID.test(reference || '')) throw new Error('Secret configuration unavailable')
    const signal = AbortSignal.timeout(timeoutMs)
    const tokenResponse = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal,
    })
    if (!tokenResponse.ok) throw new Error('Secret access unavailable')
    const token = await tokenResponse.json()
    if (typeof token.access_token !== 'string') throw new Error('Secret access unavailable')
    const endpoint = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(reference)}/versions/latest:access`
    const response = await fetch(endpoint, {
      headers: { authorization: `Bearer ${token.access_token}` }, redirect: 'error', signal,
    })
    if (!response.ok) throw new Error('Secret access unavailable')
    const body = await response.json()
    const data = body?.payload?.data
    if (typeof data !== 'string') throw new Error('Secret payload unavailable')
    return Buffer.from(data, 'base64').toString('utf8')
  }
  if (!AWS_SECRET_ARN.test(reference || '')) throw new Error('Secret configuration unavailable')
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager')
  awsClient ??= new SecretsManagerClient({ region: 'us-east-1' })
  const response = await awsClient.send(new GetSecretValueCommand({ SecretId: reference }), {
    abortSignal: AbortSignal.timeout(timeoutMs),
  })
  if (typeof response.SecretString !== 'string') throw new Error('Secret payload unavailable')
  return response.SecretString
}

function validSecretReference(reference) {
  return process.env.PDAO_SECRET_BACKEND === 'google'
    ? GOOGLE_SECRET_ID.test(reference || '')
    : AWS_SECRET_ARN.test(reference || '')
}

module.exports = { getSecretString, validSecretReference }
