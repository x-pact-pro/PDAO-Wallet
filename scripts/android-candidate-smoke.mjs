import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const appId = 'org.privatedao.wallet'
const localOrigin = 'https://localhost'
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 25_000 }).trim()
const appPid = adb('shell', 'pidof', appId)
if (!/^\d+$/.test(appPid)) throw new Error(`Expected one running ${appId} process`)
const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${appPid}`)
if (!/^\d+$/.test(port)) throw new Error('ADB did not allocate a WebView inspection port')
const debuggerOrigin = `http://127.0.0.1:${port}`
const failures = []
let socket
let sequence = 0
const pending = new Map()

async function waitFor(label, read, timeout = 45_000) {
  const deadline = Date.now() + timeout
  console.log(`Checking ${label}`)
  do {
    if (failures.length) throw new Error(failures.join('\n'))
    const value = await read()
    if (value) return value
    await delay(250)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

function send(method, params = {}) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`WebView did not answer ${method} during the emulator cold start`))
    }, 45_000)
    pending.set(id, message => {
      clearTimeout(timer)
      if (message.error) reject(new Error(`${method}: ${message.error.message}`))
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

function walletIsForeground() {
  const focus = adb('shell', 'dumpsys', 'window', 'displays').split('\n')
    .find(line => line.includes('mCurrentFocus='))
  return focus?.split(/\s+/).some(part => part.startsWith(`${appId}/`))
}

function webViewBounds(xml) {
  const nodes = (xml.match(/<node\b[^>]*>/g) ?? []).filter(node => node.includes(` package="${appId}"`))
  const webViews = nodes.filter(node => / class="(?:android\.webkit\.WebView|com\.getcapacitor\.CapacitorWebView)"/.test(node))
  const nativeViews = nodes.filter(node => node.includes(` resource-id="${appId}:id/webview"`))
  const matchingViews = nativeViews.length ? nativeViews : webViews
  const rectangles = [...new Set(matchingViews.map(node => node.match(/ bounds="([^"]+)"/)?.[1]).filter(Boolean))]
  const bounds = rectangles.length === 1 && rectangles[0].match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)
  if (bounds) {
    const [left, top, right, bottom] = bounds.slice(1).map(Number)
    if (right > left && bottom > top) return { left, top, right, bottom }
  }
  return null
}

function nativeHierarchyBounds(dump) {
  const activities = dump.split(/^\s*ACTIVITY /m)
  const wallet = activities.find(activity => activity.startsWith(`${appId}/`))
  if (!wallet) return null
  const frames = []
  let rectangle
  for (const line of wallet.split('\n')) {
    const match = line.match(/^(\s+)([\w.$]+)\{[^\n]*?\s(-?\d+),(-?\d+)-(-?\d+),(-?\d+)(?:\s|\})/)
    if (!match) continue
    const [, whitespace, className, ...coordinates] = match
    const indent = whitespace.length
    const [x, y, right, bottom] = coordinates.map(Number)
    while (frames.at(-1)?.indent >= indent) frames.pop()
    if (className.endsWith('.DecorView')) frames.length = 0
    const parent = frames.at(-1)
    frames.push({ indent, left: (parent?.left ?? 0) + x, top: (parent?.top ?? 0) + y,
      decor: parent?.decor ?? className.endsWith('.DecorView') })
    if (!line.includes(`${appId}:id/webview`) && !line.includes('app:id/webview')) continue
    if (!frames.at(-1).decor || !className.endsWith('WebView')
      || right <= x || bottom <= y) continue
    if (rectangle) return null
    const { left, top } = frames.at(-1)
    rectangle = { left, top, right: left + right - x, bottom: top + bottom - y }
  }
  return rectangle ?? null
}

async function getWebViewBounds() {
  let diagnosis = 'wallet did not come to foreground'
  try {
    return await waitFor('foreground native WebView bounds', () => {
      if (!walletIsForeground()) return null
      // Inspect the Activity first so a cold accessibility tree cannot hold up
      // the WebView renderer. Only use its view offsets at screen origin.
      const window = adb('shell', 'dumpsys', 'window', 'windows').split(/^\s*Window #\d+ /m)
        .find(block => block.split('\n', 1)[0].includes(`${appId}/.MainActivity`))
      if (window && /\b(?:mFrame|frame)=\[0,0\]\[\d+,\d+\]/.test(window.replaceAll(' ', ''))) {
        const bounds = nativeHierarchyBounds(adb('shell', 'dumpsys', 'activity', 'top'))
        if (bounds) return bounds
      }
      const xml = adb('shell', 'file=/data/local/tmp/pdao-candidate-ui.xml; rm -f "$file"; '
        + 'uiautomator dump "$file" 2>&1; if [ -s "$file" ]; then cat "$file"; fi; rm -f "$file"')
      const bounds = webViewBounds(xml)
      if (bounds) return bounds
      diagnosis = xml.match(/^ERROR:[^\n]*/m)?.[0] ??
        `UIAutomator returned ${xml.match(/<node\b/g)?.length ?? 0} nodes and no unambiguous wallet WebView`
      return null
    }, 30_000)
  } catch (error) {
    throw new Error(`${error.message}. ${diagnosis}`)
  }
}

async function click(label, selector, text) {
  // UIAutomator may initialize accessibility. Measure the CSS target after the dump.
  const { left, top, right, bottom } = await getWebViewBounds()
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
  if (!walletIsForeground()) {
    throw new Error(`Wallet is not in the foreground for ${label}`)
  }
  const x = Math.round(left + point.x * (right - left) / point.viewportWidth)
  const y = Math.round(top + point.y * (bottom - top) / point.viewportHeight)
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < left || x >= right || y < top || y >= bottom) {
    throw new Error(`Tap for ${label} falls outside the wallet WebView`)
  }
  adb('shell', 'input', 'tap', String(x), String(y))
  console.log(`Android tap ${label} at ${x},${y}`)
}

async function navigate(label, hash) {
  await click('mobile menu', 'button[aria-label="Open navigation"]')
  await click(label, '.sidebar.sidebar-open nav button', label)
  await waitFor(`${label} navigation`, () => evaluate(expected => location.hash === expected, hash))
}

try {
  const target = await waitFor('the wallet WebView', async () => {
    try {
      const response = await fetch(`${debuggerOrigin}/json/list`, { signal: AbortSignal.timeout(1500) })
      const pages = await response.json()
      return pages.find(page => page.type === 'page' && page.webSocketDebuggerUrl
        && page.url.startsWith(`${localOrigin}/`))
    } catch {
      return null
    }
  }, 30_000)
  const socketPath = new URL(target.webSocketDebuggerUrl).pathname
  socket = new WebSocket(`ws://127.0.0.1:${port}${socketPath}`)
  const open = Promise.withResolvers()
  socket.addEventListener('open', open.resolve, { once: true })
  socket.addEventListener('error', () => open.reject(new Error('Could not connect to the wallet WebView')), { once: true })
  await Promise.race([open.promise, delay(5000, undefined, { ref: false }).then(() => {
    throw new Error('Timed out connecting to the wallet WebView')
  })])
  socket.addEventListener('close', () => failures.push('Wallet WebView disconnected'))
  socket.addEventListener('message', event => {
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
  for (const domain of ['Runtime', 'Inspector', 'Page', 'Log']) await send(`${domain}.enable`)

  await waitFor('native wallet at its bundled origin', () => evaluate(() =>
    location.origin === 'https://localhost' && window.Capacitor?.getPlatform() === 'android'
    && Boolean(window.PDAO_CONFIG) && document.readyState !== 'loading'))
  await click('guest entry', '.welcome-screen button', 'Explore privately without sign-in')
  await waitFor('guest overview', () => evaluate(() =>
    location.hash === '#overview' && Boolean(document.querySelector('h1')?.textContent.trim())
    && Boolean(document.querySelector('button[aria-label="Refresh portfolio balances and market prices"]'))
    && !document.querySelector('.welcome-screen')))
  console.log('Guest overview passed')

  await navigate('Ask PDAO', '#ask')
  await waitFor('Ask composer', () => evaluate(() => {
    const panel = document.querySelector('#pdao-assistant.ask-full')
    return panel && !panel.hidden && panel.querySelector('textarea[aria-label="Your question"]')
      && panel.querySelector('button[type="submit"]')?.disabled === true
  }))
  console.log('Ask composer passed')

  await navigate('Cards', '#cards')
  await waitFor('Card art and guest sign-in gate', () => evaluate(() => {
    const panel = document.querySelector('.card-enrollment')
    const image = panel?.querySelector('img')
    return panel?.querySelector('h2')?.textContent === 'Card early access' && image?.complete && image.naturalWidth > 0
      && [...panel.querySelectorAll('button')].some(button => button.textContent.trim() === 'Sign in for early access')
  }))
  console.log('Card early access passed')

  await navigate('PrivatePAY', '#payments')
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
