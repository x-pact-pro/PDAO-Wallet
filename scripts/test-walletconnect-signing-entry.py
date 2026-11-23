"""Offline Wallets chooser regression. Requires Node 26, Python Playwright and extension-capable Chromium."""
import json
import mimetypes
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
D2 = 'https://main.d2iwf2bo6lci0r.amplifyapp.com'
ENTRY = '/scripts/fixtures/spr-wallet-entry.html#wallet'
ACCOUNT = '0x' + '12' * 20

BUILD = """
import { build, createServer } from 'vite'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
const [outDir, fixture] = process.argv.slice(1)
const server = await createServer({cacheDir:outDir + '-cache', optimizeDeps:{noDiscovery:true},
  server:{middlewareMode:true, hmr:false}, appType:'custom'})
try {
  const {default: Chooser} = await server.ssrLoadModule('/src/WalletConnectSigning.tsx')
  for (const projectId of [undefined, '0'.repeat(32)]) {
    const html = renderToStaticMarkup(createElement(Chooser, {projectId, accountScope:'test', onSession:assert.fail}))
    assert(!html.includes('<img'))
    assert(html.includes(projectId ? 'Connect by QR' : 'unavailable'))
  }
} finally { await server.close() }
await build({
  logLevel:'error', resolve:{alias:{'@walletconnect/sign-client':fixture}},
  build:{outDir, rolldownOptions:{input:'scripts/fixtures/spr-wallet-entry.html'}}
})
"""

# Substitute the transport at SignClient.init. The chooser, signing adapter and parent session owner are real.
SDK = """
export const SignClient = { async init({metadata, telemetryEnabled}) {
  const pairingTopic = 'a'.repeat(64), topic = 'b'.repeat(64)
  let resolve, reject, session
  const approval = new Promise((yes, no) => { resolve = yes; reject = no })
  const record = {
    metadata, telemetryEnabled, closed:false, requests:0,
    decline:() => reject({code:5000}),
    approve() {
      session = {topic, pairingTopic, acknowledged:true, expiry:Math.floor(Date.now()/1000)+600,
        namespaces:{eip155:{...record.proposal.optionalNamespaces.eip155,accounts:['eip155:1:0x'+'12'.repeat(20)]}}}
      resolve(session)
    }
  }
  window.signingFixture.clients.push(record)
  return {
    async connect(proposal) {
      record.proposal = proposal
      const expiry = Math.floor(Date.now()/1000) + window.signingFixture.seconds
      return {uri:`wc:${pairingTopic}@2?relay-protocol=irn&symKey=${'c'.repeat(64)}&expiryTimestamp=${expiry}`, approval:()=>approval}
    },
    request:async () => { record.requests++; throw Error('Unexpected wallet request') },
    session:{getAll:()=>session?[session]:[]}, disconnect:async()=>{session=undefined},
    core:{pairing:{pairings:{keys:[pairingTopic]},disconnect:async()=>{}},
      heartbeat:{stop(){}}, relayer:{transportClose:async()=>{record.closed=true}}},
    on(){}, off(){}
  }
}}
export default SignClient
"""

ANDROID = """
window.androidBridge = {}
window.Capacitor = {PluginHeaders:[{name:'NativeWalletConnectHandoff',
  methods:[{name:'listWallets',rtype:'promise'},{name:'prepareLaunch',rtype:'promise'}]}],
  async nativePromise(plugin, method, args) {
    if (plugin !== 'NativeWalletConnectHandoff') throw Error('Unexpected plugin')
    if (method === 'listWallets') return {wallets:[{id:'test.wallet',name:'Fixture Wallet'}]}
    if (method !== 'prepareLaunch' || args.walletId !== 'test.wallet') throw Error('Unexpected launcher')
    const channel = new MessageChannel()
    channel.port1.onmessage = ({data}) => {
      if (!data.startsWith('wc:')) throw Error('Expected one pairing link')
      window.signingFixture.launches++
      channel.port1.postMessage('launched')
      channel.port1.close()
    }
    window.postMessage(args.id, location.origin, [channel.port2])
  }}
"""


def exercise(context, dist, origin, expected_origin, *, android=False, full=False, configured=True):
    print(f'Checking {origin}, configured={configured}, Android={android}', flush=True)
    page = context.new_page()
    page.set_default_timeout(90_000)
    page.on('pageerror', lambda error: print(f'{origin} page error: {error}', flush=True))
    page.add_init_script('window.signingFixture={clients:[],launches:0,seconds:240}')
    if android:
        page.add_init_script(ANDROID)

    def local_assets(route):
        url = urlsplit(route.request.url)
        if url.scheme == 'chrome-extension' and origin == f'{url.scheme}://{url.netloc}':
            return route.continue_()
        asset = dist / url.path.lstrip('/')
        if origin == f'{url.scheme}://{url.netloc}' and route.request.method == 'GET' and asset.is_file():
            if not configured and url.path == '/pdao-config.js':
                return route.fulfill(path=ROOT / 'public/pdao-config.js', content_type='text/javascript')
            return route.fulfill(path=asset, content_type=mimetypes.guess_type(asset)[0] or 'application/octet-stream')
        route.abort()

    page.route('**/*', local_assets)
    page.route_web_socket('**/*', lambda socket: socket.close())
    page.goto(origin + ENTRY, wait_until='domcontentloaded')
    methods = page.locator('.wallet-connection-options > summary')
    methods.click()
    panel = page.get_by_role('group', name='WalletConnect signing', exact=True)
    if not configured:
        expect(panel).to_have_count(0)
        assert page.evaluate('signingFixture.clients.length') == 0
        page.close()
        return

    qr = panel.get_by_role('img', name='WalletConnect pairing code for Ethereum mainnet signing')
    connect = panel.get_by_role('button', name='Connect by QR from another device')
    cancel = panel.get_by_role('button', name='Cancel signing connection')
    expect(connect).to_be_visible()
    expect(qr).to_have_count(0)
    assert page.evaluate('signingFixture.clients.length') == 0
    if android:
        panel.get_by_role('button', name='Choose an installed wallet').click()
        choice = panel.get_by_role('button', name='Connect with Fixture Wallet')
        expect(choice).to_be_visible()
        assert page.evaluate('signingFixture.clients.length + signingFixture.launches') == 0
        choice.click()
        page.wait_for_function('signingFixture.launches === 1')
        expect(qr).to_have_count(0)
    else:
        expect(panel.get_by_role('button', name='Choose an installed wallet')).to_have_count(0)
        expect(page.get_by_role('button', name='Import with WalletConnect')).to_be_visible()
        connect.click()
        if not expected_origin:
            expect(panel.get_by_role('status')).to_contain_text('over HTTPS')
            assert page.evaluate('signingFixture.clients.length') == 0
            page.close()
            return
        expect(qr).to_be_visible()
        assert qr.get_attribute('src').startswith('data:image/')

    first = page.evaluate('signingFixture.clients[0]')
    assert first['metadata']['url'] == expected_origin
    assert first['metadata']['icons'] == [expected_origin + '/icons/pdao-128.png']
    assert first['telemetryEnabled'] is False and first['requests'] == 0
    assert first['proposal']['optionalNamespaces']['eip155']['methods'] == ['eth_sendTransaction']
    if full:
        expect(cancel).to_be_focused()
        cancel.press('Enter')
    else:
        cancel.click()
    expect(panel.get_by_role('status')).to_contain_text('cancelled')
    expect(qr).to_have_count(0)
    if full:
        connect.click()
        expect(qr).to_be_visible()
        page.evaluate('signingFixture.clients[0].approve()')
        page.wait_for_function('signingFixture.clients[0].closed')
        expect(qr).to_be_visible()
        expect(page.locator('.external-wallet-card')).to_have_count(0)
        page.evaluate('signingFixture.clients[1].decline()')
        expect(panel.get_by_role('status')).to_contain_text('declined')
        page.evaluate('signingFixture.seconds = 3')
        connect.click()
        expect(panel.get_by_role('status')).to_contain_text('timed out')
        expect(qr).to_have_count(0)
        page.evaluate('signingFixture.seconds = 240; signingFixture.clients[2].approve()')
        page.wait_for_function('signingFixture.clients[2].closed')
        connect.click()
        expect(qr).to_be_visible()
        page.evaluate("location.hash='trade'")
        expect(panel).to_have_count(0)
        page.evaluate('signingFixture.clients[3].approve()')
        page.wait_for_function('signingFixture.clients[3].closed')
        page.evaluate("location.hash='wallet'")
        methods.click()
        connect.click()
        expect(qr).to_be_visible()
        page.evaluate('signingFixture.clients[4].approve()')
        card = page.locator('.external-wallet-card')
        expect(card).to_contain_text(ACCOUNT)
        page.evaluate("location.hash='trade'")
        expect(panel).to_have_count(0)
        page.evaluate("location.hash='wallet'")
        expect(card).to_contain_text(ACCOUNT)
        assert not page.evaluate('signingFixture.clients[4].closed')
        card.get_by_role('button', name='Disconnect from this app').click()
        page.wait_for_function('signingFixture.clients[4].closed')
        assert page.evaluate('signingFixture.clients.every(client => client.requests === 0)')
    page.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='pdao-signing-chooser-') as directory:
        work = Path(directory)
        dist, sdk = work / 'dist', work / 'sign-client.mjs'
        sdk.write_text(SDK)
        subprocess.run(['node', '--input-type=module', '-e', BUILD, str(dist), str(sdk)], cwd=ROOT, check=True)
        config = dist / 'pdao-config.js'
        config.write_text(config.read_text() + "\nwindow.PDAO_CONFIG={...window.PDAO_CONFIG,walletConnect:{projectId:'ab'.repeat(16)}}")
        (dist / 'manifest.json').write_text(json.dumps({'manifest_version': 3, 'name': 'Signing chooser fixture', 'version': '1'}))
        # The Vite web fixture contains an Amplify routing file. Chrome reserves this name.
        (dist / '_redirects').unlink(missing_ok=True)
        with sync_playwright() as playwright:
            expect.set_options(timeout=90_000)
            context = playwright.chromium.launch_persistent_context(work / 'profile',
                executable_path=os.getenv('PDAO_CHROMIUM'), ignore_default_args=['--disable-extensions'],
                args=['--disable-background-networking', '--disable-component-update', '--no-proxy-server',
                      '--host-resolver-rules=MAP * ~NOTFOUND', '--enable-unsafe-extension-debugging'])
            installer = context.browser.new_browser_cdp_session()
            ext_id = installer.send('Extensions.loadUnpacked', {'path': str(dist)})['id']
            exercise(context, dist, D2, D2, full=True)
            for web in ['https://main.d1yr54h1b2l04l.amplifyapp.com', 'https://wallet.example']:
                exercise(context, dist, web, web)
            exercise(context, dist, 'chrome-extension://' + ext_id, D2)
            exercise(context, dist, 'https://localhost', D2, android=True)
            exercise(context, dist, 'http://localhost:5173', D2)
            exercise(context, dist, 'http://wallet.example', None)
            exercise(context, dist, D2, None, configured=False)
            context.close()
        print('PASS Wallets signing consent, hosted and packaged origins, Android handoff, timeout and session ownership')
