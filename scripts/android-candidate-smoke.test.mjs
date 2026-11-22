import assert from 'node:assert/strict'
import test from 'node:test'
import { focusedWalletWindow, InspectorDisconnect, measureFirstTap, nativeWebViewBounds, walletPage } from './android-candidate-smoke.mjs'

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

const identity = { pid: '1848', targetId: page.id, timeOrigin: 1795315173921 }
const tapPoint = { x: 420, y: 940 }

test('a cold-start 1006 remeasures once after confirming the original process, page and document', async () => {
  let reads = 0
  let reconnects = 0
  const result = await measureFirstTap(identity, () => {
    if (++reads === 1) throw new InspectorDisconnect(1006)
    return tapPoint
  }, () => { reconnects++; return { ...identity } })
  assert.deepEqual(result, tapPoint)
  assert.equal(reads, 2)
  assert.equal(reconnects, 1)
})

test('process replacement, document reload and target replacement each stop before another measurement', async () => {
  for (const change of [{ pid: '1999' }, { timeOrigin: identity.timeOrigin + 1 }, { targetId: 'other' }]) {
    let reads = 0
    await assert.rejects(measureFirstTap(identity, () => {
      reads++
      throw new InspectorDisconnect(1006)
    }, () => ({ ...identity, ...change })), /changed during cold start/)
    assert.equal(reads, 1)
  }
})

test('a crash, a different close code, or a repeated abnormal close stays a failure', async () => {
  for (const error of [new Error('Inspector.targetCrashed'), new InspectorDisconnect(1001)]) {
    await assert.rejects(measureFirstTap(identity, () => { throw error }, () => assert.fail('unexpected reconnect')), error)
  }
  let reconnects = 0
  await assert.rejects(measureFirstTap(identity, () => { throw new InspectorDisconnect(1006) },
    () => { reconnects++; return identity }), /CDP close 1006/)
  assert.equal(reconnects, 1)
})
