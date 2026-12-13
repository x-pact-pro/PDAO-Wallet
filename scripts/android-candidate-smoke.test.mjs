import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { classifyTarget, focusedWalletWindow, guestDumpStage, guestHierarchy, guestMeasurementStage, guestPoint, guestViewState,
  isWalletActivity, nativeFocusDiagnostics, nativeWebViewBounds, offlinePrivatePayGuestGate, walletWindowFrame } from './android-candidate-smoke.mjs'
import { runInNewContext } from 'node:vm'

test('passes the isolated QA package ID through the offline emulator namespace', () => {
  const workflow = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8')
  assert.ok(/"PDAO_ANDROID_QA_PACKAGE=\$PDAO_ANDROID_QA_PACKAGE" \\\n\s+bash scripts\/android-candidate-smoke\.sh run/.test(workflow),
    'the isolated emulator must receive the package ID used to build and install the QA APK')
})

// WindowManager values from private CI run 44976644214. The activity dump omitted the WebView.
const focus = 'Window{b5f04af u0 com.pdaowallet/com.pdaowallet.MainActivity}'
const windows = `  Window #0 Window{afef u0 StatusBar}:
    Frames: parent=[0,0][1080,2340] frame=[0,0][1080,70]
  Window #1 ${focus}:
    Frames: parent=[0,0][1080,2340] display=[0,0][1080,2340] frame=[0,0][1080,2340] last=[0,0][1080,2340] insetsChanged=false
`
const view = { attached: true, visible: true, empty: false, screenX: 8, screenY: 70, width: 1064, height: 2195 }
const page = {
  type: 'page', id: 'page-1', url: 'https://localhost/',
  webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/page-1', description: JSON.stringify(view),
}

test('recognizes the production namespace inside the isolated Android QA application ID', () => {
  assert.equal(isWalletActivity('com.pdaowallet.qa/com.pdaowallet.MainActivity', 'com.pdaowallet.qa'), true)
  assert.equal(isWalletActivity('com.pdaowallet.qa/com.pdaowallet.OtherActivity', 'com.pdaowallet.qa'), false)
})

test('uses the visible native Chromium target rectangle inside the exact CI foreground window', () => {
  assert.equal(focusedWalletWindow(`  mCurrentFocus=${focus}\r\n`), focus)
  const bounds = nativeWebViewBounds(classifyTarget([page], page).page, windows, focus)
  assert.deepEqual(bounds, { left: 8, top: 70, right: 1072, bottom: 2265 })
  assert.equal(focusedWalletWindow('  mCurrentFocus=Window{afef u0 StatusBar}'), null)
  assert.equal(nativeWebViewBounds(page, windows, focus.replace('b5f04af', 'ffff')), null)
  assert.equal(nativeWebViewBounds(page, windows, null), null)
})

test('rejects detached, hidden, missing, nonintegral and out-of-window WebViews', () => {
  for (const change of [{ attached: false }, { visible: false }, { empty: true }, { screenX: -1 },
    { width: 1200 }, { height: 0 }, { screenY: 5.5 }, { screenY: null }]) {
    assert.equal(nativeWebViewBounds({ ...page, description: JSON.stringify({ ...view, ...change }) }, windows, focus), null)
  }
  assert.equal(nativeWebViewBounds({ ...page, description: '' }, windows, focus), null)
  assert.equal(nativeWebViewBounds(page, windows.replace(' frame=[0,0][1080,2340]', ''), focus), null)
})

test('selects the unique visible bundled entry with unrelated debugger pages in either order', () => {
  const overview = { ...page, url: 'https://localhost/#overview' }
  for (const secondary of [
    { url: 'about:blank' }, { url: 'https://localhost.invalid/#overview' }, { url: 'https://localhost/helper.html' },
    { description: JSON.stringify({ ...view, attached: false }) },
    { description: JSON.stringify({ ...view, visible: false }) },
    { description: JSON.stringify({ ...view, empty: true }) },
  ]) {
    const other = { ...overview, id: 'other', ...secondary }
    for (const pages of [[overview, other], [other, overview]]) {
      const result = classifyTarget(pages, overview)
      assert.equal(result.stage, 'ready')
      assert.equal(result.count, 2)
      assert.equal(result.visible, 1)
      assert.equal(result.page, overview)
    }
  }
  assert.equal(classifyTarget([overview, { ...overview, type: 'service_worker' }]).count, 1)
  assert.equal(classifyTarget([{ ...overview, url: 'https://localhost.invalid/' }]).page, undefined)
  assert.equal(classifyTarget([{ ...overview, url: 'https://localhost/index.html#overview' }]).stage, 'ready')
})

test('two visible wallet entries fail and incomplete wallet metadata cannot resolve ambiguity', () => {
  const other = { ...page, id: 'other', url: 'https://localhost/#overview' }
  assert.deepEqual(classifyTarget([page, other], page),
    { stage: 'ambiguous-pages', count: 2, bundled: 2, visible: 2, unresolved: 0 })
  for (const change of [{ description: '' }, { description: '{}' }, { id: '' }, { webSocketDebuggerUrl: 'invalid' }]) {
    assert.deepEqual(classifyTarget([page, { ...other, ...change }]),
      { stage: 'bundled-page-pending', count: 2, bundled: 2, visible: 1, unresolved: 1 })
  }
})

const label = 'Explore privately without sign-in'
const button = `<node class="android.widget.Button" package="com.pdaowallet" enabled="true" clickable="true" text="${label}" content-desc="" bounds="[100,1350][980,1480]"/>`
const xml = content => `<hierarchy><node class="android.webkit.WebView" package="com.pdaowallet" bounds="[0,70][1080,2230]">${content}</node></hierarchy>`
const frame = walletWindowFrame(windows, focus)

test('uses exact native text, accessible description or child label within the focused wallet window', () => {
  const point = { x: 540, y: 1415, label: 'guest entry' }
  assert.deepEqual(guestPoint(xml(button), frame), point)
  assert.deepEqual(guestPoint(xml(button.replace(`text="${label}" content-desc=""`, `text="" content-desc="${label}"`)), frame), point)
  assert.deepEqual(guestPoint(xml(button.replace(label, '').replace('/>', `><node text="${label}"/></node>`)), frame), point)
  assert.deepEqual(guestPoint(xml(xml(button).replace(/<\/?hierarchy>/g, '')), frame), point)
})

test('rejects ambiguous, obscured, wrong-package, disabled and out-of-frame native targets', () => {
  assert.throws(() => guestPoint(xml(button + button), frame), /Multiple visible/)
  assert.equal(guestPoint(xml(button), null), null)
  assert.equal(guestPoint(xml(button), { ...frame, bottom: 1460 }), null)
  assert.equal(guestPoint(`<hierarchy>${button}</hierarchy>`, frame), null)
  for (const bad of [button.replace(label, 'Explore privately'), button.replace('com.pdaowallet', 'other.app'),
    button.replace('android.widget.Button', 'android.widget.TextView'), button.replace('enabled="true"', 'enabled="false"'),
    button.replace('clickable="true"', 'clickable="false"'), button.replace('content-desc=""', 'content-desc="Different action"'),
    button.replace('bounds=', 'visible-to-user="false" bounds='), button.replace('[980,1480]', '[980,2300]')]) {
    assert.equal(guestPoint(xml(bad), frame), null)
  }
})

test('distinguishes UI Automator temporary failures that can return exit code zero', () => {
  const path = '/data/local/tmp/pdao-test.xml'
  const result = { status: 0, stdout: '', stderr: '' }
  assert.equal(guestDumpStage({ ...result, stdout: `UI hierchary dumped to: ${path}\r\n` }, path), 'written')
  assert.equal(guestDumpStage({ ...result, stdout: `UI hierarchy dumped to: ${path}.old` }, path), 'no-hierarchy-file')
  assert.equal(guestDumpStage({ ...result, stderr: 'ERROR: null root node returned by UiTestAutomationBridge.' }, path), 'null-accessibility-root')
  assert.equal(guestDumpStage({ ...result, stdout: 'ERROR: could not get idle state.' }, path), 'accessibility-not-idle')
  assert.equal(guestDumpStage({ ...result, status: null, error: { code: 'ETIMEDOUT' } }, path), 'dump-timeout')
  assert.equal(guestDumpStage({ ...result, status: 1 }, path), 'dump-failed')
})

test('classifies blank and malformed hierarchies without including the hierarchy in logs', () => {
  assert.deepEqual(guestHierarchy(xml(''), frame), { stage: 'guest-absent' })
  assert.deepEqual(guestHierarchy('<private broken="contact@example.invalid">', frame, 15_000), { stage: 'invalid-hierarchy' })
  assert.deepEqual(guestHierarchy(xml(button), null), { stage: 'webview-geometry-pending' })
  assert.deepEqual(guestHierarchy(xml(button), { ...frame, bottom: 1400 }), { stage: 'guest-outside-webview' })
})

test('failure diagnostics distinguish an unmounted document and visible guest UI using only fixed labels', () => {
  const button = { textContent: 'private content', getBoundingClientRect: () => ({
    left: 10, top: 20, right: 92, bottom: 44, width: 82, height: 24,
  }) }
  let selectedGuestButton = false
  const document = {
    readyState: 'complete', visibilityState: 'visible',
    querySelector: () => null, getElementById: () => ({ childElementCount: 0 }),
  }
  const globals = {
    document, location: { origin: 'https://localhost', pathname: '/', hash: '#unrecognized-private-content' },
    window: { innerWidth: 400, innerHeight: 800, Capacitor: { getPlatform: () => 'android' },
      PDAO_CONFIG: { secret: 'private' }, getComputedStyle: () => ({ visibility: 'visible' }) },
  }
  const read = () => JSON.parse(JSON.stringify(runInNewContext(`(${guestViewState})()`, globals)))
  const select = selector => {
    assert.equal(selector, '.welcome-screen')
    return selectedGuestButton ? {
      querySelector(buttonSelector) {
        assert.equal(buttonSelector, 'button.pdao-entry-guest')
        return button
      },
    } : null
  }
  document.querySelector = select
  assert.deepEqual(read(), {
    bundled: true, route: 'other', state: 'complete', visible: true, android: true,
    configLoaded: true, mounted: false, welcome: false, guestButton: false, guestButtonVisible: false,
    guestButtonOnscreen: false,
  })
  selectedGuestButton = true
  document.getElementById = () => ({ childElementCount: 2 })
  globals.location.hash = ''
  assert.deepEqual(read(), {
    bundled: true, route: 'initial', state: 'complete', visible: true, android: true,
    configLoaded: true, mounted: true, welcome: true, guestButton: true, guestButtonVisible: true,
    guestButtonOnscreen: true,
  })
})

test('distinguishes an unlisted pinned wallet from an observed replacement or navigation away', () => {
  assert.equal(classifyTarget(null, page).stage, 'discovery-unavailable')
  assert.equal(classifyTarget([], page).stage, 'bundled-page-pending')
  const blank = { ...page, url: 'about:blank', id: 'other' }
  assert.deepEqual(classifyTarget([blank], page),
    { stage: 'bundled-page-pending', count: 1, bundled: 0, visible: 0, unresolved: 0 })
  assert.equal(classifyTarget([blank, { ...page, id: 'changed' }], page).stage, 'target-replaced')
  assert.equal(classifyTarget([{ ...page, webSocketDebuggerUrl: `${page.webSocketDebuggerUrl}-new` }], page).stage, 'target-replaced')
  assert.equal(classifyTarget([{ ...page, url: 'https://example.invalid/' }], page).stage, 'target-left-bundle')
  assert.equal(classifyTarget([blank, page], page).page, page)
})

test('accepts a new unique target at startup and discards a measurement taken across replacement', () => {
  const newPage = { ...page, id: 'recreated', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/recreated' }
  assert.equal(classifyTarget([newPage]).page, newPage)
  assert.equal(guestMeasurementStage(page, newPage, frame, frame), 'target-changed-during-guest-measurement')
  assert.equal(guestMeasurementStage(newPage, null, frame, frame), 'target-changed-during-guest-measurement')
  assert.equal(guestMeasurementStage(newPage, { ...newPage, url: 'https://localhost/#overview' }, frame, frame), 'target-changed-during-guest-measurement')
  assert.equal(guestMeasurementStage(newPage, newPage, frame, { ...frame, top: 120 }), 'webview-moved-before-tap')
  assert.equal(guestMeasurementStage(newPage, newPage, frame, frame), 'ready')
  assert.equal(classifyTarget([page], newPage).stage, 'target-replaced')
})

test('a second focused display makes native wallet coordinates ambiguous', () => {
  assert.equal(focusedWalletWindow(`  mCurrentFocus=${focus}\n  mCurrentFocus=Window{aa12 u0 other.app/.MainActivity}\n`), null)
  assert.equal(focusedWalletWindow(`  mCurrentFocus=${focus}\n  mCurrentFocus=Window{aa12 u0 Dialog with spaces}\n`), null)
  assert.equal(focusedWalletWindow(`  mCurrentFocus=null\n  mCurrentFocus=${focus}\n`), focus)
})

test('a new focused wallet window must belong to the original PID on the primary display', () => {
  for (const task of ['', ' rootTaskId=12', ' taskId=12']) {
    const owner = `    mDisplayId=0${task} mSession=Session{bf7d1 1659:u0a97} mClient=android.os.BinderProxy@36f`
    const current = windows.replace(`${focus}:\n`, `${focus}:\n${owner}\n`)
    assert.deepEqual(nativeWebViewBounds(page, current, focus, '1659'), { left: 8, top: 70, right: 1072, bottom: 2265 })
    assert.equal(nativeWebViewBounds(page, current, focus, '1660'), null)
    assert.equal(nativeWebViewBounds(page, current.replace('mDisplayId=0', 'mDisplayId=2'), focus, '1659'), null)
  }
  assert.equal(nativeWebViewBounds(page, windows, focus, '1659'), null)
})

test('focus diagnostics expose counts and original owner checks without revealing window titles', () => {
  const display = `  Display: mDisplayId=0\n  mCurrentFocus=${focus}\n`
  const current = windows.replace(`${focus}:\n`, `${focus}:\n    mDisplayId=0 taskId=12 mSession=Session{bf7d1 1659:u0a97}\n`)
  const unknown = { foregroundPackage: null, foregroundComponent: null, systemOverlayTitle: null,
    resumedActivity: null, keyguardShowing: null, wakefulness: 'unknown' }
  assert.deepEqual(nativeFocusDiagnostics(display, `${current}\n  mTopFocusedDisplayId=0\n`, '1659'), {
    ...unknown, foregroundComponent: 'com.pdaowallet/com.pdaowallet.MainActivity',
    displays: 1, focused: 1, walletFocus: 1, foregroundOwner: 'unknown', foregroundType: 'unknown', topDisplay: 'primary',
    walletWindowPrimary: true, walletWindowOriginalOwner: true,
  })
  assert.deepEqual(nativeFocusDiagnostics(`${display}  Display: mDisplayId=2\n  mCurrentFocus=Window{ab123 u0 Private window title}\n`,
    `${current}\n  mTopFocusedDisplayId=2\n`, '1659'), {
    ...unknown,
    displays: 2, focused: 2, walletFocus: 1, foregroundOwner: 'unknown', foregroundType: 'unknown', topDisplay: 'other',
    walletWindowPrimary: null, walletWindowOriginalOwner: null,
  })
  const overlay = 'Window{deadbeef u0 Private system window title}'
  const overlayWindow = `  Window #3 ${overlay}:\n    mOwnerUid=1000 showForAllUsers=true package=android appop=NONE\n    mAttrs={(0,0) ty=SYSTEM_DIALOG}\n`
  assert.deepEqual(nativeFocusDiagnostics(display.replace(focus, overlay), `${current}\n${overlayWindow}\n  mTopFocusedDisplayId=0\n`, '1659'), {
    ...unknown, foregroundPackage: 'android',
    displays: 1, focused: 1, walletFocus: 0, foregroundOwner: 'android', foregroundType: 'SYSTEM_DIALOG', topDisplay: 'primary',
    walletWindowPrimary: null, walletWindowOriginalOwner: null,
  })
  const shade = 'Window{deadbeef u0 NotificationShade}'
  const activities = '    topResumedActivity=ActivityRecord{abc u0 com.pdaowallet/.MainActivity t12}\n' +
    '    mKeyguardShowing=true\n    mOccluded=true\n'
  const shadeState = nativeFocusDiagnostics(display.replace(focus, shade),
    `${current}\n${overlayWindow.replace(overlay, shade).replace('package=android', 'package=com.android.systemui')}`,
    '1659', activities, '  mWakefulness=Dozing\n')
  assert.equal(shadeState.systemOverlayTitle, 'NotificationShade')
  assert.equal(shadeState.foregroundPackage, 'com.android.systemui')
  assert.equal(shadeState.resumedActivity, 'com.pdaowallet/.MainActivity')
  assert.equal(shadeState.keyguardShowing, true)
  assert.equal(shadeState.wakefulness, 'Dozing')
  assert.equal(nativeFocusDiagnostics(display, current, '1659', activities.replace('.MainActivity t12', 'data:value t12'))
    .resumedActivity, null)
})

function guestControl(selector, textContent, properties = {}) {
  return {
    selector, textContent, value: '', labels: [], disabled: false, visibility: 'visible',
    getClientRects: () => [{}],
    closest(selector) {
      if (selector !== 'details:not([open])') return null
      if (this.selector.startsWith('details') && !this.open) return this
      return this.hiddenParent && !this.hiddenParent.open ? this.hiddenParent : null
    },
    getAttribute(name) { return name === 'aria-label' ? this.ariaLabel : null },
    matches(query) {
      return query.split(', ').includes(this.selector)
        || (query === 'details' && this.selector.startsWith('details'))
        || (query === 'summary' && this.selector === 'summary')
        || (this.disabled && query.includes(':disabled'))
    },
    ...properties,
  }
}

function guestField(tag, label, properties) {
  return guestControl(tag, '', { labels: [{ childNodes: [{ nodeType: 3, textContent: label }] }], ...properties })
}

function privatePayGuestFixture() {
  const service = guestField('select', 'Choose what to pay for', { options: [{ value: '' }] })
  const walletTools = guestControl('details.payment-wallet-tools', '', { open: false })
  const payer = guestField('select', 'Paying wallet', { options: [{ value: '' }], hiddenParent: walletTools })
  const protectedBalance = guestControl('details[aria-label="PrivatePAY protected USDC"]', '', { hiddenParent: walletTools, parentElement: walletTools })
  const rail = { textContent: 'Payments are temporarily unavailable' }
  const retry = guestControl('button', 'Check again')
  const link = guestField('input', 'Merchant payment link')
  const reviewLink = guestControl('button', 'Review link', { disabled: true })
  const merchantOptions = guestControl('details.payment-other-options', '', { open: false })
  const merchantSummary = guestControl('summary', 'Other ways to pay', { hiddenParent: merchantOptions, parentElement: merchantOptions })
  link.hiddenParent = merchantOptions
  const merchant = guestControl('section[aria-label="Pay a merchant link"]', '', { hiddenParent: merchantOptions })
  const merchantControls = [link, reviewLink]
  merchant.querySelectorAll = selector => merchantControls.filter(control => control.matches(selector))
  merchantOptions.querySelector = selector => selector === ':scope > summary' ? merchantSummary
    : selector === 'section[aria-label="Pay a merchant link"]' ? merchant : null
  const paymentForm = guestControl('section.payment-form')
  paymentForm.querySelector = selector => selector === 'details.payment-wallet-tools' ? walletTools
    : selector === 'details[aria-label="PrivatePAY protected USDC"]' ? protectedBalance : null
  const checkout = [service, payer]
  paymentForm.querySelectorAll = selector => checkout.filter(control => control.matches(selector))
  const controls = () => [merchantOptions, merchant, merchantSummary, ...merchantControls, paymentForm,
    ...checkout, protectedBalance, walletTools, ...(walletTools.children ?? []), retry]
  const scope = nodes => ({ querySelectorAll: selector => nodes().filter(control => control.matches(selector)) })
  const elements = {
    'section.payment-form': paymentForm,
    'details.payment-other-options': merchantOptions,
    '.payment-rail [role="status"]': rail,
  }
  const panel = {
    ...scope(controls),
    querySelector: selector => Object.hasOwn(elements, selector) ? elements[selector] : controls().find(control => control.matches(selector)),
  }
  const root = {
    querySelector: selector => selector === '.payments-layout' ? panel : null,
    defaultView: { getComputedStyle: control => ({ visibility: control.visibility }) },
  }
  return { root, service, walletTools, rail, retry, link, reviewLink, merchantOptions, merchantSummary,
    merchant: merchantControls, merchantSection: merchant, paymentForm, payer, protectedBalance, checkout, elements }
}

test('offline guests can choose a service or review a merchant link without exposing a signer or payment action', () => {
  const view = privatePayGuestFixture()
  assert.ok(Object.values(offlinePrivatePayGuestGate(view.root, true)).every(Boolean))
  assert.equal(offlinePrivatePayGuestGate(view.root), true)
  view.service.options = [{ value: '' }]
  assert.equal(offlinePrivatePayGuestGate(view.root), true)
  view.merchantOptions.open = true
  assert.equal(offlinePrivatePayGuestGate(view.root), true)
  view.merchantOptions.open = false
  for (const mutate of [
    v => { v.rail.textContent = 'Checking payment availability…' },
    v => { v.service.value = 'verify.basic' },
    v => { v.payer.hiddenParent = null },
    v => { v.service.options = [] },
    v => { v.retry.disabled = true },
    v => { v.link.value = 'previous offer' },
    v => { v.link.readOnly = true },
    v => { v.reviewLink.disabled = false },
    v => { v.merchantOptions.open = true; v.link.value = 'previous merchant link' },
    v => { v.walletTools.open = true },
    v => { v.elements['section.payment-form'] = undefined },
    v => { v.elements['details.payment-other-options'] = undefined },
    v => { v.paymentForm.querySelectorAll = () => [] },
  ]) {
    const changed = privatePayGuestFixture()
    mutate(changed)
    assert.equal(offlinePrivatePayGuestGate(changed.root), false, String(mutate))
  }
})

test('guest discovery rejects payer actions and checkout state even when controls are hidden or disabled', () => {
  for (const [area, extra] of [
    ['checkout', guestControl('button', 'Request exact quote', { disabled: true })],
    ['checkout', guestControl('input[type="password"]', '')],
    ['checkout', guestControl('button', 'Sign & verify payment')],
    ['checkout', guestControl('button', 'Sign message and read balance')],
    ['checkout', guestControl('button', 'Sign message and read balance', { ariaLabel: 'Continue' })],
    ['walletTools', guestControl('button', 'Sign message and read balance')],
    ['checkout', guestControl('button', 'Confirm payment & settle')],
    ['checkout', guestControl('button', 'Sign to check payment status')],
    ['checkout', guestControl('button', 'Start a new payment')],
    ['checkout', guestControl('.quote-result', '')],
    ['checkout', guestControl('[role="alert"]', '')],
    ['merchant', guestControl('button', 'Review merchant payment', { disabled: true })],
    ['merchant', guestControl('[role="button"]', '', { ariaLabel: 'Sign reviewed payment', visibility: 'hidden' })],
    ['merchant', guestControl('input[type="submit"]', '', { value: 'Confirm and submit merchant payment' })],
    ['merchant', guestControl('button', 'Check original payment status')],
    ['merchant', guestControl('.quote-reference', 'Original MagicBlock payment')],
  ]) {
    const view = privatePayGuestFixture()
    if (area === 'walletTools') view.walletTools.children = [extra]
    else view[area].push(extra)
    assert.equal(offlinePrivatePayGuestGate(view.root), false, `${area}: ${extra.selector} ${extra.textContent}`)
  }
})
