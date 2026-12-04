export function reconcileWalletOrigins(current, additions, retired) {
  const patch = {}
  const expected = {}

  for (const field of new Set([
    ...Object.keys(additions),
    ...Object.keys(retired),
  ])) {
    const existing = current[field] ?? []
    if (!Array.isArray(existing) || !existing.every(value => typeof value === 'string')) {
      throw new TypeError(`Auth0 ${field} must be an array of strings`)
    }

    const obsolete = new Set(retired[field] ?? [])
    const retained = existing.filter(value => !obsolete.has(value))
    const wanted = additions[field] ?? []
    const merged = [...retained, ...wanted.filter(value => !retained.includes(value))]
    expected[field] = merged

    if (merged.length !== existing.length || merged.some((value, index) => value !== existing[index])) {
      patch[field] = merged
    }
  }

  return { patch, expected }
}

export function reconcileWalletConnectionClients(current, clientIds, enabled) {
  if (!Array.isArray(current) || !current.every(client =>
    client && typeof client === 'object' && typeof client.client_id === 'string' &&
    (client.status === undefined || typeof client.status === 'boolean'))) {
    throw new TypeError('Auth0 connection clients must be objects with client ids and optional boolean status')
  }
  if (!Array.isArray(clientIds) || !clientIds.every(id => typeof id === 'string' && id.length > 0) ||
      typeof enabled !== 'boolean') {
    throw new TypeError('Auth0 connection reconciliation needs client ids and an enabled state')
  }

  const byId = new Map()
  for (const client of current) {
    if (byId.has(client.client_id)) throw new TypeError('Auth0 connection clients contain duplicate client ids')
    byId.set(client.client_id, client)
  }

  const patch = []
  for (const clientId of clientIds) {
    const present = byId.get(clientId)
    const currentlyEnabled = Boolean(present) && present.status !== false
    if (enabled && !currentlyEnabled) patch.push({ client_id: clientId, status: true })
    if (!enabled && currentlyEnabled) patch.push({ client_id: clientId, status: false })
  }

  return { patch, expected: Object.fromEntries(clientIds.map(clientId => [clientId, enabled])) }
}
