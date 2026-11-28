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
