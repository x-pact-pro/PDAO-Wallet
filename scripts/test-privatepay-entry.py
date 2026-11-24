"""Compiled PrivatePAY checkout. --signed-in uses the fixture entry; --fragment exercises the service link."""
import argparse
import base64
from datetime import datetime, timedelta, timezone
import hashlib
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

from nacl.signing import VerifyKey
from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('dist', type=Path)
parser.add_argument('--signed-in', action='store_true')
parser.add_argument('--fragment', action='store_true')
args = parser.parse_args()
dist = args.dist.resolve()
signed_in = args.signed_in
entry = '/scripts/fixtures/spr-wallet-entry.html' if signed_in else '/'
service_link = '#payments?rail=privatepay&service=privatepay.x402'
assert (dist / (entry.lstrip('/') or 'index.html')).is_file(), 'Build the requested browser entry first.'


class QuietAssets(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietAssets, directory=dist))
Thread(target=server.serve_forever, daemon=True).start()
origin = f'http://127.0.0.1:{server.server_port}'
exchange = 'https://agents.privatedao.org'
resource = exchange + '/services/privatepay-x402'
network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
payer = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
key = VerifyKey(bytes.fromhex('f036276246a75b9de3349ed42b15e232f6518fc20f5fcd4f1d64e81f9bd258f7'))
merchant = '2HTciirCEfeJeikeHgCTXdfVe1zpoD3ackfU7DrPCL8S'
provider = 'privatedao-agent-exchange'
payment_id = 'a' * 64
# Public BIP39 test-vector payer, fixed SPL transfer of 1.25 USDC and payment:<id> memo.
unsigned = 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAIF8DYnYkanW53jNJ7UKxXiMvZRj8IPX81PHWToH5vSWPdA0vJ8Rh8p6f66Gris05SWqcZbCuYqcT8B+UGpk79V7faGW3EZwezIgc4Bk1ojT+01be5/zz6KAWmwLHBLzKoABUpTWpkpIQZNJOhxYNo4fHw1td28kruB5B+oQEEFRI0G3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dAgQDAQIACQPQEhMAAAAAAAMASHBheW1lbnQ6YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYQ=='
password = 'fixture passphrase only'
quotes, checkouts, approvals, submissions, status_reads = [], [], [], [], []
rail_responses = []
rail_status, rail_operational = 503, False
errors = []


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def encoded(obj):
    return base64.b64encode(json.dumps(obj, separators=(',', ':')).encode()).decode()


def inspect_signature(proof):
    wire = base64.b64decode(proof['payload']['transaction'], validate=True)
    assert wire[0] == 1 and wire[65:] == base64.b64decode(unsigned)[65:]
    key.verify(wire[65:], wire[1:65])
    assert proof['accepted']['extra']['payer'] == payer and proof['payload']['paymentId'] == payment_id
    assert proof['resource']['url'] == resource and proof['accepted']['amount'] == '1250000'


def serve(route):
    req = route.request
    url = urlsplit(req.url)
    if req.url.startswith(origin + '/') and req.method == 'GET':
        return route.continue_()
    if not req.url.startswith(exchange + '/api/privatepay/'):
        return route.abort()
    cors = {'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, OPTIONS',
            'access-control-allow-headers': 'Content-Type, Authorization, PAYMENT-SIGNATURE',
            'access-control-expose-headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE'}
    if req.method == 'OPTIONS':
        return route.fulfill(status=204, headers=cors)
    path = url.path.removeprefix('/api/privatepay/')
    if path == 'status':
        assert req.method == 'GET' and not url.query and not req.post_data
        assert 'authorization' not in req.headers and 'payment-signature' not in req.headers
        rail_responses.append((rail_status, rail_operational))
        return route.fulfill(status=rail_status, json={'enabled': True, 'operational': rail_operational}, headers=cors)
    if path == 'route-audit':
        return route.fulfill(json={'read_only': True, 'asset': mint, 'treasury': merchant,
                                   'privatepay_x402_pay_to': merchant, 'merchant_pay_to_matches_treasury': True}, headers=cors)
    if path == 'x402/status':
        assert req.method == 'GET' and 'payment-signature' not in req.headers
        request_id = checkouts[0][0]
        assert parse_qs(url.query) == {'request_id': [request_id], 'payment_id': [payment_id]}
        account, issued, signature = req.headers['authorization'].removeprefix('PrivatePAY-Status ').split('.')
        assert account == payer
        message = f'PrivateDAO PrivatePAY status v1\norigin={exchange}\npayer={payer}\nrequest_id={request_id}\npayment_id={payment_id}\nissued_at={issued}'
        key.verify(message.encode(), base64.b64decode(signature, validate=True))
        status_reads.append(request_id)
        return route.fulfill(json={'version': 1, 'read_only': True, 'request_id': request_id, 'payment_id': payment_id,
            'payer': payer, 'resource': resource, 'provider_id': provider, 'amount_base_units': '1250000', 'asset': mint,
            'network': network, 'payTo': merchant, 'status': 'paid', 'reference': 'privatepay:' + 'b' * 32}, headers=cors)
    body = req.post_data_json
    assert req.method == 'POST' and password not in req.post_data and 'abandon' not in req.post_data
    if path == 'x402/verify':
        inspect_signature(body['paymentPayload'])
        assert body['request_id'] == checkouts[0][0]
        approvals.append(body['paymentPayload'])
        return route.fulfill(json={'operation': 'verify', 'status': 'valid', 'isValid': True,
                                   'request_id': body['request_id'], 'payment_id': payment_id}, headers=cors)
    assert body['payer'] == payer and body['resource'] == resource and body['provider_id'] == provider
    amount = body['amount_base_units']
    request_id = 'pp_' + digest({'resource': resource, 'providerId': provider, 'amount': amount, 'nonce': body['nonce']})[:32]
    extra = {'cluster': 'mainnet-private', 'settlement': 'ephemeral-rollup', 'paymentFlow': 'upfront'}
    accepted = {'scheme': 'exact-magicblock', 'network': network, 'asset': mint, 'amount': amount, 'payTo': merchant,
                'maxTimeoutSeconds': 300, 'extra': extra}
    requirements = {'x402Version': 2, 'resource': {'url': resource, 'mimeType': 'application/json'}, 'accepts': [accepted]}
    if path == 'x402/requirements':
        assert 'payment-signature' not in req.headers and 'payment_id' not in body
        quotes.append((request_id, amount))
        extra.update(request_id=request_id, provider_commitment=digest(provider), pdao_required=False, pdao_benefits_selected=False,
                     paymentId=digest({'requestId': request_id, 'payer': payer, 'resource': resource, 'providerId': provider, 'amount': amount}))
        return route.fulfill(json={'request_id': request_id, 'requirements': requirements, 'header': encoded(requirements),
                                   'pdao': {'selected': False}}, headers=cors)
    assert path == 'x402' and (request_id, amount) in quotes and amount == '1250000'
    if req.headers.get('payment-signature'):
        proof = json.loads(base64.b64decode(req.headers['payment-signature']))
        inspect_signature(proof)
        assert approvals == [proof] and not submissions and body['payment_id'] == payment_id
        submissions.append(request_id)
        return route.abort('connectionreset')  # Provider accepted; wallet did not receive the response.
    checkouts.append((request_id, amount))
    extra.update(paymentId=payment_id, merchantId=merchant, payer=payer, resource=resource, validator='MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo',
                 assetTransferMethod='delegated-spl', transaction=unsigned, recentBlockhash='2xea9jWJ9eca3dFiefTeSPP85c6qXqunCqL2h2JNffMW',
                 lastValidBlockHeight=123456, expiresAt=(datetime.now(timezone.utc)+timedelta(minutes=5)).isoformat())
    return route.fulfill(status=402, json={'error': 'payment_required', 'request_id': request_id, 'payment_id': payment_id,
        'x402': requirements, 'pdao': {'required': False, 'selected': False}}, headers={**cors, 'PAYMENT-REQUIRED': encoded(requirements)})


def intercept(route):
    try:
        return serve(route)
    except Exception as error:
        errors.append(error)
        route.abort()
        raise


def nav(page, name):
    if page.get_by_role('button', name='Open navigation').is_visible():
        page.get_by_role('button', name='Open navigation').click()
    page.locator('#wallet-navigation').get_by_role('button', name=name, exact=True).click()


def enter(page, fragment=''):
    page.goto(origin + entry + fragment, wait_until='commit', timeout=90000)
    if signed_in:
        expect(page.locator('.account-button')).to_contain_text('Fixture account')
        return
    button = page.get_by_role('button', name='Explore privately without sign-in')
    if button.is_visible():
        button.click()
    else:
        page.locator('#wallet-navigation, button[aria-label="Open navigation"], .wallet-entry-guest').first.wait_for(state='attached')
        if button.is_visible():
            button.click()


def open_privatepay(page, *, fresh=False):
    if args.fragment:
        enter(page, service_link)
        expect(page.get_by_text('Selected service: privatepay.x402', exact=True)).to_be_visible()
        expect(page).to_have_url(origin + entry + service_link)
    else:
        if fresh:
            enter(page)
        nav(page, 'PrivatePAY')


with sync_playwright() as play:
    browser = play.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM'), args=['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
    context = browser.new_context(viewport={'width': 390, 'height': 840}, service_workers='block')
    context.route('**/*', intercept)
    context.set_default_timeout(90000)
    expect.set_options(timeout=90000)
    page = context.new_page()
    if args.fragment:
        open_privatepay(page, fresh=True)
        expect(page.get_by_role('combobox', name='Paying wallet')).to_have_value('')
        assert not any((quotes, checkouts, approvals, submissions, status_reads))
        page.get_by_role('button', name='Open wallets', exact=True).click()
    else:
        enter(page)
        nav(page, 'Wallets')
    tools = page.locator('.wallet-local-tools')
    tools.locator('summary').click()
    tools.get_by_role('button', name='Import recovery phrase').click()
    dialog = page.get_by_role('dialog')
    dialog.get_by_label('Recovery phrase').fill(' '.join(['abandon'] * 11 + ['about']))
    dialog.get_by_label('Unlock passphrase').fill(password)
    dialog.get_by_role('button', name='Restore & encrypt').click()
    expect(tools.get_by_text(payer, exact=True)).to_be_visible()
    open_privatepay(page)
    expect(page.get_by_label('Requested amount (USDC)')).to_have_value('')
    assert not any((quotes, checkouts, approvals, submissions, status_reads))
    page.get_by_role('button', name='Use this recipient').click()
    page.get_by_label('Requested amount (USDC)').fill('1.25')
    page.get_by_role('button', name='Request exact quote').click()
    expect(page.get_by_role('region', name='Service quote')).to_contain_text('1.250000 USDC')
    assert len(quotes) == 1 and not checkouts and not approvals and not submissions
    stale_tab = context.new_page()
    enter(stale_tab)
    nav(stale_tab, 'PrivatePAY')
    expect(stale_tab.get_by_label('Requested amount (USDC)')).to_have_value('')
    page.get_by_role('button', name='Prepare reviewed checkout').click()
    expect(page.get_by_role('button', name='Sign & verify payment')).to_be_visible()
    assert checkouts == quotes and not approvals and not submissions
    page.get_by_label('Unlock local wallet').fill(password)
    sign = page.get_by_role('button', name='Sign & verify payment')
    expect(sign).to_be_disabled()
    expect(page.get_by_text('PrivatePAY status unavailable', exact=True)).to_be_visible()
    paying_wallet = page.get_by_role('combobox', name='Paying wallet')
    selected_payer = paying_wallet.input_value()
    assert selected_payer.startswith('local:')
    request_id = checkouts[0][0]  # Binds the original quote nonce, amount, resource and provider.
    review = page.locator('.quote-result')
    original_review = review.inner_text()
    assert request_id in original_review and payment_id in original_review
    previous_reads = len(rail_responses)
    assert rail_responses == [(503, False)] * previous_reads and previous_reads > 0
    retry = page.get_by_role('button', name='Retry PrivatePAY rail status')
    rail_status = 200
    with page.expect_response(lambda res: res.url == exchange + '/api/privatepay/status' and res.status == 200):
        retry.click()
    expect(retry).to_be_enabled()
    expect(sign).to_be_disabled()
    rail_operational = True
    retry.click()
    expect(sign).to_be_enabled()
    expect(retry).to_have_count(0)
    expect(paying_wallet).to_have_value(selected_payer)
    assert rail_responses[previous_reads:] == [(200, False), (200, True)]
    assert review.inner_text() == original_review
    assert len(quotes) == len(checkouts) == 1 and not approvals and not submissions and not status_reads
    sign.click()
    expect(page.get_by_role('button', name='Confirm payment & settle')).to_be_visible()
    assert len(approvals) == 1 and not submissions
    page.get_by_role('button', name='Confirm payment & settle').click()
    expect(page.get_by_text('Settlement is unresolved.', exact=False)).to_be_visible()
    expect(page.get_by_role('button', name='Start a new payment')).to_be_disabled()
    expect(page.get_by_role('alert')).to_be_visible()
    stale_tab.get_by_role('button', name='Use this recipient').click()
    stale_tab.get_by_label('Requested amount (USDC)').fill('1.25')
    stale_tab.get_by_role('button', name='Request exact quote').click()
    stale_tab.get_by_role('button', name='Prepare reviewed checkout').click()
    expect(stale_tab.get_by_text('Settlement is unresolved.', exact=False)).to_be_visible()
    expect(stale_tab.get_by_role('alert')).to_contain_text('another window')
    assert len(checkouts) == len(submissions) == 1
    stale_tab.close()
    page.close()
    rail_status, rail_operational = 503, False
    page = context.new_page()
    open_privatepay(page, fresh=True)
    expect(page.get_by_text('Settlement is unresolved.', exact=False)).to_be_visible()
    assert not status_reads and len(checkouts) == len(approvals) == len(submissions) == 1
    page.get_by_text('Quote another amount', exact=True).click()
    page.get_by_role('button', name='Use this recipient').click()
    page.get_by_label('Requested amount (USDC)').fill('2.5')
    page.get_by_role('button', name='Request exact quote').click()
    expect(page.get_by_role('region', name='Service quote')).to_contain_text('2.500000 USDC')
    assert len(quotes) == len(set(q[0] for q in quotes)) == 3 and len(checkouts) == 1
    expect(page.get_by_role('button', name='Prepare reviewed checkout')).to_have_count(0)
    retry = page.get_by_role('button', name='Retry PrivatePAY rail status')
    previous_reads = len(rail_responses)
    rail_status = 200
    with page.expect_response(lambda res: res.url == exchange + '/api/privatepay/status' and res.status == 200):
        retry.click()
    expect(retry).to_be_enabled()
    expect(page.get_by_text('Settlement is unresolved.', exact=False)).to_be_visible()
    expect(page.get_by_text(request_id, exact=True)).to_be_visible()
    expect(page.get_by_role('region', name='Service quote')).to_contain_text('2.500000 USDC')
    assert not status_reads and len(checkouts) == len(approvals) == len(submissions) == 1
    page.get_by_label('Unlock local wallet').fill(password)
    page.get_by_role('button', name='Sign to check payment status').click()
    expect(page.get_by_text('Receipt verified with the original payer', exact=True)).to_be_visible()
    expect(page.get_by_text('Service fulfillment is unconfirmed.', exact=False)).to_be_visible()
    expect(page.get_by_role('button', name='Start a new payment')).to_be_enabled()
    receipt = page.get_by_text('privatepay:' + 'b' * 32, exact=True)
    expect(receipt).to_be_visible()
    rail_operational = True
    retry.click()
    expect(page.get_by_text('PrivatePAY rail ready', exact=True)).to_be_visible()
    expect(receipt).to_be_visible()
    expect(page.get_by_role('combobox', name='Paying wallet')).to_have_value(selected_payer)
    assert rail_responses[previous_reads:] == [(200, False), (200, True)]
    assert len(quotes) == 3 and len(checkouts) == len(approvals) == len(submissions) == 1
    assert status_reads == submissions == [request_id] and not errors
    scope = 'signed-in fixture' if signed_in else 'guest'
    if args.fragment:
        rejected = context.new_page()
        enter(rejected, '#payments?rail=privatepay&service=other.service')
        expect(rejected.get_by_role('alert')).to_contain_text('PrivatePAY x402 service')
        expect(rejected.get_by_role('button', name='Open Payments')).to_be_visible()
        expect(rejected.get_by_role('button', name='Request exact quote')).to_have_count(0)
        assert len(quotes) == 3 and checkouts == [(request_id, '1250000')]
        assert len(approvals) == 1 and submissions == status_reads == [request_id] and not errors
        scope += ' · service fragment on entry and recovery · unknown service rejected'
    print(f'PASS Chromium {browser.version} 390px · {scope} · 503 → inactive → ready · 4 explicit readiness GETs · original payer and reviewed checkout retained · 3 read-only quotes · 1 checkout · 1 payment signature · 1 settlement request · stale tab blocked · closed tab recovery · 1 payer-signed receipt read · fulfillment unconfirmed', flush=True)
    context.close()
    browser.close()
