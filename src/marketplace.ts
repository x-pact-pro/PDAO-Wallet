export interface AgentService {
  id: string
  title: string
  price: number | null
  currency: string
  category: string
  summary: string
  status: string
  free: boolean
  input_schema?: Record<string, unknown>
  privatepay_x402_available?: boolean
}

interface McpEnvelope<T> {
  result?: { structuredContent?: T; content?: Array<{ type: string; text?: string }> }
  error?: { message?: string }
}

export async function callAgentExchange<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch('https://agents.privatedao.org/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
  })
  if (!response.ok) throw new Error(`Agent Exchange returned HTTP ${response.status}`)
  const envelope = await response.json() as McpEnvelope<T>
  if (envelope.error) throw new Error(envelope.error.message || 'Agent Exchange request failed')
  let value = envelope.result?.structuredContent
  if (!value) {
    const text = envelope.result?.content?.find((item) => item.type === 'text')?.text
    if (text) value = JSON.parse(text) as T
  }
  if (!value) throw new Error('Agent Exchange returned no structured result')
  const possibleError = value as { error?: string }
  if (possibleError.error) throw new Error(possibleError.error)
  return value
}

export async function listAgentServices(limit = 12) {
  const result = await callAgentExchange<{ services: AgentService[] }>('list_catalog', { filter: 'services', limit })
  return result.services || []
}
