import { useEffect, useState } from 'react'
import type { ExchangeCatalogService } from './lib/exchangeCatalog'

type InputObject = Record<string, unknown>
type InputMode = 'asset' | 'record'

const NETWORK_LABELS: Record<string, string> = {
  'solana-mainnet-beta': 'Solana Mainnet',
  'ethereum-mainnet': 'Ethereum Mainnet',
  'base-mainnet': 'Base Mainnet',
  'arbitrum-mainnet': 'Arbitrum Mainnet',
}

function parseObject(value: string): InputObject | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as InputObject : undefined
  } catch { return undefined }
}

function isObject(value: unknown): value is InputObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export default function VerificationInputEditor({ service, value, onChange }: {
  service: ExchangeCatalogService
  value: string
  onChange: (value: string) => void
}) {
  const supported = service.supported_target_networks?.filter(network => network in NETWORK_LABELS) ?? Object.keys(NETWORK_LABELS)
  const networks = supported.length ? supported : ['solana-mainnet-beta']
  const allowsRecords = service.id === 'verify.basic'
  const [mode, setMode] = useState<InputMode>('asset')
  const [network, setNetwork] = useState(networks.includes('solana-mainnet-beta') ? 'solana-mainnet-beta' : networks[0]!)
  const [address, setAddress] = useState('')
  const [recordText, setRecordText] = useState('{}')

  useEffect(() => {
    const input = parseObject(value)
    if (!input) return
    const hasRecord = isObject(input.record)
    setMode(allowsRecords && hasRecord ? 'record' : 'asset')
    const nextNetwork = typeof input.network === 'string' && networks.includes(input.network) ? input.network : networks[0]!
    setNetwork(nextNetwork)
    setAddress(typeof input.mint === 'string' ? input.mint : typeof input.asset === 'string' ? input.asset : '')
    if (hasRecord) setRecordText(JSON.stringify(input.record, null, 2))
  }, [allowsRecords, networks.join(','), value])

  function updateAsset(nextAddress: string, nextNetwork = network) {
    const input = parseObject(value) ?? {}
    const next: InputObject = { ...input, network: nextNetwork }
    delete next.record
    delete next.mint
    delete next.asset
    next[nextNetwork === 'solana-mainnet-beta' ? 'mint' : 'asset'] = nextAddress
    onChange(JSON.stringify(next, null, 2))
  }

  function selectMode(nextMode: InputMode) {
    setMode(nextMode)
    const input = parseObject(value) ?? {}
    delete input.record
    delete input.mint
    delete input.asset
    if (nextMode === 'record') {
      delete input.network
      input.record = {}
      setRecordText('{}')
    } else {
      const nextNetwork = networks.includes(network) ? network : networks[0]!
      input.network = nextNetwork
      input[nextNetwork === 'solana-mainnet-beta' ? 'mint' : 'asset'] = ''
    }
    onChange(JSON.stringify(input, null, 2))
  }

  function editRecord(nextText: string) {
    setRecordText(nextText)
    let parsed: unknown
    try { parsed = JSON.parse(nextText) } catch { onChange(nextText); return }
    if (!isObject(parsed) || Object.keys(parsed).length === 0) { onChange(nextText); return }
    const input = parseObject(value) ?? {}
    delete input.network
    delete input.mint
    delete input.asset
    input.record = parsed
    onChange(JSON.stringify(input, null, 2))
  }

  const solana = network === 'solana-mainnet-beta'
  const addressPattern = solana ? '[1-9A-HJ-NP-Za-km-z]{32,44}' : '0x[0-9a-fA-F]{40}'
  return <div className="verification-input-editor">
    <div className="verification-input-heading">
      <span>What would you like to verify?</span>
      {allowsRecords && <div className="verification-input-modes" role="group" aria-label="Verification input type">
        <button type="button" className={mode === 'asset' ? 'is-selected' : ''} aria-pressed={mode === 'asset'} onClick={() => selectMode('asset')}>Token or contract</button>
        <button type="button" className={mode === 'record' ? 'is-selected' : ''} aria-pressed={mode === 'record'} onClick={() => selectMode('record')}>Evidence record</button>
      </div>}
    </div>
    {mode === 'asset' ? <div className="verification-input-fields">
      <label>Network<select value={network} onChange={event => {
        const next = event.target.value
        setNetwork(next)
        updateAsset(address, next)
      }}>
        {networks.map(id => <option key={id} value={id}>{NETWORK_LABELS[id] ?? id}</option>)}
      </select></label>
      <label>{solana ? 'Token mint address' : 'Contract address'}<input type="text" inputMode="text" autoCapitalize="off" autoCorrect="off"
        spellCheck={false} autoComplete="off" required pattern={addressPattern} value={address}
        placeholder={solana ? 'Paste the public Solana mint address' : 'Paste the public contract address'}
        onChange={event => { setAddress(event.target.value); updateAsset(event.target.value) }} /></label>
      <p className="verification-input-help">Use the exact public address on this network. The quote is prepared after the address is valid.</p>
    </div> : <label className="verification-record-field">Evidence record JSON<textarea value={recordText} onChange={event => editRecord(event.target.value)} spellCheck={false}
      aria-describedby="verification-record-help" /></label>}
    {mode === 'record' && <p id="verification-record-help" className="verification-input-help">Basic verification records a digest of the JSON you provide. It does not independently confirm external claims or fetch links. Do not include private keys or recovery phrases.</p>}
  </div>
}
