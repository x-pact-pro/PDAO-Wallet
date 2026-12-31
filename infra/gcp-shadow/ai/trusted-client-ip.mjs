import { isIP } from 'node:net'

/**
 * Google API Gateway and Cloud Run append two trusted hops to X-Forwarded-For:
 * the actual caller followed by the Google frontend hop. Caller-supplied values
 * remain before those entries, so the only quota identity we accept is the
 * penultimate address. A direct/single-hop header is never trusted.
 */
function fromXForwardedFor(value) {
  if (typeof value !== 'string' || value.length > 512) return ''
  const chain = value.split(',').map(item => item.trim()).filter(Boolean)
  if (chain.length < 2 || chain.length > 10) return ''
  const client = chain.at(-2)
  const googleHop = chain.at(-1)
  return isIP(client) && isIP(googleHop) ? client : ''
}

function fromForwarded(value) {
  if (typeof value !== 'string' || value.length > 1024) return ''
  const chain = value.split(',').map((entry) => {
    const parameter = entry.split(';').map(item => item.trim())
      .find(item => item.toLowerCase().startsWith('for='))
    if (!parameter) return ''
    let address = parameter.slice(4).trim()
    if (address.startsWith('"') && address.endsWith('"')) address = address.slice(1, -1)
    if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1)
    return isIP(address) ? address : ''
  }).filter(Boolean)
  if (chain.length < 2 || chain.length > 10) return ''
  return chain.at(-2)
}

export function trustedGatewayClientIp(value, forwarded, loadBalancerClientIp) {
  // The production external Application Load Balancer overwrites this header
  // with its {client_ip_address} expansion before the request reaches API
  // Gateway. Prefer that authenticated edge value over ambiguous proxy chains.
  if (typeof loadBalancerClientIp === 'string' && loadBalancerClientIp.length <= 64 && isIP(loadBalancerClientIp)) {
    return loadBalancerClientIp
  }
  return fromXForwardedFor(value) || fromForwarded(forwarded)
}
