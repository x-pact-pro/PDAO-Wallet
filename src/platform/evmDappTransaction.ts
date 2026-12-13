import { Interface, getAddress } from 'ethers'

const contractInterface = new Interface([
  'function transfer(address to,uint256 amount)',
  'function approve(address spender,uint256 amount)',
  'function transferFrom(address from,address to,uint256 amount)',
  'function setApprovalForAll(address operator,bool approved)',
  'function safeTransferFrom(address from,address to,uint256 tokenId)',
  'function safeTransferFrom(address from,address to,uint256 tokenId,bytes data)',
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline)',
  'function swapExactETHForTokens(uint256 amountOutMin,address[] path,address to,uint256 deadline)',
  'function swapExactTokensForETH(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline)',
])

const knownSelectors = new Set(contractInterface.fragments
  .filter(fragment => fragment.type === 'function')
  .map(fragment => contractInterface.getFunction(fragment.format())!.selector.toLowerCase()))
const unlimitedApproval = (1n << 256n) - 1n

export type EvmDappCallReview = Readonly<{
  title: string
  method: string
  details: ReadonlyArray<Readonly<{ label: string; value: string }>>
  requiresAcknowledgement: boolean
  warning?: string
}>

function checksum(value: unknown) {
  if (typeof value !== 'string') throw new Error('Invalid contract address in this request.')
  try { return getAddress(value) } catch { throw new Error('Invalid contract address in this request.') }
}

function integer(value: unknown) {
  if (typeof value !== 'bigint' || value < 0n) throw new Error('Invalid amount in this request.')
  return value.toString()
}

export function inspectEvmDappCall(data: string | undefined): EvmDappCallReview | undefined {
  if (!data || data === '0x') return undefined
  if (!/^0x(?:[\da-f]{2})+$/i.test(data) || data.length > 56_000) throw new Error('The contract action data is invalid.')

  const selector = data.slice(0, 10).toLowerCase()
  let transaction
  try { transaction = contractInterface.parseTransaction({ data, value: 0n }) }
  catch {
    if (knownSelectors.has(selector)) throw new Error('The contract action is incomplete or malformed.')
    return {
      title: 'Contract action', method: selector, details: [], requiresAcknowledgement: true,
      warning: 'PDAO cannot explain this action. Check the website and contract before approving.',
    }
  }
  if (!transaction) return {
    title: 'Contract action', method: selector, details: [], requiresAcknowledgement: true,
    warning: 'PDAO cannot explain this action. Check the website and contract before approving.',
  }

  const args = transaction.args
  switch (transaction.name) {
    case 'transfer':
      return { title: 'Asset transfer', method: transaction.signature, details: [
        { label: 'Recipient', value: checksum(args[0]) }, { label: 'Requested amount or token ID', value: `${integer(args[1])} contract units` },
      ], requiresAcknowledgement: false, warning: 'The contract standard, asset identity and display decimals are not confirmed by this request.' }
    case 'approve': {
      const amount = BigInt(integer(args[1]))
      return { title: 'Asset approval', method: transaction.signature, details: [
        { label: 'Spender', value: checksum(args[0]) },
        { label: 'Requested amount or token ID', value: amount === unlimitedApproval ? 'Max uint256' : `${amount} contract units` },
      ], requiresAcknowledgement: true, warning: amount === unlimitedApproval
        ? 'This may be an unlimited token allowance. Confirm the contract and request before approving.'
        : 'Confirm whether this contract interprets the value as a token allowance or an NFT token ID.' }
    }
    case 'transferFrom':
      return { title: 'Asset transfer', method: transaction.signature, details: [
        { label: 'From', value: checksum(args[0]) }, { label: 'Recipient', value: checksum(args[1]) },
        { label: 'Requested amount or token ID', value: `${integer(args[2])} contract units` },
      ], requiresAcknowledgement: false, warning: 'The contract standard, asset identity and display decimals are not confirmed by this request.' }
    case 'setApprovalForAll':
      return { title: 'NFT collection approval', method: transaction.signature, details: [
        { label: 'Operator', value: checksum(args[0]) }, { label: 'Approval', value: args[1] === true ? 'All items' : 'Revoke' },
      ], requiresAcknowledgement: true, warning: args[1] === true ? 'This lets the operator move every item in this collection.' : undefined }
    case 'safeTransferFrom':
      return { title: 'NFT transfer', method: transaction.signature, details: [
        { label: 'From', value: checksum(args[0]) }, { label: 'Recipient', value: checksum(args[1]) },
        { label: 'Token ID', value: integer(args[2]) },
        ...(args.length > 3 ? [{ label: 'Receiver callback data', value: String(args[3]) }] : []),
      ], requiresAcknowledgement: args.length > 3,
        ...(args.length > 3 && { warning: 'The receiver callback includes additional data. Check it before approving.' }) }
    case 'swapExactTokensForTokens':
      return { title: 'Token swap', method: transaction.signature, details: [
        { label: 'Input amount', value: `${integer(args[0])} base units` },
        { label: 'Minimum output', value: `${integer(args[1])} base units` },
        { label: 'Route', value: (args[2] as string[]).map(checksum).join(' → ') },
        { label: 'Recipient', value: checksum(args[3]) },
      ], requiresAcknowledgement: false, warning: 'Token decimals and route contract behavior are not confirmed by this request.' }
    case 'swapExactETHForTokens':
      return { title: 'Token swap', method: transaction.signature, details: [
        { label: 'Minimum output', value: `${integer(args[0])} base units` },
        { label: 'Route', value: (args[1] as string[]).map(checksum).join(' → ') },
        { label: 'Recipient', value: checksum(args[2]) },
      ], requiresAcknowledgement: false, warning: 'Token decimals and route contract behavior are not confirmed by this request.' }
    case 'swapExactTokensForETH':
      return { title: 'Token swap', method: transaction.signature, details: [
        { label: 'Input amount', value: `${integer(args[0])} base units` },
        { label: 'Minimum output', value: `${integer(args[1])} wei` },
        { label: 'Route', value: (args[2] as string[]).map(checksum).join(' → ') },
        { label: 'Recipient', value: checksum(args[3]) },
      ], requiresAcknowledgement: false, warning: 'Token decimals and route contract behavior are not confirmed by this request.' }
    default:
      return { title: 'Contract action', method: transaction.signature, details: [], requiresAcknowledgement: true,
        warning: 'PDAO cannot explain this action. Check the website and contract before approving.' }
  }
}
