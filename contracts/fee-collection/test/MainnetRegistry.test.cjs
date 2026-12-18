const { expect } = require('chai')
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')

describe('authoritative mainnet contract registry deployment gate', function () {
  let assertNoExistingRouterConfirmation
  let readMainnetRegistry
  let root
  let registryPath

  before(async function () {
    ({ assertNoExistingRouterConfirmation, readMainnetRegistry } = await import('../scripts/mainnet-registry.mjs'))
  })

  beforeEach(function () {
    root = mkdtempSync(path.join(tmpdir(), 'pdao-mainnet-registry-'))
    registryPath = path.join(root, 'deployments', 'mainnet.json')
    mkdirSync(path.dirname(registryPath), { recursive: true })
  })

  afterEach(function () {
    rmSync(root, { recursive: true, force: true })
  })

  it('refuses deployment when the authoritative registry is absent', function () {
    expect(() => readMainnetRegistry(registryPath)).to.throw('deployments/mainnet.json is missing')
  })

  it('rejects malformed or non-object registries', function () {
    writeFileSync(registryPath, '{bad json')
    expect(() => readMainnetRegistry(registryPath)).to.throw('invalid JSON')
    writeFileSync(registryPath, '[]')
    expect(() => readMainnetRegistry(registryPath)).to.throw('must contain a JSON object')
  })

  it('binds the explicit no-existing-router confirmation to the exact chain and file hash', function () {
    const content = '{"schema":"owner-maintained-mainnet-registry/v1","chains":{}}\n'
    writeFileSync(registryPath, content)
    const review = readMainnetRegistry(registryPath)
    expect(review.registry).to.deep.equal({ schema: 'owner-maintained-mainnet-registry/v1', chains: {} })
    expect(review.sha256).to.equal(createHash('sha256').update(content).digest('hex'))
    const typed = `NO_EXISTING_PDAO_ROUTER:8453:${review.sha256}`
    expect(() => assertNoExistingRouterConfirmation(typed, { chainId: 8453, sha256: review.sha256 })).not.to.throw()
    expect(() => assertNoExistingRouterConfirmation(typed, { chainId: 1, sha256: review.sha256 })).to.throw('did not match')
    expect(() => assertNoExistingRouterConfirmation(`NO_EXISTING_PDAO_ROUTER:8453:${'0'.repeat(64)}`, { chainId: 8453, sha256: review.sha256 })).to.throw('did not match')
  })
})
