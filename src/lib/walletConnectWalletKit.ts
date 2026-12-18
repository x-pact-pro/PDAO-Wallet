import type { ProposalTypes, SessionTypes } from '@walletconnect/types'

export const PDAO_WALLETKIT_CHAINS = {
  eip155: ['eip155:1', 'eip155:8453', 'eip155:42161', 'eip155:4663', 'eip155:5042'],
  solana: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
} as const

const evmMethods = new Set([
  'eth_accounts', 'eth_requestAccounts', 'eth_chainId', 'personal_sign', 'eth_signTypedData_v4', 'eth_sendTransaction',
])
const evmEvents = new Set(['accountsChanged', 'chainChanged'])
// Keep this list aligned with the inbound handlers in WalletConnectDappAccess.
const solanaMethods = new Set(['solana_getAccounts', 'solana_requestAccounts', 'solana_signMessage', 'solana_signTransaction', 'solana_signAndSendTransaction'])
const solanaEvents = new Set<string>()

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function nonEmptyStrings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0))] : []
}

function supportedNamespaceKey(key: string): 'eip155' | 'solana' | undefined {
  if (key === 'eip155' || /^eip155:\d+$/.test(key)) return 'eip155'
  if (key === 'solana' || key === PDAO_WALLETKIT_CHAINS.solana) return 'solana'
}

function optionalScopeIsSupported(scope: ReturnType<typeof requestedScope>): boolean {
  if (!scope.namespace || !scope.methods.length) return false
  const chains = [...scope.chains, ...(scope.namespace === 'eip155'
    ? (/^eip155:\d+$/.test(scope.key) ? [scope.key] : [])
    : (scope.key === 'solana' || scope.key === PDAO_WALLETKIT_CHAINS.solana ? [PDAO_WALLETKIT_CHAINS.solana] : []))]
  if (!chains.length) return false
  if (scope.namespace === 'eip155') {
    return scope.methods.every(method => evmMethods.has(method)) && scope.events.every(event => evmEvents.has(event)) &&
      chains.every(chain => (PDAO_WALLETKIT_CHAINS.eip155 as readonly string[]).includes(chain))
  }
  return scope.methods.every(method => solanaMethods.has(method)) && scope.events.every(event => solanaEvents.has(event)) &&
    chains.every(chain => chain === PDAO_WALLETKIT_CHAINS.solana)
}

/** Optional capabilities must be explicitly selected by the user at proposal time. */
export function listPdaoWalletKitOptionalScopes(proposal: unknown) {
  const value = asRecord(proposal)
  const optionalNamespaces = asRecord(asRecord(value?.params)?.optionalNamespaces) ?? asRecord(value?.optionalNamespaces) ?? {}
  return Object.entries(optionalNamespaces).map(([key, value]) => {
    try {
      const scope = requestedScope(key, value, true)
      return {
        key,
        chains: [...scope.chains, ...(scope.namespace === 'eip155' && /^eip155:\d+$/.test(key) ? [key] : [])],
        methods: scope.methods,
        supported: optionalScopeIsSupported(scope),
      }
    } catch {
      return { key, chains: [], methods: [], supported: false }
    }
  })
}

function requestedScope(key: string, value: unknown, allowEmptyMethods = false) {
  const scope = asRecord(value)
  if (!scope) throw new Error('This app requested an invalid connection scope.')
  const chains = nonEmptyStrings(scope.chains)
  const methods = nonEmptyStrings(scope.methods)
  const events = nonEmptyStrings(scope.events)
  if (!allowEmptyMethods && !methods.length) throw new Error('This app did not request any supported wallet actions.')
  if (chains.length > 20 || methods.length > 40 || events.length > 20) throw new Error('This app requested too many connection permissions.')
  return { key, namespace: supportedNamespaceKey(key), chains, methods, events }
}

function buildNamespace(
  scopes: ReturnType<typeof requestedScope>[],
  evmAddress?: string,
  solanaAddress?: string,
): SessionTypes.Namespace | undefined {
  const first = scopes[0]
  if (!first?.namespace) return
  if (scopes.some(scope => scope.namespace !== first.namespace)) throw new Error('This app requested an incompatible wallet scope.')

  if (first.namespace === 'eip155') {
    if (!evmAddress || !/^0x[0-9a-fA-F]{40}$/.test(evmAddress)) return
    const scopeChains = scopes.map(scope => [...new Set([
      ...scope.chains,
      ...(scope.key === 'eip155' || scope.key === 'solana' ? [] : [scope.key]),
    ])])
    if (scopeChains.some(chains => !chains.length)) throw new Error('This app must name the network before PDAO can approve access.')
    const chains = [...new Set(scopeChains.flat())]
    const unsupportedChain = chains.find(chain => !(PDAO_WALLETKIT_CHAINS.eip155 as readonly string[]).includes(chain))
    if (unsupportedChain) throw new Error('This app requested a network that this wallet cannot use.')
    const methods = [...new Set(scopes.flatMap(scope => scope.methods))]
    const unsupportedMethod = methods.find(method => !evmMethods.has(method))
    if (unsupportedMethod) throw new Error('This app requested an action that this wallet cannot support.')
    const events = [...new Set(scopes.flatMap(scope => scope.events))]
    const unsupportedEvent = events.find(event => !evmEvents.has(event))
    if (unsupportedEvent) throw new Error('This app requested a connection update that this wallet cannot support.')
    const overbroadMethods = chains.flatMap(chain => methods.filter(method =>
      !scopes.some((scope, index) => scopeChains[index].includes(chain) && scope.methods.includes(method)),
    ))
    if (overbroadMethods.length) throw new Error('These permissions would extend an action to a network that did not request it. Decline the optional access or review the app request again.')
    const overbroadEvents = chains.flatMap(chain => events.filter(event =>
      !scopes.some((scope, index) => scopeChains[index].includes(chain) && scope.events.includes(event)),
    ))
    if (overbroadEvents.length) throw new Error('These permissions would extend an event to a network that did not request it. Decline the optional access or review the app request again.')
    return {
      chains,
      accounts: chains.map(chain => `${chain}:${evmAddress}`),
      methods,
      events,
    }
  }

  if (!solanaAddress || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(solanaAddress)) return
  const scopeChains = scopes.map(scope => [...new Set([
    ...scope.chains,
    ...(scope.key === 'solana' || scope.key === PDAO_WALLETKIT_CHAINS.solana ? [PDAO_WALLETKIT_CHAINS.solana] : []),
  ])])
  if (scopeChains.some(chains => !chains.length)) throw new Error('This app must name the Solana network before PDAO can approve access.')
  const chains = [...new Set(scopeChains.flat())]
  const unsupportedChain = chains.find(chain => chain !== PDAO_WALLETKIT_CHAINS.solana)
  if (unsupportedChain) throw new Error('This app requested a Solana network that this wallet cannot use.')
  const methods = [...new Set(scopes.flatMap(scope => scope.methods))]
  const unsupportedMethod = methods.find(method => !solanaMethods.has(method))
  if (unsupportedMethod) throw new Error('This app requested a Solana action that this wallet cannot support.')
  const events = [...new Set(scopes.flatMap(scope => scope.events))]
  const unsupportedEvent = events.find(event => !solanaEvents.has(event))
  if (unsupportedEvent) throw new Error('This app requested a Solana connection update that this wallet cannot support.')
  const overbroadMethods = chains.flatMap(chain => methods.filter(method =>
    !scopes.some((scope, index) => scopeChains[index].includes(chain) && scope.methods.includes(method)),
  ))
  if (overbroadMethods.length) throw new Error('These Solana permissions extend beyond the requested network scope.')
  const overbroadEvents = chains.flatMap(chain => events.filter(event =>
    !scopes.some((scope, index) => scopeChains[index].includes(chain) && scope.events.includes(event)),
  ))
  if (overbroadEvents.length) throw new Error('These Solana events extend beyond the requested network scope.')
  return { chains, accounts: chains.map(chain => `${chain}:${solanaAddress}`), methods, events }
}

/** Build the narrowest WalletConnect namespace the local wallet can actually serve. */
export function buildPdaoWalletKitNamespaces(
  proposal: Pick<ProposalTypes.Struct, 'requiredNamespaces' | 'optionalNamespaces'>,
  accounts: { evmAddress?: string; solanaAddress?: string },
  approvedOptionalScopes: readonly string[] = [],
): SessionTypes.Namespaces {
  const required = Object.entries(proposal.requiredNamespaces).map(([key, value]) => requestedScope(key, value))
  const approvedOptional = new Set(approvedOptionalScopes)
  const optional = Object.entries(proposal.optionalNamespaces ?? {})
    .filter(([key]) => approvedOptional.has(key))
    .map(([key, value]) => requestedScope(key, value, true))
  const requiredByNamespace = new Map<'eip155' | 'solana', ReturnType<typeof requestedScope>[]>()
  for (const scope of required) {
    if (!scope.namespace) throw new Error('This app requested a network that this wallet cannot use.')
    const group = requiredByNamespace.get(scope.namespace) ?? []
    group.push(scope)
    requiredByNamespace.set(scope.namespace, group)
  }
  const optionalByNamespace = new Map<'eip155' | 'solana', ReturnType<typeof requestedScope>[]>()
  for (const scope of optional) {
    if (!scope.namespace || !optionalScopeIsSupported(scope)) continue
    const group = optionalByNamespace.get(scope.namespace) ?? []
    group.push(scope)
    optionalByNamespace.set(scope.namespace, group)
  }

  const namespaces: SessionTypes.Namespaces = {}
  for (const namespace of ['eip155', 'solana'] as const) {
    const requiredScopes = requiredByNamespace.get(namespace) ?? []
    const optionalScopes = optionalByNamespace.get(namespace) ?? []
    const selectedScopes = [...requiredScopes, ...optionalScopes]
    if (!selectedScopes.length) continue
    const candidate = buildNamespace(selectedScopes, accounts.evmAddress, accounts.solanaAddress)
    if (requiredScopes.length && !candidate) throw new Error(`Choose a local ${namespace === 'eip155' ? 'EVM' : 'Solana'} wallet before approving this app.`)
    if (candidate) namespaces[namespace] = candidate
  }
  if (!Object.keys(namespaces).length) throw new Error('This app did not request a network supported by this wallet.')
  return namespaces
}

export type WalletKitRequestParams = unknown[] | Record<string, unknown>

export function walletKitRequestDetails(request: unknown): { method: string; params: WalletKitRequestParams } {
  const value = asRecord(request)
  if (!value || typeof value.method !== 'string') {
    throw new Error('This app sent an invalid wallet request.')
  }
  if (![...evmMethods, ...solanaMethods].includes(value.method)) {
    throw new Error('This wallet does not support one of the actions requested by this app.')
  }
  const isSolana = solanaMethods.has(value.method)
  if (isSolana && (value.method === 'solana_getAccounts' || value.method === 'solana_requestAccounts')) {
    const params = value.params === undefined ? {} : asRecord(value.params)
    if (!params || Object.keys(params).length > 0) throw new Error('This app sent invalid account request parameters.')
    return { method: value.method, params }
  }
  if (isSolana) {
    const params = asRecord(value.params)
    if (!params || Object.keys(params).length > 12) throw new Error('This app sent invalid Solana signing parameters.')
    const allowed = value.method === 'solana_signMessage' ? ['message', 'pubkey']
      : value.method === 'solana_signAndSendTransaction' ? ['transaction', 'pubkey', 'sendOptions']
        : ['transaction', 'pubkey']
    if (Object.keys(params).some(key => !allowed.includes(key))) {
      throw new Error('This app sent invalid Solana signing parameters.')
    }
    if (value.method === 'solana_signMessage' && typeof params.message !== 'string') {
      throw new Error('This app sent invalid Solana signing parameters.')
    }
    if (value.method === 'solana_signTransaction' || value.method === 'solana_signAndSendTransaction') {
      if (typeof params.transaction !== 'string' || (params.pubkey !== undefined && typeof params.pubkey !== 'string')) {
        throw new Error('This app sent invalid Solana signing parameters.')
      }
      if (params.sendOptions !== undefined && (value.method !== 'solana_signAndSendTransaction' || !asRecord(params.sendOptions))) {
        throw new Error('This app sent invalid Solana send options.')
      }
    }
    let serialized: string
    try { serialized = JSON.stringify(params) } catch { throw new Error('This app sent invalid Solana signing parameters.') }
    if (serialized.length > 40_000) throw new Error('This app sent oversized Solana signing parameters.')
    return { method: value.method, params }
  }
  if (!Array.isArray(value.params) || value.params.length > 10) {
    throw new Error('This app sent an invalid wallet request.')
  }
  let serialized: string
  try { serialized = JSON.stringify(value.params) } catch { throw new Error('This app sent an invalid wallet request.') }
  if (serialized.length > 40_000) throw new Error('This app sent an oversized wallet request.')
  return { method: value.method, params: value.params }
}
