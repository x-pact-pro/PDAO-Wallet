"""Exercise the unchanged Firefox XPI through its toolbar and approval UI.

Run only in an offline GitHub-hosted network namespace. The test dApp is served
on loopback; the wallet uses a public, unfunded BIP39 fixture. Nothing is sent to
a blockchain. No browser permission is injected or silently pre-granted.
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import zipfile

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

helper_spec = importlib.util.spec_from_file_location(
    'firefox_upgrade', Path(__file__).with_name('firefox-upgrade-smoke.py'))
helper = importlib.util.module_from_spec(helper_spec)
helper_spec.loader.exec_module(helper)

SOURCE = os.environ.get('PDAO_CANDIDATE_COMMIT', '')
PREVIOUS_VERSION = '1.0.913'
PREVIOUS_SHA256 = '235dca77127e3275222826f906d498e433dd63ad21ece65aa55ae9e9f4fa1d0d'
MESSAGE = 'PDAO Firefox offline acceptance: review these exact public bytes.'
PAGE = b'''<!doctype html><html lang="en"><meta charset="utf-8">
<title>PDAO offline dApp acceptance</title><h1>Offline public-fixture dApp</h1>
<script>
window.pdaoTest = { evm: null, solana: null, result: null };
addEventListener('eip6963:announceProvider', event => {
  if (event.detail.info.rdns === 'org.privatedao.wallet') pdaoTest.evm = event.detail.provider;
});
const api = {register(wallet) { if (wallet.name === 'PDAO Wallet') pdaoTest.solana = wallet; }};
addEventListener('wallet-standard:register-wallet', event => event.detail(api));
dispatchEvent(new CustomEvent('wallet-standard:app-ready', {detail: api}));
dispatchEvent(new Event('eip6963:requestProvider'));
window.runPdao = operation => {
  pdaoTest.result = null;
  Promise.resolve().then(operation).then(
    result => pdaoTest.result = {ok:true, result},
    error => pdaoTest.result = {ok:false, code:error.code, message:String(error.message)});
};
</script></html>'''


class PageHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(PAGE)))
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self, *args):
        pass


class DappAcceptance(helper.Acceptance):
    def __init__(self, output):
        super().__init__(output)
        self.report.update(applicationSource=SOURCE, checks={},
            notCovered=['AMO signing/publication', 'store delivery', 'Firefox Android',
                        'real Auth0 sign-in', 'funded transactions', 'RPC token retrieval'])
        self.servers = []

    def serve(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), PageHandler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        return 'http://127.0.0.1:' + str(server.server_port)

    def visible(self, selector):
        return [e for e in self.driver.find_elements(By.CSS_SELECTOR, selector)
                if e.is_displayed() and e.is_enabled()]

    def toolbar(self):
        before = set(self.driver.window_handles)
        self.driver.set_context('chrome')
        selector = ('.unified-extensions-item-action-button[data-extensionid="'
                    + helper.ADDON_ID + '"]')
        try:
            buttons = self.visible(selector)
            if not buttons:
                self.wait(lambda: self.visible('#unified-extensions-button'))[0].click()
                buttons = self.wait(lambda: self.visible(selector))
            assert len(buttons) == 1, 'Expected one visible PDAO extension action'
            buttons[0].click()
        finally:
            self.driver.set_context('content')
        opened = self.wait(lambda: list(set(self.driver.window_handles) - before))
        assert len(opened) == 1
        self.driver.switch_to.window(opened[0])
        self.wait(lambda: self.driver.current_url.startswith('moz-extension://'))
        return opened[0]

    def add_provider(self):
        self.button('Add PDAO to active dApp')
        # The optional-permission prompt is real Firefox chrome. Accept its
        # normal primary button; never call permissions APIs from this harness.
        def prompt_or_done():
            self.driver.set_context('chrome')
            buttons = self.visible('#addon-webext-permissions-notification .popup-notification-primary-button')
            if buttons:
                assert len(buttons) == 1
                buttons[0].click()
                self.report['permissionPrompt'] = 'accepted through browser UI'
                self.driver.set_context('content')
                return True
            self.driver.set_context('content')
            if 'PDAO Wallet is available to ' in self.text():
                self.report['permissionPrompt'] = 'Firefox granted the requested permissions without a prompt'
                return True
            return False
        self.wait(prompt_or_done)
        self.wait(lambda: 'PDAO Wallet is available to ' in self.text())
        self.report['checks']['permissionRequestCompletedThroughProductUi'] = True

    def request(self, script):
        self.driver.execute_script('runPdao(() => (' + script + '));')

    def result(self):
        return self.wait(lambda: self.driver.execute_script('return pdaoTest.result'))

    def review(self, dapp, script):
        self.driver.switch_to.window(dapp)
        self.request(script)
        def find():
            for handle in self.driver.window_handles:
                if handle == dapp:
                    continue
                self.driver.switch_to.window(handle)
                if (self.driver.current_url.endswith('#dapp-approval')
                        and 'PDAO Wallet review' in self.text()
                        and 'No pending requests' not in self.text()
                        and ('Connection request' in self.text() or 'Message signing request' in self.text())):
                    return handle
            self.driver.switch_to.window(dapp)
            return False
        return self.wait(find)

    def finish(self, dapp, button):
        self.button(button)
        self.wait(lambda: 'No pending requests' in self.text())
        self.driver.switch_to.window(dapp)
        return self.result()


def main():
    candidate, previous, output = map(Path, sys.argv[1:])
    assert os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
    assert re.fullmatch(r'[0-9a-f]{40}', SOURCE), 'Exact candidate commit required'
    assert output.resolve().is_relative_to(Path(os.environ['RUNNER_TEMP']).resolve())
    output.mkdir(parents=True, exist_ok=True)
    test = DappAcceptance(output)
    try:
        for route in [['ip', 'route', 'show', 'default'], ['ip', '-6', 'route', 'show', 'default']]:
            assert not subprocess.check_output(route, text=True).strip(), 'Network must be offline'
        inventory = json.loads((candidate / 'release-manifest.json').read_text())
        assert inventory['commit'] == SOURCE, 'Candidate source mismatch'
        xpi = candidate / 'firefox-mv3.xpi'
        digest = hashlib.sha256(xpi.read_bytes()).hexdigest()
        assert next(a for a in inventory['artifacts'] if a['file'] == xpi.name)['sha256'] == digest
        with zipfile.ZipFile(xpi) as archive:
            manifest = json.loads(archive.read('manifest.json'))
            assert manifest['browser_specific_settings']['gecko']['id'] == helper.ADDON_ID
            assert manifest['background'] == {'scripts': ['open-wallet.js', 'dapp-background.mjs'], 'type': 'module'}
            for name in ['dapp-background.mjs', 'dapp-protocol.mjs', 'dapp-provider-content.js', 'dapp-provider-main.js']:
                assert archive.getinfo(name).file_size > 0
        test.report['candidate'] = {'sha256': digest, 'version': manifest['version'], 'commit': SOURCE}
        assert hashlib.sha256(previous.read_bytes()).hexdigest() == PREVIOUS_SHA256
        with zipfile.ZipFile(previous) as archive:
            previous_manifest = json.loads(archive.read('manifest.json'))
        assert previous_manifest['version'] == PREVIOUS_VERSION
        assert previous_manifest['browser_specific_settings']['gecko']['id'] == helper.ADDON_ID
        test.report['previousCandidate'] = {'version': PREVIOUS_VERSION, 'sha256': PREVIOUS_SHA256}
        options = Options()
        options.binary_location = os.environ['PDAO_FIREFOX_BINARY']
        options.add_argument('-headless')
        options.set_preference('browser.shell.checkDefaultBrowser', False)
        test.stage('launch_disposable_firefox')
        test.driver = webdriver.Firefox(options=options, service=Service(
            executable_path=os.environ['PDAO_GECKODRIVER'],
            service_args=['--log', 'error', '--allow-system-access'],
            log_output=str(output.parent / 'driver.log')))
        test.driver.set_window_size(1400, 1100)
        test.driver.set_page_load_timeout(60)
        test.driver.set_script_timeout(30)
        test.report['firefoxVersion'] = test.driver.capabilities['browserVersion']
        test.report['geckodriverVersion'] = test.driver.capabilities.get('moz:geckodriverVersion')
        assert test.driver.install_addon(str(previous.resolve()), temporary=True) == helper.ADDON_ID
        url = test.page_url()
        test.driver.get(url)
        test.installed_version(PREVIOUS_VERSION)
        test.stage('import_public_fixture')
        test.button('Import wallet')
        fields = test.fields(3)
        fields[0].send_keys(helper.PHRASE)
        test.wait(lambda: 'BIP39 phrase verified' in test.text())
        fields[2].send_keys(test.password)
        test.submit()
        test.wait(lambda: not test.driver.find_elements(By.CSS_SELECTOR, 'dialog[open]'))
        test.addresses()
        storage = test.storage()
        test.report['checks']['publicFixtureImported'] = True
        test.stage('update_existing_wallet_to_current_candidate')
        test.driver.get('about:blank')
        assert test.driver.install_addon(str(xpi.resolve()), temporary=True) == helper.ADDON_ID
        updated_url = test.page_url()
        assert updated_url == url, 'Extension origin changed during temporary update'
        test.wallets(updated_url)
        test.installed_version(manifest['version'])
        test.addresses()
        test.unlock(wrong=True)
        assert test.storage() == storage
        test.report['checks']['temporaryUpdatePreservedOriginAddressesAndRecord'] = True
        test.stage('updated_wallet_reload_and_unlock')
        test.wallets(updated_url)
        test.addresses()
        test.unlock()
        assert test.storage() == storage
        test.report['checks']['updatedWalletReloadPreservedVault'] = True
        test.driver.switch_to.new_window('tab')
        dapp = test.driver.current_window_handle
        origin = test.serve()
        test.driver.get(origin)
        assert test.driver.execute_script('return !pdaoTest.evm && !pdaoTest.solana')
        test.stage('open_from_real_firefox_toolbar')
        wallet_tab = test.toolbar()
        test.report['checks']['realToolbarOpenedWalletTab'] = True
        test.stage('enter_wallet_workspace')
        test.wait(lambda: 'Continue without signing in' in test.text()
                  or any(e.is_displayed() for e in test.driver.find_elements(
                      By.XPATH, "//button[normalize-space(.)='Wallets']")))
        if 'Continue without signing in' in test.text():
            test.button('Continue without signing in')
        test.button('Wallets')
        test.stage('grant_optional_permission_and_inject_provider')
        test.add_provider()
        test.driver.switch_to.window(dapp)
        test.wait(lambda: test.driver.execute_script('return !!pdaoTest.evm && !!pdaoTest.solana'))
        test.report['checks']['toolbarSelectedDappReceivedBothProviders'] = True
        test.request('pdaoTest.evm.request({method:"eth_accounts"})')
        assert test.result() == {'ok': True, 'result': []}
        test.report['checks']['accountNotExposedBeforeApproval'] = True
        test.stage('reject_then_approve_evm_connection')
        test.review(dapp, 'pdaoTest.evm.request({method:"eth_requestAccounts"})')
        assert origin in test.text()
        rejected = test.finish(dapp, 'Reject')
        assert rejected['ok'] is False and rejected['code'] == 4001
        test.report['checks']['evmRejectionReturnedToDapp'] = True
        test.review(dapp, 'pdaoTest.evm.request({method:"eth_requestAccounts"})')
        accepted = test.finish(dapp, 'Connect this tab')
        assert accepted['ok'] and [x.lower() for x in accepted['result']] == [helper.ADDRESSES[1].lower()]
        test.report['checks']['evmApprovalReturnedSelectedPublicAddress'] = True
        test.stage('approve_solana_connection')
        test.review(dapp, 'pdaoTest.solana.features["standard:connect"].connect().then(x => x.accounts.map(a => a.address))')
        assert origin in test.text()
        assert test.finish(dapp, 'Connect this tab') == {'ok': True, 'result': [helper.ADDRESSES[0]]}
        test.report['checks']['solanaApprovalReturnedSelectedPublicAddress'] = True
        sign = ('pdaoTest.solana.features["solana:signMessage"].signMessage({account:pdaoTest.solana.accounts[0],'
                'message:new TextEncoder().encode(' + json.dumps(MESSAGE) + ')})'
                '.then(async ([x]) => ({message:new TextDecoder().decode(x.signedMessage),'
                'valid:await crypto.subtle.verify("Ed25519",'
                'await crypto.subtle.importKey("raw",pdaoTest.solana.accounts[0].publicKey,"Ed25519",false,["verify"]),'
                'x.signature,x.signedMessage)}))')
        test.stage('reject_solana_message')
        test.review(dapp, sign)
        assert MESSAGE in test.text() and origin in test.text()
        rejected = test.finish(dapp, 'Reject')
        assert rejected['ok'] is False and rejected['code'] == 4001
        test.report['checks']['solanaMessageRejectionReturnedToDapp'] = True
        test.stage('review_and_sign_exact_public_message')
        test.review(dapp, sign)
        assert MESSAGE in test.text() and origin in test.text()
        passwords = test.driver.find_elements(By.CSS_SELECTOR, 'input[type="password"]')
        assert len(passwords) <= 1
        if passwords:
            passwords[0].send_keys(test.password)
        assert test.finish(dapp, 'Sign message') == {'ok': True, 'result': {'message': MESSAGE, 'valid': True}}
        test.report['checks']['reviewedMessageSignedAndVerifiedByStandardApi'] = True
        test.stage('other_tab_and_navigation_isolation')
        test.driver.switch_to.new_window('tab')
        other = test.driver.current_window_handle
        test.driver.get(test.serve())
        assert test.driver.execute_script('return !pdaoTest.evm && !pdaoTest.solana')
        test.report['checks']['unselectedOriginHasNoInjectedProvider'] = True
        test.driver.close()
        test.driver.switch_to.window(dapp)
        test.driver.get(origin + '/new-document')
        assert test.driver.execute_script('return !pdaoTest.evm && !pdaoTest.solana')
        test.report['checks']['navigationRequiresNewUserInjection'] = True
        test.driver.switch_to.window(wallet_tab)
        assert test.storage() == storage
        test.report['checks']['encryptedFixtureRecordPreserved'] = True
        test.driver.save_screenshot(str(output / 'wallet-after.png'))
        test.report['status'] = 'passed'
    except Exception as error:
        test.report.update(status='failed', errorType=type(error).__name__, failedPhase=test.report['phase'],
                           failureLocation=[{'file': Path(frame.filename).name, 'line': frame.lineno,
                                             'function': frame.name} for frame in traceback.extract_tb(error.__traceback__)
                                            if Path(frame.filename).name in ('firefox-dapp-smoke.py', 'firefox-upgrade-smoke.py')])
        if test.driver:
            try:
                test.driver.set_context('content')
                test.report['visibleText'] = test.text().replace(helper.PHRASE, '[public fixture]').replace(test.password, '[test password]')[-4000:]
            except Exception:
                pass
    finally:
        if test.driver:
            try:
                test.driver.quit()
            except Exception:
                test.report['driverCleanupFailed'] = True
        for server in test.servers:
            server.shutdown()
        test.stage('finished_' + test.report['status'])
    return 0 if test.report['status'] == 'passed' else 1


if __name__ == '__main__':
    sys.exit(main())
