"""Offline compiled-Web acceptance for Payments → external MagicBlock merchant link."""
import argparse
import base64
import hashlib
import json
import mimetypes
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit
from uuid import UUID

from nacl.signing import VerifyKey
from playwright.sync_api import expect, sync_playwright


ORIGIN = 'https://localhost:43825'
MAGIC = 'https://payments.magicblock.app'
EXCHANGE = 'https://agent.pdaowallet.com'
RESOURCE = 'https://merchant.example.invalid/items/coffee'
PHRASE = ' '.join(['abandon'] * 11 + ['about'])  # Public BIP39 test vector.
FIRST_PASSWORD = 'first fixture passphrase'
SELECTED_PASSWORD = 'selected fixture passphrase'
PAYER = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
MERCHANT = '2HTciirCEfeJeikeHgCTXdfVe1zpoD3ackfU7DrPCL8S'
TREASURY = 'J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf'
MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
VALIDATOR = 'MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo'
BLOCKHASH = '2xea9jWJ9eca3dFiefTeSPP85c6qXqunCqL2h2JNffMW'
AMOUNT = 1_250_000
BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
CORS = {'access-control-allow-origin': ORIGIN, 'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Content-Type, Authorization, Idempotency-Key'}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def identifier(prefix, fields):
    return sha256((prefix + json.dumps(fields, separators=(',', ':'))).encode())


def public_key(text):
    number = 0
    for char in text:
        number = number * 58 + BASE58.index(char)
    return number.to_bytes(32, 'big')


def signature_text(raw):
    number = int.from_bytes(raw, 'big')
    text = ''
    while number:
        number, digit = divmod(number, 58)
        text = BASE58[digit] + text
    return '1' * (len(raw) - len(raw.lstrip(b'\0'))) + text


def unsigned_wire(payment_id):
    # Legacy transaction: payer, the two canonical USDC ATAs, Memo and SPL Token.
    accounts = [PAYER, '5N3f1tj9v1vc5TUZ8S7mCAnVmjVKrfnzXWhxLaxyZAgt',
                'HbL7x7u78rNGTxSwhbgrVripE4qr9KYtxqGgK1Gv9weP',
                'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA']
    keys = b''.join(public_key(account) for account in accounts)
    transfer = bytes([4, 3, 1, 2, 0, 9, 3]) + AMOUNT.to_bytes(8, 'little')
    memo = ('payment:' + payment_id).encode()
    message = bytes([1, 0, 2, len(accounts)]) + keys + public_key(BLOCKHASH) + bytes([2])
    return b'\x01' + bytes(64) + message + transfer + bytes([3, 0, len(memo)]) + memo


class Order:
    def __init__(self, offer_id, key):
        self.key = key
        self.reference = 'link:' + offer_id + ':' + identifier('', [PAYER, key])[:32]
        self.id = identifier('payment:', [MERCHANT, self.reference])
        self.token = base64.urlsafe_b64encode(hashlib.sha256(key.encode()).digest()).decode().rstrip('=')
        self.status = 'created'
        self.signature = self.signed_wire = None
        self.opens = 0


class MerchantFixture:
    def __init__(self):
        now = datetime.now(timezone.utc)
        offer_id = identifier('link:', [MERCHANT, 'coffee'])
        self.url = f'{MAGIC}/v1/payment-links/{MERCHANT}/{offer_id}'
        self.offer = dict(id=offer_id, merchantId=MERCHANT, recipient=MERCHANT, amount=str(AMOUNT),
                          cluster='mainnet-private', createdAt=now.isoformat(), expiresInSeconds=900,
                          externalReference='coffee', description='Fixture merchant coffee', resource=RESOURCE)
        self.expires = (now + timedelta(seconds=900)).isoformat()
        self.orders = {}
        self.allowed_orders = 1
        self.lose_next_open = self.fail_next_status = False
        self.opens = self.prepares = self.settles = self.accepted = 0
        self.status_reads = []

    def payment(self, order):
        record = {**self.offer, 'id': order.id, 'externalReference': order.reference, 'payer': PAYER,
                  'mint': MINT, 'settlement': 'ephemeral-rollup', 'expiresAt': self.expires, 'status': order.status}
        if order.status in ('pending', 'paid'):
            record['signature'] = order.signature
        return record

    def respond(self, route):
        req = route.request
        headers = req.all_headers()
        assert not {'cookie', 'referer', 'payment-signature'} & headers.keys()
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=CORS)
        if req.url == self.url:
            assert req.method == 'GET' and 'authorization' not in headers and 'idempotency-key' not in headers
            return route.fulfill(json=self.offer, headers=CORS)
        if req.url == self.url + '/checkouts':
            assert req.method == 'POST' and req.post_data_json == {'payer': PAYER} and 'authorization' not in headers
            key = headers['idempotency-key']
            assert UUID(key).version == 4
            candidate = Order(self.offer['id'], key)
            if candidate.id not in self.orders:
                assert len(self.orders) < self.allowed_orders, 'Unexpected new purchase at the publisher'
                self.orders[candidate.id] = candidate
            order = self.orders[candidate.id]
            order.opens += 1
            self.opens += 1
            if self.lose_next_open:
                self.lose_next_open = False
                return route.abort('connectionreset')  # Provider already persisted the order.
            return route.fulfill(json={'payment': self.payment(order), 'checkoutUrl': f'{MAGIC}/v1/payments/{order.id}',
                                       'accessToken': order.token}, headers=CORS)
        match = re.fullmatch(r'/v1/payments/([a-f0-9]{64})(?:/prepare|/settle)?', urlsplit(req.url).path)
        assert match and match[1] in self.orders
        order = self.orders[match[1]]
        assert headers.get('authorization') == 'Bearer ' + order.token
        original = f'{MAGIC}/v1/payments/{order.id}'
        if req.url == original:
            assert req.method == 'GET' and not req.post_data
            self.status_reads.append((order.id, order.status))
            if self.fail_next_status:
                self.fail_next_status = False
                return route.fulfill(status=503, json={}, headers=CORS)
            return route.fulfill(json=self.payment(order), headers=CORS)
        assert req.method == 'POST' and order.status == 'created'
        wire = unsigned_wire(order.id)
        if req.url == original + '/prepare':
            assert not req.post_data
            self.prepares += 1
            return route.fulfill(json={'payment': self.payment(order), 'fees': {'tokens': '0', 'lamports': '0'},
                                       'transactionBase64': base64.b64encode(wire).decode(), 'validator': VALIDATOR,
                                       'recentBlockhash': BLOCKHASH, 'lastValidBlockHeight': 123456}, headers=CORS)
        assert req.url == original + '/settle' and set(req.post_data_json) == {'transactionBase64'}
        signed = req.post_data_json['transactionBase64']
        raw = base64.b64decode(signed, validate=True)
        assert raw[:1] == b'\x01' and raw[65:] == wire[65:]
        VerifyKey(public_key(PAYER)).verify(raw[65:], raw[1:65])
        self.settles += 1
        if self.settles == 1:
            order.signed_wire, order.signature = signed, signature_text(raw[1:65])
            return route.abort('connectionreset')  # Ambiguous dispatch, original provider record still created.
        assert self.settles == 2 and signed == order.signed_wire, 'Retry changed the signed bytes or submitted again'
        self.accepted += 1
        order.status = 'pending'
        return route.fulfill(json=self.payment(order), headers=CORS)


def navigate(page, name):
    menu = page.get_by_role('button', name='Open navigation', exact=True)
    if menu.is_visible():
        menu.click()
    page.locator('#wallet-navigation').get_by_role('button', name=name, exact=True).click()


def enter_guest(page):
    page.goto(ORIGIN + '/', wait_until='domcontentloaded')
    guest = page.get_by_role('button', name='Explore privately without sign-in')
    menu = page.get_by_role('button', name='Open navigation', exact=True)
    guest.or_(menu).first.wait_for(state='visible')
    if guest.is_visible():
        guest.click()
    expect(menu).to_be_visible()


def restore_payers(page):
    navigate(page, 'Wallets')
    tools = page.locator('.wallet-local-tools')
    expect(tools).to_be_visible()
    if not tools.evaluate('details => details.open'):
        tools.locator('summary').click()
    for count, password in enumerate([FIRST_PASSWORD, SELECTED_PASSWORD], start=1):
        tools.get_by_role('button', name='Import recovery phrase').click()
        dialog = page.get_by_role('dialog')
        dialog.get_by_label('Recovery phrase').fill(PHRASE)
        dialog.get_by_label('Unlock passphrase').fill(password)
        dialog.get_by_role('button', name='Restore & encrypt').click()
        expect(dialog).to_have_count(0)
        expect(tools.get_by_text(PAYER, exact=True)).to_have_count(count)
    navigate(page, 'PrivatePAY')
    selector = page.get_by_role('combobox', name=re.compile('Paying wallet'))
    options = selector.locator('option[value^="local:"]')
    expect(options).to_have_count(2)
    first, selected = options.evaluate_all('options => options.map(o => o.value)')
    assert first != selected
    expect(selector).to_have_value(first)
    selector.select_option(selected)
    expect(selector).to_have_value(selected)
    return first, selected


def accounting(panel, label, value):
    term = panel.get_by_text(label, exact=True)
    expect(term.locator('xpath=following-sibling::dd[1]')).to_have_text(value)


def inspect_saved(panel, order):
    panel.get_by_label('Original MagicBlock checkouts').select_option(order.id)
    panel.get_by_role('button', name='Open or recover original checkout').click()
    expect(panel.locator('.quote-reference code')).to_have_text(order.id)
    expect(panel.get_by_role('button', name='Check original payment status')).to_be_enabled()


def exercise(page, fixture, signatures):
    enter_guest(page)
    first, selected = restore_payers(page)
    panel = page.get_by_role('region', name='External service payment')
    button = lambda label: panel.get_by_role('button', name=label, exact=True)
    panel.get_by_label('Merchant payment link').fill(fixture.url)
    button('Review link').click()
    expect(panel.get_by_text('Fixture merchant coffee', exact=True)).to_be_visible()
    expect(panel.get_by_text(RESOURCE, exact=True)).to_be_visible()
    accounting(panel, 'Merchant recipient', MERCHANT)
    accounting(panel, 'Buyer total · merchant receives', '1.250000 USDC')
    accounting(panel, 'PDAO commission', 'None on this direct link')
    accounting(panel, 'Provider fee', '0 USDC required at preparation')
    accounting(panel, 'Rollup transaction fee', '0 lamports required at preparation')
    expect(panel.get_by_text(TREASURY, exact=True)).to_have_count(0)
    assert fixture.opens == fixture.settles == len(signatures) == 0
    button('Open or recover original checkout').click()
    button('Review merchant payment').click()
    original, = fixture.orders.values()
    next_purchase = button('Start next purchase')
    expect(next_purchase).to_have_count(0)
    accounting(panel, 'Provider fee', '0 USDC verified')
    accounting(panel, 'Rollup transaction fee', '0 lamports verified')
    expect(panel.get_by_text(PAYER, exact=True)).to_be_visible()
    unlock = panel.get_by_label('Unlock on-device wallet')
    expect(unlock, 'Payments must pass its selected localPayer into the merchant panel').to_be_visible()
    sign = button('Sign reviewed payment')
    submit = button('Confirm and submit merchant payment')
    retry = button('Retry original signed payment')
    check = button('Check original payment status')
    expect(sign).to_be_disabled()
    unlock.fill(FIRST_PASSWORD)
    sign.click()
    expect(panel.get_by_role('alert')).to_have_text('The passphrase did not unlock this wallet.')
    expect(submit).to_have_count(0)
    assert len(signatures) == fixture.settles == 0
    unlock.fill(SELECTED_PASSWORD)
    sign.click()
    expect(submit).to_be_enabled()
    message_hash = sha256(unsigned_wire(original.id)[65:])
    assert signatures == [message_hash] and fixture.settles == 0
    other = page.context.new_page()
    enter_guest(other)
    navigate(other, 'PrivatePAY')
    other.get_by_role('combobox', name=re.compile('Paying wallet')).select_option(selected)
    second_panel = other.get_by_role('region', name='External service payment')
    inspect_saved(second_panel, original)
    second_panel.get_by_role('button', name='Review merchant payment').click()
    second_panel.get_by_label('Unlock on-device wallet').fill(SELECTED_PASSWORD)
    submit.click()
    expect(panel.get_by_text('Submission outcome is unresolved. Check this original payment.')).to_be_visible()
    expect(check).to_be_enabled()
    assert fixture.settles == 1 and fixture.accepted == 0
    # Its unsigned review predates the lost ACK. This stale tab must recover the dispatched signature.
    second_panel.get_by_role('button', name='Sign reviewed payment').click()
    expect(second_panel.get_by_role('button', name='Retry original signed payment')).to_be_enabled()
    expect(second_panel.get_by_text(original.signature, exact=True)).to_be_visible()
    assert signatures == [message_hash] and fixture.settles == 1
    check.click()
    expect(retry).to_be_enabled()
    expect(next_purchase).to_have_count(0)

    saved = page.evaluate('''() => Object.entries(localStorage).filter(([k]) =>
      k.startsWith('pdao-magicblock-link:')).map(([k, v]) => [k, JSON.parse(v)])''')
    storage_name = f'pdao-magicblock-link:v1:guest:{PAYER}:{fixture.url}'
    old_record = {'key': original.key, 'signature': original.signature, 'wireHash': sha256(original.signed_wire.encode()),
                  'signerId': 'vault:' + selected.removeprefix('local:')}
    assert saved == [[storage_name, {'version': 2, 'purchases': [old_record]}]]
    # Simulate a previous Wallet release's flat reservation before the recovery journey.
    page.evaluate('([name, record]) => localStorage.setItem(name, JSON.stringify(record))', [storage_name, old_record])

    enter_guest(page)  # New document, same encrypted vaults and saved purchase.
    navigate(page, 'PrivatePAY')
    selector = page.get_by_role('combobox', name=re.compile('Paying wallet'))
    selector.select_option(first)
    expect(selector).to_have_value(first)
    inspect_saved(panel, original)
    expect(retry).to_have_count(0)
    expect(button('Review merchant payment')).to_have_count(0)
    selector.select_option(selected)
    expect(selector).to_have_value(selected)
    inspect_saved(panel, original)
    expect(retry).to_be_enabled()
    assert fixture.settles == 1
    retry.click()
    expect(panel.get_by_text('Provider status: pending.', exact=True)).to_be_visible()
    expect(next_purchase).to_have_count(0)
    assert original.status == 'pending' and fixture.accepted == 1
    original.status = 'paid'
    previous_reads = len(fixture.status_reads)
    check.click()
    expect(panel.get_by_text('Provider confirms rollup payment. Service delivery is unconfirmed.')).to_be_visible()
    expect(panel.get_by_text(original.signature, exact=True)).to_be_visible()
    expect(retry).to_have_count(0)
    expect(submit).to_have_count(0)
    assert signatures == [message_hash] and fixture.settles == 2
    assert fixture.opens == 4 and fixture.prepares == 3 and fixture.status_reads[previous_reads:] == [(original.id, 'paid')]
    second_panel.get_by_role('button', name='Check original payment status').click()
    expect(second_panel.get_by_role('button', name='Start next purchase')).to_be_enabled()
    fixture.fail_next_status = True
    next_purchase.click()
    expect(panel.get_by_role('alert')).to_contain_text('HTTP 503')
    assert len(fixture.orders) == 1

    fixture.allowed_orders = 2
    fixture.lose_next_open = True
    next_purchase.click()
    expect(panel.get_by_role('alert')).to_be_visible()
    expect(button('Open or recover original checkout')).to_be_enabled()
    _, successor = fixture.orders.values()
    assert original.key != successor.key and successor.opens == 1
    expect(second_panel.get_by_role('button', name='Start next purchase')).to_have_count(0)
    # A tab displaying the old receipt can check that receipt, then recover the new ID after the lost ACK.
    second_panel.get_by_role('button', name='Check original payment status').click()
    expect(second_panel.get_by_text(original.signature, exact=True)).to_be_visible()
    inspect_saved(second_panel, successor)
    expect(second_panel.get_by_text('Provider status: created.', exact=True)).to_be_visible()
    button('Open or recover original checkout').click()
    expect(panel.locator('.quote-reference code')).to_have_text(successor.id)
    assert successor.opens == 3 and len(fixture.orders) == 2
    successor.status = 'expired'
    check.click()
    expect(panel.get_by_text('Provider status: expired.', exact=True)).to_be_visible()
    expect(next_purchase).to_be_enabled()
    inspect_saved(panel, original)
    expect(panel.get_by_text(original.signature, exact=True)).to_be_visible()
    expect(next_purchase).to_have_count(0)
    expect(retry).to_have_count(0)
    assert signatures == [message_hash] and fixture.settles == 2 and fixture.accepted == 1
    other.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dist', type=Path)
    parser.add_argument('--entry-sha256', help='Require this compiled entry SHA-256')
    args = parser.parse_args()
    dist = args.dist.resolve(strict=True)
    entry = re.search(r'<script type="module"[^>]*src="\.?/(assets/[^"]+\.js)"', (dist / 'index.html').read_text())[1]
    digest = sha256((dist / entry).read_bytes())
    if args.entry_sha256 and digest != args.entry_sha256:
        raise ValueError(f'Expected {args.entry_sha256}, found {digest} for {entry}')
    fixture = MerchantFixture()
    signatures, served_entries, violations = [], [], []

    def intercept(route):
        req = route.request
        try:
            if req.url.startswith(MAGIC + '/'):
                return fixture.respond(route)
            details = req.url + json.dumps(req.all_headers()) + (req.post_data or '')
            private_data = [value for order in fixture.orders.values() for value in (order.token, order.key, order.signature, order.signed_wire)]
            for private in [*private_data, FIRST_PASSWORD, SELECTED_PASSWORD, PHRASE]:
                assert not private or private not in details, 'Private payment data sent outside the publisher'
            assert urlsplit(req.url).hostname != urlsplit(RESOURCE).hostname, 'Contacted merchant-supplied resource'
            assert not re.search(r'"method"\s*:\s*"(sendTransaction|sendRawTransaction)"', req.post_data or '')
            assert not req.url.startswith(EXCHANGE + '/api/privatepay/x402'), 'Merchant link entered the legacy Exchange checkout'
            if req.url.startswith(ORIGIN + '/') and req.method == 'GET':
                asset = (dist / (unquote(urlsplit(req.url).path).lstrip('/') or 'index.html')).resolve()
                if not asset.is_relative_to(dist) or not asset.is_file():
                    return route.fulfill(status=404, body='')
                body = asset.read_bytes()
                if asset == dist / entry:
                    served_entries.append(sha256(body))
                return route.fulfill(body=body, content_type=mimetypes.guess_type(asset.name)[0] or 'application/octet-stream')
            if req.method == 'GET' and req.url == EXCHANGE + '/api/privatepay/status':
                return route.fulfill(json={'enabled': True, 'operational': True}, headers=CORS)
            if req.method == 'GET' and req.url == EXCHANGE + '/api/privatepay/route-audit':
                return route.fulfill(json={'read_only': True, 'asset': MINT, 'treasury': TREASURY,
                                           'privatepay_x402_pay_to': TREASURY, 'merchant_pay_to_matches_treasury': True}, headers=CORS)
            return route.abort()
        except Exception as error:
            violations.append(str(error) or f'Unexpected {req.method} {urlsplit(req.url).hostname}')
            route.abort()
            raise

    with sync_playwright() as play:
        browser = play.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM') or '/usr/bin/google-chrome',
                                       args=['--disable-background-networking', '--disable-component-update',
                                             '--no-proxy-server', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND'])
        context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
        context.route('**/*', intercept)
        context.route_web_socket('**/*', lambda socket: socket.close())
        context.expose_function('recordFixtureSignature', lambda digest: signatures.append(digest))
        # Count actual successful payment-message signatures across reload, without touching key material.
        context.add_init_script("""if (location.origin === %s) {
          const sign = SubtleCrypto.prototype.sign;
          SubtleCrypto.prototype.sign = async function(algorithm, key, data) {
            const signature = await sign.call(this, algorithm, key, data);
            if ((algorithm.name ?? algorithm) === 'Ed25519' && new TextDecoder().decode(data).includes('payment:')) {
              const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
              await window.recordFixtureSignature(Array.from(hash, b => b.toString(16).padStart(2, '0')).join(''));
            }
            return signature;
          };
        }""" % json.dumps(ORIGIN))
        context.set_default_timeout(60000)
        expect.set_options(timeout=30000)
        context.on('page', lambda tab: tab.on('pageerror', lambda error: violations.append(str(error))))
        page = context.new_page()
        exercise(page, fixture, signatures)
        assert served_entries and set(served_entries) == {digest} and not violations, violations
        print(json.dumps({'result': 'PASS', 'chromium': browser.version, 'entry': entry, 'sha256': digest,
                          'sameAddressVaults': 2, 'reviewedMerchant': MERCHANT, 'amountMicroUsdc': AMOUNT,
                          'paymentSignatures': len(signatures), 'interceptedSettleRequests': fixture.settles,
                          'acceptedFixturePayments': fixture.accepted, 'originalCheckoutOpens': fixture.opens,
                          'purchaseIds': list(fixture.orders), 'legacyRecordRecovered': True, 'tabs': 2,
                          'originalStatusReads': fixture.status_reads, 'forwardedRequests': 0}))
        browser.close()


if __name__ == '__main__':
    main()
