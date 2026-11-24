// Only the offline browser test aliases SprSpend's adapter import to this module.
import bs58 from 'bs58'
import {
  getHumanSprTransferCapability as transferCapability, getHumanSprWithdrawalCapability as withdrawalCapability,
  parseHumanTransferLamports, readHumanSprSubmission,
} from '../../src/lib/sprHumanTransfer'
import { deriveLocalReadAuthority } from '../../src/lib/walletVault'

export { parseHumanTransferLamports, readHumanSprSubmission }
const setup = window.spendFixture = { transfer: false, withdrawal: false, pause: null, expiresIn: 30_000, outerStatus: 'unobserved', events: [] }
const randomTag = size => bs58.encode(crypto.getRandomValues(new Uint8Array(size)))
export const getHumanSprTransferCapability = () => ({ ...transferCapability(), canSimulateSigned: setup.transfer })
export const getHumanSprWithdrawalCapability = () => ({ ...withdrawalCapability(), canSimulateSigned: setup.withdrawal })

async function step(kind, signal) {
  setup.events.push(kind)
  if (setup.pause === kind) {
    setup.pause = null
    await new Promise(resolve => { setup.resume = resolve })
  }
  signal.throwIfAborted()
}

async function prepare(input, withdrawal) {
  if (!(withdrawal ? setup.withdrawal : setup.transfer) || input.token !== 'offline-fixture-token') throw Error('Wrong fixture authorization.')
  if (withdrawal && 'recipient' in input) throw Error('Self-withdrawal cannot supply a destination.')
  const { record, amountLamports, passphrase, signal } = input
  await deriveLocalReadAuthority(record, passphrase, signal, () => true)
  const owner = record.solanaAddress, recipient = withdrawal ? owner : input.recipient
  const action = (withdrawal ? withdrawalCapability() : transferCapability()).action
  const review = Object.freeze({
    action, amountLamports, owner, network: 'solana-mainnet', privateChangeLamports: '163', treeFeeLamports: '17',
    networkFeeLamports: '5100', totalFeeLamports: '5117', expiresAt: Date.now() + setup.expiresIn,
    messageSha256: Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join(''),
    ...(withdrawal ? { publicAmountLamports: amountLamports, publicRecipient: owner }
      : { recipient, publicRecipientTag: recipient, shieldedRecipient: randomTag(96) }),
  })
  let closed = false, simulation
  // Let the caller receive a late handle so the test also checks its disposal.
  setup.events.push('prepare')
  if (setup.pause === 'prepare') {
    setup.pause = null
    await new Promise(resolve => { setup.resume = resolve })
    if (signal.aborted) setup.events.push('prepare-aborted')
  }
  return {
    review,
    close() { if (!closed) setup.events.push('close'); closed = true },
    async approveAndSimulate(approval) {
      if (closed || simulation || approval.record !== record) throw Error('Unexpected signing request.')
      await deriveLocalReadAuthority(record, approval.passphrase, approval.signal, () => true)
      await step('simulate', approval.signal)
      return simulation = Object.freeze({ state: 'simulated', submitted: false, signature: randomTag(64), simulatedSlot: '12', messageSha256: review.messageSha256 })
    },
    async submit(approval, receipt) {
      if (closed || approval.record !== record || !simulation || receipt !== simulation || 'passphrase' in approval) {
        throw Error('Submission must use the original handle and simulation.')
      }
      await step('submit', approval.signal)
      const original = { state: 'outcome-unknown', owner, recipient, action, signature: receipt.signature,
        messageSha256: receipt.messageSha256, simulatedSlot: receipt.simulatedSlot, recipientCommitment: withdrawal ? null : randomTag(32) }
      localStorage.setItem(`pdao.spr.human-spend.v1.${owner}`, JSON.stringify(original))
      return Object.freeze(original)
    },
  }
}
export const prepareHumanSprTransfer = input => prepare(input, false)
export const prepareHumanSprWithdrawal = input => prepare(input, true)
export async function recoverHumanSprSubmission(owner, signal) {
  const original = readHumanSprSubmission(owner)
  if (!original) return null
  await step('recover', signal)
  const outerStatus = setup.outerStatus
  if (outerStatus === 'finalized' || outerStatus === 'failed') {
    const receipt = Object.freeze({ ...original, state: outerStatus, terminalSlot: '20' })
    localStorage.setItem(`pdao.spr.human-spend.v1.${owner}`, JSON.stringify(receipt))
    return { receipt, outerStatus, slot: '20' }
  }
  return { receipt: original, outerStatus }
}
