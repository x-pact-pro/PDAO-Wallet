"""Exercise compiled Trade with offline RPC and a counting signer. --authenticated uses the signed-in fixture."""
import argparse
import base64
from contextlib import ExitStack, nullcontext
import hashlib
import json
import mimetypes
import re
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import parse_qsl, urlsplit

from playwright.sync_api import expect, sync_playwright


JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
FIXTURE = Path(__file__).parent / 'fixtures/jupiter-pdao-metadata-buy.json'
ORIGIN = 'https://localhost:43825'
PUBLIC_RPC = 'https://solana-rpc.publicnode.com'
WALLET_RPC = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com/v1/trade/solana-rpc'
SIGNED_ENTRY = '/scripts/fixtures/spr-wallet-entry.html'


def fixture_order(original, tolerance, number, *, invalid_compute=False):
    """Bind the synthetic unsigned route and the quote envelope to the same tolerance."""
    order = {**original, 'requestId': f'fixture-review-{number}'}
    if tolerance == '0':
        amounts = b''.join(int(order[key]).to_bytes(8, 'little') for key in ('inAmount', 'outAmount'))
        wire = base64.b64decode(order['transaction'])
        original_fields = amounts + int(order['slippageBps']).to_bytes(2, 'little')
        assert wire.count(original_fields) == 1
        order.update(transaction=base64.b64encode(wire.replace(original_fields, amounts + bytes(2))).decode(),
                     slippageBps=0, otherAmountThreshold=order['outAmount'])
    else:
        assert tolerance == str(order['slippageBps'])
    if invalid_compute:
        # Top-level instruction 1 is SetComputeUnitLimit in this pinned fixture.
        # Keep its program, account count, opcode and width. Zero just the limit.
        wire = base64.b64decode(order['transaction'])
        original_limit = bytes.fromhex('09 00 05 02 d2 cf 03 00')
        assert wire.count(original_limit) == 1 and wire.index(original_limit) == 487
        order['transaction'] = base64.b64encode(wire.replace(original_limit, original_limit[:4] + bytes(4))).decode()
    return order


def counting_wallet(address, rpc_endpoint=PUBLIC_RPC):
    alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    value = 0
    for char in address:
        value = value * 58 + alphabet.index(char)
    account = {'address': address, 'bytes': list(value.to_bytes(32, 'big'))}
    return """(() => {
      const {address, bytes} = ACCOUNT;
      const account = {address, publicKey: new Uint8Array(bytes), chains: ['solana:mainnet'],
        features: ['solana:signTransaction']};
      window.fixtureSignCalls = 0;
      const wallet = {version: '1.0.0', name: 'QA Solana', icon: 'data:image/svg+xml;base64,',
        chains: account.chains, accounts: [account], features: {
          'standard:connect': {version: '1.0.0', connect: async () => ({accounts: [account]})},
          'standard:events': {version: '1.0.0', on: () => () => {}},
          'solana:signTransaction': {version: '1.0.0', supportedTransactionVersions: [0, 'legacy'],
            signTransaction: async () => {window.fixtureSignCalls++; throw Error('Unexpected signing request')}}
        }};
      window.addEventListener('wallet-standard:app-ready', event => event.detail.register(wallet));
      // One late RPC test models a transport that delivers its response after cancellation.
      const fetch = window.fetch.bind(window);
      window.fetch = (url, init) => {
        if (window.fixtureDeliverAfterCancel && String(url).replace(/\\/$/, '') === RPC_ENDPOINT &&
            init?.body && JSON.parse(init.body).method === window.fixtureDeliverAfterCancel) {
          window.fixtureDeliverAfterCancel = false;
          init.signal.addEventListener('abort', () => window.fixtureObservedAbort = true, {once: true});
          return fetch(url, {...init, signal: null});
        }
        return fetch(url, init);
      };
    })()""".replace('ACCOUNT', json.dumps(account)).replace('RPC_ENDPOINT', json.dumps(rpc_endpoint))


def run(dist, output, gateway=None, extension=False):
    authenticated = gateway is not None
    fixture = json.loads(FIXTURE.read_text())
    original = fixture['order']
    rpc = fixture['rpc']
    accepted = rpc['simulateTransaction']['original']
    route_index = max(group['index'] for group in accepted['value']['innerInstructions'])
    slippage_error = {'InstructionError': [route_index, {'Custom': 6001}]}
    rejected = {'context': accepted['context'], 'value': {'err': slippage_error, 'accounts': None,
                'logs': [f'Program {JUPITER} invoke [1]', f'Program {JUPITER} failed: custom program error: 0x1771']}}
    venue = '11111111111111111111111111111111'
    downstream = {'context': accepted['context'], 'value': {**rejected['value'], 'logs': [
        f'Program {JUPITER} invoke [1]', f'Program {venue} invoke [2]',
        f'Program {venue} failed: custom program error: 0x1771', f'Program {JUPITER} failed: custom program error: 0x1771']}}
    fee_error = {'context': accepted['context'], 'value': {'err': 'InsufficientFundsForFee', 'logs': []}}
    document = SIGNED_ENTRY if authenticated else '/index.html'
    endpoint = WALLET_RPC if authenticated else PUBLIC_RPC
    entry = '/' + re.search(r'<script type="module"[^>]*src="\.?/(assets/[^"]+\.js)"', (dist / document[1:]).read_text())[1]
    report = {'result': 'incomplete', 'entry': entry, 'authenticatedFixture': authenticated,
              'entrySha256': hashlib.sha256((dist / entry[1:]).read_bytes()).hexdigest(),
              'checks': [], 'quotes': [], 'previewRequests': 0, 'simulations': [], 'executionRequests': [],
              'unexpectedRpc': [], 'pageErrors': [], 'rpcMethods': {}, 'unexpectedAuth': [], 'simulationProviders': []}
    mode = 'slippage'
    held = []
    current = original
    original_signature = '1' * 64
    cors = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS'}

    def fulfill_rpc(route, payload, result):
        if gateway and route.request.url == WALLET_RPC:
            gateway.stdin.write(json.dumps({'request': payload, 'result': result}) + '\n')
            gateway.stdin.flush()
            reply = json.loads(gateway.stdout.readline())
            assert reply['status'] == 200, (payload['method'], reply['status'])
            if payload['method'] == 'simulateTransaction':
                providers = reply['providers']
                report['simulationProviders'].append(providers)
                if result['value']['err'] is not None:
                    assert providers == ['Helius']
            return route.fulfill(body=reply['body'], content_type='application/json', headers=cors)
        return route.fulfill(json={'jsonrpc': '2.0', 'id': payload['id'], 'result': result}, headers=cors)

    def intercept(route):
        nonlocal current
        request = route.request
        url = urlsplit(request.url)
        if request.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        if request.method == 'GET' and request.url.startswith(ORIGIN + '/'):
            file = dist / (url.path.lstrip('/') or 'index.html')
            if file.is_file():
                if file.name == 'pdao-config.js' and authenticated:
                    source = file.read_text()
                    assert source.count('jupiterTradeRpc: false') == 1
                    return route.fulfill(content_type='text/javascript', body=source.replace('jupiterTradeRpc: false', 'jupiterTradeRpc: true'))
                return route.fulfill(content_type=mimetypes.guess_type(file.name)[0] or 'application/octet-stream', body=file.read_bytes())
        is_gateway = request.url == WALLET_RPC
        bearer = request.all_headers().get('authorization')
        if (is_gateway and (not authenticated or bearer != 'Bearer offline-fixture-token')) or (
                bearer and url.hostname != urlsplit(WALLET_RPC).hostname):
            report['unexpectedAuth'].append(url.hostname)
            return route.abort()
        if url.hostname == 'api.jup.ag' and url.path == '/swap/v2/order' and request.method == 'GET':
            query = dict(parse_qsl(url.query))
            if 'taker' not in query:
                report['previewRequests'] += 1
                return route.fulfill(json={'inputMint': query['inputMint'], 'outputMint': query['outputMint'],
                                           'inAmount': query['amount'], 'outAmount': original['outAmount'], 'swapMode': 'ExactIn'}, headers=cors)
            report['quotes'].append(query)
            current = fixture_order(original, query['slippageBps'], len(report['quotes']), invalid_compute=mode == 'structure')
            return route.fulfill(json=current, headers=cors)
        if (url.hostname == 'solana-rpc.publicnode.com' or is_gateway) and request.method == 'POST':
            payload = request.post_data_json
            method, params = payload['method'], payload.get('params', [])
            if authenticated and not is_gateway and method not in ('getBalance', 'getTokenAccountsByOwner'):
                report['unexpectedRpc'].append('public/' + method)
                return route.abort()
            if request.url.rstrip('/') == endpoint:
                report['rpcMethods'][method] = report['rpcMethods'].get(method, 0) + 1
            key = str(params[0]) if params else ''
            if method == 'simulateTransaction':
                assert key == current['transaction'] and base64.b64decode(key)[:65] == b'\x01' + bytes(64)
                assert not params[1].get('sigVerify', False) and params[1]['innerInstructions'] is True
                report['simulations'].append(mode)
                if mode == 'hold':
                    held.append((route, payload))
                    return
                return fulfill_rpc(route, payload, {'success': accepted, 'slippage': rejected, 'downstream': downstream}[mode])
            if method in ('getAccountInfo', 'getMinimumBalanceForRentExemption'):
                result = rpc[method].get(key, {'context': accepted['context'], 'value': None} if method == 'getAccountInfo' else 1500000)
            elif method in ('getBalance', 'getTokenAccountsByOwner'):
                result = {'context': accepted['context'], 'value': 1000000000 if method == 'getBalance' else []}
            elif method == 'getGenesisHash':
                result = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
            elif authenticated and method == 'getSignatureStatuses':
                assert params == [[original_signature], {'searchTransactionHistory': True}]
                if mode == 'hold-poll':
                    held.append((route, payload))
                    return
                result = {'context': accepted['context'], 'value': [{'confirmationStatus': 'finalized',
                          'slot': accepted['context']['slot'], 'confirmations': None, 'err': None}]}
            elif authenticated and method == 'getTransaction':
                assert key == original_signature
                if mode == 'hold-details':
                    held.append((route, payload))
                    return
                result = None
            else:
                report['unexpectedRpc'].append(method)
                if method in ('sendTransaction', 'sendRawTransaction'):
                    report['executionRequests'].append(method)
                return route.abort()
            return fulfill_rpc(route, payload, result)
        if url.hostname == 'api.jup.ag' and (request.method != 'GET' or url.path.endswith('/execute')):
            report['executionRequests'].append(url.path)
        return route.abort()

    with sync_playwright() as pw, ExitStack() as resources:
        launch = {'executable_path': '/usr/bin/google-chrome', 'args': [
            '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
            '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND']}
        viewport = {'viewport': {'width': 390, 'height': 844}, 'reduced_motion': 'reduce'}
        if extension:
            profile = resources.enter_context(TemporaryDirectory(prefix='pdao-trade-mv3-'))
            launch['args'].append('--enable-unsafe-extension-debugging')
            context = pw.chromium.launch_persistent_context(profile, **launch, **viewport, ignore_default_args=['--disable-extensions'])
            resources.callback(context.close)
            installer = context.browser.new_browser_cdp_session()
            extension_id = installer.send('Extensions.loadUnpacked', {'path': str(dist.resolve())})['id']
            installer.detach()
            assert extension_id == 'abaojepdpaahppmjjiaclbpldkccpide'
            origin = 'chrome-extension://' + extension_id
        else:
            browser = pw.chromium.launch(**launch)
            resources.callback(browser.close)
            context = browser.new_context(**viewport, service_workers='block')
            origin = ORIGIN
        context.route(re.compile('^https?://'), intercept)
        context.route_web_socket('**/*', lambda socket: socket.close())
        context.add_init_script(counting_wallet(original['taker'], endpoint))
        page = context.new_page()
        page.on('pageerror', lambda error: report['pageErrors'].append(str(error)))
        page.set_default_timeout(60000)
        expect.set_options(timeout=20000)
        try:
            page.goto(origin + document + '#wallet', wait_until='domcontentloaded', timeout=120000)
            if extension:
                digest = page.evaluate("""async path => {
                  const src = [...document.scripts].map(s => s.src).find(url => url === location.origin + path);
                  const hash = await crypto.subtle.digest('SHA-256', await (await fetch(src)).arrayBuffer());
                  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
                }""", entry)
                assert digest == report['entrySha256']
                assert page.evaluate('chrome.runtime.id') == extension_id
                report['installedExtensionId'] = extension_id
            if not authenticated:
                page.get_by_role('button', name='Explore privately without sign-in').click()
            page.get_by_role('button', name='Choose a connection').click()
            page.get_by_role('button', name=re.compile('QA Solana.*Detected')).click()
            expect(page.get_by_role('heading', name='Connected accounts')).to_be_visible()
            page.get_by_role('button', name='Open navigation', exact=True).click()
            page.locator('#wallet-navigation').get_by_role('button', name='Trade', exact=True).click()
            desk = page.get_by_role('region', name='Swap assets')
            signer = desk.get_by_role('combobox', name='Pay from')
            signer.select_option(index=1)
            signer_id = signer.input_value()
            assert signer_id.startswith('external:')
            desk.get_by_role('button', name='Choose token to receive, USDC').click()
            picker = page.get_by_role('dialog')
            picker.get_by_role('searchbox').fill(original['outputMint'])
            picker.locator('.trade-picker-select').filter(has_text=original['outputMint']).click()
            settings = desk.get_by_text('Swap settings', exact=True)
            tolerance = desk.get_by_role('combobox', name='Price tolerance')
            change = desk.get_by_role('button', name='Change price tolerance', exact=True)
            amount = desk.get_by_role('textbox', name='Amount to trade')
            review = desk.get_by_role('button', name='Review swap', exact=True)
            fresh = desk.get_by_role('button', name='Get a fresh quote', exact=True)
            confirm = desk.get_by_role('button', name='Confirm with QA Solana', exact=True)
            alert = desk.get_by_role('alert')
            heading = desk.get_by_text('Review your swap', exact=True)
            amount.fill('0.005')
            expect(desk.get_by_label('Estimated amount')).to_have_text(re.compile('[1-9]'))

            def expect_draft(bps):
                expect(signer).to_have_value(signer_id)
                expect(amount).to_have_value('0.005')
                # The setting retains its value even while its disclosure is closed.
                expect(desk.locator('details.swap-settings select')).to_have_value(bps)
                expect(desk.get_by_role('button', name='Choose token to pay, SOL')).to_be_visible()
                expect(desk.get_by_title(original['outputMint'], exact=True)).to_contain_text(original['outputMint'])

            def counts():
                return (report['previewRequests'], len(report['quotes']), len(report['simulations']),
                        page.evaluate('window.fixtureSignCalls'), len(report['executionRequests']))

            def expect_idle(before):
                # Observe past the ordinary draft's 450ms automatic price-preview debounce.
                page.wait_for_timeout(800)
                assert counts() == before, (before, counts())

            expect_draft('50')
            mode = 'structure'
            review.click()
            expect(alert).to_have_text('Wallet could not verify instruction 1 (compute settings). '
                                       'This swap was not submitted. Get a fresh quote to review the same trade.')
            expect(fresh).to_be_enabled()
            expect(change).to_have_count(0)
            expect(desk.get_by_role('button', name='Try another route', exact=True)).to_have_count(0)
            expect(confirm).to_have_count(0)
            expect(heading).to_have_count(0)
            expect(tolerance).to_be_hidden()
            expect_draft('50')
            assert counts()[1:] == (1, 0, 0, 0)
            expect_idle(counts())

            mode = 'success'
            fresh.click()
            expect(heading).to_be_visible()
            expect(confirm).to_be_enabled()
            expect(alert).to_have_count(0)
            expect_draft('50')
            assert counts()[1:] == (2, 1, 0, 0)
            first_query, retry_query = report['quotes']
            assert first_query == retry_query and 'excludeDexes' not in retry_query
            assert retry_query['excludeRouters'] == 'jupiterz,dflow,okx'
            assert retry_query['slippageBps'] == '50'
            report['checks'].append('Default 0.5% structural refusal identifies compute instruction 1 before simulation; '
                                    'manual fresh quote repeats identical Metis terms and opens review without signing')

            mode = 'slippage'
            settings.click()
            tolerance.select_option('0')
            settings.click()
            review.click()
            expect(alert).to_have_text('The simulated output fell below your minimum at 0% price tolerance (Jupiter 6001). '
                                       'Get a fresh quote. This swap was not submitted.')
            expect(fresh).to_be_enabled()
            expect(confirm).to_have_count(0)
            expect(tolerance).to_be_hidden()
            before = counts()
            change.focus()
            change.press('Enter')
            expect(tolerance).to_be_focused()
            expect_draft('0')
            expect_idle(before)
            report['checks'].append('Confirmed 6001 shortcut opens settings and focuses strict 0%; no request or signature')
            fresh.click()
            expect(fresh).to_be_enabled()
            assert len(report['quotes']) == 4 and report['quotes'][2] == report['quotes'][3]
            amount.fill('0.006')
            expect(alert).to_have_count(0)
            expect(fresh).to_have_count(0)
            expect(change).to_have_count(0)
            amount.fill('0.005')
            mode = 'downstream'
            review.click()
            expect(alert).to_contain_text('program error 6001')
            expect(change).to_have_count(0)
            expect(fresh).to_be_enabled()
            report['checks'].append('Propagated downstream 6001 preserves ordinary retry without tolerance shortcut')
            mode = 'slippage'
            fresh.click()
            expect(change).to_be_visible()
            before = counts()
            change.click()
            expect(tolerance).to_be_focused()
            tolerance.select_option('50')
            expect(fresh).to_have_count(0)
            expect(change).to_have_count(0)
            expect(confirm).to_have_count(0)
            expect_draft('50')
            expect_idle(before)
            mode = 'success'
            review.click()
            expect(confirm).to_be_enabled()
            expect(heading).to_be_visible()
            expect_draft('50')
            report['checks'].append('Only explicit Review after choosing 0.5% requests a new executable quote')

            mode = 'hold'
            confirm.click()
            expect(desk.get_by_role('button', name='Rechecking quote…')).to_be_disabled()
            expect(tolerance).to_be_disabled()
            def wait_for_held():
                for _ in range(200):
                    if held:
                        return held.pop(0)
                    page.wait_for_timeout(50)
                raise AssertionError('Expected a held Trade RPC request')
            fulfill_rpc(*wait_for_held(), fee_error)
            expect(alert).to_have_text('The payer has too little SOL for the network fee. This swap was not submitted.')
            expect(fresh).to_be_enabled()
            expect(change).to_have_count(0)
            expect(heading).to_have_count(0)
            expect(confirm).to_have_count(0)
            expect_draft('50')
            assert len(report['quotes']) == 7
            report['checks'].append('Pre-sign reinspection rejected, stale review discarded, same payer and 0.5% retained')

            page.evaluate("window.fixtureDeliverAfterCancel = 'simulateTransaction'")
            fresh.click()
            delayed = wait_for_held()
            assert page.evaluate('window.fixtureDeliverAfterCancel') is False
            expect(alert).to_have_count(0)
            expect(change).to_have_count(0)
            desk.get_by_role('button', name='Cancel quote').click()
            assert page.evaluate('window.fixtureObservedAbort')
            mode = 'success'
            review.click()
            expect(confirm).to_be_enabled()
            with page.expect_request_finished(predicate=lambda req: req == delayed[0].request):
                fulfill_rpc(*delayed, rejected)
            # Give the delivered late response a render opportunity before checking the newer review.
            page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
            expect(alert).to_have_count(0)
            expect(change).to_have_count(0)
            expect(heading).to_be_visible()
            expect(confirm).to_be_enabled()
            expect_draft('50')
            assert len(report['quotes']) == 9 and report['quotes'][6:] == [report['quotes'][6]] * 3
            assert [q['slippageBps'] for q in report['quotes']] == ['50'] * 2 + ['0'] * 4 + ['50'] * 3
            assert report['simulations'] == ['success', 'slippage', 'slippage', 'downstream', 'slippage', 'success', 'hold', 'hold', 'success']
            for query in report['quotes']:
                assert (query['taker'], query['amount'], query['inputMint'], query['outputMint']) == (
                    original['taker'], original['inAmount'], original['inputMint'], original['outputMint'])
            report['checks'].append('Delayed rejection from cancelled retry cannot replace newer review')
            settings.click()
            expect(tolerance).to_be_hidden()
            mode = 'slippage'
            confirm.click()
            expect(change).to_be_enabled()
            expect(confirm).to_have_count(0)
            before = counts()
            change.click()
            expect(tolerance).to_be_focused()
            expect_draft('50')
            tolerance.select_option('0')
            expect_draft('0')
            expect(review).to_be_enabled()
            expect(confirm).to_have_count(0)
            expect_idle(before)
            report['checks'].append('Pre-sign 6001 preserves explicit 0.5%; user can return to strict 0% without triggering any request')
            report['signCalls'] = page.evaluate('window.fixtureSignCalls')
            report['receiptStored'] = page.evaluate("localStorage.getItem('pdao-jupiter-swap-receipt-v1') !== null")
            assert report['signCalls'] == 0 and not report['receiptStored']
            if authenticated:
                assert {'getAccountInfo', 'getBalance', 'getMinimumBalanceForRentExemption', 'simulateTransaction'} <= report['rpcMethods'].keys()
                assert report['simulationProviders'].count(['Helius', 'Alchemy']) == 1
                receipt = {'signature': original_signature, 'blockhash': '1' * 32, 'lastValidBlockHeight': '1'}
                mode = 'hold-poll'
                page.evaluate("""receipt => {
                  window.fixtureObservedAbort = false;
                  window.fixtureDeliverAfterCancel = 'getSignatureStatuses';
                  const key = 'pdao-jupiter-swap-receipt-v1';
                  localStorage.setItem(key, JSON.stringify(receipt));
                  dispatchEvent(new StorageEvent('storage', {key}));
                }""", receipt)
                delayed = wait_for_held()
                mode = 'receipt'
                page.evaluate("document.dispatchEvent(new Event('fixture-owner-switch'))")
                page.wait_for_function('window.fixtureObservedAbort === true')
                details = page.get_by_role('button', name='View finalized receipt')
                expect(details).to_be_visible()
                with page.expect_request_finished(predicate=lambda req: req == delayed[0].request):
                    fulfill_rpc(*delayed, {'context': accepted['context'], 'value': [None]})
                details.click()
                retry = page.get_by_role('button', name='Retry receipt details')
                expect(retry).to_be_visible()
                mode = 'hold-details'
                page.evaluate("window.fixtureObservedAbort = false; window.fixtureDeliverAfterCancel = 'getTransaction'")
                retry.click()
                delayed = wait_for_held()
                page.evaluate("location.hash = 'wallet'")
                page.wait_for_function('window.fixtureObservedAbort === true')
                with page.expect_request_finished(predicate=lambda req: req == delayed[0].request):
                    fulfill_rpc(*delayed, None)
                assert page.evaluate("JSON.parse(localStorage.getItem('pdao-jupiter-swap-receipt-v1'))") == receipt
                report['checks'].append('Owner change aborts the original poll, receipt details use the gateway, and leaving Trade aborts the pending detail read')
            assert not report['unexpectedAuth'] and not report['executionRequests'] and not report['unexpectedRpc'] and not report['pageErrors']
            report['result'] = 'pass'
        finally:
            report['visibleAlerts'] = page.get_by_role('alert').all_text_contents()
            output.write_text(json.dumps(report, indent=2) + '\n')
    print(report['result'], report['checks'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--authenticated', action='store_true', help='Use the compiled spr-wallet-entry fixture and simulated Wallet RPC')
    mode.add_argument('--extension', action='store_true', help='Install the production MV3 build in a temporary Chrome profile')
    args = parser.parse_args()
    fixture = Path(__file__).parent / 'fixtures/jupiter-trade-rpc.mjs'
    with (subprocess.Popen(['node', fixture], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
          if args.authenticated else nullcontext()) as gateway:
        run(args.dist, args.output, gateway, args.extension)
