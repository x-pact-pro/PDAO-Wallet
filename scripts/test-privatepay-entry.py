"""Offline compiled PrivatePAY service picker, receipt recovery or owner-authorized balance reads."""
import argparse
import base64
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
from threading import Thread
import time
from urllib.parse import parse_qs, quote, urlsplit

from nacl.signing import VerifyKey
from playwright.sync_api import expect, sync_playwright


exchange = 'https://agent.pdaowallet.com'
legacy_exchange = 'https://agents.privatedao.org'
service_link = '#payments?rail=privatepay&service=privatepay.x402'
resource = legacy_exchange + '/services/privatepay-x402'
network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
# Public BIP39 test vectors, restored through Wallets into the disposable browser profile.
buyer_phrase = ' '.join(['abandon'] * 11 + ['about'])
payer = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
verify_key = VerifyKey(bytes.fromhex('f036276246a75b9de3349ed42b15e232f6518fc20f5fcd4f1d64e81f9bd258f7'))
merchant_phrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
balance_merchant = 'BLeUXTx9thHGT7VJUtF9vHEmfMDgW1nnKZ9UVer2CoLX'
password = 'fixture passphrase only'
merchant = '2HTciirCEfeJeikeHgCTXdfVe1zpoD3ackfU7DrPCL8S'
provider = 'privatedao-agent-exchange'
amount = '1250000'
nonce = '0beac409-de97-4922-90e2-15974b8fc8bb'
payment_id = 'a' * 64
reference = 'privatepay:' + 'b' * 32


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'))


request_id = 'pp_' + hashlib.sha256(canonical({
    'resource': resource, 'providerId': provider, 'amount': amount, 'nonce': nonce,
}).encode()).hexdigest()[:32]


def legacy_record(wallet_id, account_scope):
    owner = {'accountScope': account_scope, 'walletId': wallet_id, 'payer': payer}
    storage_key = 'pdao-privatepay:v1:' + quote(canonical(owner), safe='')
    created = int(time.time() * 1000) - 600_000
    return storage_key, {'attempt': {
        'version': 1, 'owner': owner, 'nonce': nonce,
        'intent': {'resource': resource, 'providerId': provider, 'amount': amount, 'recipient': merchant},
        'createdAt': created, 'reviewExpiresAt': created + 300_000,
        'requestId': request_id, 'paymentId': payment_id, 'submitted': True,
    }}


def recovered_record(page, scope):
    key = canonical({'accountScope': scope, 'payer': payer})
    return page.evaluate("""key => new Promise((resolve, reject) => {
        const open = indexedDB.open('pdao-privatepay-recovery', 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            const read = db.transaction('checkouts', 'readonly').objectStore('checkouts').get(key);
            read.onsuccess = () => { db.close(); resolve(read.result ? JSON.parse(read.result) : null); };
            read.onerror = () => { db.close(); reject(read.error); };
        };
    })""", key)


class QuietAssets(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


class ExchangeFixture:
    def __init__(self, origin):
        self.origin = origin
        self.treasury = merchant
        self.cors = {'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, OPTIONS',
                     'access-control-allow-headers': 'Accept, Authorization'}
        self.rail = (503, False)
        self.rail_reads = []
        self.allow_status = False
        self.status_messages = []
        self.violations = []

    def intercept(self, route):
        try:
            self.serve(route)
        except Exception as error:
            self.violations.append(str(error) or type(error).__name__)
            route.abort()
            raise

    def serve(self, route):
        req = route.request
        if req.url.startswith(self.origin + '/') and req.method == 'GET':
            return route.continue_()
        url = urlsplit(req.url)
        assert not re.search(r'"method"\s*:\s*"(sendTransaction|sendRawTransaction|eth_send\w+)"', req.post_data or ''), 'Transaction dispatch attempted'
        assert 'payment-signature' not in req.headers, 'Unexpected payment proof'
        if not req.url.startswith(exchange + '/'):
            if url.hostname in {'payments.magicblock.app', 'pay.walletconnect.com'}:
                raise AssertionError('Unexpected merchant checkout request')
            return route.abort()
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=self.cors)
        assert req.method == 'GET' and not req.post_data, f'Unexpected Exchange {req.method} {url.path}'
        if url.path == '/api/privatepay/x402/status':
            assert self.allow_status and not self.status_messages, 'Unexpected or duplicate status read'
            assert parse_qs(url.query, strict_parsing=True) == {'request_id': [request_id], 'payment_id': [payment_id]}
            scheme, proof = req.headers['authorization'].split(' ', 1)
            account, issued, signature = proof.split('.')
            assert scheme == 'PrivatePAY-Status' and account == payer and re.fullmatch(r'[0-9]{10}', issued)
            assert abs(int(time.time()) - int(issued)) < 300, 'Stale status authorization'
            message = (f'PrivateDAO PrivatePAY status v1\norigin={legacy_exchange}\npayer={payer}\nrequest_id={request_id}'
                       f'\npayment_id={payment_id}\nissued_at={issued}').encode()
            verify_key.verify(message, base64.b64decode(signature, validate=True))
            self.status_messages.append(hashlib.sha256(message).hexdigest())
            return route.fulfill(headers=self.cors, json={
                'version': 1, 'read_only': True, 'request_id': request_id, 'payment_id': payment_id, 'payer': payer,
                'resource': resource, 'provider_id': provider, 'amount_base_units': amount, 'asset': mint,
                'network': network, 'payTo': merchant, 'status': 'paid', 'reference': reference,
            })
        assert not url.path.startswith('/api/privatepay/x402'), 'Unexpected standalone checkout request'
        if url.path == '/api/services':
            terms = {'status': 'Mainnet Live', 'price': 0.5, 'currency': 'USDC',
                     'payment_network': 'solana-mainnet-beta', 'privatepay_x402_available': True}
            return route.fulfill(headers=self.cors, json={'services': [
                dict(terms, id='verify.deep', title='Deep verification'),
                dict(terms, id='verify.basic', title='Basic verification', price=0, free=True, privatepay_x402_available=False),
                dict(terms, id='external.example'), dict(terms, id='privatepay.x402'),
                dict(terms, id='fixture.other-rail', payment_network='base-mainnet'),
                dict(terms, id='fixture.no-privatepay', privatepay_x402_available=False),
            ]})
        if url.path == '/api/jobs/privatepay/idempotency':
            return route.fulfill(status=404, json={}, headers=self.cors)
        if url.path in {'/api/privatepay/status', '/api/privatepay/route-audit'}:
            assert not url.query and 'authorization' not in req.headers
            if url.path.endswith('/status'):
                status, ready = self.rail
                self.rail_reads.append(self.rail)
                return route.fulfill(status=status, headers=self.cors, json={'enabled': True, 'operational': ready})
            return route.fulfill(headers=self.cors, json={'read_only': True, 'asset': mint, 'treasury': self.treasury,
                                 'privatepay_x402_pay_to': self.treasury, 'merchant_pay_to_matches_treasury': True})
        return route.abort()


class BalanceFixture(ExchangeFixture):
    amounts = {payer: ('1234567', '1.234567'), balance_merchant: ('9876543', '9.876543')}

    def __init__(self, origin):
        super().__init__(origin)
        self.treasury = balance_merchant
        self.rail = (200, True)
        self.selected = None
        self.allow_read = False
        self.challenge_response = 'valid'
        self.challenge_requests = []
        self.challenges = {}
        self.verified = {}
        self.treasury_reads = 0

    def serve(self, route):
        req = route.request
        url = urlsplit(req.url)
        if not req.url.startswith(exchange + '/api/privatepay/'):
            return super().serve(route)
        path = url.path.removeprefix('/api/privatepay/')
        if path == 'route-audit' and req.method == 'GET':
            self.treasury_reads += 1
        if path not in {'private-auth-challenge', 'private-balance'}:
            assert not path.startswith('x402'), 'A balance read requested a checkout or receipt'
            return super().serve(route)
        cors = {**self.cors, 'access-control-allow-methods': 'GET, POST, OPTIONS',
                'access-control-allow-headers': 'Accept, Content-Type'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        assert not {'authorization', 'cookie', 'payment-signature', 'referer'} & req.all_headers().keys()
        wallet = self.selected
        assert wallet in self.amounts, 'Protected balance requested without selecting a fixture owner'
        if path == 'private-auth-challenge':
            assert req.method == 'GET' and not req.post_data and parse_qs(url.query) == {'wallet': [wallet]}
            self.challenge_requests.append((wallet, self.challenge_response))
            if self.challenge_response == 'unavailable':
                return route.fulfill(status=503, headers=cors, json={})
            assert wallet not in self.challenges
            message = f'Login to Query Filtering Service\nTimestamp: {int(time.time())}\nUser: {wallet}'
            if self.challenge_response == 'mock':
                message = 'MOCK: ' + message
            else:
                self.challenges[wallet] = message
            return route.fulfill(headers=cors, json={
                'wallet': wallet, 'cluster': 'mainnet-private', 'message': message, 'challenge': message,
                'expires_at': None, 'authorization_purpose': 'read_shielded_balance',
                'requires_wallet_message_signature': True, 'payment_requires_separate_transaction_signature': True,
            })
        assert req.method == 'POST' and not url.query and self.allow_read and wallet not in self.verified
        body = req.post_data_json
        assert set(body) == {'wallet', 'challenge', 'signature'} and body['wallet'] == wallet
        assert body['challenge'] == self.challenges[wallet]
        # Decode the selected address itself to verify the signature independently of the Wallet vault.
        number = 0
        for char in wallet:
            number = number * 58 + '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.index(char)
        message = body['challenge'].encode()
        VerifyKey(number.to_bytes(32, 'big')).verify(message, base64.b64decode(body['signature'], validate=True))
        self.verified[wallet] = hashlib.sha256(message).hexdigest()
        units, formatted = self.amounts[wallet]
        return route.fulfill(headers=cors, json={
            'authenticated': True, 'wallet': wallet, 'mint': mint, 'cluster': 'mainnet-private', 'location': 'ephemeral',
            'source': 'magicblock_wallet_authorized_private_balance', 'payment_requires_separate_transaction_signature': True,
            'amount_base_units': units, 'amount_usdc': formatted,
        })


def button(panel, name):
    return panel.get_by_role('button', name=name, exact=True)


def enter(page, url, signed_in):
    page.goto(url, wait_until='domcontentloaded', timeout=90000)
    if signed_in:
        expect(page.locator('.account-button')).to_contain_text('Fixture account')
    else:
        guest = button(page, 'Explore privately without sign-in')
        guest.or_(button(page, 'Open navigation')).first.wait_for(state='visible')
        if guest.is_visible():
            guest.click()


def nav(page, name):
    menu = button(page, 'Open navigation')
    if menu.is_visible():
        menu.click()
    button(page.locator('#wallet-navigation'), name).click()


def open_picker(page, url, args):
    enter(page, url + (service_link if args.fragment else ''), args.signed_in)
    if args.fragment:
        expect(page).to_have_url(url + service_link)
    else:
        nav(page, 'PrivatePAY')
    expect(page.get_by_role('heading', name='Private payments', level=2, exact=True)).to_be_visible()
    services = page.get_by_label('Agent Exchange service')
    expect(services).to_have_value('')
    expect(services.locator('option:checked')).to_have_text('Choose a service')
    expect(services.locator('option')).to_have_count(3)
    assert set(services.locator('option').evaluate_all('options => options.map(o => o.value)')) == {'', 'verify.deep', 'verify.basic'}
    expect(page.get_by_role('region', name='External service payment')).to_be_visible()
    expect(page.get_by_label('Requested amount (USDC)')).to_have_count(0)
    for action in ('Request exact quote', 'Prepare reviewed checkout', 'Sign & verify payment', 'Confirm payment & settle'):
        expect(button(page, action)).to_have_count(0)
    return services


def check_pending(page, wallet_id):
    expect(page.get_by_label('Paying wallet')).to_have_value(wallet_id)
    receipt = page.locator('.quote-result').filter(has=page.get_by_text('Previous PrivatePAY checkout', exact=True))
    for text in ('1.250000 USDC', resource, merchant, provider, request_id, payment_id):
        expect(receipt.get_by_text(text, exact=True)).to_be_visible()
    expect(receipt).to_contain_text('Settlement is unresolved.')
    expect(button(receipt, 'Close previous checkout')).to_be_disabled()
    expect(button(receipt, 'Sign to check payment status')).to_be_disabled()
    return receipt


def restore_wallet(page, phrase, address):
    tools = page.locator('.wallet-local-tools')
    if not tools.evaluate('details => details.open'):
        tools.locator('summary').click()
    button(tools, 'Import recovery phrase').click()
    dialog = page.get_by_role('dialog')
    dialog.get_by_label('Recovery phrase').fill(phrase)
    dialog.get_by_label('Unlock passphrase').fill(password)
    button(dialog, 'Restore & encrypt').click()
    expect(tools.get_by_text(address, exact=True)).to_be_visible()


def exercise(context, url, args, fixture, signature_hashes):
    page = context.new_page()
    open_picker(page, url, args)
    expect(page.get_by_label('Paying wallet')).to_have_value('')
    previous = 'Previous PrivatePAY checkout'
    expect(page.get_by_text(previous, exact=True)).to_have_count(0)
    expect(button(page, 'View previous checkout')).to_have_count(0)
    button(page, 'Open wallets').click()
    restore_wallet(page, buyer_phrase, payer)
    nav(page, 'PrivatePAY')
    paying_wallet = page.get_by_label('Paying wallet')
    expect(paying_wallet).to_have_value(re.compile(r'^local:.+'))
    wallet_id = paying_wallet.input_value()
    scope = 'auth0:auth0|fixture-one' if args.signed_in else 'anonymous'
    old_key, record = legacy_record(wallet_id, scope)
    page.evaluate('([key, record]) => sessionStorage.setItem(key, JSON.stringify(record))', [old_key, record])
    open_picker(page, url, args)
    check_pending(page, wallet_id)
    assert page.evaluate('key => sessionStorage.getItem(key)', old_key) is None, 'Legacy record was not migrated'
    assert recovered_record(page, scope) == record, 'Migration changed the original checkout'
    if args.signed_in:
        page.evaluate("document.dispatchEvent(new Event('fixture-owner-switch'))")
        expect(page.get_by_text(previous, exact=True)).to_have_count(0)
        expect(paying_wallet).to_have_value(wallet_id)
    page.close()

    # A different tab has no old sessionStorage. Recovery must use the migrated durable checkout.
    page = context.new_page()
    services = open_picker(page, url, args)
    receipt = check_pending(page, wallet_id)
    services.select_option('verify.basic')
    expect(button(page, 'Run free service')).to_be_visible()
    expect(receipt).to_have_count(0)
    expect(button(page, 'View previous checkout')).to_be_visible()
    services.select_option('verify.deep')
    method = page.get_by_label('Pay with')
    expect(method).to_have_value('privatepay')
    checkout = page.get_by_role('region', name='Job-specific PrivatePAY checkout')
    expect(checkout).to_contain_text('Deep verification')
    expect(checkout).to_contain_text('HTTP 404')
    method.select_option('direct')
    expect(checkout).to_have_count(0)
    expect(button(page, 'Create exact quote')).to_be_visible()
    method.select_option('privatepay')
    expect(checkout).to_be_visible()
    expect(button(checkout, 'Create private job quote')).to_have_count(0)
    for control in ('Sign to check payment status', 'Close previous checkout'):
        expect(button(page, control)).to_have_count(0)
    expect(receipt).to_have_count(0)
    button(page, 'View previous checkout').click()
    expect(services).to_have_value('')
    expect(checkout).to_have_count(0)
    check_pending(page, wallet_id)

    expect(page.get_by_text('PrivatePAY status unavailable', exact=True)).to_be_visible()
    retry = button(page, 'Retry PrivatePAY rail status')
    prior_reads = len(fixture.rail_reads)
    for ready in (False, True):
        fixture.rail = (200, ready)
        with page.expect_response(lambda res: res.url == exchange + '/api/privatepay/status' and res.status == 200):
            retry.click()
        if not ready:
            expect(retry).to_be_enabled()
    expect(page.get_by_text('PrivatePAY rail ready', exact=True)).to_be_visible()
    assert fixture.rail_reads[prior_reads:] == [(200, False), (200, True)]
    check_pending(page, wallet_id)
    assert not fixture.status_messages and not signature_hashes and not fixture.violations
    receipt.get_by_label('Unlock local wallet').fill(password)
    fixture.allow_status = True
    button(receipt, 'Sign to check payment status').click()
    expect(receipt.get_by_text('Receipt verified with the original payer', exact=True)).to_be_visible()
    fixture.allow_status = False
    expect(receipt.get_by_text(reference, exact=True)).to_be_visible()
    expect(receipt).to_contain_text('Service fulfillment is unconfirmed.')
    recovered = recovered_record(page, scope)
    expected_recovered = {'attempt': {
        **record['attempt'], 'origin': legacy_exchange, 'settlementReference': reference,
    }}
    assert recovered == expected_recovered, {'actual': recovered, 'expected': expected_recovered}
    button(receipt, 'Close previous checkout').click()
    expect(receipt).to_have_count(0)
    assert recovered_record(page, scope) is None
    page.close()
    page = context.new_page()
    open_picker(page, url, args)
    expect(page.get_by_label('Paying wallet')).to_have_value(wallet_id)
    expect(page.get_by_text(previous, exact=True)).to_have_count(0)
    if args.fragment:
        enter(page, url + '#payments?rail=privatepay&service=other.service', args.signed_in)
        expect(page.get_by_role('alert')).to_contain_text('PrivatePAY x402 service')
        expect(button(page, 'Open Payments')).to_be_visible()
        expect(page.get_by_label('Agent Exchange service')).to_have_count(0)
    assert len(fixture.status_messages) == 1 and not fixture.violations, fixture.violations
    # Vault status signing currently uses Noble. Any native Ed25519 signature must also be the same receipt read.
    assert not signature_hashes or signature_hashes == fixture.status_messages, 'Unexpected transaction signature'


def exercise_expired_unsigned(context, url, args, fixture, signature_hashes, browser_version):
    evidence = args.expired_unsigned_evidence
    evidence.mkdir(parents=True, exist_ok=True)
    page = context.new_page()
    open_picker(page, url, args)
    button(page, 'Open wallets').click()
    restore_wallet(page, buyer_phrase, payer)
    nav(page, 'PrivatePAY')
    paying_wallet = page.get_by_label('Paying wallet')
    expect(paying_wallet).to_have_value(re.compile(r'^local:.+'))
    wallet_id = paying_wallet.input_value()
    scope = 'auth0:auth0|fixture-one' if args.signed_in else 'anonymous'
    old_key, record = legacy_record(wallet_id, scope)
    record['attempt']['submitted'] = False
    record['attempt']['createdAt'] = int(time.time() * 1000) - 600_000
    record['attempt']['reviewExpiresAt'] = record['attempt']['createdAt'] + 60_000
    page.evaluate('([key, value]) => sessionStorage.setItem(key, JSON.stringify(value))', [old_key, record])

    open_picker(page, url, args)
    expect(page.get_by_text('Previous PrivatePAY checkout', exact=True)).to_have_count(0)
    expect(button(page, 'View previous checkout')).to_have_count(0)
    expect(page.get_by_label('Agent Exchange service')).to_have_value('')
    expect(page.get_by_label('Agent Exchange service').locator('option:checked')).to_have_text('Choose a service')
    assert page.evaluate('key => sessionStorage.getItem(key)', old_key) is None
    for _ in range(50):
        if recovered_record(page, scope) is None:
            break
        page.wait_for_timeout(100)
    assert recovered_record(page, scope) is None, 'Expired unsigned checkout remained in durable recovery storage'

    page.get_by_label('Agent Exchange service').select_option('verify.basic')
    expect(button(page, 'Run free service')).to_be_visible()
    assert not fixture.status_messages and not signature_hashes and not fixture.violations
    screenshot = evidence / 'fresh-checkout.png'
    page.screenshot(path=str(screenshot), full_page=True, animations='disabled')
    report = {
        'browser': browser_version,
        'scope': 'signed-in fixture' if args.signed_in else 'guest',
        'expiredUnsignedCheckoutCleared': True,
        'newServiceSelectionAvailable': True,
        'statusReads': 0,
        'paymentSubmissions': 0,
    }
    (evidence / 'result.json').write_text(json.dumps(report, indent=2) + '\n')
    print(f'PASS expired unsigned checkout cleared on reopen · fresh payment available · {evidence}', flush=True)


def exercise_balance(context, url, args, fixture, signature_hashes, browser_version):
    evidence = args.balance_evidence
    evidence.mkdir(parents=True, exist_ok=True)
    page = context.new_page()
    scripts = {}
    page_errors = []
    page.on('pageerror', lambda error: page_errors.append(str(error)))

    def remember_script(response):
        if response.url.startswith(fixture.origin + '/') and response.request.resource_type == 'script':
            scripts[response.url] = response

    page.on('response', remember_script)
    open_picker(page, url, args)
    panel = page.get_by_role('region', name='PrivatePAY protected USDC')
    request = button(panel, 'Request protected balance challenge')
    expect(request).to_be_disabled()
    button(page, 'Open wallets').click()
    restore_wallet(page, buyer_phrase, payer)
    restore_wallet(page, merchant_phrase, balance_merchant)
    nav(page, 'PrivatePAY')
    selector = page.get_by_label('Paying wallet')
    expect(selector.locator('option[value^="local:"]')).to_have_count(2)
    result = panel.get_by_role('status').filter(has_text='Authenticated protected balance')
    readings = []
    for role, wallet in [('buyer', payer), ('merchant', balance_merchant)]:
        label = f'PrivateDAO · {wallet[:8]}…{wallet[-6:]}'
        selector.select_option(label=label)
        expect(selector.locator('option:checked')).to_have_text(label)
        expect(panel.get_by_text(wallet, exact=True)).to_be_visible()
        expect(result).to_have_count(0)
        expect(button(panel, 'Sign message and read balance')).to_have_count(0)
        expect(page.get_by_text('Previous PrivatePAY checkout', exact=True)).to_have_count(0)
        assert wallet not in fixture.challenges
        fixture.selected = wallet
        request.click()
        expect(panel.locator('pre')).to_be_visible()
        assert panel.locator('pre').inner_text() == fixture.challenges[wallet]
        assert wallet not in fixture.verified
        panel.get_by_label('Unlock local wallet for balance read').fill(password)
        fixture.allow_read = True
        button(panel, 'Sign message and read balance').click()
        units, formatted = fixture.amounts[wallet]
        expect(result).to_have_text('Authenticated protected balance: ' + formatted + ' USDC')
        fixture.allow_read = False
        assert wallet in fixture.verified
        expect(panel.get_by_text(wallet, exact=True)).to_be_visible()
        panel.screenshot(path=str(evidence / f'{role}.png'), animations='disabled')
        readings.append({'role': role, 'wallet': wallet, 'mint': mint, 'amountBaseUnits': units,
                         'rendered': result.inner_text(), 'verifiedMessageSha256': fixture.verified[wallet]})
    selector.select_option(label=f'PrivateDAO · {payer[:8]}…{payer[-6:]}')
    expect(panel.get_by_text(payer, exact=True)).to_be_visible()
    expect(result).to_have_count(0)
    expect(request).to_be_enabled()
    assert fixture.treasury_reads and fixture.treasury == balance_merchant
    assert list(fixture.challenges) == list(fixture.verified) == [payer, balance_merchant]
    assert not fixture.status_messages and not fixture.violations and not page_errors, (fixture.violations, page_errors)
    assert not signature_hashes or signature_hashes == list(fixture.verified.values()), 'Unexpected native signature'
    entry_url = page.locator('script[type="module"][src]').evaluate('script => script.src')
    entry_bytes = scripts[entry_url].body()
    report = {'browser': browser_version, 'viewport': page.viewport_size,
              'entry': urlsplit(entry_url).path, 'entrySha256': hashlib.sha256(entry_bytes).hexdigest(),
              'scope': 'signed-in fixture' if args.signed_in else 'guest', 'mockTreasury': fixture.treasury,
              'readings': readings, 'resultClearedOnBothSwitches': True, 'paymentSubmissions': 0, 'receiptReads': 0}
    (evidence / 'result.json').write_text(json.dumps(report, indent=2) + '\n')
    print(f'PASS {report["scope"]} · local protected USDC · buyer and merchant signatures verified · {evidence}', flush=True)


def exercise_balance_recovery(context, url, args, fixture, signature_hashes, browser_version):
    evidence = args.balance_recovery_evidence
    evidence.mkdir(parents=True, exist_ok=True)
    one = 'https://one.magicblock.app/'
    opened = []
    writes = []

    def record_request(req):
        if req.method not in {'GET', 'HEAD', 'OPTIONS'} and urlsplit(req.url).hostname in {
            'agent.pdaowallet.com', 'agents.pdaowallet.com', 'agents.privatedao.org', 'payments.magicblock.app', 'pay.walletconnect.com', 'one.magicblock.app',
        }:
            writes.append((req.method, urlsplit(req.url).path))

    def offline_destination(route):
        req = route.request
        opened.append((req.method, req.url, req.headers.get('referer')))
        route.fulfill(content_type='text/html', body='<title>Offline navigation fixture</title>')

    context.on('request', record_request)
    context.route('https://one.magicblock.app/**', offline_destination)
    context.add_init_script("""(() => {
        const account = {address: %s, publicKey: new Uint8Array(%s), chains: ['solana:mainnet'],
            features: ['solana:signMessage', 'solana:signTransaction']};
        const calls = window.fixtureBalanceWallet = {connect: 0, message: 0, transaction: 0};
        const wallet = {name: 'Balance QA', version: '1.0.0', icon: 'data:image/svg+xml;base64,',
            accounts: [account], chains: account.chains, features: {
                'standard:events': {version: '1.0.0', on: () => () => {}},
                'standard:connect': {version: '1.0.0', connect: async () => {calls.connect++; return {accounts: [account]};}},
                'solana:signMessage': {version: '1.0.0', signMessage: async () => {calls.message++; throw Error('Unexpected message signature');}},
                'solana:signTransaction': {version: '1.0.0', supportedTransactionVersions: ['legacy', 0],
                    signTransaction: async () => {calls.transaction++; throw Error('Unexpected transaction signature');}}
            }};
        window.addEventListener('wallet-standard:app-ready', event => event.detail.register(wallet));
    })()""" % (json.dumps(payer), json.dumps(list(bytes(verify_key)))))
    page = context.new_page()
    page_errors = []
    scripts = {}
    def remember_script(response):
        if response.url.startswith(fixture.origin + '/') and response.request.resource_type == 'script':
            scripts[response.url] = response

    page.on('response', remember_script)
    page.on('pageerror', lambda error: page_errors.append(str(error)))
    open_picker(page, url, args)
    button(page, 'Open wallets').click()
    button(page, 'Choose a connection').click()
    page.get_by_role('button', name=re.compile('Balance QA.*Detected')).click()
    expect(page.get_by_role('heading', name='Connected accounts')).to_be_visible()
    nav(page, 'PrivatePAY')
    selector = page.get_by_label('Paying wallet')
    services = page.get_by_label('Agent Exchange service')
    panel = page.get_by_role('region', name='PrivatePAY protected USDC')
    expect(selector).to_have_value(re.compile('^external:'))
    expect(panel.get_by_text(payer, exact=True)).to_be_visible()
    request = button(panel, 'Request protected balance challenge')
    link = panel.get_by_role('link', name='View balance on MagicBlock One', exact=True)
    expect(request).to_be_enabled()
    expect(link).to_have_count(0)
    assert not fixture.challenge_requests
    fixture.selected = payer
    errors = {}
    for case, error in [('mock', 'could not obtain a private balance login'), ('unavailable', 'HTTP 503')]:
        fixture.challenge_response = case
        request.click()
        alert = panel.get_by_role('alert')
        expect(alert).to_contain_text(error)
        errors[case] = alert.inner_text()
        expect(panel.locator('pre')).to_have_count(0)
        expect(button(panel, 'Sign message and read balance')).to_have_count(0)
        expect(panel.get_by_role('status')).to_have_count(0)
        expect(link).to_be_visible(timeout=5000)
        expect(link).to_have_attribute('href', one)
        expect(link).to_have_attribute('target', '_blank')
        guide = panel.locator('p').filter(has_text='MagicBlock One')
        for step in ('Payment', 'USDC', 'You send', 'Shielded'):
            expect(guide).to_contain_text(step)
        expect(services).to_have_value('')
        assert not opened

    panel.screenshot(path=str(evidence / 'unavailable.png'), animations='disabled')
    with context.expect_page() as popup:
        link.click()
    popup.value.wait_for_load_state('domcontentloaded')
    expect(popup.value).to_have_url(one)
    assert popup.value.evaluate('window.opener === null')
    popup.value.close()
    assert opened == [('GET', one, None)], opened
    expect(services).to_have_value('')
    # Selecting a service does not authorize another challenge or send a job.
    services.select_option('verify.deep')
    expect(page.get_by_role('region', name='Job-specific PrivatePAY checkout')).to_be_visible()
    expect(link).to_be_visible()
    fixture.challenge_response = 'valid'
    request.click()
    expect(panel.locator('pre')).to_be_visible()
    expect(panel.locator('pre')).to_have_text(fixture.challenges[payer])
    expect(link).to_have_count(0)
    button(panel, 'Cancel balance read').click()
    expect(services).to_have_value('verify.deep')
    calls = page.evaluate('window.fixtureBalanceWallet')
    assert calls == {'connect': 1, 'message': 0, 'transaction': 0}, calls
    assert fixture.challenge_requests == [(payer, case) for case in ('mock', 'unavailable', 'valid')]
    assert not (fixture.verified or fixture.status_messages or signature_hashes or writes or fixture.violations or page_errors), (
        writes, fixture.violations, page_errors)
    entry = page.locator('script[type="module"][src]').evaluate('s => s.src')
    response = scripts[entry]
    assert response.ok
    report = {'browser': browser_version, 'scope': 'signed-in fixture' if args.signed_in else 'guest',
              'entry': urlsplit(entry).path, 'entrySha256': hashlib.sha256(response.body()).hexdigest(),
              'wallet': payer, 'mint': mint, 'challengeRequests': fixture.challenge_requests, 'errors': errors,
              'recoveryNavigation': opened, 'walletCalls': calls, 'paymentWrites': writes, 'receiptReads': 0}
    (evidence / 'result.json').write_text(json.dumps(report, indent=2) + '\n')
    print(f'PASS browser wallet · mock and unavailable challenge · offline recovery link · {evidence}', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dist', type=Path)
    parser.add_argument('--signed-in', action='store_true')
    parser.add_argument('--fragment', action='store_true', help='Open the service picker via privatepay.x402 and reject an unknown service')
    balance = parser.add_mutually_exclusive_group()
    balance.add_argument('--balance-evidence', type=Path, metavar='DIR',
                        help='Run the two-wallet protected balance case and save its screenshots and verified reads')
    balance.add_argument('--balance-recovery-evidence', type=Path, metavar='DIR',
                         help='Connect a synthetic browser wallet and check the unavailable-balance recovery link offline')
    balance.add_argument('--expired-unsigned-evidence', type=Path, metavar='DIR',
                         help='Restore an expired unsigned checkout and verify that reopening starts fresh')
    args = parser.parse_args()
    dist = args.dist.resolve(strict=True)
    entry = '/scripts/fixtures/spr-wallet-entry.html' if args.signed_in else '/'
    assert (dist / (entry.lstrip('/') or 'index.html')).is_file(), 'Build the requested browser entry first.'
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietAssets, directory=dist)) as server, sync_playwright() as play:
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f'http://127.0.0.1:{server.server_port}'
        fixture = BalanceFixture(origin) if args.balance_evidence or args.balance_recovery_evidence else ExchangeFixture(origin)
        signature_hashes = []
        browser = play.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM'), args=['--disable-background-networking',
                                       '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
        context = browser.new_context(viewport={'width': 390, 'height': 840}, service_workers='block')
        context.route('**/*', fixture.intercept)
        context.route_web_socket('**/*', lambda socket: socket.close())
        context.expose_function('recordPrivatePaySignature', lambda digest: signature_hashes.append(digest))
        context.add_init_script('''const sign = SubtleCrypto.prototype.sign;
            SubtleCrypto.prototype.sign = async function(algorithm, key, data) {
                if ((algorithm.name ?? algorithm) === 'Ed25519') {
                    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
                    await window.recordPrivatePaySignature(Array.from(digest, b => b.toString(16).padStart(2, '0')).join(''));
                }
                return sign.call(this, algorithm, key, data);
            };''')
        context.set_default_timeout(90000)
        expect.set_options(timeout=90000)
        try:
            if args.balance_recovery_evidence:
                exercise_balance_recovery(context, origin + entry, args, fixture, signature_hashes, browser.version)
            elif args.balance_evidence:
                exercise_balance(context, origin + entry, args, fixture, signature_hashes, browser.version)
            elif args.expired_unsigned_evidence:
                exercise_expired_unsigned(context, origin + entry, args, fixture, signature_hashes, browser.version)
            else:
                exercise(context, origin + entry, args, fixture, signature_hashes)
                print(f'PASS Chromium {browser.version} · {"signed-in fixture" if args.signed_in else "guest"} · '
                      f'{"service fragment" if args.fragment else "PrivatePAY menu"} · curated service checkout · '
                      'v1 migration and tab recovery · 1 verified original payer status GET · 0 spends or charges', flush=True)
        finally:
            context.close()
            browser.close()
            server.shutdown()


if __name__ == '__main__':
    main()
