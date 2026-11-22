"""Compiled Wallet → real isolated Exchange handler. Invoke with a Vite dist and its Exchange checkout."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument('dist', type=Path)
parser.add_argument('exchange', type=Path)
args = parser.parse_args()
wallet = Path(__file__).resolve().parents[1]
exchange = args.exchange.resolve()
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
password = 'disposable local fixture'
dropped = set()
errors = []
service = 'verify.deep'

def intercept(route):
    req = route.request
    if req.url.startswith(origin+'/') and req.method == 'GET':
        return route.continue_()
    url = urlsplit(req.url)
    if url.netloc != 'agents.privatedao.org' or not url.path.startswith('/api/'):
        return route.abort()
    if url.path.startswith('/api/privatepay/x402') or url.path.endswith('/payment') or url.path.endswith('/payment-transaction'):
        errors.append('Unexpected payment route '+url.path); return route.abort()
    try:
        reply = rpc({'path':url.path,'method':req.method,'headers':req.headers,'body':req.post_data})
        stage = None
        if service == 'verify.deep' and req.method == 'POST':
            if url.path == '/api/jobs' and reply['statusCode'] == 402: stage = 'create'
            if url.path.endswith('/privatepay') and reply['statusCode'] == 200: stage = 'proof'
        if stage and stage not in dropped:
            dropped.add(stage); return route.abort('connectionreset')
        headers = {str(k):str(v) for k,v in reply.get('headers',{}).items()}
        route.fulfill(status=reply['statusCode'],headers=headers,body=reply.get('body',''))
    except Exception as error:
        errors.append(str(error)); route.abort()

def nav(page,name):
    page.locator('#wallet-navigation, button[aria-label="Open navigation"], .wallet-entry-guest').first.wait_for(state='attached')
    guest = page.get_by_role('button', name='Explore privately without sign-in')
    if guest.is_visible(): guest.click()
    menu = page.get_by_role('button',name='Open navigation')
    if menu.is_visible(): menu.click()
    page.locator('#wallet-navigation').get_by_role('button',name=name,exact=True).click()

def open_job(page, service_id, select_payer=True):
    nav(page,'Agent exchange')
    page.locator('.service-card-main').filter(has=page.get_by_text(service_id,exact=True)).click()
    page.locator('.service-json-label textarea').fill('{"record":{"local_fixture":true}}')
    page.get_by_label('Payment method').select_option('privatepay')
    if select_payer: page.get_by_label('Solana payer').select_option(label='On-device wallet · '+payer)
    return page.get_by_role('region',name='Job-specific PrivatePAY checkout')

def btn(panel,name):
    return panel.get_by_role('button',name=name,exact=True)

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
        nav(page,'Wallets'); local = page.locator('.wallet-local-tools'); local.locator('summary').click(); btn(local,'Import recovery phrase').click()
        dialog = page.get_by_role('dialog'); dialog.get_by_label('Recovery phrase').fill(' '.join(['abandon']*11+['about']))
        dialog.get_by_label('Unlock passphrase').fill(password); btn(dialog,'Restore & encrypt').click(); expect(local.get_by_text(payer,exact=True)).to_be_visible()
        panel = open_job(page,service); assert rpc({'stats':True})['createRequests']==0
        btn(panel,'Create private job quote').click(); expect(btn(panel,'Recover original private quote')).to_be_enabled()
        assert dropped == {'create'} and rpc({'stats':True})['providerCreates']==1
        page.close(); page = context.new_page(); page.goto(origin, wait_until='domcontentloaded'); panel=open_job(page,service)
        btn(panel,'Recover original private quote').click(); btn(panel,'Review original job challenge').click()
        expect(panel.get_by_text('0.550000 USDC · Solana Mainnet',exact=True)).to_be_visible()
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
        page.close(); page=context.new_page(); page.goto(origin, wait_until='domcontentloaded'); panel=open_job(page,service,False)
        expect(panel.get_by_text(original,exact=True)).to_be_visible(); expect(btn(panel,'Sign reviewed job payment')).to_have_count(0)
        btn(panel,'Check original private job').click(); expect(panel.get_by_text('Completed with a verified job receipt.',exact=False)).to_be_visible()
        stats=rpc({'stats':True}); assert stats['proofs']==stats['settlements']==stats['providerCreates']==stats['verifies']==1 and stats['createRequests']==2
        assert panel.get_by_role('link',name='Open verified job receipt').get_attribute('href').endswith('/'+stats['jobs'][0]['receipt'])
        service='external.agent_fixture_commerce.paid_read'
        page.locator('.service-card-main').filter(has=page.get_by_text(service,exact=True)).click()
        page.locator('.service-json-label textarea').fill('{"record":{"local_fixture":true}}'); page.get_by_label('Payment method').select_option('privatepay')
        page.get_by_label('Solana payer').select_option(label='On-device wallet · '+payer)
        panel=page.get_by_role('region',name='Job-specific PrivatePAY checkout')
        btn(panel,'Create private job quote').click(); btn(panel,'Review original job challenge').click(); panel.get_by_label('Unlock job payer').fill(password)
        btn(panel,'Sign reviewed job payment').click(); panel.get_by_role('button',name='Confirm ',exact=False).click()
        expect(panel.get_by_text('Completed with a verified job receipt.',exact=False)).to_be_visible()
        expect(panel.get_by_text('Private seller settlement status is unavailable to buyers.',exact=False)).to_be_visible()
        stats=rpc({'stats':True}); assert not errors and not stats['failures'], (errors,stats['failures'])
        assert stats['proofs']==stats['settlements']==stats['verifies']==stats['providerCreates']==2 and stats['sellerCalls']==1
        assert len(stats['jobs'])==2 and len({j['receipt'] for j in stats['jobs']})==2
        records=page.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('pdao-exchange-privatepay:')).map(k=>JSON.parse(localStorage[k])).flat()")
        assert len(records)==2 and all(r['submitted'] and r['receiptId'] for r in records)
        for record in records:
            assert set(record) <= {'token','serviceId','seller','inputHash','payer','createdAt','jobId','requestId','paymentId','challengeHash','quote','submitted','receiptId'}
            assert set(record['quote']) == {'hash','proofTermsHash','amount','recipient','expiresAt'}
            assert record['payer'] == payer and record['quote']['hash'] == record['challengeHash']
        print(json.dumps({'fixture':'compiled Wallet and actual Exchange handler, synthetic merchant/facilitator, Solana RPC and seller MCP',
                          'viewport':{'width':390,'height':844},'nodeReceiverNetworkPermission':False,
                          'droppedAcknowledgements':sorted(dropped),'storedPaymentCredentials':0,
                          'standaloneCheckoutRequests':0,'inputEditRetiredUnsignedReview':True,
                          'buyerTotalsBaseUnits':{r['serviceId']:r['quote']['amount'] for r in records},**stats},indent=2))
        context.close(); browser.close()
finally:
    handler.stdin.close(); handler.wait(timeout=10); server.shutdown(); server.server_close()
