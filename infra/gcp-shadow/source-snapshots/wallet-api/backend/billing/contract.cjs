'use strict'

const { createHash } = require('node:crypto')
const principals = new WeakSet()
const MODELS = new Set(['bundle_prepaid', 'individual_prepaid', 'pay_per_use', 'free_trial'])
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/

function fail(code, statusCode = 400) {
  throw Object.assign(new Error(code), { code, statusCode })
}
function rejectAuthentication(diagnosticCode) {
  throw Object.assign(new Error('authentication_required'), {
    code: 'authentication_required',
    statusCode: 401,
    diagnosticCode,
  })
}
function id(value) {
  if (typeof value !== 'string' || !idPattern.test(value)) fail('invalid_identifier')
  return value
}
function integer(value, max = 1_000_000_000) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail('invalid_units_or_period')
  return value
}
function money(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,17})$/.test(value)) fail('invalid_base_units')
  return value
}
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 8_000_000_000_000_000) fail('invalid_timestamp')
  return value
}
function audiencesFromClaim(value) {
  if (Array.isArray(value)) {
    return value.every(item => typeof item === 'string' && item.trim())
      ? { values: value, shape: 'array' }
      : { values: [], shape: 'invalid' }
  }
  if (typeof value !== 'string') {
    return { values: [], shape: value === undefined || value === null ? 'missing' : 'invalid' }
  }
  const original = value.trim()
  if (original.length > 8192) return { values: [], shape: 'invalid' }
  let normalized = original
  let decodedArrayString = false
  // HTTP API authorizer claims may arrive as JSON arrays or as JSON-encoded
  // strings containing another encoded array. Decode a small, bounded number
  // of layers; the configured audience is still matched exactly by the caller.
  // API Gateway may stringify verified array claims several times while
  // projecting them into the Lambda event. Keep decoding bounded, then match
  // the configured audience exactly in principalFromVerifiedAuthorizer.
  // API Gateway may JSON-encode the verified Auth0 audience several times
  // while projecting it into the Lambda authorizer event. The input is
  // bounded above, so allow enough layers for the largest valid projection.
  for (let depth = 0; depth < 32; depth++) {
    if (!normalized.startsWith('[') && !normalized.startsWith('"')) break
    let parsed
    try { parsed = JSON.parse(normalized) } catch { break }
    if (Array.isArray(parsed)) {
      return parsed.length > 0 && parsed.length <= 16 &&
        parsed.every(item => typeof item === 'string' && item.trim() && item.length <= 2048)
        ? { values: parsed, shape: 'json_array' }
        : { values: [], shape: 'invalid' }
    }
    if (typeof parsed !== 'string' || !parsed.trim()) break
    normalized = parsed.trim()
    decodedArrayString = true
  }
  if (decodedArrayString && normalized.startsWith('[')) {
    try {
      JSON.parse(normalized)
      return { values: [], shape: 'invalid_json_array' }
    } catch {
      // Non-JSON bracket lists are handled below.
    }
  }
  if (original.startsWith('[') || decodedArrayString) {
    // API Gateway can stringify a verified audience array using the
    // collection form `[https://api.example, https://issuer.example/userinfo]`
    // instead of JSON. Some authorizer projections separate the same complete
    // HTTPS URLs with whitespace instead of commas. Accept only a bracketed
    // list of complete HTTPS URLs, optionally quoted; the caller still
    // requires an exact match for its configured audience.
    if (normalized.endsWith(']')) {
      const inner = normalized.slice(1, -1).trim()
      const values = inner.split(/,\s*(?=["']?https:\/\/)|\s+(?=["']?https:\/\/)/u).map(item => {
        const trimmed = item.trim()
        const quoted = trimmed.match(/^(['"])(https:\/\/[^"'\\\s]+)\1$/)
        return quoted ? quoted[2] : trimmed
      })
      if (inner && values.length <= 16 && values.every(item => /^https:\/\/[^\s,"'\\]{1,2048}$/.test(item)))
        return { values, shape: 'bracket_list' }
    }
    return { values: [], shape: 'invalid_json_array' }
  }
  const values = original.split(/\s+/).filter(Boolean)
  return { values, shape: original.includes(' ') ? 'space_list' : 'string' }
}

// Only call on API Gateway's VERIFIED authorizer event, never parsed request data.
// This is an authorizer adapter, not a JWT signature verifier.
function principalFromVerifiedAuthorizer(event, { issuer, identityIssuer, audience, publicClientIds, now = Date.now() }) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims
  const issuers = typeof issuer === 'string' ? [issuer] : issuer
  const ownerNamespace = identityIssuer ?? (Array.isArray(issuers) ? issuers[0] : '')
  if (!Array.isArray(issuers) || !issuers.length || issuers.some(value =>
      typeof value !== 'string' || !/^https:\/\/[^/?#]+\/$/.test(value)) ||
      typeof ownerNamespace !== 'string' || !/^https:\/\/[^/?#]+\/$/.test(ownerNamespace) ||
      typeof audience !== 'string' || !audience) fail('auth_configuration_required', 503)
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) rejectAuthentication('auth_claims_missing')
  const aud = audiencesFromClaim(claims.aud)
  const expiresAt = Number(claims?.exp) * 1000
  if (!issuers.includes(claims.iss)) rejectAuthentication('auth_issuer_rejected')
  if (!aud.values.includes(audience)) {
    const shape = aud.shape
    const diagnosticCode = shape === 'array' || shape === 'json_array' || shape === 'bracket_list' ||
      shape === 'space_list' || shape === 'string'
      ? `auth_audience_rejected_${shape}`
      : `auth_audience_${shape}`
    rejectAuthentication(diagnosticCode)
  }
  if (typeof claims.sub !== 'string' || !claims.sub.trim() || claims.sub.length > 255)
    rejectAuthentication('auth_subject_rejected')
  if (claims.gty === 'client-credentials' || claims.sub.endsWith('@clients'))
    rejectAuthentication('auth_machine_principal_rejected')
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= timestamp(now))
    rejectAuthentication('auth_expired')
  if (publicClientIds !== undefined) {
    if (!Array.isArray(publicClientIds) || !publicClientIds.length ||
        !publicClientIds.every(value => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value))) {
      fail('auth_configuration_required', 503)
    }
    // Auth0 uses azp in its default access tokens and client_id in RFC 9068.
    const clientId = claims.azp === undefined ? claims.client_id : claims.azp
    if (!publicClientIds.includes(clientId)) rejectAuthentication('auth_client_rejected')
    if (claims.sub === clientId || claims.gty === 'client_credentials' ||
        (claims.sub_profile !== undefined && claims.sub_profile !== 'user') || claims.act !== undefined ||
        (claims.client_id !== undefined && claims.client_id !== clientId))
      rejectAuthentication('auth_client_claims_rejected')
  }
  // Keep the established identity namespace while Auth0 moves from its tenant
  // hostname to the verified custom domain, so existing owner keys stay stable.
  const principal = Object.freeze({ issuer: ownerNamespace, subject: claims.sub, expiresAt })
  principals.add(principal)
  return principal
}
function ownerKey(principal, now) {
  if (!principals.has(principal) || principal.expiresAt <= timestamp(now)) fail('authentication_required', 401)
  return digest([principal.issuer, principal.subject])
}

function offerRecord(input) {
  if (!input || typeof input !== 'object' || !MODELS.has(input.model)) fail('invalid_offer')
  const periodSeconds = integer(input.periodSeconds, 366 * 86400)
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 160 ||
      input.price?.asset !== 'USDC' || input.price?.decimals !== 6 ||
      !Array.isArray(input.features) || !input.features.length || input.features.length > 16) fail('invalid_offer')
  const features = input.features.map(feature => ({
    feature: id(feature.feature), units: integer(feature.units),
    resetSeconds: feature.resetSeconds == null ? null : integer(feature.resetSeconds, periodSeconds),
    unitPriceBaseUnits: money(feature.unitPriceBaseUnits),
  })).sort((a, b) => a.feature.localeCompare(b.feature))
  if (new Set(features.map(f => f.feature)).size !== features.length) fail('duplicate_feature')
  const price = { asset: 'USDC', decimals: 6, amountBaseUnits: money(input.price.amountBaseUnits) }
  const allowanceBaseUnits = money(input.allowanceBaseUnits)
  if (input.model === 'bundle_prepaid' && features.length < 2 ||
      ['individual_prepaid', 'pay_per_use'].includes(input.model) && features.length !== 1) fail('invalid_model_features')
  if (input.model === 'free_trial') {
    if (price.amountBaseUnits !== '0' || allowanceBaseUnits !== '0' ||
        features.some(f => f.unitPriceBaseUnits !== '0')) fail('trial_must_be_free')
  } else if (price.amountBaseUnits === '0') fail('priced_offer_required')
  // A per-use offer is one exact prepaid invocation, not an automatic charge.
  if (input.model === 'pay_per_use' &&
      (features[0].units !== 1 || features[0].resetSeconds !== null ||
       features[0].unitPriceBaseUnits !== price.amountBaseUnits || allowanceBaseUnits !== price.amountBaseUnits)) fail('invalid_per_use_offer')
  return {
    id: id(input.id), version: id(input.version), model: input.model, label: input.label,
    price, periodSeconds, features, allowanceBaseUnits,
  }
}
function unconfiguredBillingStatus({ now = Date.now() } = {}) {
  return {
    schemaVersion: 1, mode: 'unconfigured', commercialStatus: 'not_configured',
    paidAccess: false, offers: [], access: [], asOf: new Date(timestamp(now)).toISOString(),
  }
}

module.exports = { fail, id, integer, money, digest, timestamp, ownerKey, offerRecord,
  principalFromVerifiedAuthorizer, unconfiguredBillingStatus }

