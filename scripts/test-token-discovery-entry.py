"""Exercise the compiled Markets → Swap entry with read-only local fixtures."""
import argparse
from email.utils import formatdate
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from threading import Thread
from time import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def run(dist):
    mint = 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump'
    contract = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    block_hash = '0x' + 'ab' * 32
    writes = []
    entries = set()
    scenario = 'unavailable'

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
        if url.hostname in ('api.geckoterminal.com', 'api.dexscreener.com'):
            address = contract if contract in url.path.lower() else mint
            network = 'eth' if address == contract else 'solana'
            quote_token = '0x' + 'bb' * 20 if network == 'eth' else 'So11111111111111111111111111111111111111112'
            pool = '0x' + 'cc' * 20 if network == 'eth' else 'Ajx72ydLkFTh8HYjUhfjvvAxRqhf1KpAfakJMq8bu8Bu'
            headers = {'Date': formatdate(time() - (900 if scenario == 'stale' else 0), usegmt=True),
                       'Access-Control-Expose-Headers': 'Date, Age', 'Age': '900' if scenario == 'stale' else '0'}
            if url.hostname == 'api.dexscreener.com':
                if scenario in ('unavailable', 'single'):
                    return route.fulfill(json=[])
                return route.fulfill(headers=headers, json=[{'chainId': 'ethereum' if network == 'eth' else network,
                    'dexId': 'uniswap' if network == 'eth' else 'raydium', 'pairAddress': pool,
                    'baseToken': {'address': address, 'name': 'Local token', 'symbol': 'USDC'},
                    'quoteToken': {'address': quote_token, 'name': 'Pair token', 'symbol': 'USDC'},
                    'priceUsd': '8' if scenario == 'divergent' else '2.01', 'liquidity': {'usd': 2_000_000},
                    'txns': {'m5': {'buys': 3, 'sells': 7}}}])
            if '/multi/' not in url.path or scenario == 'unavailable':
                return route.fulfill(status=404, json={})
            token_id, pool_id = f'{network}_{address}', f'{network}_{pool}'
            return route.fulfill(headers=headers, json={'data': [{'id': token_id, 'type': 'token',
                'attributes': {'address': address, 'decimals': 6 if network == 'eth' else 9, 'price_usd': '2',
                               'total_reserve_in_usd': '2000000'},
                'relationships': {'top_pools': {'data': [{'id': pool_id, 'type': 'pool'}]}}}],
                'included': [{'id': pool_id, 'type': 'pool',
                    'attributes': {'address': pool, 'reserve_in_usd': '2000000', 'base_token_price_usd': '2',
                                   'quote_token_price_usd': '1', 'transactions': {'m5': {'buys': 3, 'sells': 7}}},
                    'relationships': {'base_token': {'data': {'id': token_id, 'type': 'token'}},
                        'dex': {'data': {'id': 'uniswap' if network == 'eth' else 'raydium', 'type': 'dex'}},
                        'quote_token': {'data': {'id': f'{network}_{quote_token}', 'type': 'token'}}}}]})
        if url.hostname == 'api.coingecko.com':
            return route.fulfill(json=[])
        if url.hostname == 'agents.privatedao.org':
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
                expect(prices.get_by_text('GeckoTerminal', exact=True)).to_be_visible()
                expect(prices.get_by_text('DEX Screener', exact=True)).to_be_visible()

            lookup_solana()
            for return_via_wallet in (True, False):
                panel.get_by_role('button', name='Open in Swap').click()
                expect(page.get_by_text(mint, exact=True)).to_be_visible()
                expect(page.get_by_role('button', name='Choose token to receive, Token')).to_be_visible()
                expect(page.get_by_label('Amount to trade')).to_have_value('')
                if return_via_wallet:
                    page.get_by_label('Amount to trade').fill('1.25')
                    page.get_by_role('button', name='Choose or connect a wallet').click()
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
            checks = {'verified': 'Live · cross-checked', 'single': 'Single source',
                      'divergent': 'Conflicting prices', 'stale': 'Stale prices'}
            for scenario, label in checks.items():
                page.reload(wait_until='domcontentloaded')
                panel.get_by_label('Network').select_option('ethereum')
                field.fill(contract)
                lookup.click()
                expect(prices.get_by_role('status')).to_contain_text(label)
                expect(prices.get_by_role('listitem')).to_have_count(2)
                if scenario == 'verified':
                    for row in prices.get_by_role('listitem').all():
                        expect(row).to_contain_text('Retrieved')
                        row.get_by_text('Pool details').click()
                        expect(row).to_contain_text('0x' + 'cc' * 20)
                        expect(row).to_contain_text('Pool liquidity')
                if scenario in ('divergent', 'stale'):
                    expect(prices.get_by_role('status')).to_have_text(label)
                expect(details.get_by_text('123.456789', exact=True)).to_be_visible()
            scenario = 'verified'
            page.reload(wait_until='domcontentloaded')
            page.clock.install()
            panel.get_by_label('Network').select_option('ethereum')
            field.fill(contract)
            lookup.click()
            expect(prices.get_by_role('status')).to_contain_text(checks[scenario])
            page.clock.fast_forward(360_000)
            expect(prices.get_by_role('status')).to_have_text('Stale prices')
            assert not page.evaluate('window.walletCalls'), 'Unexpected wallet request'
            assert not writes, f'Unexpected request(s): {writes}'
            assert len(entries) == 1, entries
            entry = entries.pop()
            print(json.dumps({'entry': entry, 'sha256': hashlib.sha256((dist / entry.lstrip('/')).read_bytes()).hexdigest(),
                              'viewport': '390x844', 'priceStates': list(checks.values()) + ['Price unavailable'],
                              'swapAmountOnReentry': '', 'walletRequests': 0, 'orderRequests': 0}))
            browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('dist', type=Path)
    run(parser.parse_args().dist.resolve())
