"""Run with Node 24 on PATH and Python Playwright installed. PDAO_CHROMIUM can select a local browser."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


root = Path(__file__).resolve().parents[1]
build_fixture = """
import { build } from 'vite'
import { resolve } from 'node:path'
const consumer = resolve('src/SprSpend.tsx'), adapter = resolve('scripts/fixtures/spr-spend-adapter.mjs')
await build({
  logLevel: 'error',
  plugins: [{ name: 'offline-spend-fixture', enforce: 'pre', resolveId(id, importer) {
    if (id === './lib/sprHumanTransfer' && importer === consumer) return adapter
  } }],
  build: { outDir: process.argv[1], rolldownOptions: { input: 'scripts/fixtures/spr-wallet-entry.html' } },
})
"""


def run(origin, browser):
    context = browser.new_context(viewport={'width': 390, 'height': 840}, service_workers='block')
    unexpected = []

    def confined(route):
        url = urlsplit(route.request.url)
        if url.path.startswith('/spr-prover/'):
            unexpected.append(url.path)
            return route.abort()
        if url.netloc == urlsplit(origin).netloc:
            return route.continue_()
        if '/v1/spr/' in url.path or ('publicnode.com' in url.netloc and route.request.method == 'POST'
                                      and route.request.post_data_json.get('method') in ['simulateTransaction', 'sendTransaction']):
            unexpected.append(url.path)
        route.abort()

    context.route('**/*', confined)
    page = context.new_page()
    page.clock.install()
    page_errors = []
    page.on('pageerror', lambda exc: page_errors.append(str(exc)))
    page.add_init_script("window.tokenReads=0; document.addEventListener('fixture-token-read',()=>window.tokenReads++)")
    page.goto(origin + '/scripts/fixtures/spr-wallet-entry.html#wallet', wait_until='domcontentloaded', timeout=90_000)
    tools = page.locator('.wallet-local-tools')
    tools.locator('summary').click()
    passwords = [secrets.token_urlsafe(18), secrets.token_urlsafe(18)]
    for index, password in enumerate(passwords):
        tools.get_by_role('button', name='Create a new wallet').click()
        dialog = page.get_by_role('dialog')
        dialog.get_by_role('checkbox').check()
        dialog.get_by_label('Unlock passphrase').fill(password)
        dialog.get_by_role('button', name='Encrypt & save wallet').click()
        expect(tools.locator('.wallet-record')).to_have_count(index + 1)
    addresses = tools.locator('.wallet-record').evaluate_all(
        "rows => rows.map(row => row.querySelector('.wallet-record-address [dir=ltr]').textContent.trim())")
    owner, recipient = addresses
    assert owner != recipient
    toggle = page.get_by_text('Helius Privacy Rings transactions', exact=True)
    toggle.click()
    panel = page.get_by_role('region', name='Spend private SOL')
    button = lambda text: panel.get_by_role('button', name=text, exact=True)
    expect(panel.get_by_text('A verified on-device prover is required.', exact=False)).to_be_visible()
    expect(panel.get_by_role('button')).to_have_count(0)
    expect(panel.locator('input')).to_have_count(0)
    assert page.evaluate('window.tokenReads') == 0
    assert not unexpected

    def configure(**changes):
        page.evaluate('changes => Object.assign(window.spendFixture, changes)', changes)

    def reopen():
        toggle.click()
        expect(panel).to_have_count(0)
        toggle.click()
        expect(panel).to_be_visible()

    def count(kind):
        return page.evaluate("kind => spendFixture.events.filter(event => event === kind).length", kind)

    def wait_count(kind, expected):
        try:
            page.wait_for_function("([kind,n]) => spendFixture.events.filter(e => e === kind).length === n", arg=[kind, expected])
        except Exception as error:
            raise AssertionError((kind, expected, page.evaluate('spendFixture.events'), panel.get_by_role('alert').all_text_contents())) from error

    def prepare(withdrawal=False, amount='9007199254740993'):
        if withdrawal:
            panel.get_by_label('Private spend action').select_option('withdrawal')
            expect(panel.get_by_label('Registered recipient’s Solana address')).to_have_count(0)
        else:
            panel.get_by_label('Registered recipient’s Solana address').fill(recipient)
        panel.get_by_label('Amount in lamports').fill(amount)
        panel.get_by_label('Wallet passphrase to prepare review').fill(passwords[0])
        action = button('Prepare self-withdrawal review on this device' if withdrawal else 'Prepare transfer review on this device')
        expect(action).to_be_disabled()
        panel.get_by_role('checkbox', name='Load the on-device prover', exact=False).check()
        action.click()

    def simulate():
        panel.get_by_label('Passphrase to approve this spend').fill(passwords[0])
        button('Approve, sign and simulate').click()
        try:
            expect(panel.get_by_text('Signed simulation passed', exact=False)).to_be_visible()
        except AssertionError as error:
            raise AssertionError((page.evaluate('spendFixture.events'), panel.get_by_role('alert').all_text_contents())) from error
        return panel.get_by_text('Simulated signature', exact=False).locator('bdi').inner_text()

    configure(withdrawal=True, expiresIn=300_000)
    reopen()
    expect(panel.get_by_text('Private transfer is unavailable on this device.')).to_be_visible()
    expect(button('Prepare self-withdrawal review on this device')).to_be_visible()
    expect(panel.get_by_label('Registered recipient’s Solana address')).to_have_count(0)
    configure(transfer=True, withdrawal=False)
    reopen()
    expect(panel.get_by_text('Self-withdrawal is unavailable on this device.')).to_be_visible()
    expect(button('Prepare transfer review on this device')).to_be_visible()
    expect(button('Prepare self-withdrawal review on this device')).to_have_count(0)
    configure(withdrawal=True)
    reopen()
    # A rounded JS number, exponent, self recipient or transaction-like text cannot authorize a spend.
    panel.get_by_label('Registered recipient’s Solana address').fill(owner)
    panel.get_by_label('Amount in lamports').fill('1e9')
    panel.get_by_label('Wallet passphrase to prepare review').fill(passwords[0])
    panel.get_by_role('checkbox', name='Load the on-device prover', exact=False).check()
    expect(button('Prepare transfer review on this device')).to_be_disabled()
    panel.get_by_label('Amount in lamports').fill('1')
    panel.get_by_label('Wallet passphrase to prepare review').fill(passwords[0])
    panel.get_by_role('checkbox', name='Load the on-device prover', exact=False).check()
    expect(button('Prepare transfer review on this device')).to_be_disabled()
    panel.get_by_label('Registered recipient’s Solana address').fill('{"transaction":"generated input"}')
    panel.get_by_label('Wallet passphrase to prepare review').fill(passwords[0])
    panel.get_by_role('checkbox', name='Load the on-device prover', exact=False).check()
    expect(button('Prepare transfer review on this device')).to_be_disabled()
    assert page.evaluate('window.tokenReads') == 0

    configure(pause='prepare')
    prepare()
    wait_count('prepare', 1)
    panel.get_by_label('Amount in lamports').fill('321')
    page.evaluate('window.spendFixture.resume()')
    wait_count('prepare-aborted', 1)
    wait_count('close', 1)
    expect(panel.get_by_role('region', name='Spend review')).to_have_count(0)

    prepare()
    review = panel.get_by_role('region', name='Spend review')
    expect(review.get_by_text(owner, exact=True)).to_be_visible()
    expect(review.get_by_text(recipient, exact=True)).to_have_count(2)
    for value in ['9007199.254740993 SOL (9007199254740993 lamports)', '0.000000163 SOL (163 lamports)',
                  '0.0000051 SOL (5100 lamports)', '0.000000017 SOL (17 lamports)', '0.000005117 SOL (5117 lamports)']:
        expect(review.get_by_text(value, exact=True)).to_be_visible()
    expect(review.get_by_text('Public recipient tag', exact=True)).to_be_visible()
    expect(panel.get_by_label('Amount in lamports')).to_have_count(0)
    expect(button('Approve, sign and simulate')).to_be_disabled()
    expect(button('Submit reviewed transfer')).to_have_count(0)
    assert count('simulate') == count('submit') == 0
    simulated = simulate()
    assert count('submit') == 0
    button('Submit reviewed transfer').evaluate('b => { b.click(); b.click() }')
    expect(panel.get_by_text('The submission outcome is unknown.', exact=False)).to_be_visible()
    expect(panel.get_by_text(simulated, exact=True)).to_be_visible()
    assert count('simulate') == count('submit') == 1

    configure(transfer=False, withdrawal=False)
    reopen()
    expect(panel.get_by_text(simulated, exact=True)).to_be_visible()
    expect(button('Prepare transfer review on this device')).to_have_count(0)
    assert count('recover') == 0
    token_reads = page.evaluate('window.tokenReads')
    button('Check original transaction').click()
    expect(panel.get_by_text('Its outcome is still unknown.', exact=False)).to_be_visible()
    configure(outerStatus='confirmed', transfer=True, withdrawal=True)
    reopen()
    button('Check original transaction').click()
    expect(panel.get_by_text('confirmed and is awaiting finality', exact=False)).to_be_visible()
    expect(button('Prepare transfer review on this device')).to_have_count(0)
    configure(outerStatus='finalized')
    button('Check original transaction').click()
    expect(panel.get_by_text('original signed transaction finalized successfully', exact=False)).to_be_visible()
    expect(panel.get_by_text('Private recipient credit requires a separate check', exact=False)).to_be_visible()
    assert page.evaluate('window.tokenReads') == token_reads
    assert count('simulate') == count('submit') == 1

    prepare(withdrawal=True, amount='25')
    expect(review.get_by_text(owner, exact=True)).to_have_count(2)
    expect(review.get_by_text('Public withdrawal amount', exact=True)).to_be_visible()
    expect(review.get_by_text('0.000000025 SOL (25 lamports)', exact=True)).to_be_visible()
    expect(review.get_by_text('Anyone can see the SOL amount withdrawn', exact=False)).to_be_visible()
    withdrawal_signature = simulate()
    button('Submit reviewed self-withdrawal').click()
    expect(panel.get_by_text(withdrawal_signature, exact=True)).to_be_visible()
    configure(outerStatus='failed')
    button('Check original transaction').click()
    expect(panel.get_by_text('finalized with an error', exact=False)).to_be_visible()
    assert count('simulate') == count('submit') == 2

    prepare(withdrawal=True)
    expect(review).to_be_visible()
    page.clock.fast_forward(300_001)
    expect(panel.get_by_text('The spend review expired.', exact=False)).to_be_visible()
    expect(review).to_have_count(0)
    for invalidate in ['account', 'identity', 'close']:
        configure(pause='simulate')
        prepare(withdrawal=True)
        panel.get_by_label('Passphrase to approve this spend').fill(passwords[0])
        simulations = count('simulate')
        button('Approve, sign and simulate').click()
        wait_count('simulate', simulations + 1)
        if invalidate == 'account':
            panel.get_by_label('Private spend account').select_option(index=1)
        elif invalidate == 'identity':
            page.evaluate("document.dispatchEvent(new Event('fixture-owner-switch'))")
        else:
            toggle.click()
        expect(review).to_have_count(0)
        page.evaluate('window.spendFixture.resume()')
        expect(button('Submit reviewed self-withdrawal')).to_have_count(0)
        if invalidate == 'account':
            panel.get_by_label('Private spend account').select_option(index=0)
    assert count('submit') == 2
    assert not unexpected and not page_errors, (unexpected, page_errors)
    context.close()


if __name__ == '__main__':
    class QuietHandler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    with tempfile.TemporaryDirectory(prefix='spr-consent-test-') as directory:
        dist = Path(directory)
        subprocess.run(['node', '--input-type=module', '-e', build_fixture, str(dist)], cwd=root, check=True)
        with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=directory)) as server, sync_playwright() as playwright:
            Thread(target=server.serve_forever, daemon=True).start()
            browser = playwright.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM'),
                args=['--disable-background-networking', '--disable-component-update', '--no-proxy-server',
                      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
            expect.set_options(timeout=30_000)
            try:
                run(f'http://127.0.0.1:{server.server_port}', browser)
            finally:
                browser.close()
                server.shutdown()
    print('PASS · generated Wallets accounts, spend disclosure and consent, original-signature recovery, cancellation')
