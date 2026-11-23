import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import EthereumSwapDesk from './EthereumSwapDesk'
import { ETH_SWAP, type SwapDirection } from './lib/ethereumSwap'

const routes: [SwapDirection | undefined, string, string][] = [
  [undefined, 'ETH', 'USDC'],
  ['USDC to ETH', 'USDC', 'ETH'],
]

describe('Ethereum market swap guest entry', () => {
  it.each(routes)('renders the initial %s draft before a payer is available', (initialDirection, pay, receive) => {
    const openWallets = vi.fn()
    const html = renderToStaticMarkup(<EthereumSwapDesk initialDirection={initialDirection} accountScope="guest"
      connectedWallets={[]} onOpenWallets={openWallets} />)
    expect(html).toContain(`aria-label="Input amount (${pay})"`)
    expect(html).toContain(`aria-label="Choose receive token, ${receive}"`)
    expect(html).toContain(`aria-label="Estimated amount (${receive})">—</output>`)
    expect(html).toContain('Reverse swap direction')
    expect(html).toContain('Create a PDAO wallet')
    expect(html).toContain('Restore a PDAO wallet')
    expect(html).toContain('Connect another wallet')
    expect(html).toContain(ETH_SWAP.usdc)
    expect(html).toContain(ETH_SWAP.weth)
    expect(html).not.toContain('Choose pay token, WETH')
    expect(html).not.toContain('Confirm Ethereum swap')
    expect(openWallets).not.toHaveBeenCalled()
  })
  it('shows create and restore directly when only an external Ethereum wallet is connected', () => {
    const provider = { request: vi.fn() }
    const html = renderToStaticMarkup(<EthereumSwapDesk accountScope="guest" onOpenWallets={vi.fn()}
      connectedWallets={[{ id: 'fixture', chain: 'evm', name: 'Fixture wallet', icon: '', chainId: '0x1',
        address: '0x1111111111111111111111111111111111111111', provider }]} />)
    expect(html).toContain('Ethereum paying wallet')
    expect(html).toContain('Fixture wallet')
    expect(html).not.toContain('Use a PDAO wallet')
    expect(html).toContain('Restore a PDAO wallet')
    expect(html).toContain('Create a PDAO wallet')
    expect(html).not.toContain('Confirm Ethereum swap')
    expect(provider.request).not.toHaveBeenCalled()
  })
})
