import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyTarget, focusedWalletWindow, guestPoint, nativeWebViewBounds, walletPage, walletWindowFrame } from './android-candidate-smoke.mjs'

// WindowManager values from private CI run 44976644214. The activity dump omitted the WebView.
const focus = 'Window{b5f04af u0 org.privatedao.wallet/org.privatedao.wallet.MainActivity}'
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

test('uses the visible native Chromium target rectangle inside the exact CI foreground window', () => {
  assert.equal(focusedWalletWindow(`  mCurrentFocus=${focus}\r\n`), focus)
  const bounds = nativeWebViewBounds(walletPage([page], page.id), windows, focus)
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

test('requires a unique bundled page in the app PID and keeps the same target ID', () => {
  assert.equal(walletPage([page, { ...page, type: 'service_worker' }], page.id), page)
  assert.equal(walletPage([page, { ...page, id: 'page-2' }], page.id), null)
  assert.equal(walletPage([{ ...page, url: 'https://localhost.invalid/' }]), null)
  assert.equal(walletPage([page], 'page-2'), null)
})

const label = 'Explore privately without sign-in'
const button = `<node class="android.widget.Button" package="org.privatedao.wallet" enabled="true" clickable="true" text="${label}" content-desc="" bounds="[100,1350][980,1480]"/>`
const xml = content => `<hierarchy><node class="android.webkit.WebView" package="org.privatedao.wallet" bounds="[0,70][1080,2230]">${content}</node></hierarchy>`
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
  for (const bad of [button.replace(label, 'Explore privately'), button.replace('org.privatedao.wallet', 'other.app'),
    button.replace('android.widget.Button', 'android.widget.TextView'), button.replace('enabled="true"', 'enabled="false"'),
    button.replace('clickable="true"', 'clickable="false"'), button.replace('content-desc=""', 'content-desc="Different action"'),
    button.replace('bounds=', 'visible-to-user="false" bounds='), button.replace('[980,1480]', '[980,2300]')]) {
    assert.equal(guestPoint(xml(bad), frame), null)
  }
})

test('reports unavailable discovery, pending original target, ambiguity and observed replacement distinctly', () => {
  assert.deepEqual(classifyTarget(null, page), { stage: 'discovery-unavailable', count: null })
  assert.deepEqual(classifyTarget([], page), { stage: 'bundled-page-pending', count: 0 })
  assert.deepEqual(classifyTarget([{ ...page, url: 'about:blank', id: 'changed' }], page), { stage: 'target-replaced', count: 1 })
  assert.deepEqual(classifyTarget([page, { ...page, id: 'other' }], page), { stage: 'ambiguous-pages', count: 2 })
  assert.deepEqual(classifyTarget([{ ...page, webSocketDebuggerUrl: `${page.webSocketDebuggerUrl}-new` }], page),
    { stage: 'target-replaced', count: 1 })
  assert.deepEqual(classifyTarget([page], page), { stage: 'ready', count: 1, page })
})
