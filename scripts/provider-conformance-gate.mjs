import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function fail(message) {
  throw new Error(`Provider conformance gate failed: ${message}`)
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(resolve(projectRoot, relativePath), 'utf8'))
}

export function assertProviderConformance(surface) {
  const policy = readJson('provider-conformance.json')
  const packageJson = readJson('package.json')
  const nodeMajor = Number(process.versions.node.split('.')[0])

  if (policy.schemaVersion !== 1 || policy.critical !== true) fail('policy must be schema v1 and critical')
  if (nodeMajor !== policy.nodeMajor) fail(`Node ${policy.nodeMajor} is required; found ${process.versions.node}`)
  if (process.versions.node !== policy.nodeVersion) fail(`Node ${policy.nodeVersion} is required; found ${process.versions.node}`)
  if (packageJson.engines?.node !== `>=${policy.nodeMajor}`) fail(`package engines.node must be >=${policy.nodeMajor}`)
  if (readFileSync(resolve(projectRoot, '.nvmrc'), 'utf8').trim() !== policy.nodeVersion) fail('.nvmrc must match nodeVersion')
  if (policy.toolchains?.rust?.required === false && existsSync(resolve(projectRoot, 'Cargo.toml'))) {
    fail('Cargo.toml exists but Rust is not declared as a production toolchain')
  }
  if (policy.toolchains?.nextjs?.required === false && packageJson.dependencies?.next) {
    fail('Next.js is installed but is not declared as a production toolchain')
  }
  if (!Array.isArray(policy.productionSurfaces) || policy.productionSurfaces.length === 0) fail('production surfaces are missing')
  if (surface && !policy.productionSurfaces.includes(surface)) fail(`unknown production surface: ${surface}`)

  const providerIds = new Set()
  for (const provider of policy.providers ?? []) {
    if (!provider.id || !provider.publisher) fail('every provider needs an id and publisher')
    if (providerIds.has(provider.id)) fail(`duplicate provider: ${provider.id}`)
    providerIds.add(provider.id)
    const hasMcp = typeof provider.officialMcp === 'string' && provider.officialMcp.length > 0
    const hasDocumentedGap =
      typeof provider.officialDocs === 'string' &&
      provider.officialDocs.length > 0 &&
      typeof provider.mcpGap === 'string' &&
      provider.mcpGap.length > 0
    if (!hasMcp && !hasDocumentedGap) fail(`${provider.id} needs an official MCP or an exact documented MCP gap`)
  }

  for (const hook of policy.requiredHooks ?? []) {
    const source = readFileSync(resolve(projectRoot, hook.file), 'utf8')
    if (!source.includes(hook.contains)) fail(`${hook.file} is missing required hook: ${hook.contains}`)
  }

  console.log(`Provider conformance gate PASS${surface ? ` (${surface})` : ''}`)
}

function parseSurface(argv) {
  const index = argv.indexOf('--surface')
  if (index === -1) return undefined
  if (!argv[index + 1]) fail('--surface needs a value')
  return argv[index + 1]
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  assertProviderConformance(parseSurface(process.argv.slice(2)))
}
