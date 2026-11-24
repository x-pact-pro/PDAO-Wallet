"""Compiled Wallet → real isolated Exchange handler. Invoke with a Vite dist and its Exchange checkout."""
import argparse
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit
from nacl.signing import VerifyKey
from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument('dist', type=Path)
parser.add_argument('exchange', type=Path)
args = parser.parse_args()
wallet = Path(__file__).resolve().parents[1]
exchange = args.exchange.resolve()
exchange_origin = 'https://agent.pdaowallet.com'
fixture = wallet/'scripts/fixtures/exchange-job-privatepay.mjs'
allowed = [fixture, wallet/'src/lib', wallet/'package.json', wallet/'node_modules', exchange/'src', exchange/'package.json', exchange/'node_modules']
node = shutil.which('node')
handler = subprocess.Popen([node, '--permission', *[f'--allow-fs-read={p}' for p in set(allowed + [p.resolve() for p in allowed])],
                            str(fixture), str(exchange)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env={'TZ':'UTC'})

def rpc(message):
    handler.stdin.write(json.dumps(message)+'\n'); handler.stdin.flush()
    result = json.loads(handler.stdout.readline())
    if 'fixtureError' in result:
        raise AssertionError(result['fixtureError'])
    return result

class Assets(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

server = ThreadingHTTPServer(('127.0.0.1',0), partial(Assets, directory=args.dist.resolve()))
Thread(target=server.serve_forever, daemon=True).start()
origin = f'http://127.0.0.1:{server.server_port}'
payer = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
other_payer = 'BLeUXTx9thHGT7VJUtF9vHEmfMDgW1nnKZ9UVer2CoLX'
other_phrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
password = 'disposable local fixture'
dropped = set()
errors = []
service = 'verify.deep'
seller_service = 'external.agent_fixture_commerce.paid_read'
fee_fields = ('service_subtotal_base_units', 'platform_fee_base_units', 'processing_fee_base_units',
              'privatepay_fee_base_units', 'total_base_units', 'treasury_base_units')
expected_fees = {service: ('500000','0','0','50000','550000','550000'),
                 seller_service: ('30000','3000','0','50000','83000','53000')}
pricing_by_service = {}
public_receipts = set()
completed_outputs = {}
delivery_outputs = {}
expected_read = None
buyer_key = VerifyKey(bytes.fromhex('f036276246a75b9de3349ed42b15e232f6518fc20f5fcd4f1d64e81f9bd258f7'))

def digest(value):
    wire = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
    return sha256(wire.encode()).hexdigest()

def check_keyed_pricing(body, request):
    terms = body['quote']['buyer_pricing']
    service_id = request['service_id']
    assert tuple(terms[key] for key in fee_fields) == expected_fees[service_id]
    assert terms['service_id'] == service_id and terms['payer'] == request['payer'] == payer
    assert terms['input_hash'] == digest(request['input'])
    assert terms['request_id'] == body['request_id'] and terms['job_id'] == body['job_id']
    challenge = body['payment_required']
    accept, = challenge['accepts']
    assert terms['payment_id'] == accept['extra']['paymentId']
    assert terms['challenge_hash'] == digest(challenge)
    assert terms['mint'] == accept['asset'] and terms['pay_to'] == accept['payTo']
    assert terms['pricing_digest'] == digest({k:v for k,v in terms.items() if k != 'pricing_digest'})
    pricing_by_service.setdefault(service_id, []).append(terms)

def check_public_response(path, body):
    if re.fullmatch(r'/api/jobs/job_[\w-]+', path) and body.get('payment_mode') == 'privatepay':
        assert body['id'] == path.rsplit('/', 1)[1]
        for key in ('result', 'result_hash', 'payer', 'expected_payer', 'service_id', 'input_hash', 'buyer_pricing'):
            assert body.get(key) is None, f'Public job exposed {key}'
    if re.fullmatch(r'/api/receipts/rvr_[0-9a-f]{32}', path):
        receipt_id = path.rsplit('/', 1)[1]
        assert body['receipt_id'] == receipt_id and body['status'] == 'VERIFIED'
        assert body['payment_mode'] == 'privatepay' and body['service'] == 'privatepay.x402'
        assert body['privacy_boundary'] == 'payment_and_purchase_metadata_redacted_from_public_receipt'
        for key in ('job_id', 'result', 'result_hash', 'evidence_hash', 'input_hash', 'payer', 'service_id', 'seller_service_id', 'buyer_pricing'):
            assert body.get(key) is None, f'Public receipt exposed {key}'
        public_receipts.add(receipt_id)

def check_delivery_request(req, path, headers, pricing, receipt_id):
    job_id = pricing['job_id']
    assert req.method == 'POST' and path == f'/api/jobs/{job_id}/privatepay/delivery'
    assert 'payment-signature' not in headers and 'idempotency-key' not in headers
    assert req.post_data_json == {
        'receipt_id': receipt_id, 'request_id': pricing['request_id'], 'payment_id': pricing['payment_id'],
    }
    scheme, credential = headers['authorization'].split(' ', 1)
    owner, issued, signature = credential.split('.')
    assert scheme == 'PrivatePAY-Delivery' and owner == payer == pricing['payer']
    assert re.fullmatch(r'\d{10}', issued) and -30 <= time.time() - int(issued) <= 300
    message = '\n'.join([
        'PrivateDAO PrivatePAY job delivery v1', f'origin={exchange_origin}',
        f'payer={owner}', f'job_id={job_id}', f'receipt_id={receipt_id}',
        f'request_id={pricing["request_id"]}', f'payment_id={pricing["payment_id"]}', f'issued_at={issued}',
    ]).encode()
    signature_bytes = base64.b64decode(signature, validate=True)
    assert len(signature_bytes) == 64 and base64.b64encode(signature_bytes).decode() == signature
    buyer_key.verify(message, signature_bytes)

def check_delivery_response(body, pricing, receipt_id):
    assert set(body) == {'job_id', 'receipt_id', 'request_id', 'payment_id', 'service_id', 'input_hash', 'result_hash', 'result'}
    for key in ('job_id', 'request_id', 'payment_id', 'service_id', 'input_hash'):
        assert body[key] == pricing[key], f'Delivery changed the original {key}'
    result = body['result']
    assert body['receipt_id'] == receipt_id and body['result_hash'] == digest(result)
    if pricing['service_id'] == seller_service:
        assert {'type': 'text', 'text': 'Synthetic provider response'} in result['content']
    else:
        assert result['verification_status'] == 'VERIFIED' and result['input_hash'] == digest({'local_fixture': True})
    job_id = pricing['job_id']
    if job_id in completed_outputs:
        assert result == completed_outputs[job_id], 'Recovered output differs from the original completion'
    assert job_id not in delivery_outputs, 'Unexpected repeat delivery read'
    delivery_outputs[job_id] = result

def intercept(route):
    req = route.request
    if req.url.startswith(origin+'/') and req.method == 'GET':
        return route.continue_()
    url = urlsplit(req.url)
    if url.netloc != urlsplit(exchange_origin).netloc or not url.path.startswith('/api/'):
        return route.abort()
    if url.path.startswith('/api/privatepay/x402') or url.path.endswith('/payment') or url.path.endswith('/payment-transaction'):
        errors.append('Unexpected payment route '+url.path); return route.abort()
    try:
        headers = req.all_headers()
        is_delivery = url.path.endswith('/privatepay/delivery') and req.method != 'OPTIONS'
        if is_delivery:
            assert expected_read is not None, 'Delivery read without an explicit buyer action'
            assert not url.query, 'Purchase references belong in the private request body'
            check_delivery_request(req, url.path, headers, *expected_read)
        elif expected_read is not None:
            assert req.method in ('GET', 'OPTIONS'), 'Payment or execution attempted during a result read'
        reply = rpc({'path':url.path,'method':req.method,'headers':headers,'body':req.post_data})
        if is_delivery:
            assert reply['statusCode'] == 200, f'Authorized original-result read returned HTTP {reply["statusCode"]}'
            check_delivery_response(json.loads(reply['body']), *expected_read)
        if req.method == 'GET' and reply['statusCode'] == 200 and re.fullmatch(r'/api/(jobs/job_[\w-]+|receipts/rvr_[0-9a-f]{32})', url.path):
            assert 'authorization' not in headers and 'payment-signature' not in headers
            check_public_response(url.path, json.loads(reply['body']))
        if req.method == 'POST' and url.path.endswith('/privatepay') and reply['statusCode'] == 200:
            body = json.loads(reply['body'])
            if body['status'] == 'completed' and 'result' in body:
                completed_outputs[body['job_id']] = body['result']
        if req.method == 'POST' and reply['statusCode'] == 402 and url.path in ('/api/jobs', '/api/external/jobs'):
            check_keyed_pricing(json.loads(reply['body']), req.post_data_json)
        stage = None
        if service == 'verify.deep' and req.method == 'POST':
            if url.path == '/api/jobs' and reply['statusCode'] == 402: stage = 'create'
            if url.path.endswith('/privatepay') and reply['statusCode'] == 200: stage = 'proof'
        if stage and stage not in dropped:
            dropped.add(stage); return route.abort('connectionreset')
        headers = {str(k):str(v) for k,v in reply.get('headers',{}).items()}
        route.fulfill(status=reply['statusCode'],headers=headers,body=reply.get('body',''))
    except Exception as error:
        errors.append(f'{req.method} {url.path}: {type(error).__name__} {error}'); route.abort()

def nav(page,name):
    page.locator('#wallet-navigation, button[aria-label="Open navigation"], .wallet-entry-guest').first.wait_for(state='attached')
    guest = page.get_by_role('button', name='Explore privately without sign-in')
    if guest.is_visible(): guest.click()
    menu = page.get_by_role('button',name='Open navigation')
    if menu.is_visible(): menu.click()
    page.locator('#wallet-navigation').get_by_role('button',name=name,exact=True).click()

def open_job(page, service_id, *, from_payments=False, select_payer=True):
    if from_payments:
        nav(page, 'PrivatePAY')
        services = page.get_by_label('Agent Exchange service')
        expect(services).to_have_value('')
        expect(page.get_by_label('Requested amount (USDC)')).to_have_count(0)
        services.select_option(service_id)
        expect(page.get_by_label('Paying wallet').locator('option:checked')).to_contain_text('PrivateDAO')
    else:
        nav(page,'Agent exchange')
        page.locator('.service-card-main').filter(has=page.get_by_text(service_id,exact=True)).click()
        page.get_by_label('Payment method').select_option('privatepay')
        if select_payer: page.get_by_label('Solana payer').select_option(label='On-device wallet · '+payer)
    page.locator('.service-json-label textarea').fill('{"record":{"local_fixture":true}}')
    return page.get_by_role('region',name='Job-specific PrivatePAY checkout')

def btn(panel,name):
    return panel.get_by_role('button',name=name,exact=True)

def restore_wallet(page, phrase, address):
    nav(page,'Wallets')
    local = page.locator('.wallet-local-tools')
    if not local.evaluate('(element) => element.open'):
        local.locator('summary').click()
    btn(local,'Import recovery phrase').click()
    dialog = page.get_by_role('dialog')
    dialog.get_by_label('Recovery phrase').fill(phrase)
    dialog.get_by_label('Unlock passphrase').fill(password)
    btn(dialog,'Restore & encrypt').click()
    expect(local.get_by_text(address,exact=True)).to_be_visible()

def expect_buyer_pricing(panel, service_id):
    region = panel.get_by_role('region', name='Original job price breakdown')
    expect(region).to_be_visible()
    pricing = pricing_by_service[service_id][0]
    labels = ('Service subtotal', 'Platform fee', 'Processing fee', 'PrivatePAY fee', 'Buyer total',
              'Treasury portion (included in total)')
    for label, field in zip(labels, fee_fields, strict=True):
        whole, fraction = divmod(int(pricing[field]), 1_000_000)
        expected = f'{whole}.{fraction:06d} USDC'
        if field == 'total_base_units':
            expected += ' · Solana Mainnet'
        row = region.locator('dl > div').filter(has=region.page.get_by_text(label, exact=True))
        expect(row.locator('dd')).to_have_text(expected)
    for key in ('pay_to', 'quote_id', 'request_id'):
        expect(region.get_by_text(pricing[key], exact=True)).to_be_visible()

def read_original_result(page, panel, service_id, receipt_id):
    global expected_read
    pricing = pricing_by_service[service_id][0]
    job_id = pricing['job_id']
    assert receipt_id in public_receipts and job_id not in delivery_outputs
    receipt = panel.get_by_role('link', name='Open verified job receipt')
    expect(receipt).to_have_attribute('href', f'{exchange_origin}/api/receipts/{receipt_id}')
    selector = page.get_by_label('Solana payer')
    output = panel.get_by_role('region', name='Purchased service result', exact=True).locator('pre')
    read_button = 'Read purchased service result'
    selector.select_option(label='On-device wallet · '+other_payer)
    expect(output).to_be_hidden()
    expect(panel.get_by_role('button', name=read_button, exact=True, disabled=False)).to_have_count(0)
    selector.select_option(label='On-device wallet · '+payer)
    expect(output).to_be_hidden()
    unlock = panel.get_by_label('Unlock result payer', exact=True)
    expect(unlock).to_have_value('')
    unlock.fill(password)
    before = rpc({'stats': True})
    expected_read = (pricing, receipt_id)
    try:
        btn(panel, read_button).click()
        expect(output).to_be_visible()
        assert json.loads(output.inner_text()) == delivery_outputs[job_id]
    finally:
        expected_read = None
    if service_id == seller_service:
        btn(panel, 'Close result').click()
    else:
        selector.select_option(label='On-device wallet · '+other_payer)
        expect(output).to_be_hidden()
        selector.select_option(label='On-device wallet · '+payer)
    expect(output).to_be_hidden()
    expect(receipt).to_be_visible()
    assert before == rpc({'stats': True}), 'Reading a delivered result changed execution or payment counts or original jobs'

def check_original_receipt(page, panel, receipt_id):
    receipt_url = f'{exchange_origin}/api/receipts/{receipt_id}'
    with page.expect_response(lambda response: response.url == receipt_url and response.request.method == 'GET') as receipt:
        btn(panel, 'Check original private job').click()
    assert receipt.value.status == 200
    expect(panel.get_by_text('Completed with a verified job receipt.', exact=False)).to_be_visible()

try:
    assert json.loads(handler.stdout.readline()) == {'ready':True}
    with sync_playwright() as play:
        browser = play.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM'), args=['--disable-background-networking','--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
        context = browser.new_context(viewport={'width':390,'height':844},service_workers='block')
        context.set_default_timeout(90000); expect.set_options(timeout=90000)
        context.route('**/*',intercept)
        page = context.new_page()
        page.goto(origin,wait_until='domcontentloaded'); btn(page,'Explore privately without sign-in').click()
        restore_wallet(page, ' '.join(['abandon']*11+['about']), payer)
        panel = open_job(page,service,from_payments=True); assert rpc({'stats':True})['createRequests']==0
        btn(panel,'Create private job quote').click(); expect(btn(panel,'Recover original private quote')).to_be_enabled()
        assert dropped == {'create'} and rpc({'stats':True})['providerCreates']==1
        page.close(); page = context.new_page(); page.goto(origin, wait_until='domcontentloaded'); panel=open_job(page,service)
        btn(panel,'Recover original private quote').click()
        expect_buyer_pricing(panel, service)
        btn(panel,'Review original job challenge').click()
        page.locator('.service-json-label textarea').fill('{"record":{"local_fixture":false}}')
        expect(panel.get_by_text('Restore the original service input to review and sign this job.')).to_be_visible()
        expect(btn(panel,'Sign reviewed job payment')).to_have_count(0)
        page.locator('.service-json-label textarea').fill('{"record":{"local_fixture":true}}')
        btn(panel,'Review original job challenge').click()
        original = rpc({'stats':True})['jobs'][0]['id']; expect(panel.get_by_text(original,exact=True)).to_be_visible()
        panel.get_by_label('Unlock job payer').fill(password); btn(panel,'Sign reviewed job payment').click()
        confirm=btn(panel,'Confirm 0.550000 USDC for this job'); expect(confirm).to_be_enabled()
        assert rpc({'stats':True})['proofs']==0
        confirm.click(); expect(panel.get_by_text('Submission was not confirmed.',exact=False)).to_be_visible()
        assert dropped=={'create','proof'}
        page.close(); page=context.new_page(); page.goto(origin, wait_until='domcontentloaded')
        restore_wallet(page, other_phrase, other_payer)
        panel=open_job(page,service,select_payer=False)
        expect_buyer_pricing(panel, service)
        expect(panel.get_by_text(original,exact=True)).to_be_visible(); expect(btn(panel,'Sign reviewed job payment')).to_have_count(0)
        first_receipt = rpc({'stats': True})['jobs'][0]['receipt']
        check_original_receipt(page, panel, first_receipt)
        stats=rpc({'stats':True}); assert stats['proofs']==stats['settlements']==stats['providerCreates']==stats['verifies']==1 and stats['createRequests']==2
        read_original_result(page, panel, service, first_receipt)
        service=seller_service
        page.locator('.service-card-main').filter(has=page.get_by_text(service,exact=True)).click()
        page.locator('.service-json-label textarea').fill('{"record":{"local_fixture":true}}'); page.get_by_label('Payment method').select_option('privatepay')
        page.get_by_label('Solana payer').select_option(label='On-device wallet · '+payer)
        panel=page.get_by_role('region',name='Job-specific PrivatePAY checkout')
        btn(panel,'Create private job quote').click()
        expect_buyer_pricing(panel, service)
        btn(panel,'Review original job challenge').click(); panel.get_by_label('Unlock job payer').fill(password)
        btn(panel,'Sign reviewed job payment').click(); panel.get_by_role('button',name='Confirm ',exact=False).click()
        expect(panel.get_by_text('Completed with a verified job receipt.',exact=False)).to_be_visible()
        expect(panel.get_by_text('Private seller settlement status is unavailable to buyers.',exact=False)).to_be_visible()
        expect_buyer_pricing(panel, service)
        page.reload(wait_until='domcontentloaded')
        panel = open_job(page, service, select_payer=False)
        expect_buyer_pricing(panel, service)
        seller_job = pricing_by_service[service][0]['job_id']
        seller_receipt = next(j['receipt'] for j in rpc({'stats':True})['jobs'] if j['id'] == seller_job)
        check_original_receipt(page, panel, seller_receipt)
        read_original_result(page, panel, service, seller_receipt)
        assert set(delivery_outputs) == {original, seller_job}
        stats=rpc({'stats':True}); assert not errors and not stats['failures'], (errors,stats['failures'])
        assert stats['proofs']==stats['settlements']==stats['verifies']==stats['providerCreates']==2 and stats['sellerCalls']==1
        first, retry = pricing_by_service['verify.deep']
        assert first == retry and len(pricing_by_service[seller_service]) == 1
        assert len(stats['jobs'])==2 and len({j['receipt'] for j in stats['jobs']})==2
        assert public_receipts == {j['receipt'] for j in stats['jobs']}
        records=page.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('pdao-exchange-privatepay:')).map(k=>JSON.parse(localStorage[k])).flat()")
        assert len(records)==2 and all(r['submitted'] and r['receiptId'] for r in records)
        for record in records:
            assert set(record) <= {'token','serviceId','seller','inputHash','serverInputHash','payer','createdAt','jobId','requestId',
                                   'paymentId','quoteId','challengeHash','quote','buyerPricing','submitted','receiptId'}
            assert set(record['quote']) == {'hash','proofTermsHash','pricingDigest','amount','recipient','expiresAt'}
            assert record['payer'] == payer and record['quote']['hash'] == record['challengeHash']
            assert record['buyerPricing'] == pricing_by_service[record['serviceId']][0]
            assert record['quote']['pricingDigest'] == record['buyerPricing']['pricing_digest']
        persisted = page.evaluate('JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)])')
        for marker in ('PrivatePAY-Delivery ', digest({'local_fixture': True}), 'Synthetic provider response'):
            assert marker not in persisted, 'Delivery credential or private output found in Web Storage'
        print(json.dumps({'fixture':'compiled Wallet and actual Exchange handler, synthetic merchant/facilitator, Solana RPC and seller MCP',
                          'viewport':{'width':390,'height':844},'nodeReceiverNetworkPermission':False,
                          'droppedAcknowledgements':sorted(dropped),'storedPaymentCredentials':0,
                          'standaloneCheckoutRequests':0,'inputEditRetiredUnsignedReview':True,
                          'originalPricingOnCreateRetry':True,
                          'authenticatedDeliveryReads':len(delivery_outputs),'publicRedactedReceipts':len(public_receipts),
                          'resultHashesByJob':{job_id:digest(result) for job_id,result in delivery_outputs.items()},
                          'exchangeHandlerSha256':sha256((exchange/'src/handler.mjs').read_bytes()).hexdigest(),
                          'buyerFeesBaseUnits':{s:{k:rows[0][k] for k in fee_fields} for s,rows in pricing_by_service.items()},
                          'buyerTotalsBaseUnits':{r['serviceId']:r['quote']['amount'] for r in records},**stats},indent=2))
        context.close(); browser.close()
finally:
    handler.stdin.close(); handler.wait(timeout=10); server.shutdown(); server.server_close()
