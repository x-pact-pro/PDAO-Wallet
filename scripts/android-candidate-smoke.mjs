import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const appId = process.env.PDAO_ANDROID_QA_INSTALL === 'true' ? 'com.pdaowallet.qa' : 'com.pdaowallet'
const activityClass = 'com.pdaowallet.MainActivity'
const localOrigin = 'https://localhost'
const guestParser = fileURLToPath(new URL('./android-smoke-guest.py', import.meta.url))
function runAdb(args, timeout) {
  try {
    return execFileSync('adb', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    const command = args[0] === 'shell' ? `shell ${args[1]}` : args[0]
    const state = error.code === 'ETIMEDOUT' ? 'timed out' : 'failed'
    throw Object.assign(new Error(`ADB ${command} ${state}`), { code: error.code, status: error.status })
  }
}
const adb = (...args) => runAdb(args, 25_000)
const nativeGuestTimeout = 75_000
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

function send(method, params = {}, timeout = 45_000) {
  assertInspectionHealthy()
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`WebView did not answer ${method} during the emulator cold start`))
    }, timeout)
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
  return evaluateWithin(fn, args)
}

async function evaluateWithin(fn, args, timeout) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression: `(${fn})(${args.map(value => JSON.stringify(value)).join(',')})`,
    awaitPromise: true,
    returnByValue: true,
  }, timeout)
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result.value
}

export function isWalletActivity(component, packageId = appId) {
  return component === `${packageId}/.MainActivity` || component === `${packageId}/${activityClass}` ||
    component === `${packageId}/${packageId}.MainActivity`
}

function focusedWindows(displayDump) {
  return [...displayDump.matchAll(/^[ \t]*mCurrentFocus=(.+?)[ \t]*\r?$/gm)]
    .map(([, value]) => value).filter(value => value !== 'null')
}

function isWalletWindow(focus) {
  const match = /^Window\{[\da-f]+ u\d+ ([^\s}]+)\}$/i.exec(focus)
  return Boolean(match && isWalletActivity(match[1]))
}

export function focusedWalletWindow(displayDump) {
  const focused = focusedWindows(displayDump)
  if (focused.length !== 1) return null
  return isWalletWindow(focused[0]) ? focused[0] : null
}

function currentWalletWindow(readAdb = adb) {
  return focusedWalletWindow(readAdb('shell', 'dumpsys', 'window', 'displays'))
}

function requireOriginalPid(expected, stage, readAdb = adb) {
  let pid
  try {
    pid = readAdb('shell', 'pidof', appId)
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

function focusedWindowRecord(windowDump, focusedWindow) {
  if (!focusedWindow) return null
  const windows = windowDump.split(/^[ \t]*Window #\d+ /m).slice(1).filter(block =>
    block.split('\n', 1)[0].trimEnd() === `${focusedWindow}:`)
  return windows.length === 1 ? windows[0] : null
}

function windowSession(record) {
  // AOSP WindowState prints rootTaskId on Android 15 and taskId on Android 16.
  return record?.match(/^[ \t]*mDisplayId=(\d+)(?: (?:rootTaskId|taskId)=\d+)? mSession=Session\{[\da-f]+ (\d+):[^{}\r\n]+\}/im)
}

const androidPackage = '[A-Za-z_][\\w]*(?:\\.[A-Za-z_][\\w]*)*'
const androidClass = '\\.?[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*'
const componentToken = new RegExp(`^${androidPackage}/${androidClass}$`)
const packageToken = new RegExp(`^${androidPackage}$`)

function androidIdentifier(value, pattern) {
  return value?.length <= 160 && pattern.test(value) ? value : null
}

function dumpBoolean(text, field) {
  const value = new RegExp(`^[ \\t]*${field}=(true|false)[ \\t]*\\r?$`, 'm').exec(text)?.[1]
  return value === undefined ? null : value === 'true'
}

export function nativeFocusDiagnostics(displayDump, windowDump, appPid, activityDump = '', powerDump = '') {
  const focused = focusedWindows(displayDump)
  const walletFocus = focused.filter(isWalletWindow)
  const active = focused.length === 1 ? focused[0] : null
  const activeRecord = focusedWindowRecord(windowDump, active)
  const activePackage = androidIdentifier(/^[ \t]*mOwnerUid=\d+\b[^\r\n]*\bpackage=([^\s]+)/m.exec(activeRecord ?? '')?.[1], packageToken)
  const activeType = /\bty=([A-Z_]+)\b/.exec(activeRecord ?? '')?.[1]
  const windowTitle = /^Window\{[\da-f]+ u\d+ (.+?)(?: EXITING)?\}$/i.exec(active ?? '')?.[1]
  const focusedComponent = androidIdentifier(windowTitle, componentToken)
  const knownSystemTitles = ['NotificationShade', 'StatusBar', 'Keyguard', 'KeyguardHostView',
    'NavigationBar', 'DreamOverlay', 'StartingWindow', 'SplashScreen']
  const systemWindow = activePackage === 'android' || activePackage === 'com.android.systemui'
  const overlayTitle = systemWindow && knownSystemTitles.find(title => title === windowTitle || `${title} ${appId}` === windowTitle)
  const resumed = [...activityDump.matchAll(/^[ \t]*topResumedActivity=ActivityRecord\{[\da-f]+ u\d+ ([^\s}]+)/gim)]
  const session = windowSession(focusedWindowRecord(windowDump, focusedWalletWindow(displayDump)))
  const topDisplay = /^[ \t]*mTopFocusedDisplayId=(\d+)[ \t]*\r?$/m.exec(windowDump)?.[1]
  const wakefulness = /^[ \t]*mWakefulness=(Awake|Asleep|Dreaming|Dozing)[ \t]*\r?$/m.exec(powerDump)?.[1]
  return {
    displays: [...displayDump.matchAll(/^[ \t]*Display: mDisplayId=\d+\b/gm)].length,
    focused: focused.length,
    walletFocus: walletFocus.length,
    foregroundOwner: activePackage === appId ? 'wallet'
      : activePackage === 'android' ? 'android'
      : activePackage === 'com.android.systemui' ? 'system-ui'
      : activePackage ? 'other' : 'unknown',
    foregroundPackage: activePackage,
    foregroundComponent: focusedComponent,
    systemOverlayTitle: overlayTitle || null,
    foregroundType: ['BASE_APPLICATION', 'APPLICATION', 'APPLICATION_STARTING', 'APPLICATION_ATTACHED_DIALOG',
      'SYSTEM_DIALOG', 'SYSTEM_ERROR', 'STATUS_BAR', 'NOTIFICATION_SHADE', 'KEYGUARD_DIALOG', 'DREAM'].includes(activeType) ? activeType : 'unknown',
    resumedActivity: resumed.length === 1 ? androidIdentifier(resumed[0][1], componentToken) : null,
    keyguardShowing: dumpBoolean(activityDump, 'mKeyguardShowing'),
    wakefulness: wakefulness ?? 'unknown',
    topDisplay: topDisplay === undefined ? 'unknown' : topDisplay === '0' ? 'primary' : 'other',
    walletWindowPrimary: session ? session[1] === '0' : null,
    walletWindowOriginalOwner: session ? session[2] === appPid : null,
  }
}

export function walletWindowFrame(windowDump, focusedWindow, appPid) {
  const record = focusedWindowRecord(windowDump, focusedWindow)
  if (!record) return null
  if (appPid !== undefined) {
    const session = windowSession(record)
    if (session?.[1] !== '0' || session[2] !== appPid) return null
  }
  const frame = record.match(/\b(?:mFrame|frame)=\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/)
  if (!frame) return null
  const [windowLeft, windowTop, windowRight, windowBottom] = frame.slice(1).map(Number)
  if (windowLeft < 0 || windowTop < 0 || windowRight <= windowLeft || windowBottom <= windowTop) return null
  return { left: windowLeft, top: windowTop, right: windowRight, bottom: windowBottom }
}

export function nativeWebViewBounds(target, windowDump, focusedWindow, appPid) {
  const frame = walletWindowFrame(windowDump, focusedWindow, appPid)
  if (!frame) return null
  // Chromium's Android AwDevToolsManagerDelegate publishes the native view's screen rectangle.
  const view = webViewDescription(target)
  if (view?.attached !== true || view.visible !== true || view.empty !== false) return null
  const { screenX: left, screenY: top, width, height } = view
  if (![left, top, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0) return null
  if (left < frame.left || top < frame.top || left + width > frame.right || top + height > frame.bottom) return null
  return { left, top, right: left + width, bottom: top + height }
}

async function getWebViewBounds(readTarget, appPid) {
  return waitFor('foreground native WebView bounds', async () => {
    const target = await readTarget()
    const focusedWindow = currentWalletWindow()
    if (!target || !focusedWindow) return null
    const windows = adb('shell', 'dumpsys', 'window', '-a', 'windows')
    const bounds = nativeWebViewBounds(target, windows, focusedWindow, appPid)
    return bounds ? { ...bounds, focusedWindow } : null
  }, 30_000)
}

async function measureTap(readTarget, appPid, label, selector, text) {
  // Measure the CSS target after reading the native screen rectangle.
  const { left, top, right, bottom, focusedWindow } = await getWebViewBounds(readTarget, appPid)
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
  requireOriginalPid(appPid, label)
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

function tap({ x, y, label }, sendInput = adb) {
  assertInspectionHealthy()
  sendInput('shell', 'input', 'tap', String(x), String(y))
  console.log(`Android tap ${label} at ${x},${y}`)
}

export function guestHierarchy(xml, frame, timeout = 5_000, packageId = appId) {
  const check = spawnSync('python3', [guestParser, packageId], { input: xml, encoding: 'utf8', timeout })
  if (check.error && check.error.code !== 'ETIMEDOUT') throw new Error('Could not run Android accessibility parser')
  if (check.error) return { stage: 'parser-timeout' }
  if (check.status !== 0) return { stage: 'invalid-hierarchy' }
  const parsed = JSON.parse(check.stdout)
  if (parsed.count > 1) throw new Error('Multiple visible guest buttons in the wallet WebView')
  if (!parsed.bounds) return { stage: 'guest-absent' }
  if (!frame) return { stage: 'webview-geometry-pending' }
  const [left, top, right, bottom] = parsed.bounds
  if (left < frame.left || top < frame.top || right > frame.right || bottom > frame.bottom) return { stage: 'guest-outside-webview' }
  return { stage: 'ready', point: { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2), label: 'guest entry' } }
}

export function guestPoint(xml, frame) {
  return guestHierarchy(xml, frame).point ?? null
}

export function guestDumpStage({ error, status, stdout, stderr }, path) {
  if (error?.code === 'ETIMEDOUT') return 'dump-timeout'
  if (error || status !== 0) return 'dump-failed'
  const output = `${stdout}\n${stderr}`
  if (/null root node/i.test(output)) return 'null-accessibility-root'
  if (/could not get idle state/i.test(output)) return 'accessibility-not-idle'
  // Android 15 prints "hierchary" with an exit status of zero.
  if (stdout.trim().endsWith(`dumped to: ${path}`)) return 'written'
  return 'no-hierarchy-file'
}

async function nativeGuestTap(appPid, readTarget) {
  const path = `/data/local/tmp/pdao-smoke-window-${process.pid}.xml`
  const deadline = performance.now() + nativeGuestTimeout
  const budget = cap => Math.max(1, Math.min(cap, Math.ceil(deadline - performance.now())))
  const readAdb = (...args) => runAdb(args, budget(5_000))
  let probes = 0
  let lastStage

  async function readPoint() {
    requireOriginalPid(appPid, 'native guest', readAdb)
    const focus = currentWalletWindow(readAdb)
    // The workflow already starts the wallet and verifies focus before this
    // probe. Keep this observation read-only: re-launching the activity here
    // can obscure a startup/focus regression by creating a new activity or PID.
    // Wait for the original activity to receive focus instead.
    if (!focus) return { stage: 'wallet-not-focused' }
    const target = await readTarget(readAdb, budget(1500))
    if (!target) return { stage: 'bundled-webview-pending' }
    const frame = nativeWebViewBounds(target, readAdb('shell', 'dumpsys', 'window', '-a', 'windows'), focus, appPid)
    if (!frame) return { stage: 'wallet-window-owner-or-geometry-pending' }
    if (currentWalletWindow(readAdb) !== focus) return { stage: 'wallet-focus-changed-during-guest-measurement' }
    readAdb('shell', 'rm', '-f', path)
    const dump = spawnSync('adb', ['shell', 'uiautomator', 'dump', path], { encoding: 'utf8', timeout: budget(15_000) })
    const stage = guestDumpStage(dump, path)
    if (stage !== 'written') return { stage }
    const xml = readAdb('exec-out', 'cat', path)
    const guest = guestHierarchy(xml, frame, budget(5_000))
    if (!guest.point) return guest
    const current = await readTarget(readAdb, budget(1500))
    if (currentWalletWindow(readAdb) !== focus) return { stage: 'wallet-focus-changed-during-guest-measurement' }
    const currentFrame = nativeWebViewBounds(current, readAdb('shell', 'dumpsys', 'window', '-a', 'windows'), focus, appPid)
    const finalStage = guestMeasurementStage(target, current, frame, currentFrame)
    if (finalStage !== 'ready') return { stage: finalStage }
    requireOriginalPid(appPid, 'before native guest tap', readAdb)
    if (currentWalletWindow(readAdb) !== focus) return { stage: 'wallet-focus-changed-during-guest-measurement' }
    return { ...guest, target: current }
  }

  try {
    console.log('Checking visible guest button in Android accessibility hierarchy')
    while (performance.now() < deadline) {
      const { stage, point, target } = await readPoint().catch(error => {
        if (error.code !== 'ETIMEDOUT') throw error
        return { stage: 'native-read-timeout' }
      })
      probes++
      if (stage !== lastStage || probes % 5 === 0) console.log(`Native guest probe ${probes}: pid=${appPid} stage=${stage}`)
      lastStage = stage
      if (point && performance.now() < deadline) {
        tap(point, readAdb)
        return target
      }
      if (performance.now() < deadline) await delay(budget(750))
    }
    throw new Error(`Timed out waiting for visible guest button in Android accessibility hierarchy (last stage: ${lastStage ?? 'no-probe'})`)
  } finally {
    spawnSync('adb', ['shell', 'rm', '-f', path], { timeout: 2_000 })
  }
}

async function navigate(click, label, hash) {
  if (label === 'PDAO Agent') {
    await click(label, '.mobile-tabs button[aria-label="PDAO Agent"]')
    await waitFor(`${label} navigation`, () => evaluate(expected => location.hash === expected, hash))
    return
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    const drawerOpen = await evaluate(() =>
      document.querySelector('#wallet-navigation')?.classList.contains('sidebar-open') === true)
    if (!drawerOpen) await click('mobile menu', 'button[aria-label="Open navigation"]')
    await click(label, '.sidebar.sidebar-open nav button', label)
    try {
      await waitFor(`${label} navigation`, () => evaluate(expected => location.hash === expected, hash), 5_000)
      return
    } catch (error) {
      if (attempt === 2) throw error
      console.warn(`${label} navigation did not complete on native tap 1; retrying once`)
    }
  }
}

export function offlinePrivatePayGuestGate(root = document, diagnostics = false) {
  if (typeof root === 'boolean') { diagnostics = root; root = document }
  const panel = root.querySelector('.payments-layout')
  const paymentForm = panel?.querySelector('section.payment-form')
  const otherOptions = panel?.querySelector('details.payment-other-options')
  const otherSummary = otherOptions?.querySelector(':scope > summary')
  const merchant = otherOptions?.querySelector('section[aria-label="Pay a merchant link"]')
  if (!panel || !paymentForm || !otherOptions || !merchant) {
    const checks = {
      paymentsPanel: Boolean(panel), paymentForm: Boolean(paymentForm),
      otherOptions: Boolean(otherOptions), merchantSection: Boolean(merchant),
    }
    return diagnostics ? checks : false
  }

  // Read the native label association without including the text of nested select options.
  const field = (scope, tag, name) => Array.from(scope.querySelectorAll(tag)).find(control =>
    Array.from(control.labels ?? []).some(label => Array.from(label.childNodes).some(node =>
      node.nodeType === 3 && node.textContent.trim() === name)))
  const named = (scope, selector, name) => Array.from(scope.querySelectorAll(selector)).find(control =>
    (control.getAttribute('aria-label') || control.textContent).trim() === name)
  const closedDetails = control => control.matches('details')
    ? control.parentElement?.closest('details:not([open])')
    : control.closest('details:not([open])')
  const visible = control => control && control.getClientRects().length > 0
    && root.defaultView.getComputedStyle(control).visibility === 'visible'
    && !control.closest('[hidden], [inert], [aria-hidden="true"]')
    && (!closedDetails(control) || (control.matches('summary') && control.parentElement === closedDetails(control)))
  const available = control => Boolean(control) && visible(control) && !control.matches(':disabled, [aria-disabled="true"]')

  const service = field(paymentForm, 'select', 'Choose what to pay for')
  const walletTools = paymentForm.querySelector('details.payment-wallet-tools')
  const link = field(merchant, 'input', 'Merchant payment link')
  const reviewLink = named(merchant, 'button', 'Review link')
  const rail = panel.querySelector('.payment-rail [role="status"]')
  const retry = named(panel, 'button', 'Check again')

  // The public funding-signature lookup is distinct from a signed checkout or payment receipt.
  const sensitiveState = panel.querySelector('input[type="password"], .quote-result, .quote-reference, .settlement-step, [role="alert"], '
    + '[aria-label="Service checkout and orders"], [aria-label="Payment authorization review"], [aria-label="WalletConnect payment status"]')
  const paymentAction = /\b(sign|signed|unlock|approve|verify|verification|proof|quote|checkout|confirm|submit|settle|settlement|receipt)\b/i
  const paymentWorkflow = /^(start (a )?new payment|check (original )?payment status|check status for|review merchant payment|continue to payment)\b/i
  const actions = panel.querySelectorAll('button, [role="button"], a[href], summary, input[type="submit"], input[type="button"]')
  const paymentActions = Array.from(actions).some(action => [action.textContent, action.value, action.getAttribute('aria-label')]
    .some(name => name && (paymentAction.test(name) || paymentWorkflow.test(name.trim()))))
  const merchantOptionsCollapsed = !otherOptions.open
  const merchantLinkEmpty = Boolean(link && link.value === '' && !link.readOnly)
  const merchantReviewDisabled = Boolean(reviewLink && reviewLink.disabled)
  const merchantLinkStateValid = merchantLinkEmpty && (merchantOptionsCollapsed || (available(link) && visible(reviewLink) && merchantReviewDisabled))
  const checks = {
    serviceChooserAvailable: available(service),
    merchantOptionsAvailable: visible(otherSummary),
    merchantLinkStateValid,
    walletToolsCollapsed: Boolean(walletTools && !walletTools.open),
    noPayerChooser: !visible(field(paymentForm, 'select', 'Paying wallet')),
    noServiceSelected: Boolean(service && service.value === '' && service.options[0]?.value === ''),
    noProtectedBalancePanel: !visible(paymentForm.querySelector('details[aria-label="PrivatePAY protected USDC"]')),
    merchantReviewDisabled,
    merchantLinkEmpty,
    paymentStatusUnavailable: rail?.textContent === 'Payments are temporarily unavailable',
    retryAvailable: available(retry),
    noSensitiveCheckoutState: !sensitiveState,
    noPaymentActions: !paymentActions,
  }
  return diagnostics ? checks : Object.values(checks).every(Boolean)
}

async function connectInspector(url, timeout = 5000) {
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
  await Promise.race([open.promise, delay(timeout, undefined, { ref: false }).then(() => {
    throw new Error('Timed out connecting to the wallet WebView')
  })])
}

// Keep diagnostics independent of the gesture. Report only fixed state flags.
export function guestViewState() {
  const welcome = document.querySelector('.welcome-screen')
  const button = welcome?.querySelector('button.pdao-entry-guest')
  const rect = button?.getBoundingClientRect()
  return {
    bundled: location.origin === 'https://localhost' && ['/', '/index.html'].includes(location.pathname),
    route: ['', '#overview', '#ask', '#cards', '#payments'].includes(location.hash) ? location.hash || 'initial' : 'other',
    state: document.readyState,
    visible: document.visibilityState === 'visible',
    android: window.Capacitor?.getPlatform() === 'android',
    configLoaded: Boolean(window.PDAO_CONFIG),
    mounted: Boolean(document.getElementById('root')?.childElementCount),
    welcome: Boolean(welcome),
    guestButton: Boolean(button),
    guestButtonVisible: Boolean(rect && rect.width > 0 && rect.height > 0 && window.getComputedStyle(button).visibility === 'visible'),
  }
}

function inspectorUrl(port, target) {
  return `ws://127.0.0.1:${port}${new URL(target.webSocketDebuggerUrl).pathname}`
}

function sameWalletTarget(left, right) {
  return left.id === right.id &&
    new URL(left.webSocketDebuggerUrl).pathname === new URL(right.webSocketDebuggerUrl).pathname
}

export function guestMeasurementStage(target, current, frame, currentFrame) {
  if (!current || !sameWalletTarget(current, target) || current.url !== target.url) return 'target-changed-during-guest-measurement'
  if (!currentFrame || ['left', 'top', 'right', 'bottom'].some(edge => currentFrame[edge] !== frame[edge])) return 'webview-moved-before-tap'
  return 'ready'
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
    if (page && !sameWalletTarget(page, pinnedPage)) {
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
  async function readPages(timeout = 1500) {
    try {
      const response = await fetch(`${debuggerOrigin}/json/list`, { signal: AbortSignal.timeout(timeout) })
      return response.ok ? await response.json() : null
    } catch {
      return null
    }
  }
  let target
  let tapped = false
  try {
    let documentTime
    let probes = 0
    let beforeGuestStage
    const readWalletTarget = async (observationStage, readAdb = adb, timeout) => {
      requireOriginalPid(appPid, 'inspect target', readAdb)
      const result = classifyTarget(await readPages(timeout), target)
      const counts = `pages=${result.count ?? 'unknown'} bundled=${result.bundled ?? 'unknown'} visible=${result.visible ?? 'unknown'} unresolved=${result.unresolved ?? 'unknown'}`
      if (observationStage === 'after-guest' && result.page && new URL(result.page.url).hash !== '#overview') {
        console.log(`Target probe ${++probes}: pid=${appPid} phase=after-guest stage=portfolio-route-pending ${counts}`)
        return null
      }
      const shouldLog = observationStage === 'before-guest' ? result.stage !== beforeGuestStage : observationStage || result.stage !== 'ready'
      if (shouldLog) {
        console.log(`Target probe ${++probes}: pid=${appPid} phase=${observationStage ?? 'tap-geometry'} stage=${result.stage} ${counts}`)
      }
      if (observationStage === 'before-guest') {
        beforeGuestStage = result.stage
      }
      if (result.stage === 'target-replaced' || result.stage === 'target-left-bundle' || result.stage === 'ambiguous-pages') {
        throw new Error(`Android WebView discovery: ${result.stage} (${result.count} pages)`)
      }
      return result.page
    }
    // Pin the target only after tapping against its own fresh native measurement.
    target = await nativeGuestTap(appPid, (readAdb, timeout) => readWalletTarget('before-guest', readAdb, timeout))
    tapped = true
    target = await waitFor('bundled Portfolio target after the native guest tap', () => readWalletTarget('after-guest'), 30_000)
    const socketUrl = inspectorUrl(port, target)
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await connectInspector(socketUrl)
        for (const domain of ['Inspector', 'Runtime', 'Page', 'Log']) await send(`${domain}.enable`)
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
    const click = async (label, selector, text) => tap(await measureTap(readWalletTarget, appPid, label, selector, text))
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
    if (!tapped) {
      try {
        const displays = runAdb(['shell', 'dumpsys', 'window', 'displays'], 2500)
        const windows = runAdb(['shell', 'dumpsys', 'window', '-a', 'windows'], 2500)
        const optionalDump = (...args) => {
          try { return runAdb(['shell', 'dumpsys', ...args], 2500) } catch { return '' }
        }
        const activities = optionalDump('activity', 'activities')
        const power = optionalDump('power')
        console.error('Android native focus at failure', JSON.stringify(nativeFocusDiagnostics(displays, windows, appPid, activities, power)))
      } catch {
        console.error('Android native focus at failure unavailable')
      }
    }
    const pages = await readPages()
    const { page, ...counts } = classifyTarget(pages, target)
    const blank = Array.isArray(pages) ? pages.filter(entry => entry?.type === 'page' && entry.url === 'about:blank').length : null
    console.error('Android guest startup target at failure', JSON.stringify({ ...counts, blank }))
    if (page) {
      try {
        await connectInspector(inspectorUrl(port, page), 2500)
        console.error('Android PrivatePAY gate checks', JSON.stringify(await evaluateWithin(offlinePrivatePayGuestGate, [true], 2500)))
      }
      catch { console.error('Android guest startup inspection could not connect') }
    }
    if (socket?.readyState === WebSocket.OPEN) {
      const page = await evaluateWithin(guestViewState, [], 2500).catch(() => null)
      console.error('Android guest view at failure', page ? JSON.stringify(page) : 'unavailable')
    }
    throw error
  } finally {
    socket?.close()
    adb('forward', '--remove', `tcp:${port}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runSmoke()
