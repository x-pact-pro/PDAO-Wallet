import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { Contract, ContractFactory, JsonRpcProvider, Network, getAddress, getBytes, keccak256 } from 'ethers'
import { validatePreparedDeploymentReceipt, writePrivateDeploymentReceipt } from './deployment-intent.mjs'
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

async function ask(question) {
  const interface_ = createInterface({ input: stdin, output: stdout })
  try { return (await interface_.question(question)).trim() }
  finally { interface_.close() }
}

async function askSecret(question) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Run this command in a real terminal so the API key stays hidden.')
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

function redact(message, secret) {
  return message.split(secret).join('[REDACTED]')
    .replace(/https:\/\/[^\s"']+/g, (url) => url.replace(/\/v2\/[^/?\s]+/i, '/v2/[REDACTED]'))
}

const networkName = option('--network')
const chain = chains[networkName]
if (!chain || option('--confirm-mainnet') !== String(chain.chainId)) {
  console.error(`Choose a supported network and confirm its chain ID, for example --network base --confirm-mainnet 8453.`)
  process.exit(2)
}

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const outputDir = path.join(packageDir, '..', 'deployment-results')
const receiptPath = path.join(outputDir, `${chain.chainId}.json`)
const artifactPath = path.join(packageDir, '..', 'artifacts/contracts/PdaoDirectPaymentRouter.sol/PdaoDirectPaymentRouter.json')
if (!existsSync(receiptPath) || !existsSync(artifactPath)) {
  console.error('A deployment receipt and compiled artifact are both required. Run deploy:evm once, then retry verification.')
  process.exit(2)
}

let apiKey = ''
let provider
try {
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
  if (receipt.chainId !== chain.chainId || receipt.chain !== networkName) throw new Error('Receipt network does not match the selected chain.')
  if (!Array.isArray(receipt.allowedTokens) || receipt.allowedTokens.length > 32) throw new Error('Receipt has no valid token allowlist.')
  const normalizedTokens = receipt.allowedTokens.map(({ symbol, address }) => ({ symbol, address: getAddress(address) }))
  if (new Set(normalizedTokens.map(({ address }) => address.toLowerCase())).size !== normalizedTokens.length ||
      createHash('sha256').update(JSON.stringify(normalizedTokens)).digest('hex') !== receipt.allowlistSha256) {
    throw new Error('Receipt token allowlist failed its integrity check.')
  }
  const confirmation = await ask(`Verify the saved router on ${networkName} mainnet (${chain.chainId})? Type ${chain.chainId}: `)
  if (confirmation !== String(chain.chainId)) throw new Error('Chain ID confirmation did not match.')
  apiKey = await askSecret('Alchemy API key (hidden; never saved): ')
  if (!/^[A-Za-z0-9_-]{12,200}$/.test(apiKey)) throw new Error('The Alchemy API key format is invalid.')

  provider = new JsonRpcProvider(
    `https://${chain.alchemy}.g.alchemy.com/v2/${apiKey}`,
    Network.from(chain.chainId),
    { staticNetwork: true },
  )
  const actualNetwork = await provider.getNetwork()
  if (actualNetwork.chainId !== BigInt(chain.chainId)) throw new Error(`RPC chain mismatch: expected ${chain.chainId}.`)

  const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'))
  const routerAddress = getAddress(receipt.address)
  const factory = new ContractFactory(artifact.abi, artifact.bytecode)
  const deploymentRequest = await factory.getDeployTransaction(receipt.feeRecipient, normalizedTokens.map(({ address }) => address))
  if (receipt.rawTransaction) {
    validatePreparedDeploymentReceipt(receipt, {
      chain: networkName,
      chainId: chain.chainId,
      expectedInitCode: deploymentRequest.data,
    })
  }
  let deployedCode = await provider.getCode(routerAddress)
  if (deployedCode === '0x' && receipt.rawTransaction) {
    let pendingTransaction = await provider.getTransaction(receipt.deploymentTxHash)
    if (!pendingTransaction) {
      if (!process.argv.includes('--resume')) {
        throw new Error(`The saved deployment is not visible on-chain yet. Retry with npm run verify:evm -- --network ${networkName} --confirm-mainnet ${chain.chainId} --resume to rebroadcast the same signed transaction.`)
      }
      const typedHash = await ask(`No matching transaction is visible. To rebroadcast this exact signed deployment only, type ${receipt.deploymentTxHash}: `)
      if (typedHash.toLowerCase() !== receipt.deploymentTxHash.toLowerCase()) throw new Error('Deployment transaction confirmation did not match.')
      pendingTransaction = await provider.broadcastTransaction(receipt.rawTransaction)
      if (pendingTransaction.hash !== receipt.deploymentTxHash) throw new Error('RPC returned a different deployment transaction hash.')
    }
    const mined = await pendingTransaction.wait(1)
    if (!mined || mined.status !== 1) throw new Error('The saved deployment transaction is not confirmed. Keep the recovery receipt and retry verification later.')
    receipt.blockNumber = mined.blockNumber
    deployedCode = await provider.getCode(routerAddress)
  }
  if (deployedCode === '0x' || !matchesRuntimeTemplate(artifact, deployedCode)) {
    throw new Error('Deployed runtime code did not match the compiled contract artifact.')
  }
  const router = new Contract(routerAddress, artifact.abi, provider)
  if (getAddress(await router.feeRecipient()) !== getAddress(receipt.feeRecipient) ||
      await router.FEE_BPS() !== 1_000n || receipt.feeBps !== 1_000 ||
      await router.paymentTokenCount() !== BigInt(normalizedTokens.length)) {
    throw new Error('On-chain fee configuration did not match the saved receipt.')
  }
  for (let i = 0; i < normalizedTokens.length; i += 1) {
    const token = normalizedTokens[i].address
    if (getAddress(await router.paymentTokens(i)) !== token || !(await router.isPaymentToken(token))) {
      throw new Error(`On-chain token allowlist entry ${i} did not match the saved receipt.`)
    }
  }

  receipt.verification = 'verified'
  receipt.deploymentStatus = 'verified'
  delete receipt.rawTransaction
  receipt.runtimeBytecodeSha256 = createHash('sha256').update(getBytes(deployedCode)).digest('hex')
  receipt.sourceArtifactRuntimeKeccak256 = keccak256(normalizeRuntimeCode(artifact, artifact.deployedBytecode))
  receipt.verifiedAt = new Date().toISOString()
  writePrivateDeploymentReceipt(receiptPath, receipt)
  console.log(`Verified router: ${routerAddress}`)
  console.log(`Secret-free receipt: ${receiptPath}`)
  console.log(`Runtime bytecode SHA-256: ${receipt.runtimeBytecodeSha256}`)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`Verification stopped: ${apiKey ? redact(message, apiKey) : message}`)
  process.exitCode = 1
} finally {
  if (provider) await provider.destroy().catch(() => {})
  apiKey = ''
}
