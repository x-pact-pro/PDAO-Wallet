import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeHierarchyBounds } from './android-candidate-smoke.mjs'

const app = 'org.privatedao.wallet/.MainActivity'
const frames = (frame = '[0,0][1080,2400]') => `WINDOW MANAGER WINDOWS
  Window #0 Window{afef u0 StatusBar}:
    Frames: parent=[0,0][1080,2400] frame=[0,0][1080,70]
  Window #1 Window{3ffee u0 ${app}}:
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

test('maps the named Capacitor view using its native hierarchy and matching window frame', () => {
  assert.deepEqual(nativeHierarchyBounds(hierarchy(), frames()), { left: 10, top: 75, right: 1072, bottom: 2300 })
  assert.deepEqual(nativeHierarchyBounds(hierarchy(), frames('[100, 20][1180, 2420]')),
    { left: 110, top: 95, right: 1172, bottom: 2320 })
})

test('rejects absent, hidden, clipped or ambiguous WebView rectangles', () => {
  assert.equal(nativeHierarchyBounds(hierarchy(), frames().replace(' frame=[0,0][1080,2400]', '')), null)
  assert.equal(nativeHierarchyBounds(hierarchy({ visibility: 'I' }), frames()), null)
  assert.equal(nativeHierarchyBounds(hierarchy({ right: 1200 }), frames()), null)
  assert.equal(nativeHierarchyBounds(hierarchy({ duplicate: true }), frames()), null)
  assert.equal(nativeHierarchyBounds(hierarchy(), frames().replace(app, 'different.package/.MainActivity')), null)
})
