const { expect } = require('chai')
const { ethers } = require('hardhat')
const DAY = 24n * 60n * 60n

async function fixture(paymentTokens = []) {
  const [payer, merchant, treasury, other] = await ethers.getSigners()
  const router = await ethers.deployContract('PdaoDirectPaymentRouter', [treasury.address, paymentTokens])
  await router.waitForDeployment()
  const now = BigInt((await ethers.provider.getBlock('latest')).timestamp)
  return { payer, merchant, treasury, other, router, deadline: now + DAY }
}

describe('PdaoDirectPaymentRouter', function () {
  it('sets the immutable 10% fee treasury and has no privileged owner', async function () {
    const { treasury, router } = await fixture()
    expect(await router.feeRecipient()).to.equal(treasury.address)
    expect(await router.FEE_BPS()).to.equal(1_000n)
    expect(router.interface.hasFunction('owner')).to.equal(false)
    const exposed = router.interface.fragments.filter((fragment) => fragment.type === 'function').map((fragment) => fragment.name).sort()
    expect(exposed).to.deep.equal([
      'BPS_DENOMINATOR', 'FEE_BPS', 'MAX_ALLOWED_TOKENS', 'feeFor', 'feeRecipient', 'isPaymentToken', 'paidOrderIds',
      'payNative', 'payToken', 'paymentTokenCount', 'paymentTokens',
    ].sort())
  })

  it('rejects a zero fee recipient at construction', async function () {
    const factory = await ethers.getContractFactory('PdaoDirectPaymentRouter')
    await expect(factory.deploy(ethers.ZeroAddress, [])).to.be.revertedWithCustomError(factory, 'InvalidAddress')
  })

  it('rejects a predicted self-address as the immutable fee recipient', async function () {
    const [deployer] = await ethers.getSigners()
    const nonce = await deployer.getNonce()
    const predictedRouter = ethers.getCreateAddress({ from: deployer.address, nonce })
    const factory = await ethers.getContractFactory('PdaoDirectPaymentRouter')

    await expect(factory.deploy(predictedRouter, [])).to.be.revertedWithCustomError(factory, 'InvalidAddress')
  })

  it('rejects an allowlisted token contract as the fee recipient', async function () {
    const token = await ethers.deployContract('MockERC20')
    const tokenAddress = await token.getAddress()
    const factory = await ethers.getContractFactory('PdaoDirectPaymentRouter')

    await expect(factory.deploy(tokenAddress, [tokenAddress]))
      .to.be.revertedWithCustomError(factory, 'InvalidAddress')
  })

  it('rejects zero, code-free, duplicate, and oversized ERC-20 allowlists at construction', async function () {
    const [, , , other] = await ethers.getSigners()
    const token = await ethers.deployContract('MockERC20')
    const factory = await ethers.getContractFactory('PdaoDirectPaymentRouter')
    await expect(factory.deploy(other.address, [ethers.ZeroAddress])).to.be.revertedWithCustomError(factory, 'UnsupportedToken')
    await expect(factory.deploy(other.address, [other.address])).to.be.revertedWithCustomError(factory, 'InvalidAddress')
    await expect(factory.deploy(other.address, [await token.getAddress(), await token.getAddress()]))
      .to.be.revertedWithCustomError(factory, 'UnsupportedToken')
    await expect(factory.deploy(other.address, Array(33).fill(other.address)))
      .to.be.revertedWithCustomError(factory, 'TooManyTokens')
  })

  it('rounds the fixed fee up to the smallest unit', async function () {
    const { router } = await fixture()
    expect(await router.feeFor(1n)).to.equal(1n)
    expect(await router.feeFor(10_000n)).to.equal(1_000n)
    expect(await router.feeFor(10_001n)).to.equal(1_001n)
    await expect(router.feeFor(0n)).to.be.revertedWithCustomError(router, 'InvalidAmount')
  })

  it('matches the 10% ceiling formula across boundary and full-width amounts', async function () {
    const { router } = await fixture()
    const max = ethers.MaxUint256
    const samples = [1n, 2n, 9n, 10n, 11n, 99n, 100n, 101n, 999n, 1_000n, 1_001n, (1n << 128n) - 1n, 1n << 128n, max - 2n, max - 1n, max]
    for (let index = 1n; index <= 32n; index += 1n) samples.push((index * 0x9e3779b97f4a7c15n) % max + 1n)
    for (const principal of samples) {
      const expected = principal / 10n + (principal % 10n === 0n ? 0n : 1n)
      expect(await router.feeFor(principal), `principal ${principal}`).to.equal(expected)
    }
  })

  it('pays native principal and fee atomically, leaving no balance in the router', async function () {
    const { payer, merchant, treasury, router, deadline } = await fixture()
    const principal = ethers.parseEther('1')
    const fee = ethers.parseEther('0.1')
    const orderId = ethers.id('native-order-001')
    const beforeMerchant = await ethers.provider.getBalance(merchant.address)
    const beforeTreasury = await ethers.provider.getBalance(treasury.address)

    await expect(router.connect(payer).payNative(merchant.address, principal, orderId, deadline, { value: principal + fee }))
      .to.emit(router, 'PaymentSettled')
      .withArgs(orderId, payer.address, merchant.address, ethers.ZeroAddress, principal, fee, deadline)

    expect((await ethers.provider.getBalance(merchant.address)) - beforeMerchant).to.equal(principal)
    expect((await ethers.provider.getBalance(treasury.address)) - beforeTreasury).to.equal(fee)
    expect(await ethers.provider.getBalance(await router.getAddress())).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(true)
  })

  it('rejects underpayment, overpayment, expired, empty, zero, and repeated orders', async function () {
    const { payer, merchant, router, deadline } = await fixture()
    const principal = 10_000n
    const fee = 1_000n
    const orderId = ethers.id('native-order-002')

    await expect(router.connect(payer).payNative(merchant.address, principal, orderId, deadline, { value: principal + fee - 1n }))
      .to.be.revertedWithCustomError(router, 'IncorrectNativeValue')
    await expect(router.connect(payer).payNative(merchant.address, principal, orderId, deadline, { value: principal + fee + 1n }))
      .to.be.revertedWithCustomError(router, 'IncorrectNativeValue')
    await expect(router.connect(payer).payNative(merchant.address, 0n, orderId, deadline, { value: 0n }))
      .to.be.revertedWithCustomError(router, 'InvalidAmount')
    await expect(router.connect(payer).payNative(merchant.address, principal, ethers.ZeroHash, deadline, { value: principal + fee }))
      .to.be.revertedWithCustomError(router, 'InvalidOrderId')
    await expect(router.connect(payer).payNative(merchant.address, principal, orderId, deadline - DAY - 1n, { value: principal + fee }))
      .to.be.revertedWithCustomError(router, 'ExpiredOrder')

    await router.connect(payer).payNative(merchant.address, principal, orderId, deadline, { value: principal + fee })
    await expect(router.connect(payer).payNative(merchant.address, principal, orderId, deadline, { value: principal + fee }))
      .to.be.revertedWithCustomError(router, 'OrderAlreadyPaid')
  })

  it('accepts payment at the exact deadline and rejects a native total that overflows uint256', async function () {
    const { payer, merchant, router, deadline } = await fixture()
    const exactDeadline = BigInt((await ethers.provider.getBlock('latest')).timestamp + 120)
    await ethers.provider.send('evm_setNextBlockTimestamp', [Number(exactDeadline)])
    const principal = 10_000n
    await expect(router.connect(payer).payNative(
      merchant.address,
      principal,
      ethers.id('exact-deadline'),
      exactDeadline,
      { value: 11_000n },
    )).to.emit(router, 'PaymentSettled')

    await expect(router.connect(payer).payNative(
      merchant.address,
      ethers.MaxUint256,
      ethers.id('overflow-total'),
      deadline + 1_000n,
      { value: 0n },
    )).to.be.revertedWithCustomError(router, 'AmountOverflow')
  })

  it('rejects a token principal whose principal-plus-fee total overflows uint256', async function () {
    const token = await ethers.deployContract('MockERC20')
    const { payer, merchant, router, deadline } = await fixture([await token.getAddress()])
    await expect(router.connect(payer).payToken(
      await token.getAddress(), merchant.address, ethers.MaxUint256, ethers.id('token-overflow-total'), deadline,
    )).to.be.revertedWithCustomError(router, 'AmountOverflow')
  })

  it('binds replay protection to the payer and rejects invalid recipients', async function () {
    const { payer, merchant, treasury, other, router, deadline } = await fixture()
    const principal = 10_000n
    const orderId = ethers.id('same-order')

    await expect(router.connect(payer).payNative(ethers.ZeroAddress, principal, orderId, deadline, { value: 11_000n }))
      .to.be.revertedWithCustomError(router, 'InvalidAddress')
    await router.connect(payer).payNative(merchant.address, principal, orderId, deadline, { value: 11_000n })
    await router.connect(other).payNative(merchant.address, principal, orderId, deadline, { value: 11_000n })
    expect(await router.paidOrderIds(other.address, orderId)).to.equal(true)
  })

  it('settles native merchant principal and fee to the same PDAO treasury in one payout', async function () {
    const [payer] = await ethers.getSigners()
    const treasury = await ethers.deployContract('CountingNativeRecipient')
    const router = await ethers.deployContract('PdaoDirectPaymentRouter', [await treasury.getAddress(), []])
    const now = BigInt((await ethers.provider.getBlock('latest')).timestamp)
    const principal = 10_000n
    const fee = 1_000n
    const orderId = ethers.id('treasury-is-merchant-native')
    const deadline = now + DAY

    await expect(router.connect(payer).payNative(await treasury.getAddress(), principal, orderId, deadline, { value: principal + fee }))
      .to.emit(router, 'PaymentSettled')
      .withArgs(orderId, payer.address, await treasury.getAddress(), ethers.ZeroAddress, principal, fee, deadline)

    expect(await treasury.receiveCalls()).to.equal(1n)
    expect(await treasury.totalReceived()).to.equal(principal + fee)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(true)
    expect(await ethers.provider.getBalance(await router.getAddress())).to.equal(0n)
  })

  it('rejects payer, treasury, and merchant self-payment destinations', async function () {
    const { payer, merchant, treasury, router, deadline } = await fixture()
    const total = 11_000n
    await expect(router.connect(payer).payNative(payer.address, 10_000n, ethers.id('payer-self'), deadline, { value: total }))
      .to.be.revertedWithCustomError(router, 'InvalidAddress')
    await expect(router.connect(treasury).payNative(merchant.address, 10_000n, ethers.id('treasury-self'), deadline, { value: total }))
      .to.be.revertedWithCustomError(router, 'InvalidAddress')
  })

  it('rejects the router as merchant before native or token funds can be locked', async function () {
    const token = await ethers.deployContract('MockERC20')
    const { payer, router, deadline } = await fixture([await token.getAddress()])
    const routerAddress = await router.getAddress()
    const principal = 10_000n
    const orderId = ethers.id('router-self-payment')
    await token.mint(payer.address, 11_000n)
    await token.connect(payer).approve(routerAddress, 11_000n)

    await expect(router.connect(payer).payNative(routerAddress, principal, orderId, deadline, { value: 11_000n }))
      .to.be.revertedWithCustomError(router, 'InvalidAddress')
    await expect(router.connect(payer).payToken(await token.getAddress(), routerAddress, principal, orderId, deadline))
      .to.be.revertedWithCustomError(router, 'InvalidAddress')

    expect(await ethers.provider.getBalance(routerAddress)).to.equal(0n)
    expect(await token.balanceOf(routerAddress)).to.equal(0n)
    expect(await token.balanceOf(payer.address)).to.equal(11_000n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
  })

  it('reverts the entire native payment if either destination rejects its amount', async function () {
    const { payer, treasury, router, deadline } = await fixture()
    const rejector = await ethers.deployContract('RejectNativeRecipient')
    const principal = 10_000n
    const beforeTreasury = await ethers.provider.getBalance(treasury.address)
    await expect(router.connect(payer).payNative(await rejector.getAddress(), principal, ethers.id('rejecting-order'), deadline, { value: 11_000n }))
      .to.be.revertedWithCustomError(router, 'NativeTransferFailed')
    expect(await ethers.provider.getBalance(treasury.address)).to.equal(beforeTreasury)
    expect(await ethers.provider.getBalance(await router.getAddress())).to.equal(0n)
  })

  it('rolls back merchant payment when the fee treasury rejects native currency', async function () {
    const [payer, merchant] = await ethers.getSigners()
    const rejector = await ethers.deployContract('RejectNativeRecipient')
    const router = await ethers.deployContract('PdaoDirectPaymentRouter', [await rejector.getAddress(), []])
    const now = BigInt((await ethers.provider.getBlock('latest')).timestamp)
    const principal = 10_000n
    const orderId = ethers.id('rejecting-treasury-order')
    const beforeMerchant = await ethers.provider.getBalance(merchant.address)

    await expect(router.connect(payer).payNative(merchant.address, principal, orderId, now + DAY, { value: 11_000n }))
      .to.be.revertedWithCustomError(router, 'NativeTransferFailed')
    expect(await ethers.provider.getBalance(merchant.address)).to.equal(beforeMerchant)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
    expect(await ethers.provider.getBalance(await router.getAddress())).to.equal(0n)
  })

  it('prevents reentry while completing the original native payment', async function () {
    const { payer, treasury, router, deadline } = await fixture()
    const nestedId = ethers.id('nested-order')
    const receiver = await ethers.deployContract('ReenteringNativeRecipient', [await router.getAddress(), nestedId])
    const orderId = ethers.id('outer-order')
    const principal = 10_000n

    await router.connect(payer).payNative(await receiver.getAddress(), principal, orderId, deadline, { value: 11_000n })
    expect(await receiver.nestedCallSucceeded()).to.equal(false)
    expect(await router.paidOrderIds(payer.address, nestedId)).to.equal(false)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(true)
    expect(await ethers.provider.getBalance(await router.getAddress())).to.equal(0n)
  })

  it('splits a standard ERC-20 payment directly with exact balances and no custody', async function () {
    const token = await ethers.deployContract('MockERC20')
    const { payer, merchant, treasury, router, deadline } = await fixture([await token.getAddress()])
    const principal = 20_000n
    const fee = 2_000n
    const orderId = ethers.id('erc20-order-001')
    await token.mint(payer.address, principal + fee)
    await token.connect(payer).approve(await router.getAddress(), principal + fee)

    await expect(router.connect(payer).payToken(await token.getAddress(), merchant.address, principal, orderId, deadline))
      .to.emit(router, 'PaymentSettled')
      .withArgs(orderId, payer.address, merchant.address, await token.getAddress(), principal, fee, deadline)
    expect(await token.balanceOf(merchant.address)).to.equal(principal)
    expect(await token.balanceOf(treasury.address)).to.equal(fee)
    expect(await token.balanceOf(payer.address)).to.equal(0n)
    expect(await token.balanceOf(await router.getAddress())).to.equal(0n)
  })

  it('settles ERC-20 merchant principal and fee to the same PDAO treasury with one exact transfer', async function () {
    const token = await ethers.deployContract('MockERC20')
    const { payer, treasury, router, deadline } = await fixture([await token.getAddress()])
    const principal = 20_000n
    const fee = 2_000n
    const total = principal + fee
    const orderId = ethers.id('treasury-is-merchant-token')
    await token.mint(payer.address, total)
    await token.connect(payer).approve(await router.getAddress(), total)

    const tx = await router.connect(payer).payToken(await token.getAddress(), treasury.address, principal, orderId, deadline)
    await expect(tx)
      .to.emit(router, 'PaymentSettled')
      .withArgs(orderId, payer.address, treasury.address, await token.getAddress(), principal, fee, deadline)
    const receipt = await tx.wait()
    const transferTopic = token.interface.getEvent('Transfer').topicHash
    const transferLogs = receipt.logs.filter(log => log.address.toLowerCase() === token.target.toLowerCase() && log.topics[0] === transferTopic)

    expect(transferLogs).to.have.length(1)
    expect(await token.balanceOf(treasury.address)).to.equal(total)
    expect(await token.balanceOf(payer.address)).to.equal(0n)
    expect(await token.balanceOf(await router.getAddress())).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(true)
  })

  it('rejects sending an ERC-20 payment to the token contract itself', async function () {
    const token = await ethers.deployContract('MockERC20')
    const tokenAddress = await token.getAddress()
    const { payer, router, deadline } = await fixture([tokenAddress])
    const principal = 20_000n
    const total = principal + 2_000n
    const orderId = ethers.id('token-contract-as-merchant')
    await token.mint(payer.address, total)
    await token.connect(payer).approve(await router.getAddress(), total)

    await expect(router.connect(payer).payToken(tokenAddress, tokenAddress, principal, orderId, deadline))
      .to.be.revertedWithCustomError(router, 'InvalidAddress')
    expect(await token.balanceOf(payer.address)).to.equal(total)
    expect(await token.balanceOf(tokenAddress)).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
  })

  it('reverts and rolls back fee-on-transfer assets instead of underpaying either recipient', async function () {
    const token = await ethers.deployContract('FeeOnTransferToken')
    const { payer, merchant, treasury, router, deadline } = await fixture([await token.getAddress()])
    const principal = 20_000n
    const total = principal + 2_000n
    const orderId = ethers.id('tax-token-order')
    await token.mint(payer.address, total)
    await token.connect(payer).approve(await router.getAddress(), total)

    await expect(router.connect(payer).payToken(await token.getAddress(), merchant.address, principal, orderId, deadline))
      .to.be.revertedWithCustomError(router, 'InexactTokenTransfer')
    expect(await token.balanceOf(payer.address)).to.equal(total)
    expect(await token.balanceOf(merchant.address)).to.equal(0n)
    expect(await token.balanceOf(treasury.address)).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
  })

  it('rejects sender-tax tokens even when both recipients receive exact amounts', async function () {
    const token = await ethers.deployContract('SenderTaxToken')
    const { payer, merchant, treasury, router, deadline } = await fixture([await token.getAddress()])
    const principal = 20_000n
    const total = 22_000n
    const orderId = ethers.id('sender-tax-token')
    await token.mint(payer.address, total + total / 100n)
    await token.connect(payer).approve(await router.getAddress(), total)

    await expect(router.connect(payer).payToken(await token.getAddress(), merchant.address, principal, orderId, deadline))
      .to.be.revertedWithCustomError(router, 'InexactTokenTransfer')
    expect(await token.balanceOf(payer.address)).to.equal(total + total / 100n)
    expect(await token.balanceOf(merchant.address)).to.equal(0n)
    expect(await token.balanceOf(treasury.address)).to.equal(0n)
    expect(await token.balanceOf(await router.getAddress())).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
  })

  it('rejects a false-returning token and rolls back the order marker', async function () {
    const token = await ethers.deployContract('FalseReturnToken')
    const { payer, merchant, router, deadline } = await fixture([await token.getAddress()])
    const principal = 10_000n
    const total = principal + 1_000n
    const orderId = ethers.id('false-return-token')
    await token.mint(payer.address, total)
    await token.connect(payer).approve(await router.getAddress(), total)

    await expect(router.connect(payer).payToken(await token.getAddress(), merchant.address, principal, orderId, deadline)).to.be.reverted
    expect(await token.balanceOf(payer.address)).to.equal(total)
    expect(await token.balanceOf(merchant.address)).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
  })

  it('rejects a token that reports success without transferring balances', async function () {
    const token = await ethers.deployContract('NoOpToken')
    const { payer, merchant, treasury, router, deadline } = await fixture([await token.getAddress()])
    const principal = 10_000n
    const total = principal + 1_000n
    const orderId = ethers.id('no-op-token')
    await token.mint(payer.address, total)
    await token.connect(payer).approve(await router.getAddress(), total)

    await expect(router.connect(payer).payToken(await token.getAddress(), merchant.address, principal, orderId, deadline))
      .to.be.revertedWithCustomError(router, 'InexactTokenTransfer')
    expect(await token.balanceOf(payer.address)).to.equal(total)
    expect(await token.balanceOf(merchant.address)).to.equal(0n)
    expect(await token.balanceOf(treasury.address)).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
  })

  it('blocks ERC-20 callback reentry while settling the original split once', async function () {
    const token = await ethers.deployContract('ReenteringToken')
    const { payer, merchant, treasury, router, deadline } = await fixture([await token.getAddress()])
    const principal = 10_000n
    const total = principal + 1_000n
    const outerId = ethers.id('outer-token-payment')
    const nestedId = ethers.id('nested-token-payment')
    await token.configure(await router.getAddress(), merchant.address, nestedId)
    await token.mint(payer.address, total)
    await token.connect(payer).approve(await router.getAddress(), total)

    await router.connect(payer).payToken(await token.getAddress(), merchant.address, principal, outerId, deadline)

    expect(await token.reentryAttempted()).to.equal(true)
    expect(await token.nestedCallSucceeded()).to.equal(false)
    expect(await router.paidOrderIds(payer.address, outerId)).to.equal(true)
    expect(await router.paidOrderIds(await token.getAddress(), nestedId)).to.equal(false)
    expect(await token.balanceOf(merchant.address)).to.equal(principal)
    expect(await token.balanceOf(treasury.address)).to.equal(1_000n)
    expect(await token.balanceOf(await router.getAddress())).to.equal(0n)
  })

  it('rejects token code that does not exist and direct unsolicited native transfers', async function () {
    const { payer, merchant, router, deadline } = await fixture()
    await expect(router.connect(payer).payToken(ethers.ZeroAddress, merchant.address, 10_000n, ethers.id('bad-token'), deadline))
      .to.be.revertedWithCustomError(router, 'UnsupportedToken')
    await expect(payer.sendTransaction({ to: await router.getAddress(), value: 1n }))
      .to.be.revertedWithCustomError(router, 'IncorrectNativeValue')
  })

  it('rejects an ERC-20 outside the immutable allowlist before token interaction', async function () {
    const token = await ethers.deployContract('MockERC20')
    const { payer, merchant, router, deadline } = await fixture()
    const principal = 10_000n
    const orderId = ethers.id('unlisted-token')
    await token.mint(payer.address, 11_000n)
    await token.connect(payer).approve(await router.getAddress(), 11_000n)

    await expect(router.connect(payer).payToken(await token.getAddress(), merchant.address, principal, orderId, deadline))
      .to.be.revertedWithCustomError(router, 'UnsupportedToken')
    expect(await token.balanceOf(merchant.address)).to.equal(0n)
    expect(await router.paidOrderIds(payer.address, orderId)).to.equal(false)
  })

  it('records the constructor allowlist exactly and never exposes a token-management method', async function () {
    const first = await ethers.deployContract('MockERC20')
    const second = await ethers.deployContract('MockERC20')
    const addresses = [await first.getAddress(), await second.getAddress()]
    const { router } = await fixture(addresses)

    expect(await router.paymentTokenCount()).to.equal(2n)
    expect(await router.paymentTokens(0)).to.equal(addresses[0])
    expect(await router.paymentTokens(1)).to.equal(addresses[1])
    expect(await router.isPaymentToken(addresses[0])).to.equal(true)
    expect(await router.isPaymentToken(addresses[1])).to.equal(true)
    expect(router.interface.hasFunction('setPaymentToken')).to.equal(false)
  })

  it('checks deployed bytecode after masking only Solidity immutable reference ranges', async function () {
    const { matchesRuntimeTemplate } = await import('../scripts/runtime-code.mjs')
    const artifact = {
      deployedBytecode: '0x1122334455667788',
      immutableReferences: { feeRecipient: [{ start: 2, length: 4 }] },
    }
    expect(matchesRuntimeTemplate(artifact, '0x1122aabbccdd7788')).to.equal(true)
    expect(matchesRuntimeTemplate(artifact, '0x9922aabbccdd7788')).to.equal(false)
    expect(matchesRuntimeTemplate(artifact, '0x1122aabbccdd77')).to.equal(false)
  })
})
