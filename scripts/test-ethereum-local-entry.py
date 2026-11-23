"""Offline compiled guest → Ethereum Market → local vault → explicit signature.

Pass the Vite dist, a {router,quoter} verified Ethereum bytecode fixture, and
an evidence directory. All RPC calls are intercepted. Node decodes the signed
transaction independently and has no network permission.
"""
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

repo = Path(__file__).resolve().parents[1]
dist, codes_path, out = [Path(arg).resolve() for arg in sys.argv[1:]]
codes = json.loads(codes_path.read_text())
router = '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45'
quoter = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e'
factory = '0x1F98431c8aD98523631AE4a59f267346ea31F984'
usdc = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
weth = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
pool = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640'
external = '0x' + '44' * 20
password = 'disposable fixture passphrase'
input_units, output_units, minimum_units = 10**15, 1_800_000, 1_791_000
out.mkdir(parents=True, exist_ok=True)
checked, page_errors = [], []
phase = {'account': '', 'allow_submit': False}


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=dist))
Thread(target=server.serve_forever, daemon=True).start()
origin = f'http://127.0.0.1:{server.server_port}'

# Decode the wire using ethers, without the wallet's swap validation helpers.
decoder = """
const fs = require('node:fs'), { Transaction, Interface, getAddress } = require('ethers');
const {raw, expected} = JSON.parse(fs.readFileSync(0,'utf8'));
const tx = Transaction.from(raw);
const abi = new Interface(['function multicall(uint256 deadline,bytes[] calls)',
  'function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))','function refundETH()']);
const [deadline,calls] = abi.decodeFunctionData('multicall',tx.data);
const [input,output,fee,recipient,amount,minimum,limit] = abi.decodeFunctionData('exactInputSingle',calls[0])[0];
if (!tx.isSigned() || !tx.hash || getAddress(tx.from)!==getAddress(expected) || tx.chainId!==1n ||
    tx.type!==0 || tx.nonce!==4 || tx.gasPrice!==2n || calls.length!==2 || calls[1]!==abi.encodeFunctionData('refundETH') ||
    deadline<=Date.now()/1000 || deadline>Date.now()/1000+185 || limit!==0n) throw Error('Original signature or route fields differ');
console.log(JSON.stringify({from:tx.from,router:tx.to,value:String(tx.value),input,output,fee:String(fee),
  recipient,amount:String(amount),minimum:String(minimum),hash:tx.hash}));
"""


def word(n):
    return f'{n:064x}'


def intercept(route):
    req = route.request
    if req.url.startswith(origin + '/') and req.method == 'GET':
        return route.continue_()
    url = urlsplit(req.url)
    if url.hostname != 'ethereum-rpc.publicnode.com':
        return route.abort()
    headers = {'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type',
               'access-control-allow-methods': 'POST,OPTIONS'}
    if req.method == 'OPTIONS':
        return route.fulfill(status=204, headers=headers)
    assert req.method == 'POST'
    body = req.post_data_json
    method, params = body['method'], body['params']
    assert password not in req.post_data
    if method == 'eth_sendRawTransaction':
        assert phase['allow_submit'] and not checked
        result = subprocess.run(['node', '--permission', '--allow-fs-read=' + str(repo / 'node_modules'),
                                 '-e', decoder], cwd=repo, text=True, check=True, capture_output=True,
                                input=json.dumps({'raw': params[0], 'expected': phase['account']}))
        tx = json.loads(result.stdout)
        assert tx['router'] == router and tx['input'] == weth and tx['output'] == usdc and tx['fee'] == '500'
        assert tx['recipient'] == tx['from'] and int(tx['amount']) == int(tx['value']) == input_units
        assert int(tx['minimum']) == minimum_units
        checked.append(tx)
        return route.abort('connectionreset')
    if method == 'eth_getCode':
        result = codes['router' if params[0].lower() == router.lower() else 'quoter']
    elif method == 'eth_getBlockByNumber':
        result = {'number': '0x200', 'timestamp': hex(int(time.time()))}
    elif method == 'eth_call':
        data = params[0]['data'].removeprefix('0x')
        to = params[0]['to'].lower()
        if to == factory.lower():
            tier = int(data[-64:], 16)
            result = '0x' + word(int(pool, 16) if tier == 500 else 0)
        elif to == quoter.lower():
            result = '0x' + ''.join(word(n) for n in [output_units, 1, 0, 100000])
        elif to == router.lower():
            result = '0x' + ''.join(word(n) for n in [32, 2, 64, 128, 32, output_units, 0])
        else:
            return route.abort()
    elif method == 'eth_getTransactionByHash':
        assert checked and params == [checked[0]['hash']]
        result = None
    else:
        values = {'eth_chainId': '0x1', 'eth_getTransactionCount': '0x4', 'eth_gasPrice': '0x2',
                  'eth_estimateGas': '0x186a0', 'eth_getBalance': hex(10**18)}
        if method not in values:
            return route.abort()
        result = values[method]
    return route.fulfill(json={'id': body['id'], 'jsonrpc': '2.0', 'result': result}, headers=headers)


def button(scope, name):
    return scope.get_by_role('button', name=name, exact=True)


def navigate(page, name):
    menu = button(page, 'Open navigation')
    if menu.is_visible():
        menu.click()
    button(page.locator('#wallet-navigation'), name).click()


def enter(page):
    navigate(page, 'Trade')
    page.get_by_role('button', name=re.compile('^Trading desk,')).click()
    button(page, 'Ethereum swap').click()
    return page.get_by_role('region', name='Ethereum same-chain swap')


def settings(desk):
    summary = desk.get_by_text('Swap settings', exact=False).filter(visible=True).first
    summary.click()


def guests(browser, install=False):
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
    ctx.route('**/*', intercept)
    if install:
        ctx.add_init_script("""(() => {
          window.externalMutations = 0;
          const detail = {info:{uuid:'fixture',name:'Fixture EVM',rdns:'fixture.invalid',icon:''},provider:{
            request:async ({method}) => {
              if(method==='eth_chainId')return '0x1';
              if(method==='eth_accounts'||method==='eth_requestAccounts')return ['ADDRESS'];
              window.externalMutations++;throw Error('No fixture signing permission');
            }
          }};
          window.addEventListener('eip6963:requestProvider',()=>window.dispatchEvent(new CustomEvent('eip6963:announceProvider',{detail})));
        })()""".replace('ADDRESS', external))
    page = ctx.new_page()
    page.on('pageerror', lambda error: page_errors.append(str(error)[:110]))
    page.set_default_timeout(60000)
    page.goto(origin, wait_until='commit')
    button(page, 'Explore privately without sign-in').click()
    return ctx, page


try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('PDAO_CHROMIUM', '/opt/google/chrome/chrome'),
                                     args=['--no-proxy-server', '--disable-background-networking',
                                           '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
        expect.set_options(timeout=60000)
        ctx, p = guests(browser)
        desk = enter(p)
        amount = desk.get_by_label('Input amount (ETH)')
        amount.fill('0.001')
        settings(desk)
        slippage = desk.get_by_label('Maximum slippage (%)')
        expect(slippage).to_have_value('0')
        slippage.fill('0.5')
        button(desk, 'Create a PDAO wallet').click()
        dialog = p.get_by_role('dialog')
        dialog.get_by_role('checkbox').check()
        dialog.get_by_label('Unlock passphrase').fill(password)
        button(dialog, 'Encrypt & save wallet').click()
        expect(dialog).to_have_count(0)
        expect(p).to_have_url(re.compile('#trade$'))
        expect(amount).to_have_value('0.001')
        expect(slippage).to_have_value('0.5')
        account = desk.get_by_label('Ethereum paying wallet')
        phase['account'] = re.search(r'0x[\da-fA-F]{40}', account.locator('option:checked').inner_text()).group()
        assert not checked
        button(desk, 'Review Ethereum swap').click()
        review = desk.get_by_role('region', name='Reviewed Ethereum transaction')
        expect(review.get_by_text('Minimum received 1.791 USDC', exact=False)).to_be_visible()
        expect(review.get_by_text('Maximum network fee', exact=False)).to_be_visible()
        confirm = button(review, 'Confirm Ethereum swap')
        expect(confirm).to_be_disabled()
        assert not checked
        unlock = review.get_by_label('Unlock Ethereum wallet')
        unlock.fill('wrong local fixture passphrase')
        confirm.click()
        expect(desk.get_by_role('alert')).to_contain_text('passphrase')
        expect(unlock).to_have_value('')
        expect(confirm).to_be_disabled()
        assert not checked
        p.screenshot(path=out / 'review-local.png')
        unlock.fill(password)
        assert not checked
        phase['allow_submit'] = True
        confirm.click()
        expect(desk.get_by_role('alert')).to_contain_text('Submission acknowledgement unavailable')
        phase['allow_submit'] = False
        assert len(checked) == 1
        button(desk, 'Check original Ethereum receipt').click()
        expect(desk.get_by_text('Waiting for the original transaction.', exact=True)).to_be_visible()
        expect(confirm).to_have_count(0)
        p.screenshot(path=out / 'original-hash.png')
        ctx.close()

        ctx, p = guests(browser, install=True)
        navigate(p, 'Wallets')
        button(p, 'Choose a connection').click()
        p.get_by_role('button', name=re.compile('Fixture EVM.*Detected')).click()
        expect(p.get_by_role('heading', name='Connected accounts')).to_be_visible()
        desk = enter(p)
        desk.get_by_label('Ethereum paying wallet').select_option(index=1)
        expect(button(desk, 'Review Ethereum swap')).to_be_visible()
        expect(desk.get_by_label('Ethereum paying wallet').locator('option:checked')).to_contain_text('Fixture EVM')
        create = button(desk, 'Create a PDAO wallet')
        restore = button(desk, 'Restore a PDAO wallet')
        expect(create).to_be_visible()
        expect(restore).to_be_visible()
        expect(desk.get_by_text('Use a PDAO wallet', exact=True)).to_have_count(0)
        button(desk, 'Reverse swap direction').click()
        desk.get_by_label('Input amount (USDC)').fill('3.25')
        create.scroll_into_view_if_needed()
        p.screenshot(path=out / 'external-payer-inline-setup.png')
        create.click()
        dialog = p.get_by_role('dialog')
        expect(dialog.get_by_role('heading', name='Create your wallet')).to_be_visible()
        button(dialog, 'Cancel').click()
        expect(desk.get_by_label('Ethereum paying wallet').locator('option:checked')).to_contain_text('Fixture EVM')
        expect(desk.get_by_label('Input amount (USDC)')).to_have_value('3.25')
        restore.click()
        dialog.get_by_label('Recovery phrase').fill(' '.join(['abandon'] * 11 + ['about']))
        dialog.get_by_label('Unlock passphrase').fill(password)
        button(dialog, 'Restore & encrypt').click()
        expect(dialog).to_have_count(0)
        expect(desk.get_by_label('Ethereum paying wallet').locator('option:checked')).to_contain_text('PDAO Wallet')
        expect(desk.get_by_label('Input amount (USDC)')).to_have_value('3.25')
        expect(button(desk, 'Choose receive token, ETH')).to_be_visible()
        expect(p).to_have_url(re.compile('#trade$'))
        expect(button(desk, 'Confirm Ethereum swap')).to_have_count(0)
        assert p.evaluate('window.externalMutations') == 0 and len(checked) == 1 and not page_errors
        p.screenshot(path=out / 'restored-local-draft.png')
        browser.close()
    entry = next((dist / 'assets').glob('index-*.js'))
    detail = {'entry': entry.name, 'sha256': hashlib.sha256(entry.read_bytes()).hexdigest(),
              'signedWithNewLocalVault': True, 'wrongPasswordCleared': True, 'signedAfterExplicitConfirm': True,
              'interceptedTransactions': checked, 'liveSubmissions': 0, 'externalMutations': 0,
              'lostAckReadOriginalOnly': True, 'externalCreateRestoreVisibleBeforeReview': True,
              'externalRestorePreservedUsdcToEthDraft': True}
    (out / 'result.json').write_text(json.dumps(detail, indent=2) + '\n')
    print('PASS local Ethereum Market consent, intercepted signature, recovery and selected external → local restore')
finally:
    server.shutdown()
    server.server_close()
