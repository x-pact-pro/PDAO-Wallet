import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import EvmTokenPicker from './EvmTokenPicker'
import type { LifiEvmToken } from './lib/lifiEvm'

const usd: LifiEvmToken = {
  chainId: 1,
  address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  symbol: 'USDC',
  name: 'USD Coin',
  decimals: 6,
  logoURI: 'https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48/logo.png',
  verificationStatus: 'verified',
}

it('shows the token logo and describes directory status without exposing the implementation provider', () => {
  const html = renderToStaticMarkup(<EvmTokenPicker label="Pay token" network="Ethereum" token={usd} tokens={[]} onSelect={() => undefined} />)
  expect(html).toContain(`src="${usd.logoURI}"`)
  expect(html).toContain('Listed')
  expect(html).not.toContain('LI.FI')
  expect(html).toContain('0xA0b86…6eB48')
  expect(html).toContain(`Token contract: ${usd.address}`)
})
