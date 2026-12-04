"""Exercise the compiled Markets → Swap entry with read-only local fixtures."""
import argparse
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def run(dist):
    mint = 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump'
    contract = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    block_hash = '0x' + 'ab' * 32
    writes = []
    entries = set()

    class Assets(SimpleHTTPRequestHandler):
        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Assets, directory=dist))
    origin = f'http://127.0.0.1:{server.server_port}'
    Thread(target=server.serve_forever, daemon=True).start()

    def intercept(route):
        url = urlsplit(route.request.url)
        if url.netloc == urlsplit(origin).netloc:
            if url.path.startswith('/assets/index-') and url.path.endswith('.js'):
                entries.add(url.path)
            return route.continue_()
        if route.request.method == 'POST':
            body = route.request.post_data_json or {}
            method = body.get('method')
            if method == 'getGenesisHash':
                result = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
            elif method == 'getAccountInfo' and body['params'][0] == mint:
                result = {'context': {'slot': 452}, 'value': {
                    'executable': False, 'owner': 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
                    'data': {'program': 'spl-token', 'space': 82, 'parsed': {'type': 'mint', 'info': {
                        'isInitialized': True, 'supply': '18446744073709551615', 'decimals': 9}}}}}
            elif method == 'eth_chainId':
                result = '0x1'
            elif method == 'eth_getBlockByNumber':
                result = {'number': '0xabc', 'hash': block_hash}
            elif method == 'eth_getCode':
                result = '0x1234'
            elif method == 'eth_call':
                data = body['params'][0]['data']
                words = {'0x18160ddd': 123456789, '0x313ce567': 6}
                result = '0x' + format(words.get(data, 0), '064x') if data in words or data.startswith('0xdd62ed3e') else '0x'
            else:
                writes.append(method or url.hostname)
                return route.abort()
            return route.fulfill(json={'id': body['id'], 'jsonrpc': '2.0', 'result': result})
        if url.hostname == 'api.coingecko.com':
            return route.fulfill(json=[])
        if url.hostname == 'agent.pdaowallet.com':
            return route.fulfill(json={})
        if url.hostname == 'api.jup.ag':
            writes.append(url.path)
        return route.abort()

    try:
        with sync_playwright() as runner:
            browser = runner.chromium.launch(executable_path=os.getenv('PDAO_CHROMIUM'),
                args=['--disable-background-networking', '--no-proxy-server',
                      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
            context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
            context.route('**/*', intercept)
            context.add_init_script("""window.walletCalls = [];
              window.ethereum = {request({method}) {
                window.walletCalls.push(method);
                throw new Error('Unexpected wallet request');
              }};""")
            expect.set_options(timeout=30_000)
            page = context.new_page()
            page.goto(origin + '/#markets', wait_until='domcontentloaded')
            page.get_by_role('button', name='Explore privately without sign-in').click()
            panel = page.get_by_role('region', name='Find a token by address')
            details = panel.get_by_role('article', name='Token details')
            lookup = panel.get_by_role('button', name='Look up token')
            prices = panel.get_by_role('region', name='USD market prices')

            def lookup_solana():
                panel.get_by_label('Mint address or token link').fill(mint)
                lookup.click()
                expect(details.get_by_text(mint, exact=True)).to_be_visible()
                expect(details.get_by_text('18446744073.709551615', exact=True)).to_be_visible()
                expect(prices.get_by_role('status')).to_have_text('Price unavailable')
                expect(prices.get_by_text('Jupiter', exact=True)).to_be_visible()

            lookup_solana()
            for return_via_wallet in (True, False):
                panel.get_by_role('button', name='Open in Swap').click()
                expect(page.get_by_text(mint, exact=True)).to_be_visible()
                expect(page.get_by_role('button', name='Choose token to receive, Token')).to_be_visible()
                expect(page.get_by_label('Amount to trade')).to_have_value('')
                if return_via_wallet:
                    page.get_by_label('Amount to trade').fill('1.25')
                    page.get_by_role('button', name='Connect another wallet').click()
                page.locator('nav.mobile-tabs').get_by_role('button', name='Markets').click()
                if return_via_wallet:
                    lookup_solana()

            panel.get_by_label('Network').select_option('ethereum')
            field = panel.get_by_label('Contract address')
            field.fill(mint)
            lookup.click()
            expect(panel.get_by_text('Enter a valid public Ethereum address.')).to_be_visible()
            field.fill(contract)
            lookup.click()
            expect(details.get_by_text('123.456789', exact=True)).to_be_visible()
            expect(prices.get_by_role('status')).to_have_text('Price unavailable')
            expect(details.get_by_role('button', name='Open in Swap')).to_have_count(0)
            expect(prices.get_by_text('LI.FI', exact=True)).to_be_visible()
            assert not page.evaluate('window.walletCalls'), 'Unexpected wallet request'
            assert not writes, f'Unexpected request(s): {writes}'
            assert len(entries) == 1, entries
            entry = entries.pop()
            print(json.dumps({'entry': entry, 'sha256': hashlib.sha256((dist / entry.lstrip('/')).read_bytes()).hexdigest(),
                              'viewport': '390x844', 'priceStates': ['Price unavailable'],
                              'swapAmountOnReentry': '', 'walletRequests': 0, 'orderRequests': 0}))
            browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('dist', type=Path)
    run(parser.parse_args().dist.resolve())
