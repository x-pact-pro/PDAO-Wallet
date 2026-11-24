"""Exercise simulation failures on the compiled guest Trade screen with offline RPC and a counting signer."""
import argparse
import base64
import hashlib
import json
import mimetypes
import re
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from playwright.sync_api import expect, sync_playwright


JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
FIXTURE = Path(__file__).parent / 'fixtures/jupiter-pdao-metadata-buy.json'
ORIGIN = 'https://localhost:43825'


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


def counting_wallet(address):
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
        if (window.fixtureDeliverAfterCancel && new URL(url, location.href).origin === 'https://solana-rpc.publicnode.com' &&
            init?.body && JSON.parse(init.body).method === 'simulateTransaction') {
          window.fixtureDeliverAfterCancel = false;
          return fetch(url, {...init, signal: null});
        }
        return fetch(url, init);
      };
    })()""".replace('ACCOUNT', json.dumps(account))


def run(dist, output):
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
    entry = re.search(r'src="(/assets/index-[^"]+\.js)"', (dist / 'index.html').read_text())[1]
    report = {'result': 'incomplete', 'entry': entry,
              'entrySha256': hashlib.sha256((dist / entry[1:]).read_bytes()).hexdigest(),
              'checks': [], 'quotes': [], 'previewRequests': 0, 'simulations': [], 'executionRequests': [], 'unexpectedRpc': [], 'pageErrors': []}
    mode = 'slippage'
    held = []
    current = original
    cors = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS'}

    def fulfill_rpc(route, payload, result):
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
                return route.fulfill(content_type=mimetypes.guess_type(file.name)[0] or 'application/octet-stream', body=file.read_bytes())
        if url.hostname == 'api.jup.ag' and url.path == '/swap/v2/order' and request.method == 'GET':
            query = dict(parse_qsl(url.query))
            if 'taker' not in query:
                report['previewRequests'] += 1
                return route.fulfill(json={'inputMint': query['inputMint'], 'outputMint': query['outputMint'],
                                           'inAmount': query['amount'], 'outAmount': original['outAmount'], 'swapMode': 'ExactIn'}, headers=cors)
            report['quotes'].append(query)
            current = fixture_order(original, query['slippageBps'], len(report['quotes']), invalid_compute=mode == 'structure')
            return route.fulfill(json=current, headers=cors)
        if url.hostname == 'solana-rpc.publicnode.com' and request.method == 'POST':
            payload = request.post_data_json
            method, params = payload['method'], payload.get('params', [])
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
            else:
                report['unexpectedRpc'].append(method)
                if method in ('sendTransaction', 'sendRawTransaction'):
                    report['executionRequests'].append(method)
                return route.abort()
            return fulfill_rpc(route, payload, result)
        if url.hostname == 'api.jup.ag' and (request.method != 'GET' or url.path.endswith('/execute')):
            report['executionRequests'].append(url.path)
        return route.abort()

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--disable-background-networking', '--disable-quic'])
        context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block', reduced_motion='reduce')
        context.route('**/*', intercept)
        context.route_web_socket('**/*', lambda socket: socket.close())
        context.add_init_script(counting_wallet(original['taker']))
        page = context.new_page()
        page.on('pageerror', lambda error: report['pageErrors'].append(str(error)))
        page.set_default_timeout(60000)
        expect.set_options(timeout=20000)
        try:
            page.goto(ORIGIN + '/#wallet', wait_until='domcontentloaded', timeout=120000)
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
                raise AssertionError('Expected a pending unsigned simulateTransaction')
            fulfill_rpc(*wait_for_held(), fee_error)
            expect(alert).to_have_text('The payer has too little SOL for the network fee. This swap was not submitted.')
            expect(fresh).to_be_enabled()
            expect(change).to_have_count(0)
            expect(heading).to_have_count(0)
            expect(confirm).to_have_count(0)
            expect_draft('50')
            assert len(report['quotes']) == 7
            report['checks'].append('Pre-sign reinspection rejected, stale review discarded, same payer and 0.5% retained')

            page.evaluate('window.fixtureDeliverAfterCancel = true')
            fresh.click()
            delayed = wait_for_held()
            assert page.evaluate('window.fixtureDeliverAfterCancel') is False
            expect(alert).to_have_count(0)
            expect(change).to_have_count(0)
            desk.get_by_role('button', name='Cancel quote').click()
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
            assert not report['executionRequests'] and not report['unexpectedRpc'] and not report['pageErrors']
            report['result'] = 'pass'
        finally:
            report['visibleAlerts'] = page.get_by_role('alert').all_text_contents()
            output.write_text(json.dumps(report, indent=2) + '\n')
            browser.close()
    print(report['result'], report['checks'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    run(args.dist, args.output)
