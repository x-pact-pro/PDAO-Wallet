import { LocalWalletSetup } from './LocalWalletSetup'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowDownUp, ChevronDown, SlidersHorizontal } from 'lucide-react'
import { formatUnits, getAddress, ZeroAddress } from 'ethers'
import { getCatalogTradeToken, TradeTokenPicker, type TradeToken } from './TradeTokenPicker'
import { TokenArtwork } from './TokenDiscovery'
import { DEFAULT_SWAP_SLIPPAGE_BPS } from './lib/swapAmounts'
import { tradePriceSummary } from './lib/executionPrice'
import './EthereumSwapDesk.css'
import { checkNativeWallet } from './lib/nativeSend'
import { authorizeWalletConnectTransaction, isWalletConnectSigner } from './lib/walletConnectSigner'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import type { WalletRecord } from './lib/walletVault'
import { requestAlchemyEvmRpc } from './lib/lifiEvm'
import {
  ETH_SWAP,
  checkSignedSwap,
  localSwapTransaction,
  observeEthereumSwap,
  prepareEthereumReview,
  quoteEthereumSwap,
  recheckEthereumReview,
  swapHash,
  swapTransaction,
  type EthAttempt,
  type EthOutcome,
  type EthReview,
  type EthRpc,
  type SwapDirection,
} from './lib/ethereumSwap'
import { ethereumSwapRecovery } from './lib/ethereumSwapRecovery'

type Props = {
  connectedWallets: ConnectedExternalWallet[]
  accountScope: string
  onOpenWallets: () => void
  initialDirection?: SwapDirection
  initialAmount?: string
  onExternalPair?: (pay: TradeToken, receive: TradeToken) => void
  onSignIn?: () => void
}
type SwapDraft = { direction: SwapDirection; input: string; slippage: string }
const ether: TradeToken = getCatalogTradeToken('ethereum', ZeroAddress) ??
  { chain: 'ethereum', address: ZeroAddress, symbol: 'ETH', name: 'Ether' }
const usdc: TradeToken = getCatalogTradeToken('ethereum', ETH_SWAP.usdc) ??
  { chain: 'ethereum', address: ETH_SWAP.usdc, symbol: 'USDC', name: 'USD Coin' }
const marketTokens = [ether, usdc]
type Wallet = {
  id: string
  address: string
  name: string
  local?: WalletRecord
  external?: Extract<ConnectedExternalWallet, { chain: 'evm' }>
}
const show = (units: string, decimals: number) => formatUnits(BigInt(units), decimals)
const statusLabels: Record<EthOutcome['state'], string> = {
  pending: 'Waiting for the original transaction.',
  included: 'Included in a block. Awaiting finality.',
  reverted: 'Finalized transaction reverted.',
  approved: 'Finalized exact USDC approval. Request a fresh swap review.',
  swapped: 'Swap finalized. Original pool fill verified.',
  unverified: 'Transaction finalized successfully. Reviewed economic outcome could not be verified.',
}

function EthereumMarketForm({ draft, onChange, disabled = false, estimate, walletControl, action, onExternalPair }: {
  onExternalPair?: Props['onExternalPair']
  draft: SwapDraft
  onChange: (draft: SwapDraft) => void
  disabled?: boolean
  estimate?: string
  walletControl: ReactNode
  action: ReactNode
}) {
  const [picker, setPicker] = useState<'pay' | 'receive' | null>(null)
  const buy = draft.direction === 'ETH to USDC'
  const pay = buy ? ether : usdc
  const receive = buy ? usdc : ether
  function reverse() {
    onChange({ ...draft, direction: buy ? 'USDC to ETH' : 'ETH to USDC', input: '' })
  }
  function choose(token: TradeToken) {
    setPicker(null)
    const opposite = picker === 'pay' ? receive : pay
    if (disabled || token.chain !== 'ethereum' || !picker) return
    if (token.address.toLowerCase() === opposite.address.toLowerCase()) reverse()
    else if (!marketTokens.some(asset => asset.address.toLowerCase() === token.address.toLowerCase()))
      onExternalPair?.(picker === 'pay' ? token : pay, picker === 'receive' ? token : receive)
  }
  function pill(asset: TradeToken, side: 'pay' | 'receive') {
    return <button type="button" className="eth-swap-pill" aria-haspopup="dialog"
      aria-label={`Choose ${side} token, ${asset.symbol}`} disabled={disabled} onClick={() => setPicker(side)}>
      <TokenArtwork image={asset.image} label={asset.symbol} address={asset.address} />
      {asset.symbol}<ChevronDown size={15} aria-hidden="true" />
    </button>
  }
  return <div className="eth-swap-composer">
    <div className="eth-swap-pair">
      <div className="eth-swap-leg">
        <span className="eth-swap-leg-label">You pay</span>
        <div className="eth-swap-leg-value">
          <input aria-label={`Input amount (${pay.symbol})`} inputMode="decimal" autoComplete="off"
            placeholder="0" value={draft.input} disabled={disabled}
            onChange={(e) => onChange({ ...draft, input: e.target.value })} />
          {pill(pay, 'pay')}
        </div>
      </div>
      <div className="eth-swap-flip-row">
        <button type="button" className="eth-swap-flip" aria-label="Reverse swap direction" disabled={disabled} onClick={reverse}>
          <ArrowDownUp size={17} aria-hidden="true" />
        </button>
      </div>
      <div className="eth-swap-leg">
        <span className="eth-swap-leg-label">You receive</span>
        <div className="eth-swap-leg-value">
          <output aria-label={`Estimated amount (${receive.symbol})`}>{estimate ?? '—'}</output>
          {pill(receive, 'receive')}
        </div>
        <small>{estimate ? 'Estimated at review' : 'Estimated when you review'}</small>
      </div>
    </div>
    {walletControl}
    {action}
    <details className="eth-swap-settings">
      <summary><SlidersHorizontal size={16} aria-hidden="true" />Swap settings<span>{draft.slippage || '—'}%</span></summary>
      <label>Maximum slippage (%)
        <input inputMode="decimal" value={draft.slippage} disabled={disabled}
          onChange={(e) => onChange({ ...draft, slippage: e.target.value })} />
      </label>
      <dl className="eth-swap-identities">
        <dt>Network</dt><dd>Ethereum Mainnet · Chain ID 1</dd>
        <dt>ETH</dt><dd>Native Ether</dd>
        <dt>USDC contract</dt><dd><bdi>{ETH_SWAP.usdc}</bdi></dd>
        <dt>Pool asset for ETH</dt><dd>WETH · <bdi>{ETH_SWAP.weth}</bdi></dd>
        <dt>Uniswap SwapRouter02</dt><dd><bdi>{ETH_SWAP.router}</bdi></dd>
      </dl>
    </details>
    {picker && <TradeTokenPicker title={picker === 'pay' ? 'Choose pay token' : 'Choose receive token'}
      chains={['ethereum']} tokens={onExternalPair ? undefined : marketTokens} onSelect={choose} onClose={() => setPicker(null)} />}
  </div>
}

export default function EthereumSwapDesk({ connectedWallets, accountScope, onOpenWallets, initialDirection = 'ETH to USDC', initialAmount = '', onExternalPair, onSignIn }: Props) {
  const { isAuthenticated, getAccessTokenSilently } = useAuth0()
  const rpc = useMemo<EthRpc>(() => (method, params) => requestAlchemyEvmRpc(1, method, params, {
    getToken: options => getAccessTokenSilently(options),
  }), [getAccessTokenSilently])
  const [draft, setDraft] = useState<SwapDraft>({ direction: initialDirection, input: initialAmount, slippage: String(DEFAULT_SWAP_SLIPPAGE_BPS / 100) })
  const [records, setRecords] = useState<WalletRecord[]>([]),
    [vaultError, setVaultError] = useState(''),
    [walletId, setWalletId] = useState('')
  const [busyWallet, setBusyWallet] = useState('')
  useEffect(() => {
    let active = true
    void import('./lib/walletVault')
      .then((v) => v.listWallets())
      .then(records => {
        if (!active) return
        setRecords(current => [...records, ...current.filter(saved => !records.some(record => record.id === saved.id))])
        if (records.length === 1) setWalletId(id => id || `local:${records[0].id}`)
      })
      .catch(() => {
        if (active) setVaultError('Local Ethereum wallets could not be loaded.')
      })
    return () => {
      active = false
    }
  }, [])
  const wallets = useMemo<Wallet[]>(
    () => [
      ...records.filter((local) => local.evmAddress).map((local) => ({
        id: `local:${local.id}`,
        address: local.evmAddress,
        name: 'PDAO Wallet',
        local,
      })),
      ...connectedWallets.flatMap((external) =>
        external.chain === 'evm' && /^0x0*1$/i.test(external.chainId)
          ? [{ id: external.id, address: external.address, name: external.name, external }]
          : [],
      ),
    ],
    [records, connectedWallets],
  )
  const selected = wallets.find((w) => w.id === walletId)
  const setup = <LocalWalletSetup compact={records.length > 0} onConnect={wallets.length ? undefined : onOpenWallets}
    onSaved={record => {
      setRecords(rows => [...rows.filter(row => row.id !== record.id), record])
      setWalletId(`local:${record.id}`)
    }} />
  const walletControl = wallets.length > 0 && (
    <label className="eth-swap-payer">Ethereum paying wallet
      <select disabled={!!selected && busyWallet === selected.id} value={selected?.id ?? ''}
        onChange={(e) => setWalletId(e.target.value)}>
        <option value="">Select an Ethereum wallet</option>
        {wallets.map((w) => <option key={w.id} value={w.id}>{w.name} · {w.address}</option>)}
      </select>
    </label>
  )
  return (
    <section className="card-surface eth-swap-desk" aria-label="Ethereum same-chain swap">
      <header className="eth-swap-heading"><h2>Market swap</h2><p>Ethereum Mainnet · Uniswap V3</p></header>
      {!isAuthenticated && <div className="swap-wallet-required" role="status">
        <p>Sign in to continue with an Ethereum trade.</p>
        {onSignIn && <button type="button" className="button-secondary" onClick={onSignIn}>Sign in to trade</button>}
      </div>}
      {vaultError && <p role="alert">{vaultError}</p>}
      {!selected ? (
        <EthereumMarketForm draft={draft} onChange={setDraft} walletControl={walletControl} onExternalPair={onExternalPair}
          action={setup} />
      ) : (
        <EthereumAccountDesk
          key={JSON.stringify([accountScope, selected.id, selected.address])}
          scope={accountScope}
          wallet={selected}
          rpc={rpc}
          setBusyWallet={setBusyWallet}
          draft={draft}
          setDraft={setDraft}
          onExternalPair={onExternalPair}
          walletControl={walletControl}
          localSetup={selected.external && setup}
          authenticated={isAuthenticated}
        />
      )}
    </section>
  )
}
function EthereumAccountDesk({
  scope,
  wallet,
  rpc,
  setBusyWallet,
  draft,
  setDraft,
  walletControl,
  localSetup,
  authenticated,
  onExternalPair,
}: {
  onExternalPair?: Props['onExternalPair']
  scope: string
  wallet: Wallet
  rpc: EthRpc
  setBusyWallet: (value: string) => void
  draft: SwapDraft
  setDraft: (draft: SwapDraft) => void
  walletControl: ReactNode
  localSetup?: ReactNode
  authenticated: boolean
}) {
  const { direction, input, slippage } = draft
  const [password, setPassword] = useState('')
  const [localWalletUnlocked, setLocalWalletUnlocked] = useState(false)
  const [review, setReview] = useState<EthReview | null>(null),
    [attempt, setAttempt] = useState<EthAttempt | null>(null),
    [outcome, setOutcome] = useState<EthOutcome | null>(null)
  const [original, setOriginal] = useState(''),
    [ready, setReady] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const revision = useRef(0),
    operating = useRef(false),
    alive = useRef(false)
  useEffect(() => {
    if (!wallet.local) {
      setLocalWalletUnlocked(false)
      return
    }
    setLocalWalletUnlocked(false)
    setPassword('')
    let active = true
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setLocalWalletUnlocked(isWalletSessionUnlocked(wallet.local!.id))
    })
    refresh()
    const timer = window.setInterval(refresh, 10_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [wallet.local?.id])

  useLayoutEffect(() => {
    alive.current = true
    const invalidate = () => {
      revision.current++
      setPassword('')
      setReview(null)
    }
    const provider = wallet.external?.provider
    for (const event of ['accountsChanged', 'chainChanged', 'disconnect']) provider?.on?.(event, invalidate)
    return () => {
      alive.current = false
      revision.current++
      setBusyWallet('')
      for (const event of ['accountsChanged', 'chainChanged', 'disconnect'])
        provider?.removeListener?.(event, invalidate)
    }
  }, [wallet.external?.provider, wallet.local?.ciphertext, setBusyWallet])
  useEffect(() => {
    let active = true
    void ethereumSwapRecovery(scope, wallet.address)
      .then(async (db) => {
        try {
          const saved = await db.read()
          if (active) {
            setAttempt(saved)
            setReady(true)
          }
        } finally {
          db.close()
        }
      })
      .catch(() => {
        if (active) setError('Original Ethereum transaction recovery is unavailable. Reopen to try again.')
      })
    return () => {
      active = false
    }
  }, [scope, wallet.address])
  function current(version: number) {
    if (!alive.current || version !== revision.current) throw Error('Wallet or swap terms changed. Review again.')
  }
  async function run(job: (version: number) => Promise<void>) {
    if (operating.current) return
    operating.current = true
    setBusy(true)
    setBusyWallet(wallet.id)
    setError('')
    const version = revision.current
    try {
      await job(version)
    } catch (reason) {
      if (reason instanceof Error && reason.message.includes('Unlock this wallet')) setLocalWalletUnlocked(false)
      if (alive.current)
        setError(
          reason instanceof Error
            ? reason.message
            : 'Ethereum request failed. Check the original transaction before trying again.',
        )
    } finally {
      operating.current = false
      if (alive.current) {
        setBusy(false)
        setBusyWallet('')
      }
    }
  }
  async function unlockLocalWallet() {
    if (!wallet.local || !password || busy) return
    setError('')
    setBusy(true)
    setBusyWallet(wallet.id)
    try {
      await (await import('./lib/walletVault')).unlockWallet(wallet.local, password)
      setPassword('')
      setLocalWalletUnlocked(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not unlock this wallet on this device.')
    } finally {
      setBusy(false)
      setBusyWallet('')
    }
  }

  function change(update: () => void) {
    revision.current++
    setReview(null)
    setPassword('')
    setError('')
    update()
  }
  function quote() {
    if (!authenticated) return
    void run(async (version) => {
      setReview(null)
      setPassword('')
      await checkNativeWallet(wallet.external, wallet.address)
      current(version)
      const q = await quoteEthereumSwap(rpc, wallet.address, direction, input, slippage),
        r = await prepareEthereumReview(rpc, q)
      current(version)
      setReview(r)
    })
  }
  function confirm(r: EthReview) {
    if (!authenticated) return
    void run(async (version) => {
      const db = await ethereumSwapRecovery(scope, wallet.address)
      const guard = async () => {
        current(version)
        await checkNativeWallet(wallet.external, wallet.address)
        current(version)
      }
      const retained = (next: EthAttempt | null) => {
        if (alive.current) {
          setAttempt(next)
          setReview(null)
          setOriginal('')
          setOutcome(null)
        }
      }
      try {
        await guard()
        await recheckEthereumReview(rpc, r)
        await guard()
        if (wallet.external) {
          const held: EthAttempt = { review: r, hash: null }
          await db.change(null, held)
          retained(held)
          // Persist before the EIP-1193 handoff: a lost response may still mean it was broadcast.
          try {
            await guard()
          } catch (reason) {
            await db.change(held, null)
            retained(null)
            throw reason
          }
          const transaction = swapTransaction(r)
          if (isWalletConnectSigner(wallet.external.provider)) {
            try {
              authorizeWalletConnectTransaction(wallet.external.provider, transaction, r.quote.deadline * 1000)
            } catch {
              await db.change(held, null)
              retained(null)
              throw Error('The reviewed transaction could not be authorized in WalletConnect. Review it again before continuing.')
            }
          }
          let result: unknown
          try {
            result = await wallet.external.provider.request({
              method: 'eth_sendTransaction',
              params: [transaction],
            })
          } catch (reason) {
            if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 4001) {
              await db.change(held, null)
              retained(null)
              throw Error('Wallet declined the request.')
            }
            throw Error('Wallet handoff is unresolved. Check the original hash in your wallet.')
          }
          const known = { review: r, hash: swapHash(result) }
          await db.change(held, known)
          retained(known)
        } else if (wallet.local) {
          const vault = await import('./lib/walletVault')
          if (!vault.isWalletSessionUnlocked(wallet.local.id)) {
            setLocalWalletUnlocked(false)
            throw Error('Unlock this wallet on this device before approving the reviewed transaction.')
          }
          const wire = await vault.signNativeEvmTransaction(wallet.local, undefined, localSwapTransaction(r))
          const known = { review: r, hash: checkSignedSwap(r, wire) }
          await guard()
          await recheckEthereumReview(rpc, r)
          await guard()
          await db.change(null, known)
          retained(known)
          try {
            current(version)
          } catch (reason) {
            await db.change(known, null)
            retained(null)
            throw reason
          }
          let hash: string
          try {
            hash = swapHash(await rpc('eth_sendRawTransaction', [wire]))
          } catch {
            throw Error('Submission acknowledgement unavailable. Check the saved original transaction.')
          }
          if (hash !== known.hash)
            throw Error('The network returned a different transaction hash. Check only the original signed transaction.')
        }
      } finally {
        db.close()
      }
    })
  }
  function inspect(saved: EthAttempt) {
    void run(async (version) => {
      const result = await observeEthereumSwap(rpc, saved, saved.hash ?? original.trim())
      current(version)
      if (!saved.hash) {
        const db = await ethereumSwapRecovery(scope, wallet.address)
        try {
          const found = { ...saved, hash: result.hash }
          await db.change(saved, found)
          current(version)
          setAttempt(found)
        } finally {
          db.close()
        }
      }
      setOutcome(result)
    })
  }
  function finish(saved: EthAttempt) {
    void run(async (version) => {
      const db = await ethereumSwapRecovery(scope, wallet.address)
      try {
        await db.change(saved, null)
        current(version)
        setAttempt(null)
        setOutcome(null)
        setReview(null)
        setDraft({ direction: saved.review.quote.direction, input: '', slippage })
        setOriginal('')
      } finally {
        db.close()
      }
    })
  }
  const displayed = attempt?.review ?? review,
    q = displayed?.quote,
    buy = (q?.direction ?? direction) === 'ETH to USDC',
    inputAsset = buy ? 'ETH' : 'USDC',
    outputAsset = buy ? 'USDC' : 'ETH'
  const price = q && tradePriceSummary({
    inputMint: buy ? ether.address : usdc.address, outputMint: buy ? usdc.address : ether.address,
    inputDecimals: buy ? 18 : 6, outputDecimals: buy ? 6 : 18, inputLabel: inputAsset, outputLabel: outputAsset,
    inputUnits: q.amount, expectedOutputUnits: q.quoted, minimumOutputUnits: q.minimum,
  })
  return (
    <div className="eth-swap-account">
      {!attempt && (
        <EthereumMarketForm draft={draft} onChange={(next) => change(() => setDraft(next))} onExternalPair={onExternalPair}
          disabled={busy || !ready} estimate={q ? show(q.quoted, buy ? 6 : 18) : undefined}
          walletControl={<>{walletControl}{!review && !busy && localSetup}</>}
          action={<button type="button" className="button-primary eth-swap-action" disabled={!authenticated || busy || !ready || !input} onClick={quote}>
            Review Ethereum swap
          </button>} />
      )}
      {attempt && walletControl}
      {displayed && q && (
        <section className="eth-swap-review" aria-label="Reviewed Ethereum transaction">
          <h3>{displayed.action === 'approval' ? 'Exact USDC approval' : 'Ethereum swap review'}</h3>
          <p>
            {show(q.amount, buy ? 18 : 6)} {inputAsset} → estimated {show(q.quoted, buy ? 6 : 18)} {outputAsset}
          </p>
          <p>
            Minimum received {show(q.minimum, buy ? 6 : 18)} {outputAsset} · slippage {q.bps / 100}%
          </p>
          <p>
            Maximum network fee for this {displayed.action}{' '}
            {show(String(BigInt(displayed.gas) * BigInt(displayed.gasPrice)), 18)} ETH
          </p>
          <details className="eth-swap-settings" open>
            <summary>Quote details</summary>
            <div className="eth-swap-quote-details">
              {price && <p>Quoted rate {price.quoted} {price.direction}</p>}
              <p>Pool fee {q.fee / 10000}% · pool <bdi>{q.pool}</bdi></p>
              <p>Swap deadline {new Date(q.deadline * 1000).toLocaleTimeString()} · recipient <bdi>{q.owner}</bdi></p>
              <p>Paying account <bdi dir="ltr">{getAddress(wallet.address)}</bdi></p>
            </div>
          </details>
          {displayed.action === 'approval' && (
            <p>
              Current allowance {show(displayed.allowance, 6)} USDC. Approve exactly {show(q.amount, 6)} USDC for
              Uniswap SwapRouter02 <bdi>{ETH_SWAP.router}</bdi>. A swap requires a new review and separate confirmation.
            </p>
          )}
          {!attempt && (
            <>
              {wallet.local && (
                !localWalletUnlocked ? <>
                  <label>Unlock PDAO Wallet on this device
                    <input value={password} onChange={(e) => setPassword(e.target.value)} type="password"
                      autoComplete="current-password" disabled={busy} placeholder="Wallet passphrase" />
                  </label>
                  <button type="button" className="button-secondary" disabled={busy || !password}
                    onClick={() => void unlockLocalWallet()}>Unlock once</button>
                  <p>The unlock stays in memory until five minutes of inactivity or page close.</p>
                </> : <p role="status">PDAO Wallet is unlocked on this device. Approve this {displayed.action} here.</p>
              )}
              <button
                type="button"
                className="button-primary"
                disabled={!authenticated || busy || Boolean(wallet.local && !localWalletUnlocked)}
                onClick={() => confirm(displayed)}
              >
                {displayed.action === 'approval' ? 'Confirm exact USDC approval' : 'Confirm Ethereum swap'}
              </button>
            </>
          )}
        </section>
      )}
      {attempt && (
        <section className="eth-swap-review" aria-label="Original Ethereum transaction">
          <p>{outcome ? statusLabels[outcome.state] : 'Check the original transaction for its receipt.'}</p>
          {attempt.hash ? (
            <p>
              Original hash <bdi dir="ltr">{attempt.hash}</bdi>
            </p>
          ) : (
            <label>
              Original transaction hash from wallet
              <input value={original} onChange={(e) => setOriginal(e.target.value)} autoComplete="off" />
            </label>
          )}
          {outcome?.state === 'swapped' && (
            <p>
              Pool fill {show(outcome.spent!, buy ? 18 : 6)} {inputAsset} → {show(outcome.received!, buy ? 6 : 18)}{' '}
              {outputAsset}
            </p>
          )}
          {outcome?.fee && <p>Paid network fee {show(outcome.fee, 18)} ETH</p>}
          <button
            type="button"
            className="button-secondary"
            disabled={busy || (!attempt.hash && !original)}
            onClick={() => inspect(attempt)}
          >
            Check original Ethereum receipt
          </button>
          {outcome && ['swapped', 'approved', 'reverted', 'unverified'].includes(outcome.state) && (
            <button type="button" disabled={busy} onClick={() => finish(attempt)}>
              Start a new review
            </button>
          )}
        </section>
      )}
      {busy && <p role="status">Waiting for Ethereum or your wallet…</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
