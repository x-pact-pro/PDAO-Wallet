import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Copy, Link2 } from 'lucide-react'
import { PRIVATEPAY_ORIGIN as exchange } from './lib/exchangeOrigin'

const endpoint = `${exchange}/mcp`
const discoveryTools = ['get_workflow_guide', 'list_catalog', 'discover_agents']
const protocolVersion = '2025-06-18'
const clients = [
  {
    name: 'ChatGPT',
    instructions: 'Open your workspace’s Apps or Connectors settings and add the copied address. Some workspaces require administrator approval.',
    documentation: 'https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt',
    guide: 'chatgpt',
  },
  {
    name: 'Claude',
    instructions: 'Open Customize → Connectors and add the copied address. Managed workspaces may require administrator approval.',
    documentation: 'https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp',
    guide: 'claude',
  },
  {
    name: 'xAI API',
    instructions: 'Add the copied address to a request from your own backend. Keep your xAI access key on that backend.',
    documentation: 'https://docs.x.ai/developers/tools/remote-mcp',
    guide: 'grok',
  },
]

/** Check the public Exchange from the wallet. Never call a listed tool or send a token. */
export async function checkPublicAgentTools(signal: AbortSignal, request: typeof fetch = fetch) {
  async function post(packet: Record<string, unknown>, initialized = false) {
    const response = await request(endpoint, {
      method: 'POST', credentials: 'omit', redirect: 'error', signal,
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(initialized && { 'mcp-protocol-version': protocolVersion }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...packet }),
    })
    if (!response.ok) throw new Error('Public tool discovery is unavailable.')
    return response
  }
  async function result(id: number, method: string, params: Record<string, unknown>) {
    const response = await post({ id, method, params }, id !== 1)
    const reply = await response.json()
    if (reply?.jsonrpc !== '2.0' || reply.id !== id || reply.error || !reply.result) {
      throw new Error('The Exchange returned an invalid discovery response.')
    }
    return reply.result
  }
  const server = await result(1, 'initialize', {
    protocolVersion, capabilities: {}, clientInfo: { name: 'pdao-wallet-discovery', version: '1' },
  })
  if (server.protocolVersion !== protocolVersion || !server.capabilities?.tools) {
    throw new Error('The Exchange did not advertise compatible MCP tools.')
  }
  await post({ method: 'notifications/initialized' }, true)
  const { tools } = await result(2, 'tools/list', {})
  if (!Array.isArray(tools) || !discoveryTools.every(name => tools.some(tool => tool?.name === name))) {
    throw new Error('The Exchange did not list the expected discovery tools.')
  }
}

export default function AgentClientConnections() {
  const input = useRef<HTMLInputElement>(null)
  const active = useRef<AbortController | null>(null)
  const [checking, setChecking] = useState(false)
  const [status, setStatus] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  useEffect(() => () => { active.current?.abort(); active.current = null }, [])

  async function checkTools() {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setChecking(true)
    setStatus('')
    const timeout = window.setTimeout(() => controller.abort(), 12_000)
    try {
      await checkPublicAgentTools(controller.signal)
      if (active.current === controller) setStatus('Public service discovery is available.')
    } catch {
      if (active.current === controller) setStatus('Could not check the connection. You can retry.')
    } finally {
      window.clearTimeout(timeout)
      if (active.current === controller) { active.current = null; setChecking(false) }
    }
  }
  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(endpoint)
      setCopyStatus('Connection address copied.')
    } catch {
      const details = input.current?.closest('details')
      if (details instanceof HTMLDetailsElement) details.open = true
      input.current?.focus()
      input.current?.select()
      setCopyStatus('Connection address selected. Use your device’s Copy command.')
    }
  }
  return <section className="bot-panel card-surface" aria-labelledby="agent-client-heading">
    <div className="bot-panel-heading"><h3 id="agent-client-heading">Connect an AI assistant</h3></div>
    <p>Browse public services with your assistant. It cannot access your wallet or approve transactions.</p>
    <div className="wallet-cta-row">
      <button type="button" className="button-primary" onClick={copyEndpoint}><Copy size={15} />Copy connection address</button>
      <button type="button" className="button-secondary" onClick={checkTools} disabled={checking}>{checking ? 'Checking…' : 'Check connection'}</button>
    </div>
    <div role="status">{copyStatus && <p>{copyStatus}</p>}{status && <p>{status}</p>}</div>
    <p>Paste the copied address in your assistant’s settings. Review and approve every transaction in your wallet.</p>
    {clients.map(client => <details className="wallet-disclosure" key={client.guide}>
      <summary><Link2 size={16} />Set up {client.name}<ChevronDown size={15} /></summary>
      <p>{client.instructions}</p>
      <p><a href={client.documentation} target="_blank" rel="noreferrer">{client.name} help</a> · <a href={`${exchange}/connect/${client.guide}`} target="_blank" rel="noreferrer">More setup help</a></p>
    </details>)}
    <details className="wallet-disclosure">
      <summary><Link2 size={16} />Advanced setup<ChevronDown size={15} /></summary>
      <label className="send-field">Connection address
        <input ref={input} value={endpoint} readOnly dir="ltr" spellCheck={false} />
      </label>
      <p>xAI API connection example</p>
      <pre dir="ltr" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify({
        type: 'mcp', server_label: 'privatedao', server_url: endpoint, allowed_tools: discoveryTools,
      }, null, 2)}</pre>
      <p><a href={`${exchange}/api/services`} target="_blank" rel="noreferrer">View public services</a> · <a href={`${exchange}/.well-known/agent-card.json`} target="_blank" rel="noreferrer">View service information</a></p>
    </details>
  </section>
}
