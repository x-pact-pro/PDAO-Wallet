// Optional server-side registration. Never return secret material to the client.
let cached
let expires = 0
let pending
async function getCoinbaseConfig() {
  const arn = process.env.COINBASE_OAUTH_SECRET_ARN
  if (!arn) return {}
  if (!/^arn:aws:secretsmanager:us-east-1:\d{12}:secret:privatedao\/wallet\/coinbase-oauth-[A-Za-z0-9]+$/.test(arn))
    throw new Error('Invalid Coinbase registration reference')
  if (cached && Date.now() < expires) return cached
  if (!pending) pending = (async () => {
    const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager')
    const { SecretString } = await new SecretsManagerClient({ region: 'us-east-1' })
      .send(new GetSecretValueCommand({ SecretId: arn }))
    const value = JSON.parse(SecretString)
    cached = { clientId: value.clientId, clientSecret: value.clientSecret, encryptionKey: value.encryptionKey }
    expires = Date.now() + 60_000
    return cached
  })().finally(() => { pending = null })
  return pending
}
module.exports = { getCoinbaseConfig }
