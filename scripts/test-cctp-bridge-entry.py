"""Exercise both native USDC bridge directions through the compiled Wallet with isolated RPC peers."""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


class Assets(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def button(container, name):
    return container.get_by_role('button', name=name, exact=True)


def navigate(page, name):
    page.locator('#wallet-navigation, .wallet-entry-guest, button[aria-label="Open navigation"]').first.wait_for(state='attached')
    guest = button(page, 'Explore privately without sign-in')
    if guest.is_visible():
        guest.click()
    menu = button(page, 'Open navigation')
    if menu.is_visible():
        menu.click()
    button(page.locator('#wallet-navigation'), name).click()


def open_desk(page):
    navigate(page, 'Trade')
    button(page, 'Bridge USDC').click()
    panel = page.get_by_role('region', name='Bridge native USDC')
    expect(panel).to_be_visible()
    return panel


def import_wallet(page, address, password):
    navigate(page, 'Wallets')
    local = page.locator('.wallet-local-tools')
    local.locator('summary').click()
    button(local, 'Import recovery phrase').click()
    dialog = page.get_by_role('dialog')
    dialog.get_by_label('Recovery phrase').fill(' '.join(['abandon'] * 11 + ['about']))
    dialog.get_by_label('Unlock passphrase').fill(password)
    button(dialog, 'Restore & encrypt').click()
    expect(local.get_by_text(address, exact=True)).to_be_visible()


def fixture_process(wallet, out):
    build = """import {build} from 'vite';
      await build({configFile:false,publicDir:false,logLevel:'error',build:{
        ssr:'scripts/fixtures/cctp-bridge-rpc.ts',target:'esnext',outDir:process.argv[1],emptyOutDir:true,minify:false}});"""
    node = shutil.which('node')
    subprocess.run([node, '--input-type=module', '-e', build, str(out)], check=True, cwd=wallet)
    proc = subprocess.Popen([node, '--permission', f'--allow-fs-read={wallet}', str(out/'cctp-bridge-rpc.js')],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env={'TZ': 'UTC'})
    assert json.loads(proc.stdout.readline()) == {'ready': True}
    return proc


def run_fixture(dist, origin, proc):
    errors = []
    password = 'test-only device vault'
    entries = []

    def peer(message):
        proc.stdin.write(json.dumps(message) + '\n')
        proc.stdin.flush()
        return json.loads(proc.stdout.readline())

    def intercept(route):
        req = route.request
        url = urlsplit(req.url)
        if req.url.startswith(origin + '/') and req.method == 'GET':
            return route.continue_()
        if url.hostname == 'iris-api.circle.com' and req.method == 'GET':
            reply = peer({'route': url.path + ('?' + url.query if url.query else '')})
        elif req.method == 'POST' and url.hostname in {
            'eth-mainnet.g.alchemy.com', 'ethereum-rpc.publicnode.com', 'solana-rpc.publicnode.com', 'api.mainnet-beta.solana.com',
        }:
            reply = peer({'body': req.post_data_json})
        else:
            return route.abort()
        if 'fixtureError' in reply:
            if reply['fixtureError'] != 'The fixture disconnected Iris.':
                errors.append(reply['fixtureError'])
            return route.fulfill(status=503, json=reply)
        return route.fulfill(status=200, json=reply)

    def journal(page):
        return page.evaluate("""() => {
          const key = Object.keys(localStorage).find(k => k.startsWith('pdao-cctp-usdc-v1/'));
          return key ? {key, row: JSON.parse(localStorage[key])} : null;
        }""")

    def settled(panel):
        expect(panel).to_have_attribute('aria-busy', 'false')

    def click(panel, label, error_ok=False):
        print(label, file=sys.stderr, flush=True)
        button(panel, label).click()
        settled(panel)
        if not error_ok and panel.get_by_role('alert').count():
            raise AssertionError(f'{label} failed. {panel.get_by_role("alert").inner_text()}')

    def sign(panel, label):
        panel.get_by_label('Unlock local wallet for this step').fill(password)
        click(panel, label)

    network = {'ethereum': 'Ethereum Mainnet', 'solana': 'Solana Mainnet'}
    with sync_playwright() as play:
        browser = play.chromium.launch(executable_path=os.getenv('PDAO_CHROMIUM') or shutil.which('google-chrome'),
            args=['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])

        def new_page_context():
            context = browser.new_context(service_workers='block', viewport={'width': 1200, 'height': 900})
            context.set_default_timeout(90000)
            context.route(re.compile(r'^(?!' + re.escape(origin + '/') + ').+'), intercept)
            page = context.new_page()
            page.on('pageerror', lambda error: print(f'Browser exception: {error}', file=sys.stderr, flush=True))
            page.goto(origin, wait_until='domcontentloaded')
            button(page, 'Explore privately without sign-in').click()
            return context, page

        expect.set_options(timeout=90000)
        for source, destination in [('ethereum', 'solana'), ('solana', 'ethereum')]:
            print(f'{source} → {destination}', file=sys.stderr, flush=True)
            accounts = peer({'command': 'reset', 'direction': source})
            context, page = new_page_context()
            import_wallet(page, accounts['edOwner'], password)
            panel = open_desk(page)
            panel.get_by_label('Route').select_option(source)
            panel.get_by_label('Amount (USDC)').fill('1')
            for label in [network[source]+' source payer', network[destination]+' destination payer', network[destination]+' registered recipient']:
                panel.get_by_label(label).select_option(index=1)
            peer({'command': 'destination-unfunded'})
            click(panel, 'Review source transaction', error_ok=True)
            expect(panel.get_by_role('alert')).to_be_visible()
            first_error = panel.get_by_role('alert').inner_text()
            assert 'Insufficient SOL' in first_error if destination == 'solana' else 'gas headroom' in first_error, first_error
            assert not journal(page)
            assert peer({'command': 'stats'})['ethereumTransactions'] == peer({'command': 'stats'})['solanaTransactions'] == 0
            peer({'command': 'destination-funded'})
            click(panel, 'Review source transaction')
            expect(panel.get_by_text('0.99999 USDC', exact=True)).to_be_visible()
            if source == 'ethereum':
                sign(panel, 'Sign exact USDC approval')
                click(panel, 'Check finalized transaction')
                assert journal(page)['row']['phase'] == 'burn'
                page.reload(wait_until='domcontentloaded')
                panel = open_desk(page)
                panel.get_by_label(network[source]+' source payer').select_option(index=1)
                expect(panel.get_by_label(network[destination]+' destination payer')).not_to_have_value('')
                click(panel, 'Review source transaction')
            # A destination that loses funding after review must prevent the source burn handoff.
            peer({'command': 'destination-unfunded'})
            panel.get_by_label('Unlock local wallet for this step').fill(password)
            click(panel, 'Sign source burn', error_ok=True)
            expect(panel.get_by_role('alert')).to_be_visible()
            stats = peer({'command': 'stats'})
            assert stats['ethereumTransactions'] == (1 if source == 'ethereum' else 0) and stats['solanaTransactions'] == 0
            peer({'command': 'destination-funded'})
            click(panel, 'Review source transaction')
            sign(panel, 'Sign source burn')
            click(panel, 'Check finalized transaction')
            original = journal(page)['row']
            assert original['phase'] == 'attestation' and len(original['sourceMessage']) == 754
            peer({'command': 'offline'})
            click(panel, 'Check Circle attestation', error_ok=True)
            expect(panel.get_by_role('alert')).to_contain_text('503')
            page.reload(wait_until='domcontentloaded')
            panel = open_desk(page)
            assert journal(page)['row']['sourceReference'] == original['sourceReference']
            peer({'command': 'online'})
            click(panel, 'Check Circle attestation')
            expect(panel.get_by_role('status')).to_contain_text('0.999993 USDC')
            # A second device has only the original public transfer record and never receives a signer.
            observer_record = journal(page)
            before = peer({'command': 'stats'})
            click(panel, 'Review destination receive')
            sign(panel, 'Sign destination receive')
            click(panel, 'Check finalized transaction')
            expect(panel.get_by_role('heading', name='Delivered', exact=True)).to_be_visible()
            delivered = journal(page)['row']
            assert delivered['deliveredReceipt']['receiveUnits'] == '999993'
            assert delivered['sourceReference'] == original['sourceReference'] and delivered['destinationReference']
            page.reload(wait_until='domcontentloaded')
            panel = open_desk(page)
            expect(panel.get_by_role('heading', name='Saved destination receipt')).to_be_visible()
            click(panel, 'Verify saved destination receipt')
            expect(panel.get_by_role('heading', name='Delivered', exact=True)).to_be_visible()
            observer, observer_page = new_page_context()
            observer_page.evaluate("({key, row}) => localStorage.setItem(key, JSON.stringify(row))", observer_record)
            observer_panel = open_desk(observer_page)
            observer_panel.locator('.cctp-relayer-recovery summary').click()
            observer_panel.get_by_label(network[destination]+' destination '+('signature' if destination == 'solana' else 'hash')).fill(delivered['destinationReference'])
            click(observer_panel, 'Verify relayer receipt')
            expect(observer_panel.get_by_role('heading', name='Delivered', exact=True)).to_be_visible()
            assert journal(observer_page)['row']['deliveredReceipt'] == delivered['deliveredReceipt']
            final = peer({'command': 'stats'})
            assert final['ethereumTransactions'] == (2 if source == 'ethereum' else 1)
            assert final['solanaTransactions'] == 1 and final['irisReads'] > before['irisReads']
            entries.append({'source': source, 'destination': destination, 'amountUnits': original['intent']['amountUnits'],
                'maxFeeUnits': original['intent']['maxFeeUnits'], 'minimumReceiveUnits': original['intent']['minimumReceiveUnits'],
                'fixtureSourceReference': original['sourceReference'], 'fixtureDestinationReference': delivered['destinationReference'],
                'verifiedNetUnits': delivered['deliveredReceipt']['receiveUnits'], 'destinationFundingError': first_error,
                'burnBlockedOnFundingLossAfterReview': True, 'originalBurnRecoveredAfterIrisOutage': True,
                'savedReceiptReverified': True, 'relayerReceiptVerifiedWithoutSigner': True, **final})
            observer.close()
            context.close()
        browser.close()
    # Wallet homepage requests additional portfolio methods as soon as a device wallet is imported.
    relevant = [e for e in errors if not e.startswith('Unexpected offline RPC getTokenAccountsByOwner')]
    assert not relevant, relevant
    entry = re.search(r'<script[^>]+src="/(assets/index-[^"]+\.js)"', (dist/'index.html').read_text()).group(1)
    entry_bytes = (dist/entry).read_bytes()
    return {'fixture': 'Compiled Wallet, real locally encrypted fixture wallet, local Ethereum/Solana RPC and Circle peers',
        'nodePeerNetworkPermission': False, 'compiledEntry': entry, 'entryBytes': len(entry_bytes),
        'entrySha256': hashlib.sha256(entry_bytes).hexdigest(), 'cases': entries}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('dist', type=Path)
    args = parser.parse_args()
    wallet = Path(__file__).resolve().parents[1]
    cache = wallet/'node_modules/.cache'
    cache.mkdir(exist_ok=True)
    dist = args.dist.resolve()
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Assets, directory=dist))
    Thread(target=server.serve_forever, daemon=True).start()
    with TemporaryDirectory(dir=cache) as tmp:
        proc = fixture_process(wallet, Path(tmp))
        try:
            print(json.dumps(run_fixture(dist, f'http://127.0.0.1:{server.server_port}', proc), indent=2))
        finally:
            proc.stdin.close()
            proc.wait(timeout=10)
            server.shutdown()
            server.server_close()
