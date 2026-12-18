import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export function readMainnetRegistry(registryPath) {
  let content
  try {
    content = readFileSync(registryPath, 'utf8')
  } catch {
    throw new Error('The authoritative deployments/mainnet.json is missing or unreadable; refusing a mainnet deployment.')
  }

  let registry
  try {
    registry = JSON.parse(content)
  } catch {
    throw new Error('The authoritative deployments/mainnet.json is invalid JSON; refusing a mainnet deployment.')
  }
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    throw new Error('The authoritative deployments/mainnet.json must contain a JSON object; refusing a mainnet deployment.')
  }

  return {
    registry,
    sha256: createHash('sha256').update(content).digest('hex'),
  }
}

export function assertNoExistingRouterConfirmation(typed, { chainId, sha256 }) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Mainnet registry review context is invalid; refusing deployment.')
  }
  const expected = `NO_EXISTING_PDAO_ROUTER:${chainId}:${sha256}`
  if (typed !== expected) {
    throw new Error('Mainnet registry review did not match this chain and file hash; no transaction was signed or sent.')
  }
}
