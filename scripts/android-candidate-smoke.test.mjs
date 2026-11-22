import assert from 'node:assert/strict'
import test from 'node:test'
import { focusedWalletWindow, nativeHierarchyBounds } from './android-candidate-smoke.mjs'

const app = 'org.privatedao.wallet/.MainActivity'
const fullApp = 'org.privatedao.wallet/org.privatedao.wallet.MainActivity'
const walletWindow = (component = fullApp) => `Window{3ffee u0 ${component}}`
const frames = (frame = '[0,0][1080,2400]', component = fullApp) => `WINDOW MANAGER WINDOWS
  Window #0 Window{afef u0 StatusBar}:
    Frames: parent=[0,0][1080,2400] frame=[0,0][1080,70]
  Window #1 ${walletWindow(component)}:
    Frames: parent=[0,0][1080,2400] display=[0,0][1080,2400] frame=${frame} last=[0,0][1080,2400]
`
const hierarchy = ({ visibility = 'V', right = 1064, duplicate = false } = {}) => `TASK unknown id=17
  ACTIVITY ${app} af0 pid=1848
    Local Activity 019a State:
      ViewRoot:
        View Hierarchy:
          com.android.internal.policy.DecorView{2bfff V.E...... R....... 0,0-1080,2400}[MainActivity]
            android.widget.FrameLayout{19eff V.E...... ........ 8,70-1072,2310}
              com.getcapacitor.CapacitorWebView{6afcc ${visibility}FEDHVC.. ........ 2,5-${right},2230 #7f090abc app:id/webview}
${duplicate ? '              com.getcapacitor.CapacitorWebView{7bffa VFEDHVC.. ........ 2,7-1000,2200 #7f090abc app:id/webview}' : ''}
`

test('joins the Android 15 full window title to the abbreviated native activity component', () => {
  const focus = focusedWalletWindow(`  mCurrentFocus=${walletWindow()}`)
  assert.equal(focus, walletWindow())
  assert.deepEqual(nativeHierarchyBounds(hierarchy(), frames(), focus), { left: 10, top: 75, right: 1072, bottom: 2300 })
  assert.deepEqual(nativeHierarchyBounds(hierarchy(), frames('[100, 20][1180, 2420]'), focus),
    { left: 110, top: 95, right: 1172, bottom: 2320 })
})

test('matches the focused window instance even with another window for the same activity', () => {
  const focus = focusedWalletWindow(`  mCurrentFocus=${walletWindow(app)}\r\n`)
  assert.equal(focus, walletWindow(app))
  const otherWindow = `  Window #2 Window{ffff u0 ${app}}:
    Frames: parent=[0,0][1080,2400] frame=[5,5][100,100]\n`
  assert.deepEqual(nativeHierarchyBounds(hierarchy(), frames(undefined, app) + otherWindow, focus),
    { left: 10, top: 75, right: 1072, bottom: 2300 })
  assert.equal(nativeHierarchyBounds(hierarchy(), frames(), focus), null)
})

test('rejects absent, hidden, clipped or ambiguous WebView rectangles', () => {
  const focus = walletWindow()
  assert.equal(focusedWalletWindow('  mCurrentFocus=Window{afef u0 StatusBar}'), null)
  assert.equal(focusedWalletWindow(`  mCurrentFocus=Window{3ffee u0 ${fullApp} EXITING}`), null)
  assert.equal(nativeHierarchyBounds(hierarchy(), frames().replace(' frame=[0,0][1080,2400]', ''), focus), null)
  assert.equal(nativeHierarchyBounds(hierarchy({ visibility: 'I' }), frames(), focus), null)
  assert.equal(nativeHierarchyBounds(hierarchy({ right: 1200 }), frames(), focus), null)
  assert.equal(nativeHierarchyBounds(hierarchy({ duplicate: true }), frames(), focus), null)
  assert.equal(nativeHierarchyBounds(hierarchy(), frames(), null), null)
})
