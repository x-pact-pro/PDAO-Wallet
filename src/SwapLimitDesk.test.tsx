import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SwapLimitDesk } from './SwapLimitDesk'

describe('SwapLimitDesk', () => {
  it('opens the official Limit desk without sending wallet or order parameters', () => {
    const html = renderToStaticMarkup(<SwapLimitDesk />)
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="https://jup.ag/limit"'])
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it('directs the user to choose the order terms and review them on Jupiter', () => {
    const html = renderToStaticMarkup(<SwapLimitDesk />)
    expect(html).toContain('token pair')
    expect(html).toContain('target price and expiry on Jupiter')
    expect(html).toContain('before signing')
    expect(html).not.toMatch(/<(form|input|button)\b/)
  })
})
