import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const appId = 'org.privatedao.wallet'
const localOrigin = 'https://localhost'
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 25_000 }).trim()
const failures = []
let socket
let disconnect
let sequence = 0
const pending = new Map()

export class InspectorDisconnect extends Error {
  constructor(code) {
    super(`Wallet WebView disconnected (CDP close ${code})`)
    this.code = code
  }
}

function assertInspectionHealthy() {
  if (failures.length) throw new Error(failures.join('\n'))
  if (disconnect) throw disconnect
}

async function waitFor(label, read, timeout = 45_000) {
  const deadline = Date.now() + timeout
  console.log(`Checking ${label}`)
  do {
    assertInspectionHealthy()
    const value = await read()
    assertInspectionHealthy()
    if (value) return value
    await delay(250)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

function send(method, params = {}) {
  assertInspectionHealthy()
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`WebView did not answer ${method} during the emulator cold start`))
    }, 45_000)
    pending.set(id, message => {
      clearTimeout(timer)
      if (message instanceof Error) reject(message)
      else if (message.error) reject(new Error(`${method}: ${message.error.message}`))
      else resolve(message.result)
    })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(fn, ...args) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression: `(${fn})(${args.map(value => JSON.stringify(value)).join(',')})`,
    awaitPromise: true,
    returnByValue: true,
  })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result.value
}

function isWalletActivity(component) {
  return component === `${appId}/.MainActivity` || component === `${appId}/${appId}.MainActivity`
}

export function focusedWalletWindow(displayDump) {
  const focused = [...displayDump.matchAll(/^[ \t]*mCurrentFocus=(Window\{[\da-f]+ u\d+ ([^\s}]+)\})[ \t]*\r?$/gmi)]
    .filter(([, , component]) => isWalletActivity(component))
  return focused.length === 1 ? focused[0][1] : null
}

function currentWalletWindow() {
  return focusedWalletWindow(adb('shell', 'dumpsys', 'window', 'displays'))
}

export function walletPage(pages, expectedId) {
  if (!Array.isArray(pages)) return null
  const matches = pages.filter(page => page?.type === 'page' && page.id && page.webSocketDebuggerUrl
    && typeof page.url === 'string' && page.url.startsWith(`${localOrigin}/`))
  if (matches.length !== 1 || (expectedId !== undefined && matches[0].id !== expectedId)) return null
  return matches[0]
}

export function nativeWebViewBounds(target, windowDump, focusedWindow) {
  if (!focusedWindow) return null
  const windows = windowDump.split(/^[ \t]*Window #\d+ /m).slice(1).filter(block =>
    block.split('\n', 1)[0].trimEnd() === `${focusedWindow}:`)
  if (windows.length !== 1) return null
  const frame = windows[0].match(/\b(?:mFrame|frame)=\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/)
  if (!frame) return null
  const [windowLeft, windowTop, windowRight, windowBottom] = frame.slice(1).map(Number)
  if (windowLeft < 0 || windowTop < 0 || windowRight <= windowLeft || windowBottom <= windowTop) return null
  // Chromium's Android AwDevToolsManagerDelegate publishes the native view's screen rectangle.
  let view
  try { view = JSON.parse(target?.description) } catch { return null }
  if (view?.attached !== true || view.visible !== true || view.empty !== false) return null
  const { screenX: left, screenY: top, width, height } = view
  if (![left, top, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0) return null
  if (left < windowLeft || top < windowTop || left + width > windowRight || top + height > windowBottom) return null
  return { left, top, right: left + width, bottom: top + height }
}

async function getWebViewBounds(readTarget) {
  return waitFor('foreground native WebView bounds', async () => {
    const target = await readTarget()
    const focusedWindow = currentWalletWindow()
    if (!target || !focusedWindow) return null
    const windows = adb('shell', 'dumpsys', 'window', '-a', 'windows')
    const bounds = nativeWebViewBounds(target, windows, focusedWindow)
    return bounds ? { ...bounds, focusedWindow } : null
  }, 30_000)
}

async function measureTap(readTarget, label, selector, text) {
  // Measure the CSS target after reading the native screen rectangle.
  const { left, top, right, bottom, focusedWindow } = await getWebViewBounds(readTarget)
  const point = await waitFor(label, () => evaluate(async (query, expectedText) => {
    const button = [...document.querySelectorAll(query)]
      .find(element => !expectedText || element.textContent.trim() === expectedText)
    if (!button || button.disabled) return null
    const drawer = button.closest('.sidebar')
    button.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })

    let point
    for (let frame = 0; frame < 3; frame++) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      if (document.visibilityState !== 'visible' || !button.isConnected || button.disabled || !button.matches(query)
        || drawer?.getAnimations().some(animation => animation.pending || animation.playState === 'running')) return null

      const { x, y, width, height } = button.getBoundingClientRect()
      const center = {
        x: Math.round(x + width / 2), y: Math.round(y + height / 2),
        viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
      }
      const viewport = window.visualViewport
      // The unzoomed WebView maps its CSS viewport to the native screen rectangle.
      if (!viewport || viewport.scale !== 1 || viewport.offsetLeft !== 0 || viewport.offsetTop !== 0
        || width <= 0 || height <= 0 || center.x < 0 || center.y < 0
        || center.x >= Math.min(center.viewportWidth, viewport.width)
        || center.y >= Math.min(center.viewportHeight, viewport.height)
        || !button.contains(document.elementFromPoint(center.x, center.y))) return null
      if (point && (center.x !== point.x || center.y !== point.y
        || center.viewportWidth !== point.viewportWidth || center.viewportHeight !== point.viewportHeight)) return null
      point = center
    }
    return point
  }, selector, text ?? null))
  if (currentWalletWindow() !== focusedWindow) {
    throw new Error(`Wallet is not in the foreground for ${label}`)
  }
  const x = Math.round(left + point.x * (right - left) / point.viewportWidth)
  const y = Math.round(top + point.y * (bottom - top) / point.viewportHeight)
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < left || x >= right || y < top || y >= bottom) {
    throw new Error(`Tap for ${label} falls outside the wallet WebView`)
  }
  assertInspectionHealthy()
  return { x, y, label }
}

function tap({ x, y, label }) {
  assertInspectionHealthy()
  adb('shell', 'input', 'tap', String(x), String(y))
  console.log(`Android tap ${label} at ${x},${y}`)
}

async function navigate(click, label, hash) {
  await click('mobile menu', 'button[aria-label="Open navigation"]')
  await click(label, '.sidebar.sidebar-open nav button', label)
  await waitFor(`${label} navigation`, () => evaluate(expected => location.hash === expected, hash))
}

async function connectInspector(url) {
  disconnect = undefined
  assertInspectionHealthy()
  const client = new WebSocket(url)
  socket = client
  const open = Promise.withResolvers()
  client.addEventListener('open', open.resolve, { once: true })
  client.addEventListener('error', () => open.reject(new Error('Could not connect to the wallet WebView')), { once: true })
  client.addEventListener('close', event => {
    if (client !== socket) return
    disconnect = new InspectorDisconnect(event.code)
    open.reject(disconnect)
    for (const settle of pending.values()) settle(disconnect)
    pending.clear()
  })
  client.addEventListener('message', event => {
    if (client !== socket) return
    const { id, method, params, ...response } = JSON.parse(event.data)
    if (id) {
      pending.get(id)?.(response)
      pending.delete(id)
    } else if (method === 'Runtime.exceptionThrown') {
      failures.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
    } else if (method === 'Inspector.targetCrashed'
      || (method === 'Page.frameNavigated' && !params.frame.parentId
        && !params.frame.url.startsWith(`${localOrigin}/`))) {
      failures.push(`Unexpected wallet WebView event: ${method}`)
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error'
      && params.entry.source === 'network' && params.entry.url?.startsWith(`${localOrigin}/`)) {
      failures.push(`Bundled resource failed: ${params.entry.url} ${params.entry.text}`)
    }
  })
  await Promise.race([open.promise, delay(5000, undefined, { ref: false }).then(() => {
    throw new Error('Timed out connecting to the wallet WebView')
  })])
  for (const domain of ['Inspector', 'Runtime', 'Page', 'Log']) await send(`${domain}.enable`)
}

async function bundledDocument() {
  return waitFor('native wallet at its bundled origin', () => evaluate(() =>
    location.origin === 'https://localhost' && window.Capacitor?.getPlatform() === 'android'
    && Boolean(window.PDAO_CONFIG) && document.readyState !== 'loading' && performance.timeOrigin))
}

export async function measureFirstTap(identity, measure, reconnect) {
  try {
    return await measure()
  } catch (error) {
    if (!(error instanceof InspectorDisconnect) || error.code !== 1006) throw error
    const current = await reconnect()
    if (current.pid !== identity.pid || current.targetId !== identity.targetId || current.timeOrigin !== identity.timeOrigin) {
      throw new Error('Android process, WebView target or bundled document changed during cold start', { cause: error })
    }
    console.log('Reattached to the same Android process, WebView and bundled document before the first tap')
    return measure()
  }
}

async function runSmoke() {
  const appPid = adb('shell', 'pidof', appId)
  if (!/^\d+$/.test(appPid)) throw new Error(`Expected one running ${appId} process`)
  const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${appPid}`)
  if (!/^\d+$/.test(port)) throw new Error('ADB did not allocate a WebView inspection port')
  const debuggerOrigin = `http://127.0.0.1:${port}`
  try {
    async function readTarget(expectedId) {
      try {
        const response = await fetch(`${debuggerOrigin}/json/list`, { signal: AbortSignal.timeout(1500) })
        return response.ok ? walletPage(await response.json(), expectedId) : null
      } catch {
        return null
      }
    }
    const target = await waitFor('the wallet WebView', () => readTarget(), 30_000)
    const readWalletTarget = () => readTarget(target.id)
    const socketPath = new URL(target.webSocketDebuggerUrl).pathname
    const socketUrl = `ws://127.0.0.1:${port}${socketPath}`
    await connectInspector(socketUrl)
    const identity = { pid: appPid, targetId: target.id, timeOrigin: await bundledDocument() }
    const measureGuest = () => measureTap(readWalletTarget, 'guest entry', '.welcome-screen button', 'Explore privately without sign-in')
    const guestTap = await measureFirstTap(identity, measureGuest, async () => {
      const pid = adb('shell', 'pidof', appId)
      const page = await readWalletTarget()
      if (pid !== appPid || !page || new URL(page.webSocketDebuggerUrl).pathname !== socketPath) {
        throw new Error('Original Android process or WebView target disappeared after CDP disconnected')
      }
      await connectInspector(socketUrl)
      return { pid, targetId: page.id, timeOrigin: await bundledDocument() }
    })
    tap(guestTap)
    const click = async (label, selector, text) => tap(await measureTap(readWalletTarget, label, selector, text))
    await waitFor('guest overview', () => evaluate(() =>
      location.hash === '#overview' && Boolean(document.querySelector('h1')?.textContent.trim())
      && Boolean(document.querySelector('button[aria-label="Refresh portfolio balances and market prices"]'))
      && !document.querySelector('.welcome-screen')))
    console.log('Guest overview passed')

    await navigate(click, 'Ask PDAO', '#ask')
    await waitFor('Ask composer', () => evaluate(() => {
      const panel = document.querySelector('#pdao-assistant.ask-full')
      return panel && !panel.hidden && panel.querySelector('textarea[aria-label="Your question"]')
        && panel.querySelector('button[type="submit"]')?.disabled === true
    }))
    console.log('Ask composer passed')

    await navigate(click, 'Cards', '#cards')
    await waitFor('Card art and guest sign-in gate', () => evaluate(() => {
      const panel = document.querySelector('.card-enrollment')
      const image = panel?.querySelector('img')
      return panel?.querySelector('h2')?.textContent === 'Card early access' && image?.complete && image.naturalWidth > 0
        && [...panel.querySelectorAll('button')].some(button => button.textContent.trim() === 'Sign in for early access')
    }))
    console.log('Card early access passed')

    await navigate(click, 'PrivatePAY', '#payments')
    await waitFor('offline PrivatePAY guest gate', () => evaluate(() => {
      const panel = document.querySelector('.payments-layout')
      return panel?.querySelector('.payment-rail b')?.textContent === 'PrivatePAY status unavailable'
        && panel.querySelector('.wallet-needed')?.textContent.includes('Connect or select a Solana wallet to pay.')
        && panel.querySelector('select')?.value === ''
        && panel.querySelector('.payment-quote')?.disabled === true
        && !panel.querySelector('[role="alert"]')
    }))
    console.log('PrivatePAY guest gate passed')
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      const page = await evaluate(() => ({
        origin: location.origin, route: location.hash, state: document.readyState, platform: window.Capacitor?.getPlatform(),
        buttons: [...document.querySelectorAll('button')].slice(0, 12).map(button => button.textContent.trim()),
      })).catch(() => undefined)
      console.error('Android guest view at failure', page)
    }
    throw error
  } finally {
    socket?.close()
    adb('forward', '--remove', `tcp:${port}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runSmoke()
