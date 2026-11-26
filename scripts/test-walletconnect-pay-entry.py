"""Run the bundled Payments entry using an ephemeral payer and offline Pay gateway."""
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def main():
    dist = Path(sys.argv[1]).resolve()
    evidence = Path(sys.argv[2]).resolve()
    evidence.mkdir(parents=True, exist_ok=True)
    local = '--local' in sys.argv[3:]
    success_without_reference = '--success-without-reference' in sys.argv[3:]
    token = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
    recipient = '0x' + '22' * 20
    payment = 'pay_browser_fixture'
    expiry = int(time.time()) + 1800
    approvals, submits, options, statuses, unexpected, page_errors = [], [], [], [], [], []

    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *_args):
            pass

    static = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=dist))
    Thread(target=static.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{static.server_port}'
    # The random key exists only inside this offline process. Return the address
    # and sign the fixture's reviewed message. No provider or RPC is configured.
    program = """
import { HDNodeWallet, verifyTypedData } from 'ethers';
import { createInterface } from 'node:readline';
const payer = HDNodeWallet.createRandom();
console.log(JSON.stringify([payer.address.toLowerCase(),payer.mnemonic.phrase]));
for await (const line of createInterface({input:process.stdin})) {
  const {domain,types,message,proof} = JSON.parse(line);
  delete types.EIP712Domain;
  console.log(proof ? verifyTypedData(domain,types,message,proof).toLowerCase() : await payer.signTypedData(domain,types,message));
}
"""
    signer = subprocess.Popen(['node', '--input-type=module', '-e', program],
                              cwd=Path(__file__).resolve().parents[1], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True, bufsize=1)
    address, fixture_phrase = json.loads(signer.stdout.readline())
    fixture_password = 'offline checkout fixture only'
    assert re.fullmatch('0x[0-9a-f]{40}', address)
    account = 'eip155:8453:' + address
    amount = {'unit': f'caip19/eip155:8453/erc20:{token}', 'value': '1250000',
              'display': {'assetName': 'USD Coin', 'assetSymbol': 'USDC', 'decimals': 6}}
    domain = [('name', 'string'), ('version', 'string'), ('chainId', 'uint256'), ('verifyingContract', 'address')]
    auth = [('from', 'address'), ('to', 'address'), ('value', 'uint256'), ('validAfter', 'uint256'),
            ('validBefore', 'uint256'), ('nonce', 'bytes32')]
    typed = {'primaryType': 'ReceiveWithAuthorization',
             'types': {key: [{'name': n, 'type': t} for n, t in fields]
                       for key, fields in [('EIP712Domain', domain), ('ReceiveWithAuthorization', auth)]},
             'domain': {'name': 'USD Coin', 'version': '2', 'chainId': '0x2105', 'verifyingContract': token},
             'message': {'from': address, 'to': recipient, 'value': '0x1312d0', 'validAfter': '0x0',
                         'validBefore': hex(expiry), 'nonce': '0x' + 'ab' * 32}}
    action = {'type': 'walletRpc', 'data': {'chain_id': 'eip155:8453', 'method': 'eth_signTypedData_v4',
                                            'params': [address, json.dumps(typed)]}}
    row = {'id': 'option_browser', 'account': account, 'amount': amount, 'etaS': 1, 'actions': [action]}
    info = {'status': 'requires_action', 'merchant': {'name': 'Fixture Coffee'}, 'expiresAt': expiry,
            'amount': {'unit': 'iso4217/USD', 'value': '123',
                       'display': {'assetName': 'US Dollar', 'assetSymbol': 'USD', 'decimals': 2}}}

    def wire(route):
        req = route.request
        url = urlsplit(req.url)
        if fixture_password in (req.post_data or '') or fixture_phrase in (req.post_data or ''):
            unexpected.append('Fixture unlock data left the UI')
            return route.abort()
        if req.url.startswith(origin + '/') and req.method == 'GET':
            return route.continue_()
        headers = {'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': req.headers.get('access-control-request-headers', '*')}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=headers)
        if url.hostname == 'ingest.walletconnect.org':
            unexpected.append('Pay telemetry request left the SDK')
            return route.abort()
        if url.hostname == 'api.pay.walletconnect.com':
            try:
                _, _, _, _, pid, op = url.path.split('/')
                assert pid in (payment, 'pay_restricted', 'pay_changed', 'pay_expired', 'pay_cancel')
                if req.method == 'POST' and op == 'options':
                    assert req.post_data_json == {'accounts': [account]}
                    options.append(pid)
                    capture = {'url': 'https://data-collection.walletconnect.com/ic/pay_restricted',
                               'schema': {'type': 'object', 'additionalProperties': False,
                                          'properties': {'fullName': {'type': 'string'}}, 'required': ['fullName']},
                               'fields': [{'id': 'fullName', 'name': 'Full name', 'required': True, 'fieldType': 'text'}]}
                    option = {**row, 'collectData': capture} if pid == 'pay_restricted' else row
                    return route.fulfill(json={'paymentId': pid, 'info': {**info, 'expiresAt': 1} if pid == 'pay_expired' else info,
                                               'options': [option]}, headers=headers)
                if req.method == 'POST' and op == 'fetch':
                    assert req.post_data_json['optionId'] == row['id']
                    return route.fulfill(json={'actions': [action]}, headers=headers)
                if req.method == 'POST' and op == 'confirm':
                    assert pid == payment and len(approvals) == (0 if local else 1) and not submits
                    body = req.post_data_json
                    assert body['optionId'] == row['id'] and len(body['results']) == 1
                    proof, = body['results'][0]['data']
                    assert body['results'][0]['type'] == 'walletRpc' and re.fullmatch('0x[0-9a-f]{130}', proof)
                    signer.stdin.write(json.dumps({**typed, 'proof': proof}) + '\n')
                    signer.stdin.flush()
                    assert signer.stdout.readline().strip() == address
                    if not local:
                        assert approvals[0] == proof
                    submits.append(pid)
                    if success_without_reference:
                        return route.fulfill(json={'status': 'succeeded', 'isFinal': True,
                                                   'info': None, 'pollInMs': None}, headers=headers)
                    return route.abort('connectionreset')  # Dispatched, acknowledgement lost.
                if req.method == 'GET' and op == 'status':
                    assert submits == [pid]
                    statuses.append(pid)
                    if success_without_reference:
                        return route.fulfill(json={'status': 'succeeded', 'isFinal': True}, headers=headers)
                    return route.fulfill(json={'paymentId': pid, 'status': 'succeeded', 'isFinal': True,
                                               'info': {'txId': '0x' + '99' * 32, 'optionAmount': amount}}, headers=headers)
                raise AssertionError(f'Unexpected Pay route {req.method} {op}')
            except Exception as reason:
                unexpected.append(str(reason))
        return route.abort()

    def approve(params):
        owner, payload = params
        value = json.loads(payload)
        assert owner.lower() == address and value['primaryType'] == 'ReceiveWithAuthorization'
        assert value['message']['to'].lower() == recipient and int(value['message']['value']) == 1250000
        assert int(value['message']['validBefore']) == expiry and value['domain']['verifyingContract'].lower() == token
        signer.stdin.write(json.dumps(value) + '\n')
        signer.stdin.flush()
        proof = signer.stdout.readline().strip()
        assert re.fullmatch('0x[0-9a-f]{130}', proof)
        approvals.append(proof)
        return proof

    setup = """(() => {
      let accounts = [ADDRESS], listeners = {};
      const provider = {
        on: (event, fn) => (listeners[event] ??= new Set()).add(fn),
        removeListener: (event, fn) => listeners[event]?.delete(fn),
        request: async ({method,params}) => {
          if (method === 'eth_accounts' || method === 'eth_requestAccounts') return accounts;
          if (method === 'eth_chainId') return '0x2105';
          if (method === 'eth_signTypedData_v4') return window.fixtureApproval(params);
          throw Error('Unsupported fixture provider method');
        }
      };
      window.fixtureAccount = (address) => { accounts = [address]; listeners.accountsChanged?.forEach(fn => fn(accounts)); };
      const detail = {provider,info:{uuid:'fixture-evm',name:'Fixture EVM',rdns:'fixture.invalid',icon:''}};
      window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider',{detail})));
    })()""".replace('ADDRESS', json.dumps(address))

    def nav(page, name):
        menu = page.get_by_role('button', name='Open navigation')
        if menu.is_visible():
            menu.click()
        page.locator('#wallet-navigation').get_by_role('button', name=name, exact=True).click()

    def connect(page):
        nav(page, 'Wallets')
        page.get_by_role('button', name='Choose a connection').click()
        page.get_by_role('button', name=re.compile('Fixture EVM.*Detected')).click()
        expect(page.get_by_role('heading', name='Connected accounts')).to_be_visible()

    def enter(page):
        nav(page, 'PrivatePAY')
        panel = page.get_by_role('region', name='WalletConnect Pay', exact=True)
        panel.get_by_role('button', name='WalletConnect Pay', exact=True).click()
        return panel

    def read(panel, pid):
        panel.get_by_label('Merchant payment link or ID').fill(f'https://pay.walletconnect.com/{pid}')
        panel.get_by_role('button', name='Review payment options').click()

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM') or '/opt/google/chrome/chrome',
                                         args=['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
            context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
            context.route('**/*', wire)
            context.add_init_script(setup)
            context.expose_function('fixtureApproval', approve)
            page = context.new_page()
            page.on('pageerror', lambda error: page_errors.append(str(error)[:140]))
            page.set_default_timeout(60000)
            expect.set_options(timeout=60000)
            page.goto(origin, wait_until='commit')
            page.get_by_role('button', name='Explore privately without sign-in').click()
            panel = enter(page)
            expect(panel.get_by_role('button', name='Create a PDAO wallet')).to_be_visible()
            assert not options and not approvals and not submits
            if local:
                panel.get_by_role('button', name='Restore a PDAO wallet').click()
                dialog = page.get_by_role('dialog')
                dialog.get_by_label('Recovery phrase').fill(fixture_phrase)
                dialog.get_by_label('Unlock passphrase').fill(fixture_password)
                dialog.get_by_role('button', name='Restore & encrypt').click()
                expect(dialog).to_have_count(0)
                expect(page).to_have_url(re.compile('#payments$'))
                panel.get_by_label('Payment network').select_option('8453')
            else:
                connect(page)
                panel = enter(page)
            read(panel, 'pay_expired')
            expect(panel.get_by_role('alert')).to_contain_text('expired')
            read(panel, 'pay_restricted')
            blocked = panel.get_by_text('No supported USDC payment option', exact=False).or_(panel.get_by_role('alert'))
            expect(blocked).to_be_visible()
            expect(panel.get_by_role('button', name='Sign payment authorization')).to_have_count(0)
            cancel = panel.get_by_role('button', name='Cancel review')
            if cancel.is_visible():
                cancel.click()
            read(panel, 'pay_cancel')
            panel.get_by_role('button', name='Review 1.25 USDC on Base Mainnet').click()
            panel.get_by_role('button', name='Cancel review').click()
            expect(panel.get_by_label('Merchant payment link or ID')).to_have_value('')
            assert not approvals and not submits
            read(panel, 'pay_changed')
            panel.get_by_role('button', name='Review 1.25 USDC on Base Mainnet').click()
            expect(panel.get_by_role('button', name='Sign payment authorization')).to_be_visible()
            if local:
                panel.get_by_label('Unlock paying wallet').fill(fixture_password)
                panel.get_by_label('Payment network').select_option('1')
                expect(panel.get_by_label('Unlock paying wallet')).to_have_count(0)
                panel.get_by_label('Payment network').select_option('8453')
            else:
                page.evaluate("fixtureAccount('0x' + '33'.repeat(20))")
                expect(panel.get_by_role('button', name='Sign payment authorization')).to_have_count(0)
                page.evaluate('fixtureAccount', address)
            read(panel, payment)
            expect(panel.get_by_text('1.23 USD')).to_be_visible()
            panel.get_by_role('button', name='Review 1.25 USDC on Base Mainnet').click()
            expect(panel.get_by_text(recipient, exact=True)).to_be_visible()
            panel.get_by_text('Signature details', exact=True).click()
            expect(panel.get_by_text(typed['message']['nonce'], exact=True)).to_be_visible()
            page.screenshot(path=evidence / 'authorization-review.png')
            assert not approvals and not submits
            if local:
                expect(panel.get_by_label('Unlock paying wallet')).to_have_value('')
                panel.get_by_label('Unlock paying wallet').fill('wrong synthetic passphrase')
                panel.get_by_role('button', name='Sign payment authorization').click()
                expect(panel.get_by_role('alert')).to_be_visible()
                expect(panel.get_by_label('Unlock paying wallet')).to_have_value('')
                assert not approvals and not submits
                panel.get_by_label('Unlock paying wallet').fill(fixture_password)
            panel.get_by_role('button', name='Sign payment authorization').click()
            expect(panel.get_by_role('button', name='Submit signed payment')).to_be_enabled()
            assert len(approvals) == (0 if local else 1) and not submits
            panel.get_by_role('button', name='Submit signed payment').click()
            status = panel.get_by_role('region', name='WalletConnect payment status')
            if success_without_reference:
                expect(status.get_by_role('button', name='Check payment status')).to_be_enabled()
                expect(status.get_by_role('status')).to_have_text('WalletConnect Pay reports that the payment succeeded.')
                expect(status.get_by_text('Provider transaction reference', exact=False)).to_have_count(0)
                page.screenshot(path=evidence / 'confirmed-without-reference.png')
            else:
                expect(panel.get_by_text('Payment outcome is unknown.', exact=False)).to_be_visible()
            assert submits == [payment] and not statuses
            page.reload(wait_until='commit')
            guest = page.get_by_role('button', name='Explore privately without sign-in')
            guest.or_(page.get_by_role('button', name='Open navigation')).first.wait_for(state='visible')
            if guest.is_visible():
                guest.click()
            if not local:
                connect(page)
            panel = enter(page)
            if local:
                panel.get_by_label('Payment network').select_option('8453')
            panel.get_by_text('Previous payment references', exact=True).click()
            panel.get_by_role('button', name=f'Check status for {payment}').click()
            expect(panel.get_by_text('WalletConnect Pay reports that the payment succeeded.')).to_be_visible()
            if success_without_reference:
                expect(status.get_by_text('Provider transaction reference', exact=False)).to_have_count(0)
                expect(status.get_by_text(payment, exact=True)).to_be_visible()
            else:
                expect(panel.get_by_text('0x' + '99' * 32)).to_be_visible()
            page.screenshot(path=evidence / 'reconciled-status.png')
            assert len(approvals) == (0 if local else 1) and submits == [payment] and statuses == [payment]
            assert not unexpected and not page_errors, (unexpected, page_errors)
            browser.close()
            entry = next((dist / 'assets').glob('index-*.js'))
            result = {'entry': entry.name, 'sha256': hashlib.sha256(entry.read_bytes()).hexdigest(),
                      'fixture': 'compiled guest UI and offline Pay gateway', 'payer': 'on-device vault' if local else 'EIP-6963',
                      'options': len(options), 'verifiedSignatures': 1, 'externalSigningCalls': len(approvals), 'submissions': len(submits),
                      'statusReads': len(statuses), 'additionalDataBlocked': True, 'expiredBlocked': True,
                      'signerSwitchClearedReview': True, 'cancelledBeforeSigning': True, 'reopenedAfterLostAck': not success_without_reference,
                      'confirmedAndReopenedWithoutTransactionReference': success_without_reference,
                      'telemetryRequests': 0, 'localUnlockClearedAfterError': True if local else None}
            (evidence / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
            print(json.dumps(result))
    finally:
        signer.terminate()
        signer.wait(timeout=10)
        static.shutdown()


if __name__ == '__main__':
    main()
