import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import AgentClientConnections, { checkPublicAgentTools } from './AgentClientConnections'

const initialization = { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
const tools = ['get_workflow_guide', 'list_catalog', 'discover_agents'].map(name => ({ name }))
const reply = (id: number, result: unknown) => Response.json({ jsonrpc: '2.0', id, result })

describe('AI client connections', () => {
  it('keeps the main connection flow simple and collapses technical setup details', () => {
    const html = renderToStaticMarkup(createElement(AgentClientConnections))
    expect(html).toContain('Connect an AI assistant')
    expect(html).toContain('Copy connection address')
    expect(html).toContain('Check connection')
    expect(html).toContain('Advanced setup')
    expect(html.indexOf('https://agents.pdaowallet.com/mcp')).toBeGreaterThan(html.indexOf('Advanced setup'))
    for (const path of ['chatgpt', 'claude', 'grok']) expect(html).toContain(`href="https://agents.pdaowallet.com/connect/${path}"`)
    expect(html).toContain('allowed_tools')
    expect(html).not.toContain('no scoped OAuth grant')
    expect(html).not.toContain('Public MCP endpoint')
    expect(html).toContain('cannot access your wallet or approve transactions')
  })

  it('performs only the anonymous discovery handshake against the pinned endpoint', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reply(1, initialization))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(reply(2, { tools }))
    const signal = new AbortController().signal
    await checkPublicAgentTools(signal, request)
    const packets = request.mock.calls.map(([url, init]) => {
      expect(url).toBe('https://agents.pdaowallet.com/mcp')
      expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', signal })
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      return JSON.parse(String(init?.body))
    })
    expect(packets.map(packet => packet.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
    expect(packets[1]).not.toHaveProperty('id')
    expect(request.mock.calls[2][1]?.headers).toHaveProperty('mcp-protocol-version', '2025-06-18')
  })

  it('rejects absent catalog tools and a mismatched protocol response', async () => {
    const signal = new AbortController().signal
    const missing = vi.fn<typeof fetch>().mockResolvedValueOnce(reply(1, initialization))
      .mockResolvedValueOnce(new Response(null, { status: 202 })).mockResolvedValueOnce(reply(2, { tools: [] }))
    await expect(checkPublicAgentTools(signal, missing)).rejects.toThrow('expected discovery tools')
    const mismatched = vi.fn<typeof fetch>().mockResolvedValueOnce(reply(9, initialization))
    await expect(checkPublicAgentTools(signal, mismatched)).rejects.toThrow('invalid discovery')
    expect(mismatched).toHaveBeenCalledTimes(1)
  })
})
