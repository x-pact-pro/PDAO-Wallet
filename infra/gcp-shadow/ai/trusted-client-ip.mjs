import { isIP } from 'node:net'

/**
 * Google API Gateway and Cloud Run append two trusted hops to X-Forwarded-For:
 * the actual caller followed by the Google frontend hop. Caller-supplied values
 * remain before those entries, so the only quota identity we accept is the
 * penultimate address. A direct/single-hop header is never trusted.
 */
export function trustedGatewayClientIp(value) {
  if (typeof value !== 'string' || value.length > 512) return ''
  const chain = value.split(',').map(item => item.trim()).filter(Boolean)
  if (chain.length < 2 || chain.length > 10) return ''
  const client = chain.at(-2)
  const googleHop = chain.at(-1)
  return isIP(client) && isIP(googleHop) ? client : ''
}
