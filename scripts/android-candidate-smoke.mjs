import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const appId = 'org.privatedao.wallet'
const localOrigin = 'https://localhost'
const guestParser = fileURLToPath(new URL('./android-smoke-guest.py', import.meta.url))
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 25_000 }).trim()
const failures = []
let socket
let disconnect
let sequence = 0
const pending = new Map()

class InspectorDisconnect extends Error {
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

function requireOriginalPid(expected, stage) {
  let pid
  try {
    pid = adb('shell', 'pidof', appId)
  } catch (error) {
    if (error.status !== 1) throw error
  }
  if (pid !== expected) throw new Error(`${stage}: original wallet PID ${expected}, observed ${pid || 'absent'}`)
}

function isBundledEntry(page) {
  const url = URL.parse(page.url)
  return url?.origin === localOrigin && (url.pathname === '/' || url.pathname === '/index.html')
}

function webViewDescription(target) {
  try { return JSON.parse(target?.description) } catch { return null }
}

export function walletWindowFrame(windowDump, focusedWindow) {
  if (!focusedWindow) return null
  const windows = windowDump.split(/^[ \t]*Window #\d+ /m).slice(1).filter(block =>
    block.split('\n', 1)[0].trimEnd() === `${focusedWindow}:`)
  if (windows.length !== 1) return null
  const frame = windows[0].match(/\b(?:mFrame|frame)=\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/)
  if (!frame) return null
  const [windowLeft, windowTop, windowRight, windowBottom] = frame.slice(1).map(Number)
  if (windowLeft < 0 || windowTop < 0 || windowRight <= windowLeft || windowBottom <= windowTop) return null
  return { left: windowLeft, top: windowTop, right: windowRight, bottom: windowBottom }
}

export function nativeWebViewBounds(target, windowDump, focusedWindow) {
  const frame = walletWindowFrame(windowDump, focusedWindow)
  if (!frame) return null
  // Chromium's Android AwDevToolsManagerDelegate publishes the native view's screen rectangle.
  const view = webViewDescription(target)
  if (view?.attached !== true || view.visible !== true || view.empty !== false) return null
  const { screenX: left, screenY: top, width, height } = view
  if (![left, top, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0) return null
  if (left < frame.left || top < frame.top || left + width > frame.right || top + height > frame.bottom) return null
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

export function guestPoint(xml, frame) {
  const parsed = JSON.parse(execFileSync('python3', [guestParser], { input: xml, encoding: 'utf8' }))
  if (parsed.count > 1) throw new Error('Multiple visible guest buttons in the wallet WebView')
  if (!frame || !parsed.bounds) return null
  const [left, top, right, bottom] = parsed.bounds
  if (left < frame.left || top < frame.top || right > frame.right || bottom > frame.bottom) return null
  return { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2), label: 'guest entry' }
}

async function nativeGuestTap(appPid) {
  const path = '/data/local/tmp/pdao-smoke-window.xml'
  let attempt = 0
  try {
    const point = await waitFor('visible guest button in Android accessibility hierarchy', () => {
      requireOriginalPid(appPid, 'native guest')
      const focus = currentWalletWindow()
      console.log(`Native guest probe ${++attempt}: pid=${appPid} walletFocused=${Boolean(focus)}`)
      if (!focus) return null
      adb('shell', 'rm', '-f', path)
      const result = adb('shell', 'uiautomator', 'dump', path)
      if (!result.endsWith(path)) return null
      const xml = adb('exec-out', 'cat', path)
      if (currentWalletWindow() !== focus) return null
      const frame = walletWindowFrame(adb('shell', 'dumpsys', 'window', '-a', 'windows'), focus)
      const point = guestPoint(xml, frame)
      requireOriginalPid(appPid, 'before native guest tap')
      return currentWalletWindow() === focus && point
    })
    tap(point)
  } finally {
    adb('shell', 'rm', '-f', path)
  }
}

async function navigate(click, label, hash) {
  await click('mobile menu', 'button[aria-label="Open navigation"]')
  await click(label, '.sidebar.sidebar-open nav button', label)
  await waitFor(`${label} navigation`, () => evaluate(expected => location.hash === expected, hash))
}

export function offlinePrivatePayGuestGate(root = document) {
  const panel = root.querySelector('.payments-layout')
  const form = panel?.querySelector('.payment-form')
  const payer = form?.querySelector('select')
  const openWallets = form?.querySelector('.wallet-needed button')
  if (!payer || !openWallets) return false

  // Before a paying wallet exists, the checkout offers only the picker and wallet navigation.
  const controls = form.querySelectorAll('select, button, input, textarea, a[href], summary, [role="button"]')
  return panel.querySelector('.payment-rail b')?.textContent === 'PrivatePAY status unavailable'
    && form.querySelector('.wallet-needed span')?.textContent === 'Connect or select a Solana wallet to pay.'
    && payer.value === '' && payer.options.length === 1 && payer.options[0].value === ''
    && openWallets.textContent.trim() === 'Open wallets' && !openWallets.disabled
    && openWallets.getClientRects().length > 0 && root.defaultView.getComputedStyle(openWallets).visibility === 'visible'
    && !openWallets.closest('[inert], [aria-hidden="true"]')
    && Array.from(controls).every(control => control === payer || control === openWallets)
    && !panel.querySelector('.quote-result, [role="alert"]')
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

export function classifyTarget(pages, pinnedPage) {
  if (!Array.isArray(pages)) return { stage: 'discovery-unavailable', count: null, bundled: null, visible: null, unresolved: null }
  const listed = pages.filter(page => page?.type === 'page')
  const entries = listed.filter(isBundledEntry)
  const visible = []
  let unresolved = 0
  for (const entry of entries) {
    const view = webViewDescription(entry)
    if (view?.attached === false || view?.visible === false || view?.empty === true) continue
    if (view?.attached === true && view.visible === true && view.empty === false
      && entry.id && URL.parse(entry.webSocketDebuggerUrl)?.protocol === 'ws:') visible.push(entry)
    else unresolved++
  }
  const counts = { count: listed.length, bundled: entries.length, visible: visible.length, unresolved }
  if (visible.length > 1) return { stage: 'ambiguous-pages', ...counts }
  const page = visible[0]
  if (pinnedPage) {
    const pinned = listed.find(entry => entry.id === pinnedPage.id)
    if (pinned && !isBundledEntry(pinned)) return { stage: 'target-left-bundle', ...counts }
    if (page && (page.id !== pinnedPage.id
      || new URL(page.webSocketDebuggerUrl).pathname !== new URL(pinnedPage.webSocketDebuggerUrl).pathname)) {
      return { stage: 'target-replaced', ...counts }
    }
  }
  if (!page || unresolved) return { stage: 'bundled-page-pending', ...counts }
  return { stage: 'ready', ...counts, page }
}

async function runSmoke() {
  const appPid = adb('shell', 'pidof', appId)
  if (!/^\d+$/.test(appPid)) throw new Error(`Expected one running ${appId} process`)
  const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${appPid}`)
  if (!/^\d+$/.test(port)) throw new Error('ADB did not allocate a WebView inspection port')
  const debuggerOrigin = `http://127.0.0.1:${port}`
  try {
    async function readPages() {
      try {
        const response = await fetch(`${debuggerOrigin}/json/list`, { signal: AbortSignal.timeout(1500) })
        return response.ok ? await response.json() : null
      } catch {
        return null
      }
    }
    await nativeGuestTap(appPid)
    let target
    let documentTime
    let probes = 0
    const readWalletTarget = async (observationStage) => {
      requireOriginalPid(appPid, 'inspect target')
      const result = classifyTarget(await readPages(), target)
      const counts = `pages=${result.count ?? 'unknown'} bundled=${result.bundled ?? 'unknown'} visible=${result.visible ?? 'unknown'} unresolved=${result.unresolved ?? 'unknown'}`
      if (observationStage === 'after-guest' && result.page && new URL(result.page.url).hash !== '#overview') {
        target ??= result.page
        console.log(`Target probe ${++probes}: pid=${appPid} phase=after-guest stage=portfolio-route-pending ${counts}`)
        return null
      }
      if (observationStage || result.stage !== 'ready') {
        console.log(`Target probe ${++probes}: pid=${appPid} phase=${observationStage ?? 'tap-geometry'} stage=${result.stage} ${counts}`)
      }
      if (result.stage === 'target-replaced' || result.stage === 'target-left-bundle' || result.stage === 'ambiguous-pages') {
        throw new Error(`Android WebView discovery: ${result.stage} (${result.count} pages)`)
      }
      return result.page
    }
    // The native gesture is single-shot. Only observation may briefly reconnect.
    target = await waitFor('bundled Portfolio target after the native guest tap', () => readWalletTarget('after-guest'), 30_000)
    const socketUrl = `ws://127.0.0.1:${port}${new URL(target.webSocketDebuggerUrl).pathname}`
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await connectInspector(socketUrl)
        const observedTime = await bundledDocument()
        if (documentTime !== undefined && observedTime !== documentTime) throw new Error('Bundled document was replaced')
        documentTime = observedTime
        await waitFor('guest overview', () => evaluate(() =>
          location.origin === 'https://localhost' && location.hash === '#overview'
          && document.visibilityState === 'visible'
          && sessionStorage.getItem('pdao-entered') === '1'
          && Boolean(document.querySelector('h1')?.textContent.trim())
          && Boolean(document.querySelector('button[aria-label="Refresh portfolio balances and market prices"]'))
          && !document.querySelector('.welcome-screen')))
        break
      } catch (error) {
        if (attempt !== 1 || !(error instanceof InspectorDisconnect) || error.code !== 1006) throw error
        console.log(`Post-tap observation disconnected: pid=${appPid} code=${error.code}`)
        disconnect = undefined
        await waitFor('original WebView after transport loss', () => readWalletTarget('reattach'), 10_000)
      }
    }
    requireOriginalPid(appPid, 'guest overview')
    const click = async (label, selector, text) => tap(await measureTap(readWalletTarget, label, selector, text))
    console.log('Guest overview passed')

    await navigate(click, 'PDAO Agent', '#ask')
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
    await waitFor('offline PrivatePAY guest gate', () => evaluate(offlinePrivatePayGuestGate))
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
