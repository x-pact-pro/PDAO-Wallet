import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatUnits, getAddress } from 'ethers'
import { checkNativeWallet } from './lib/nativeSend'
import { isWalletConnectSigner } from './lib/walletConnectSigner'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import type { WalletRecord } from './lib/walletVault'
import {
  ETH_SWAP,
  checkSignedSwap,
  ethereumSwapRpc,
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
  type SwapDirection,
} from './lib/ethereumSwap'
import { ethereumSwapRecovery } from './lib/ethereumSwapRecovery'

type Props = { connectedWallets: ConnectedExternalWallet[]; accountScope: string; onOpenWallets: () => void }
type Wallet = {
  id: string
  address: string
  name: string
  local?: WalletRecord
  external?: Extract<ConnectedExternalWallet, { chain: 'evm' }>
}
const rpc = ethereumSwapRpc()
const show = (units: string, decimals: number) => formatUnits(BigInt(units), decimals)
const statusLabels: Record<EthOutcome['state'], string> = {
  pending: 'Waiting for the original transaction.',
  included: 'Included in a block. Awaiting finality.',
  reverted: 'Finalized transaction reverted.',
  approved: 'Finalized exact USDC approval. Request a fresh swap review.',
  swapped: 'Swap finalized. Original pool fill verified.',
  unverified: 'Transaction finalized successfully. Reviewed economic outcome could not be verified.',
}

export default function EthereumSwapDesk({ connectedWallets, accountScope, onOpenWallets }: Props) {
  const [records, setRecords] = useState<WalletRecord[]>([]),
    [vaultError, setVaultError] = useState(''),
    [walletId, setWalletId] = useState('')
  const [busyWallet, setBusyWallet] = useState('')
  useEffect(() => {
    let active = true
    void import('./lib/walletVault')
      .then((v) => v.listWallets())
      .then((r) => {
        if (active) setRecords(r)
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
      ...records.map((local) => ({
        id: `local:${local.id}`,
        address: local.evmAddress,
        name: 'On-device wallet',
        local,
      })),
      ...connectedWallets.flatMap((external) =>
        external.chain === 'evm' && /^0x0*1$/i.test(external.chainId) && !isWalletConnectSigner(external.provider)
          ? [{ id: external.id, address: external.address, name: external.name, external }]
          : [],
      ),
    ],
    [records, connectedWallets],
  )
  const selected = wallets.find((w) => w.id === walletId)
  return (
    <section className="card-surface trade-card" aria-label="Ethereum same-chain swap">
      <h2>Ethereum swap</h2>
      <p>ETH and native USDC · Ethereum Mainnet · Uniswap V3</p>
      <label>
        Ethereum paying wallet
        <select
          disabled={!!selected && busyWallet === selected.id}
          value={selected?.id ?? ''}
          onChange={(e) => setWalletId(e.target.value)}
        >
          <option value="">Select an Ethereum wallet</option>
          {wallets.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name} · {w.address}
            </option>
          ))}
        </select>
      </label>
      {vaultError && <p role="alert">{vaultError}</p>}
      {!selected ? (
        <button type="button" className="button-secondary" onClick={onOpenWallets}>
          Open wallets
        </button>
      ) : (
        <EthereumAccountDesk
          key={JSON.stringify([accountScope, selected.id, selected.address])}
          scope={accountScope}
          wallet={selected}
          setBusyWallet={setBusyWallet}
        />
      )}
    </section>
  )
}
function EthereumAccountDesk({
  scope,
  wallet,
  setBusyWallet,
}: {
  scope: string
  wallet: Wallet
  setBusyWallet: (value: string) => void
}) {
  const [direction, setDirection] = useState<SwapDirection>('ETH to USDC'),
    [input, setInput] = useState(''),
    [slippage, setSlippage] = useState('0'),
    [password, setPassword] = useState('')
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
  function change(update: () => void) {
    revision.current++
    setReview(null)
    setPassword('')
    setError('')
    update()
  }
  function quote() {
    void run(async (version) => {
      setReview(null)
      await checkNativeWallet(wallet.external, wallet.address)
      current(version)
      const q = await quoteEthereumSwap(rpc, wallet.address, direction, input, slippage),
        r = await prepareEthereumReview(rpc, q)
      current(version)
      setReview(r)
    })
  }
  function confirm(r: EthReview) {
    void run(async (version) => {
      const db = await ethereumSwapRecovery(scope, wallet.address)
      const pass = password
      setPassword('')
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
          let result: unknown
          try {
            result = await wallet.external.provider.request({
              method: 'eth_sendTransaction',
              params: [swapTransaction(r)],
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
          const wire = await (
            await import('./lib/walletVault')
          ).signNativeEvmTransaction(wallet.local, pass, localSwapTransaction(r))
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
            throw Error('RPC reported a different hash. Check only the original signed transaction.')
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
        setInput('')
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
  return (
    <div className="trade-form">
      <p>
        Paying and receiving account <bdi dir="ltr">{getAddress(wallet.address)}</bdi>
      </p>
      {!attempt && (
        <fieldset disabled={busy || !ready}>
          <label>
            Swap direction
            <select
              value={direction}
              onChange={(e) =>
                change(() => {
                  setDirection(e.target.value as SwapDirection)
                  setInput('')
                })
              }
            >
              <option>ETH to USDC</option>
              <option>USDC to ETH</option>
            </select>
          </label>
          <label>
            Input amount ({inputAsset})
            <input inputMode="decimal" value={input} onChange={(e) => change(() => setInput(e.target.value))} />
          </label>
          <label>
            Maximum slippage (%)
            <input inputMode="decimal" value={slippage} onChange={(e) => change(() => setSlippage(e.target.value))} />
          </label>
          <button type="button" className="button-secondary" disabled={!input} onClick={quote}>
            Review Ethereum swap
          </button>
        </fieldset>
      )}
      {displayed && q && (
        <section aria-label="Reviewed Ethereum transaction">
          <h3>{displayed.action === 'approval' ? 'Exact USDC approval' : 'Ethereum swap review'}</h3>
          <p>
            {show(q.amount, buy ? 18 : 6)} {inputAsset} → estimated {show(q.quoted, buy ? 6 : 18)} {outputAsset}
          </p>
          <p>
            Minimum received {show(q.minimum, buy ? 6 : 18)} {outputAsset} · slippage {q.bps / 100}%
          </p>
          <p>
            Pool fee {q.fee / 10000}% · pool <bdi>{q.pool}</bdi>
          </p>
          <p>
            Swap deadline {new Date(q.deadline * 1000).toLocaleTimeString()} · recipient <bdi>{q.owner}</bdi>
          </p>
          <p>
            Maximum network fee for this {displayed.action}{' '}
            {show(String(BigInt(displayed.gas) * BigInt(displayed.gasPrice)), 18)} ETH
          </p>
          {displayed.action === 'approval' && (
            <p>
              Current allowance {show(displayed.allowance, 6)} USDC. Approve exactly {show(q.amount, 6)} USDC for
              Uniswap SwapRouter02 <bdi>{ETH_SWAP.router}</bdi>. A swap requires a new review and separate confirmation.
            </p>
          )}
          {!attempt && (
            <>
              {wallet.local && (
                <label>
                  Unlock Ethereum wallet
                  <input
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    type="password"
                    autoComplete="current-password"
                    disabled={busy}
                  />
                </label>
              )}
              <button
                type="button"
                className="button-primary"
                disabled={busy || Boolean(wallet.local && !password)}
                onClick={() => confirm(displayed)}
              >
                {displayed.action === 'approval' ? 'Confirm exact USDC approval' : 'Confirm Ethereum swap'}
              </button>
            </>
          )}
        </section>
      )}
      {attempt && (
        <section aria-label="Original Ethereum transaction">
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
