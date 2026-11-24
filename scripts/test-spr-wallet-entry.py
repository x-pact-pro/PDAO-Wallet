"""Offline compiled Wallets journey. Pass the fixture build directory as argv[1]."""
import json
import hashlib
import base64
import mimetypes
import os
from pathlib import Path
import shutil
import sys
import tempfile
from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright

dist = Path(sys.argv[1]).resolve()
fixture = json.loads((Path(__file__).parent / 'fixtures/spr-indexed-history.json').read_text())
origin = 'http://127.0.0.1:5187'
gateway = 'rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
password = 'fixture passphrase only'
methods = []
errors = []
worker_requests = []
mode = 'history'
chrome_source = Path(__file__).resolve().parent.parent / 'platforms/chrome'
policy = json.loads((chrome_source / 'manifest.json').read_text())['content_security_policy']['extension_pages']
extension = '--extension' in sys.argv[2:]


def route_request(route):
    request = route.request
    url = urlsplit(request.url)
    if extension and url.scheme == 'chrome-extension' and f'chrome-extension://{url.netloc}' == origin:
        if 'sprPrivateRead.worker-' in url.path:
            worker_requests.append(url.path)
        return route.continue_()
    if url.netloc == '127.0.0.1:5187':
        target = (dist / url.path.lstrip('/')).resolve()
        if not target.is_relative_to(dist) or not target.is_file():
            return route.abort()
        if 'sprPrivateRead.worker-' in target.name:
            worker_requests.append(target.name)
        return route.fulfill(path=target, content_type=mimetypes.guess_type(target)[0] or 'application/octet-stream',
                             headers={'Content-Security-Policy': policy})
    headers = {'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
               'Access-Control-Allow-Headers': 'Authorization, Content-Type, Solana-Client, X-Solana-Client'}
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=headers)
    if url.hostname == gateway and url.path.startswith('/v1/spr/'):
        method = url.path.split('/')[-1]
        body = request.post_data_json
        assert set(body) == {'params'}
        assert request.headers.get('authorization') == 'Bearer offline-fixture-token'
        p = body['params']
        methods.append(method)
        if method == 'getUserRecords':
            assert p == {'owners': [fixture['owner']]}
            result = {'context': {'slot': 3, 'blockTime': 3}, 'records': [None]}
        else:
            assert p['minContextSlot'] == 3 and p['filters']['slot']['lte'] == 3
            groups = fixture['transactionGroups']['data']
            if method == 'getShieldedTransactionsByTags':
                groups = [g for g in groups if any(o['viewTag'] in p['tags'] for e in g['events'] for o in e['outputSlots'])]
            elif method == 'getShieldedTransactionsByNullifiers':
                groups = [g for g in groups if any(n in p['nullifiers'] for e in g['events'] for n in e['nullifiers'])]
            else:
                assert method == 'getEncryptedUtxosByTags'
                groups = []
            result = {**fixture['emptyPage'], 'data': groups if mode == 'history' else []}
        return route.fulfill(json={'network': 'mainnet', 'method': method, 'result': result}, headers=headers)
    if url.hostname == 'solana-rpc.publicnode.com' and request.method == 'POST':
        body = request.post_data_json
        if body.get('method') == 'getSlot':
            assert body['params'] == []  # Kit omits the default finalized commitment.
            return route.fulfill(json={'jsonrpc': '2.0', 'id': body['id'], 'result': 3}, headers=headers)
    route.abort()


def fill_and_read(panel, value):
    panel.get_by_label('Private balance unlock passphrase').fill(value)
    panel.get_by_role('button', name='Unlock and read private balance').click()


with sync_playwright() as p:
    args = ['--disable-background-networking', '--disable-component-update', '--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND']
    profile = tempfile.TemporaryDirectory(prefix='pdao-offline-spr-profile-')
    if extension:
        for name in ['manifest.json', 'open-wallet.js']:
            shutil.copyfile(chrome_source / name, dist / name)
        public_manifest = json.loads((dist / 'manifest.json').read_text())
        public_id_input = base64.b64decode(public_manifest['key']) if 'key' in public_manifest else bytes(dist)
        ext_id = ''.join(chr(97 + int(n, 16)) for n in hashlib.sha256(public_id_input).hexdigest()[:32])
        origin = 'chrome-extension://' + ext_id
        browser_context = p.chromium.launch_persistent_context(profile.name, executable_path=os.environ.get('PDAO_CHROMIUM'),
            ignore_default_args=['--disable-extensions'], args=args + [f'--disable-extensions-except={dist}', f'--load-extension={dist}'])
    else:
        browser = p.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM'), args=args)
        browser_context = browser.new_context(service_workers='block')
    browser_context.route('**/*', route_request)
    page = browser_context.new_page()
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    page.add_init_script("window.tokenReads=0; document.addEventListener('fixture-token-read',()=>window.tokenReads++)")
    expect.set_options(timeout=30000)
    page.goto(origin + '/scripts/fixtures/spr-wallet-entry.html#wallet', wait_until='domcontentloaded')
    tools = page.locator('.wallet-local-tools')
    tools.locator('summary').click()
    tools.get_by_role('button', name='Import recovery phrase').click()
    dialog = page.get_by_role('dialog')
    dialog.get_by_label('Recovery phrase').fill(' '.join(['abandon'] * 11 + ['about']))
    dialog.get_by_label('Unlock passphrase').fill(password)
    dialog.get_by_role('button', name='Restore & encrypt').click()
    expect(tools.get_by_text(fixture['owner'], exact=True)).to_be_visible()
    panel = page.locator('#private-ring-balances')
    panel.locator('summary').click()
    expect(panel.get_by_label('Private balance unlock passphrase')).to_be_visible()
    assert not methods and not worker_requests and page.evaluate('window.tokenReads') == 0
    fill_and_read(panel, 'incorrect')
    expect(panel.get_by_role('alert')).to_have_text('The passphrase did not unlock the selected local wallet.')
    assert not methods
    fill_and_read(panel, password)
    expect(panel.get_by_role('region', name='Private balance results')).to_be_visible()
    expect(panel.get_by_text('0.000000042 SOL', exact=True)).to_have_count(3)
    expect(panel.get_by_text('Merge · Within this wallet', exact=False)).to_have_count(2)
    assert {'getUserRecords', 'getShieldedTransactionsByTags', 'getEncryptedUtxosByTags',
            'getShieldedTransactionsByNullifiers'} == set(methods)
    panel.get_by_role('button', name='Lock private balance').click()
    expect(panel.get_by_text('0.000000042 SOL', exact=True)).to_have_count(0)
    mode = 'empty'
    fill_and_read(panel, password)
    expect(panel.get_by_text('No unspent shielded balance found.')).to_be_visible()
    expect(panel.get_by_text('No private activity found through this slot.')).to_be_visible()
    page.evaluate("document.dispatchEvent(new Event('fixture-owner-switch'))")
    expect(panel.get_by_role('region', name='Private balance results')).to_have_count(0)
    assert page.evaluate('window.tokenReads') == 3
    assert not errors, errors
    browser_context.close()
    if not extension:
        browser.close()
    profile.cleanup()
    print(f'PASS · {"Extension" if extension else "Web"} Wallets restore, zero reads on open, local unlock failure, two encrypted merges, exact SOL, lock, empty scan and owner switch')
