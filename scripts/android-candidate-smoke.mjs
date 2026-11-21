import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const appId = 'org.privatedao.wallet'
const localOrigin = 'https://localhost'
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 5000 }).trim()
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
    returnByValue: true,
  })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result.value
}

async function click(label, selector, text) {
  const point = await waitFor(label, () => evaluate((query, expectedText) => {
    const button = [...document.querySelectorAll(query)]
      .find(element => !expectedText || element.textContent.trim() === expectedText)
    if (!button || button.disabled) return null
    button.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    const { x, y, width, height } = button.getBoundingClientRect()
    const center = { x: x + width / 2, y: y + height / 2 }
    return width && height && button.contains(document.elementFromPoint(center.x, center.y)) ? center : null
  }, selector, text ?? null))
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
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
    location.hash === '#overview' && document.querySelector('h1')?.textContent === 'A little more clarity.'))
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
