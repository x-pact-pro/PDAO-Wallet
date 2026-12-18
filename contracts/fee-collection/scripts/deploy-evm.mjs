import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { Contract, ContractFactory, JsonRpcProvider, Network, Wallet, formatEther, getAddress, getBytes, keccak256 } from 'ethers'
import { assertEvmFeeRecipientNotPaymentToken, assertSharedEvmFeeRecipient, readEvmFeeRecipient, readExistingEvmDeploymentReceipts } from './fee-recipient.mjs'
import { assertNoExistingRouterConfirmation, readMainnetRegistry } from './mainnet-registry.mjs'
import { assertDeploymentConfirmation, buildDeploymentConfirmation, buildPreparedDeploymentReceipt, writePrivateDeploymentReceipt } from './deployment-intent.mjs'
import { matchesRuntimeTemplate, normalizeRuntimeCode } from './runtime-code.mjs'

const chains = {
  ethereum: { chainId: 1, alchemy: 'eth-mainnet' },
  base: { chainId: 8453, alchemy: 'base-mainnet' },
  arbitrum: { chainId: 42161, alchemy: 'arb-mainnet' },
  robinhood: { chainId: 4663, alchemy: 'robinhood-mainnet' },
  arc: { chainId: 5042, alchemy: 'arc-mainnet' },
}

function option(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

function safeError(error, secrets) {
  let message = error instanceof Error ? error.message : String(error)
  for (const secret of secrets) if (secret) message = message.split(secret).join('[REDACTED]')
  return message.replace(/https:\/\/[^\s"']+/g, (url) => url.replace(/\/v2\/[^/?\s]+/i, '/v2/[REDACTED]'))
}

async function ask(question) {
  const interface_ = createInterface({ input: stdin, output: stdout })
  try { return (await interface_.question(question)).trim() }
  finally { interface_.close() }
}

async function askSecret(question) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Run this command in a real terminal so the private input can stay hidden.')
  }
  stdout.write(question)
  stdin.setRawMode(true)
  stdin.resume()
  return new Promise((resolve, reject) => {
    let value = ''
    function finish(error) {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdout.write('\n')
      if (error) reject(error)
      else resolve(value.trim())
    }
    function onData(chunk) {
      const input = chunk.toString('utf8')
      if (input === '\u0003') return finish(new Error('Cancelled.'))
      if (input === '\r' || input === '\n') return finish()
      if (input === '\u007f' || input === '\b') {
        value = value.slice(0, -1)
        return
      }
      if (input >= ' ' && input <= '~') value += input
    }
    stdin.on('data', onData)
  })
}

const networkName = option('--network')
const chain = chains[networkName]
if (!chain) {
  console.error(`Choose one supported network: ${Object.keys(chains).join(', ')}.`)
  process.exit(2)
}
if (option('--confirm-mainnet') !== String(chain.chainId)) {
  console.error(`This script can sign a public-chain deployment only when --confirm-mainnet ${chain.chainId} is supplied.`)
  process.exit(2)
}

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const artifactPath = path.join(packageDir, '..', 'artifacts/contracts/PdaoDirectPaymentRouter.sol/PdaoDirectPaymentRouter.json')
const allowlistPath = path.join(packageDir, '..', 'config/evm-payment-token-allowlist.json')
const feeRecipientPath = path.join(packageDir, '..', 'config/fee-recipient.json')
const registryPath = path.join(packageDir, '..', '..', '..', 'deployments/mainnet.json')
const outputDir = path.join(packageDir, '..', 'deployment-results')
const receiptPath = path.join(outputDir, `${chain.chainId}.json`)
if (!existsSync(artifactPath)) {
  console.error('Contract artifacts are missing. Run npm run compile first.')
  process.exit(2)
}
if (!existsSync(allowlistPath)) {
  console.error('The reviewed chain-specific token allowlist is missing.')
  process.exit(2)
}
if (existsSync(receiptPath)) {
  console.error(`A local deployment receipt already exists for chain ${chain.chainId}; refusing to create a duplicate.`)
  process.exit(2)
}
let registryReview
try {
  registryReview = readMainnetRegistry(registryPath)
} catch (error) {
  console.error(error.message)
  process.exit(2)
}

let deployerPrivateKey = ''
let alchemyKey = ''
let signedDeploymentTransaction = ''
const secrets = []
let provider
try {
  const allowlistConfig = JSON.parse(readFileSync(allowlistPath, 'utf8'))
  const configuredTokens = allowlistConfig[networkName]
  if (!Array.isArray(configuredTokens) || configuredTokens.length > 32) throw new Error('No valid token allowlist exists for this network.')
  const paymentTokens = configuredTokens.map(({ address }) => getAddress(address))
  if (new Set(paymentTokens.map((address) => address.toLowerCase())).size !== paymentTokens.length) throw new Error('The token allowlist contains duplicates.')

  console.log(`Authoritative mainnet registry SHA-256: ${registryReview.sha256}`)
  console.log(`Review ${registryPath} and confirm no PdaoDirectPaymentRouter is deployed on chain ${chain.chainId}.`)
  const typedRegistryReview = await ask(`Type NO_EXISTING_PDAO_ROUTER:${chain.chainId}:${registryReview.sha256} to confirm: `)
  assertNoExistingRouterConfirmation(typedRegistryReview, { chainId: chain.chainId, sha256: registryReview.sha256 })

  const feeRecipient = assertSharedEvmFeeRecipient(
    readEvmFeeRecipient(feeRecipientPath),
    readExistingEvmDeploymentReceipts(outputDir, Object.values(chains).map(({ chainId }) => chainId)),
  )
  assertEvmFeeRecipientNotPaymentToken(feeRecipient, paymentTokens)
  console.log(`Shared PDAO fee recipient for every EVM network: ${feeRecipient}`)
  const typedRecipient = await ask('Type the full shared fee-recipient address to confirm: ')
  if (getAddress(typedRecipient) !== feeRecipient) throw new Error('Fee-recipient confirmation did not match; no transaction was sent.')
  console.log('Immutable ERC-20 allowlist for this deployment:')
  for (const [index, token] of configuredTokens.entries()) console.log(`  ${token.symbol}: ${paymentTokens[index]}`)
  if (configuredTokens.length === 0) console.log('  (none; native currency only)')
  const typedChainId = await ask(`This is a MAINNET deployment on chain ${chain.chainId}. Type ${chain.chainId} to continue: `)
  if (typedChainId !== String(chain.chainId)) throw new Error('Chain ID confirmation did not match; no transaction was sent.')
  const typedAllowlist = await ask(`Type ALLOWLIST:${chain.chainId} to approve these exact token addresses: `)
  if (typedAllowlist !== `ALLOWLIST:${chain.chainId}`) throw new Error('Token allowlist confirmation did not match; no transaction was sent.')

  deployerPrivateKey = await askSecret('Deployment signer private key (hidden; never saved): ')
  alchemyKey = await askSecret('Alchemy API key (hidden; never saved): ')
  secrets.push(deployerPrivateKey, alchemyKey)
  if (!/^0x[0-9a-fA-F]{64}$/.test(deployerPrivateKey)) throw new Error('The signer key format is invalid.')
  if (!/^[A-Za-z0-9_-]{12,200}$/.test(alchemyKey)) throw new Error('The Alchemy API key format is invalid.')

  provider = new JsonRpcProvider(
    `https://${chain.alchemy}.g.alchemy.com/v2/${alchemyKey}`,
    Network.from(chain.chainId),
    { staticNetwork: true },
  )
  const actualNetwork = await provider.getNetwork()
  if (actualNetwork.chainId !== BigInt(chain.chainId)) throw new Error(`RPC chain mismatch: expected ${chain.chainId}.`)
  const signer = new Wallet(deployerPrivateKey, provider)
  const balance = await provider.getBalance(signer.address)
  if (balance === 0n) throw new Error('The deployment signer has no native token for gas on this network.')

  const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'))
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, signer)
  const deploymentRequest = await factory.getDeployTransaction(feeRecipient, paymentTokens)
  const populatedRequest = await signer.populateTransaction(deploymentRequest)
  if (populatedRequest.chainId !== BigInt(chain.chainId) || populatedRequest.to != null || BigInt(populatedRequest.value ?? 0) !== 0n) {
    throw new Error('Prepared deployment transaction does not match the selected mainnet.')
  }

  const estimatedGas = await provider.estimateGas({ ...populatedRequest, from: signer.address })
  const gasLimit = (estimatedGas * 120n + 99n) / 100n
  const feeData = await provider.getFeeData()
  const feePerGasCap = populatedRequest.maxFeePerGas ?? feeData.maxFeePerGas ?? populatedRequest.gasPrice ?? feeData.gasPrice
  if (feePerGasCap == null) throw new Error('The RPC did not provide an execution-fee estimate; no transaction was signed or sent.')
  populatedRequest.gasLimit = gasLimit
  const baseExecutionFeeCap = gasLimit * feePerGasCap
  if (balance < baseExecutionFeeCap) throw new Error('The deployment signer balance is below the estimated execution-fee cap.')

  const confirmation = buildDeploymentConfirmation({
    chainId: chain.chainId,
    deployer: signer.address,
    nonce: populatedRequest.nonce,
    initCode: deploymentRequest.data,
  })
  console.log(`Deployment signer: ${signer.address}`)
  console.log(`Predicted router: ${confirmation.predictedAddress}`)
  console.log(`Estimated gas limit with 20% margin: ${gasLimit}`)
  console.log(`Estimated execution-fee cap: ${formatEther(baseExecutionFeeCap)} native token (rollup data fees may be additional).`)
  console.log(`Deployment init-code hash: ${confirmation.initCodeHash}`)
  const finalApproval = await ask(`Type ${confirmation.phrase} to authorize signing and broadcasting this exact deployment: `)
  assertDeploymentConfirmation(finalApproval, confirmation.phrase)

  signedDeploymentTransaction = await signer.signTransaction(populatedRequest)
  const normalizedAllowedTokens = configuredTokens.map(({ symbol }, index) => ({ symbol, address: paymentTokens[index] }))
  const manifest = buildPreparedDeploymentReceipt({
    chain: networkName,
    chainId: chain.chainId,
    deployer: signer.address,
    feeRecipient,
    allowedTokens: normalizedAllowedTokens,
    allowlistSha256: createHash('sha256').update(JSON.stringify(normalizedAllowedTokens)).digest('hex'),
    expectedInitCode: deploymentRequest.data,
    rawTransaction: signedDeploymentTransaction,
  })
  // Persist the exact signed, chain-bound deployment before broadcasting. If the RPC
  // disconnects, the same transaction can be resumed without generating a duplicate.
  writePrivateDeploymentReceipt(receiptPath, manifest, { create: true })
  console.log(`Prepared deployment transaction: ${manifest.deploymentTxHash}`)
  console.log(`Private recovery receipt: ${receiptPath}`)
  const transaction = await provider.broadcastTransaction(signedDeploymentTransaction)
  if (transaction.hash !== manifest.deploymentTxHash) throw new Error('RPC returned a different deployment transaction hash.')
  manifest.deploymentStatus = 'broadcast'
  writePrivateDeploymentReceipt(receiptPath, manifest)
  const mined = await transaction.wait(1)
  if (!mined || mined.status !== 1) throw new Error('Deployment has not been confirmed. Keep the recovery receipt and run verify:evm --resume.')
  const deployedAddress = manifest.address
  manifest.blockNumber = mined.blockNumber

  const verify = new Contract(deployedAddress, artifact.abi, provider)
  const deployedCode = await provider.getCode(deployedAddress)
  const runtimeBytecodeSha256 = createHash('sha256').update(getBytes(deployedCode)).digest('hex')
  const sourceArtifactRuntimeKeccak256 = keccak256(normalizeRuntimeCode(artifact, artifact.deployedBytecode))
  if (deployedCode === '0x' || !matchesRuntimeTemplate(artifact, deployedCode)) {
    throw new Error('Deployed runtime code did not match the compiled contract artifact.')
  }
  if (getAddress(await verify.feeRecipient()) !== feeRecipient || await verify.FEE_BPS() !== 1_000n ||
      await verify.paymentTokenCount() !== BigInt(paymentTokens.length)) {
    throw new Error('On-chain constructor configuration did not match the reviewed deployment values.')
  }
  for (let i = 0; i < paymentTokens.length; i += 1) {
    if (getAddress(await verify.paymentTokens(i)) !== paymentTokens[i] || !(await verify.isPaymentToken(paymentTokens[i]))) {
      throw new Error(`On-chain token allowlist entry ${i} did not match the reviewed deployment values.`)
    }
  }

  manifest.verification = 'verified'
  manifest.deploymentStatus = 'verified'
  delete manifest.rawTransaction
  manifest.runtimeBytecodeSha256 = runtimeBytecodeSha256
  manifest.sourceArtifactRuntimeKeccak256 = sourceArtifactRuntimeKeccak256
  manifest.verifiedAt = new Date().toISOString()
  writePrivateDeploymentReceipt(receiptPath, manifest)
  console.log(`Verified router: ${deployedAddress}`)
  console.log(`Secret-free receipt: ${receiptPath}`)
  console.log(`Runtime bytecode SHA-256: ${manifest.runtimeBytecodeSha256}`)
  console.log('The deployment signer and Alchemy key were not saved or printed.')
} catch (error) {
  console.error(`Deployment stopped: ${safeError(error, secrets)}`)
  process.exitCode = 1
} finally {
  if (provider) await provider.destroy().catch(() => {})
  deployerPrivateKey = ''
  alchemyKey = ''
  signedDeploymentTransaction = ''
  secrets.fill('')
}
