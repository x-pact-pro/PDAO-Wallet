const { expect } = require('chai')
const { mkdtempSync, readFileSync, rmSync, statSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Wallet, getCreateAddress } = require('ethers')

describe('EVM deployment recovery intent', function () {
  let buildPreparedDeploymentReceipt
  let validatePreparedDeploymentReceipt
  let writePrivateDeploymentReceipt
  let buildDeploymentConfirmation
  let assertDeploymentConfirmation

  before(async function () {
    ({ buildPreparedDeploymentReceipt, validatePreparedDeploymentReceipt, writePrivateDeploymentReceipt, buildDeploymentConfirmation, assertDeploymentConfirmation } = await import('../scripts/deployment-intent.mjs'))
  })

  async function fixture() {
    const deployer = new Wallet(`0x${'11'.repeat(32)}`)
    const expectedInitCode = '0x60006000'
    const rawTransaction = await deployer.signTransaction({
      chainId: 8453,
      nonce: 4,
      gasLimit: 120_000n,
      gasPrice: 1_000_000_000n,
      value: 0n,
      data: expectedInitCode,
    })
    const feeRecipient = '0x000000000000000000000000000000000000dEaD'
    const allowedTokens = []
    const receipt = buildPreparedDeploymentReceipt({
      chain: 'base', chainId: 8453, deployer: deployer.address, feeRecipient,
      allowedTokens, allowlistSha256: '0'.repeat(64), expectedInitCode, rawTransaction,
      deployedAt: '2026-12-14T00:00:00.000Z',
    })
    return { deployer, expectedInitCode, rawTransaction, feeRecipient, receipt }
  }

  it('binds the saved signed transaction to the deployer, chain, init code and predicted address', async function () {
    const { deployer, expectedInitCode, receipt } = await fixture()
    expect(receipt.deployer).to.equal(deployer.address)
    expect(receipt.address).to.equal(getCreateAddress({ from: deployer.address, nonce: 4 }))
    expect(receipt.verification).to.equal('pending')
    expect(validatePreparedDeploymentReceipt(receipt, { chain: 'base', chainId: 8453, expectedInitCode }).hash)
      .to.equal(receipt.deploymentTxHash)
  })

  it('rejects a receipt for a different chain or altered deployment payload', async function () {
    const { expectedInitCode, receipt } = await fixture()
    expect(() => validatePreparedDeploymentReceipt(receipt, { chain: 'ethereum', chainId: 1, expectedInitCode }))
      .to.throw('different chain')
    expect(() => validatePreparedDeploymentReceipt(receipt, { chain: 'base', chainId: 8453, expectedInitCode: '0x6001' }))
      .to.throw('integrity checks')
    expect(() => validatePreparedDeploymentReceipt({ ...receipt, deploymentTxHash: `0x${'00'.repeat(32)}` }, { chain: 'base', chainId: 8453, expectedInitCode }))
      .to.throw('integrity checks')
  })

  it('requires a final confirmation bound to the chain, predicted router and exact init code', async function () {
    const { deployer, expectedInitCode } = await fixture()
    const confirmation = buildDeploymentConfirmation({
      chainId: 8453,
      deployer: deployer.address,
      nonce: 4,
      initCode: expectedInitCode,
    })
    expect(confirmation.predictedAddress).to.equal(getCreateAddress({ from: deployer.address, nonce: 4 }))
    expect(confirmation.phrase).to.equal(`DEPLOY:8453:${confirmation.predictedAddress}:${confirmation.initCodeHash.slice(2, 14)}`)
    expect(() => assertDeploymentConfirmation(confirmation.phrase, confirmation.phrase)).not.to.throw()
    expect(() => assertDeploymentConfirmation('DEPLOY:1:wrong:payload', confirmation.phrase))
      .to.throw('no transaction was signed or sent')
    expect(buildDeploymentConfirmation({ chainId: 1, deployer: deployer.address, nonce: 4, initCode: expectedInitCode }).phrase)
      .not.to.equal(confirmation.phrase)
    expect(buildDeploymentConfirmation({ chainId: 8453, deployer: deployer.address, nonce: 4, initCode: '0x6001' }).phrase)
      .not.to.equal(confirmation.phrase)
  })

  it('validates the final confirmation before signing, recording, or broadcasting the deployment', function () {
    const script = readFileSync(path.join(__dirname, '../scripts/deploy-evm.mjs'), 'utf8')
    const confirmationIndex = script.indexOf('assertDeploymentConfirmation(finalApproval, confirmation.phrase)')
    const signingIndex = script.indexOf('signer.signTransaction(populatedRequest)')
    const receiptIndex = script.indexOf('writePrivateDeploymentReceipt(receiptPath, manifest, { create: true })')
    const broadcastIndex = script.indexOf('provider.broadcastTransaction(signedDeploymentTransaction)')
    expect(confirmationIndex).to.be.greaterThan(-1)
    expect(confirmationIndex).to.be.lessThan(signingIndex)
    expect(signingIndex).to.be.lessThan(receiptIndex)
    expect(receiptIndex).to.be.lessThan(broadcastIndex)
  })

  it('writes a private recovery receipt before broadcast and refuses to overwrite an existing intent', async function () {
    const { receipt, rawTransaction } = await fixture()
    const root = mkdtempSync(path.join(os.tmpdir(), 'pdao-deploy-intent-'))
    const receiptPath = path.join(root, 'deployment-results', '8453.json')
    try {
      writePrivateDeploymentReceipt(receiptPath, receipt, { create: true })
      const persisted = JSON.parse(readFileSync(receiptPath, 'utf8'))
      expect(persisted.rawTransaction).to.equal(rawTransaction)
      expect(statSync(path.dirname(receiptPath)).mode & 0o777).to.equal(0o700)
      expect(statSync(receiptPath).mode & 0o777).to.equal(0o600)
      expect(() => writePrivateDeploymentReceipt(receiptPath, receipt, { create: true })).to.throw()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
