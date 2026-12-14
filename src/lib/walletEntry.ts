import { privatePayServiceId } from './exchangeCatalog'
import { parseNativeSendDraft, type NativeSendDraft } from './nativeSend'
import { isWalletConnectPayEntryLink, type PaymentEntryIntent } from './paymentEntryIntent'
import { parseTokenAmount } from './swapAmounts'
import { SOL_PDAO_ADDRESS, SOL_USDC_ADDRESS } from './tradeTokens'

type WalletEntry =
  | { kind: 'jupiter'; mint: string; side: 'buy' | 'sell'; amount: string }
  | { kind: 'ethereum'; direction: 'ETH to USDC' | 'USDC to ETH'; amount: string }
  | { kind: 'send'; draft: NativeSendDraft }
  | { kind: 'walletconnect-pairing'; uri: string }
  | { kind: 'payment'; intent: PaymentEntryIntent }
  | { kind: 'invalid'; reason: string }

export function readWalletEntry(hash: string): WalletEntry | undefined {
  const match = /^#(trade|wallet|payments)\?/.exec(hash)
  if (!match) return
  const invalid = (reason: string): WalletEntry => ({ kind: 'invalid', reason })
  if (hash.length > 512) return invalid('The wallet link is too long.')
  const query = hash.slice(match[0].length)
  if (!query || query.split('&').some(field => !field.includes('='))) return invalid('The wallet link has incomplete fields.')
  const params = new URLSearchParams(query)
  const exactFields = (...names: string[]) => params.size === names.length && names.every(name => params.has(name))

  if (match[1] === 'wallet') {
    const walletConnectUri = params.get('wc_uri')
    if (walletConnectUri !== null) {
      if (!exactFields('wc_uri') || walletConnectUri.length > 1024 || !/^wc:[a-f0-9]{64}@2\?/i.test(walletConnectUri)) {
        return invalid('Use a valid WalletConnect app link to start pairing.')
      }
      return { kind: 'walletconnect-pairing', uri: walletConnectUri }
    }
    const draft = parseNativeSendDraft(hash)
    if (draft?.to === '0x0000000000000000000000000000000000000000' || draft?.to === '11111111111111111111111111111111')
      return invalid('Choose a recipient other than the all-zero address.')
    return draft ? { kind: 'send', draft } : invalid('Check the send link’s network, recipient, and amount.')
  }
  if (match[1] === 'payments') {
    const rail = params.get('rail'), link = params.get('link')
    if (rail === 'walletconnect' && exactFields('rail', 'link') && link && isWalletConnectPayEntryLink(link))
      return { kind: 'payment', intent: { rail, link } }
    if (rail === 'privatepay' && exactFields('rail', 'service') && params.get('service') === privatePayServiceId)
      return { kind: 'payment', intent: { rail, service: privatePayServiceId } }
    return invalid('Use a WalletConnect Pay merchant link or the PrivatePAY x402 service.')
  }

  if (!exactFields('network', 'from', 'to', 'amount'))
    return invalid('The trade link requires one network, input token, output token, and amount.')
  const network = params.get('network'), from = params.get('from'), to = params.get('to'), amount = params.get('amount')!
  const solana = network === 'solana'
  if (!solana && network !== 'ethereum') return invalid('Choose Solana or Ethereum for this trade.')
  const native = solana ? 'SOL' : 'ETH'
  const buy = from === native
  const counter = buy ? to : from
  if ((!buy && to !== native) || (counter !== 'USDC' && !(solana && counter === 'PDAO')))
    return invalid(solana ? 'Choose SOL paired with USDC or PDAO on Solana.' : 'Choose ETH paired with USDC on Ethereum.')
  const decimals = buy ? (solana ? 9 : 18) : 6
  if (amount.length > 85 || amount !== amount.trim() || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount))
    return invalid('Enter a positive plain decimal amount.')
  try {
    const units = BigInt(parseTokenAmount(amount, decimals))
    if (units > (1n << (solana ? 64n : 255n)) - 1n) return invalid('The trade amount exceeds the supported range.')
  } catch {
    return invalid(`Enter a positive amount with up to ${decimals} decimal places.`)
  }
  return solana
    ? { kind: 'jupiter', mint: counter === 'PDAO' ? SOL_PDAO_ADDRESS : SOL_USDC_ADDRESS, side: buy ? 'buy' : 'sell', amount }
    : { kind: 'ethereum', direction: buy ? 'ETH to USDC' : 'USDC to ETH', amount }
}

/** Reown WalletKit web-wallet redirects deliver the dapp URI as /wc?uri=<encoded wc: URI>. */
export function readWalletConnectRedirectUri(pathname: string, search: string): string | undefined {
  if (pathname !== '/wc') return
  if (search.length > 2_048) throw new Error('The WalletConnect link is too long.')
  const params = new URLSearchParams(search)
  if (params.size !== 1 || !params.has('uri')) throw new Error('The WalletConnect link is incomplete.')
  const uri = params.get('uri') ?? ''
  if (uri.length > 1_024 || !/^wc:[a-f0-9]{64}@2\?[^\s#]{1,900}$/i.test(uri)) {
    throw new Error('The WalletConnect app link is invalid.')
  }
  return uri
}
