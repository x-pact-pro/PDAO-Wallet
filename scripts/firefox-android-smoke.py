"""Exercise the exact Firefox candidate on an isolated Android emulator.

Uses Mozilla's temporary-addon WebDriver path, native Android UI for the
extension action/permission prompt, and the public loopback dApp fixture.
Only a public, unfunded BIP39 fixture is imported through the product UI. Local
message signing is checked using the browser's standard verification API.
No owner wallet, login, blockchain network or funded transaction is involved.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import traceback
import xml.etree.ElementTree as ET
import zipfile

from selenium import webdriver
from selenium.common.exceptions import NoSuchWindowException
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

spec = importlib.util.spec_from_file_location('firefox_dapp', Path(__file__).with_name('firefox-dapp-smoke.py'))
desktop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(desktop)


def adb(*args):
    return subprocess.check_output(['adb', '-s', 'emulator-5554', *args], text=True, timeout=30)


class AndroidAcceptance(desktop.DappAcceptance):
    def __init__(self, output):
        super().__init__(output)
        self.report.update(channel='Firefox Android temporary developer installation',
            testWallet='public BIP39 fixture; offline; never funded',
            notCovered=['AMO signing/publication', 'store update', 'physical handset',
                'wallet upgrade', 'transaction signing/broadcast', 'real Auth0 login',
                'funded transactions', 'RPC-token retrieval',
                'signed add-on browser-restart persistence'])
        self.fixture_started = False

    def redact(self, value):
        return value.replace(desktop.helper.PHRASE, '[public fixture]').replace(self.password, '[test password]')

    def click_visible(self, target):
        # WebDriver's default edge alignment can put a mobile button behind
        # Firefox's toolbar or the wallet's fixed header. Scroll normally,
        # then use the ordinary hit-tested WebDriver click.
        self.driver.execute_script(
            "arguments[0].scrollIntoView({behavior:'instant',block:'center',inline:'nearest'});", target)
        target.click()

    def button(self, name):
        def find():
            matches = [e for e in self.driver.find_elements('xpath',
                f"//button[normalize-space(.)={json.dumps(name)}]")
                if e.is_displayed() and e.is_enabled()]
            return matches[0] if len(matches) == 1 else False
        self.click_visible(self.wait(find))

    def submit(self):
        target = self.wait(lambda: self.driver.find_element('css selector',
            'dialog[open] button[type="submit"]'))
        self.wait(target.is_enabled)
        self.click_visible(target)

    def assert_pending(self, dapp, review):
        self.driver.switch_to.window(dapp)
        assert self.driver.execute_script('return pdaoTest.result') is None, 'Request completed before user approval'
        self.driver.switch_to.window(review)

    def native_nodes(self):
        adb('shell', 'uiautomator', 'dump', '/sdcard/pdao-firefox-ui.xml')
        xml = adb('shell', 'cat', '/sdcard/pdao-firefox-ui.xml')
        return list(ET.fromstring(xml).iter('node'))

    def activate(self, handle):
        # Selecting a WebDriver browsing context does not select its Fenix
        # native tab. Use the real tab tray before interacting with content.
        self.driver.switch_to.window(handle)
        url, title = self.driver.current_url, self.driver.title

        def foreground(nodes):
            for node in nodes:
                if node.get('resource-id') == 'ADDRESSBAR_URL_BOX':
                    displayed = node.get('content-desc', '').strip()
                    displayed = displayed.removesuffix('. Search or enter address')
                    if displayed.removesuffix('/') in {url.removesuffix('/'), url.removeprefix('http://').removesuffix('/')}:
                        return True
            return False

        if foreground(self.native_nodes()):
            return
        # Wallet and review tabs deliberately share their product title.
        # Try each matching card once and verify the actual address bar.
        for index in range(len(self.driver.window_handles)):
            def open_tray():
                nodes = self.native_nodes()
                counters = [n for n in nodes if n.get('resource-id') == 'TabCounterTestTags.tabCounter']
                return bool(counters) and self.tap_native({counters[0].get('content-desc')})
            self.wait(open_tray, timeout=20)

            def cards():
                nodes = self.native_nodes()
                # Release Fenix exposes the visible title, but omits the
                # Compose card test tag from Android's accessibility tree.
                return [n for n in nodes if n.get('text') == title
                    and n.get('enabled') == 'true']
            matches = self.wait(cards, timeout=20)
            assert index < len(matches), 'No native tab matched the requested WebDriver context'
            target = matches[index]
            bounds = list(map(int, re.findall(r'\d+', target.get('bounds', ''))))
            assert len(bounds) == 4 and bounds[2] > bounds[0] and bounds[3] > bounds[1]
            adb('shell', 'input', 'tap', str((bounds[0] + bounds[2]) // 2), str((bounds[1] + bounds[3]) // 2))
            self.wait(lambda: any(n.get('resource-id') == 'ADDRESSBAR_URL_BOX' for n in self.native_nodes()), timeout=20)
            if foreground(self.native_nodes()):
                self.driver.switch_to.window(handle)
                self.report['nativeTabSelections'] = self.report.get('nativeTabSelections', 0) + 1
                return
        raise AssertionError('Native Firefox tab did not match the selected WebDriver context')

    def review(self, dapp, script):
        self.activate(dapp)
        review = super().review(dapp, script)
        self.activate(review)
        return review

    def finish(self, dapp, button):
        result = super().finish(dapp, button)
        self.activate(dapp)
        return result

    def tap_native(self, names, minimum_matches=1, prefer_last=False):
        nodes = [node for node in self.native_nodes()
            if (node.get('text') in names or node.get('content-desc') in names)
            and node.get('enabled') == 'true']
        if len(nodes) < minimum_matches:
            return False
        if prefer_last:
            nodes.reverse()
        for node in nodes:
            labels = [node.get('text', ''), node.get('content-desc', '')]
            if any(label in names for label in labels) and node.get('enabled') == 'true':
                bounds = list(map(int, re.findall(r'\d+', node.get('bounds', ''))))
                if len(bounds) == 4 and bounds[2] > bounds[0] and bounds[3] > bounds[1]:
                    self.report.setdefault('nativeTaps', []).append({'label': next(label for label in labels if label in names), 'bounds': bounds, 'clickable': node.get('clickable')})
                    adb('shell', 'input', 'tap', str((bounds[0] + bounds[2]) // 2), str((bounds[1] + bounds[3]) // 2))
                    return True
        return False

    def finish_browser_onboarding(self):
        # A fresh Mozilla release profile can show native first-run screens
        # above WebDriver's content tab. Dismiss only onboarding controls;
        # never accept Android default-browser or account-sign-in prompts.
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            labels = {node.get('text') or node.get('content-desc')
                for node in self.native_nodes()}
            view = sorted(label for label in labels if label)
            history = self.report.setdefault('browserOnboardingScreens', [])
            if not history or history[-1] != view:
                history.append(view[:40])
            if labels & {'Menu', 'Open menu', 'More options'}:
                self.report['browserOnboarding'] = 'completed through native first-run UI'
                return
            if 'Set Firefox as your default browser app?' in labels:
                self.tap_native({'CANCEL', 'Cancel'})
            elif 'Welcome to Firefox' in labels:
                self.tap_native({'Continue'})
            elif labels & {'Not now', 'Skip', 'Skip this step', 'Start browsing'}:
                self.tap_native({'Not now', 'Skip', 'Skip this step', 'Start browsing'})
            else:
                time.sleep(1)
        raise TimeoutError('Native Firefox first-run setup did not finish')

    def toolbar(self):
        before = set(self.driver.window_handles)
        self.wait(lambda: self.tap_native({'Menu', 'Open menu', 'More options'}), timeout=30)
        self.wait(lambda: self.tap_native({'Extensions', 'Add-ons'}), timeout=30)
        # Firefox 162 also shows the action title as the Extensions row's
        # subtitle. Wait for the expanded menu's second match and tap that
        # action; tapping the first match merely collapses the menu again.
        self.wait(lambda: len([node for node in self.native_nodes()
            if node.get('text') in {'PDAO Wallet', 'Open PDAO Wallet'}
            or node.get('content-desc') in {'PDAO Wallet', 'Open PDAO Wallet'}]) >= 2, timeout=30)
        expanded = subprocess.check_output(['adb', '-s', 'emulator-5554', 'exec-out', 'screencap', '-p'], timeout=20)
        (self.output / 'android-menu-expanded.png').write_bytes(expanded)
        self.wait(lambda: self.tap_native({'PDAO Wallet', 'Open PDAO Wallet'},
            minimum_matches=2, prefer_last=True), timeout=30)
        def ready_wallet():
            # Android exposes the new tab before its browsing context finishes
            # switching to the extension process. Re-read handles each attempt.
            try:
                opened = list(set(self.driver.window_handles) - before)
                if not opened:
                    return False
                assert len(opened) == 1, 'Expected one wallet opened by the native extension action'
                self.driver.switch_to.window(opened[0])
                return opened[0] if self.driver.current_url.startswith('moz-extension://') else False
            except NoSuchWindowException:
                return False
        return self.wait(ready_wallet)

    def add_provider(self):
        self.button('Add PDAO to active dApp')
        def approved():
            if 'PDAO Wallet is available to ' in self.text():
                self.report.setdefault('permissionPrompt', 'Firefox granted permission without a prompt')
                return True
            if self.tap_native({'Allow', 'Add'}):
                self.report['permissionPrompt'] = 'accepted through the native browser UI'
            return False
        self.wait(approved)
        self.report['checks']['permissionRequestCompletedThroughProductUi'] = True


def main():
    candidate, output = map(Path, sys.argv[1:])
    assert os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
    assert output.resolve().is_relative_to(Path(os.environ['RUNNER_TEMP']).resolve())
    output.mkdir(parents=True, exist_ok=True)
    test = AndroidAcceptance(output)
    try:
        for family in [[], ['-6']]:
            assert not subprocess.check_output(['ip', *family, 'route', 'show', 'default'], text=True).strip()
        assert adb('shell', 'getprop', 'ro.kernel.qemu').strip() == '1'
        inventory = json.loads((candidate / 'release-manifest.json').read_text())
        assert inventory['commit'] == desktop.SOURCE
        xpi = candidate / 'firefox-mv3.xpi'
        digest = hashlib.sha256(xpi.read_bytes()).hexdigest()
        assert next(a for a in inventory['artifacts'] if a['file'] == xpi.name)['sha256'] == digest
        with zipfile.ZipFile(xpi) as package:
            manifest = json.loads(package.read('manifest.json'))
        assert manifest['browser_specific_settings']['gecko']['id'] == desktop.helper.ADDON_ID
        test.report['candidate'] = {'version': manifest['version'], 'sha256': digest, 'commit': desktop.SOURCE}
        test.report['androidApi'] = adb('shell', 'getprop', 'ro.build.version.sdk').strip()
        test.report['browserApk'] = json.loads((candidate.parent / 'firefox-apk.json').read_text())
        site = test.serve()
        port = site.rsplit(':', 1)[1]
        adb('reverse', 'tcp:' + port, 'tcp:' + port)
        options = Options()
        options.enable_mobile(android_package='org.mozilla.firefox', device_serial='emulator-5554')
        options.mobile_options['androidIntentArguments'] = ['-a', 'android.intent.action.VIEW', '-d', site]
        options.log.level = 'error'
        service = Service(os.environ['PDAO_GECKODRIVER'], service_args=['--log', 'error', '--allow-system-access'], log_output=subprocess.DEVNULL)
        test.stage('start_firefox_android')
        test.driver = webdriver.Firefox(service=service, options=options)
        test.report['firefoxVersion'] = test.driver.capabilities['browserVersion']
        assert test.report['firefoxVersion'] == '162.0.1'
        test.driver.set_page_load_timeout(45)
        test.stage('install_unchanged_xpi')
        assert test.driver.install_addon(str(xpi), temporary=True) == desktop.helper.ADDON_ID
        test.report['checks']['unchangedCandidateInstalled'] = True
        test.stage('browser_first_run_setup')
        test.finish_browser_onboarding()
        test.stage('load_offline_dapp')
        test.driver.get(site)
        test.wait(lambda: 'Offline public-fixture dApp' in test.text())
        dapp = test.driver.current_window_handle
        test.stage('native_extension_action')
        wallet = test.toolbar()
        test.report['checks']['nativeActionOpenedWallet'] = True
        test.wait(lambda: 'Continue without signing in' in test.text() or 'Your wallets' in test.text()
                  or any(e.is_displayed() for e in test.driver.find_elements('xpath', "//button[normalize-space(.)='Wallets']")))
        if 'Continue without signing in' in test.text(): test.button('Continue without signing in')
        test.button('Wallets')
        test.wait(lambda: 'Set up a wallet' in test.text())
        test.stage('grant_optional_permission')
        test.add_provider()
        test.activate(dapp)
        test.wait(lambda: test.driver.execute_script('return !!(pdaoTest.evm && pdaoTest.solana)'))
        test.report['checks']['selectedDappDiscoveredEvmAndSolana'] = True
        test.request("pdaoTest.evm.request({method:'eth_accounts'})")
        assert test.result() == {'ok': True, 'result': []}
        test.report['checks']['noAccountWithoutApproval'] = True
        test.stage('reject_connection')
        test.review(dapp, "pdaoTest.evm.request({method:'eth_requestAccounts'})")
        result = test.finish(dapp, 'Reject')
        assert result['ok'] is False and result['code'] == 4001
        test.report['checks']['nativeConnectionRejectionReturnedToDapp'] = True
        test.stage('import_public_fixture_through_product_ui')
        test.activate(wallet)
        wallet_url = test.driver.current_url.split('#', 1)[0]
        test.installed_version(manifest['version'])
        test.button('Restore with recovery phrase')
        test.fixture_started = True
        fields = test.fields(3)
        fields[0].send_keys(desktop.helper.PHRASE)
        test.wait(lambda: 'BIP39 phrase verified' in test.text())
        fields[2].send_keys(test.password)
        test.submit()
        test.wait(lambda: not test.driver.find_elements('css selector', 'dialog[open]'))
        test.addresses()
        storage = test.storage()
        test.report['checks']['publicFixtureImportedThroughUi'] = True
        test.report['checks']['encryptedRecordWithoutFixturePlaintext'] = True
        test.stage('reload_and_unlock_fixture_vault')
        test.wallets(wallet_url)
        test.addresses()
        test.unlock(wrong=True)
        assert test.storage() == storage
        test.report['checks']['reloadPreservedEncryptedRecordAndAddresses'] = True

        test.stage('approve_evm_connection')
        review = test.review(dapp, "pdaoTest.evm.request({method:'eth_requestAccounts'})")
        assert site in test.text()
        test.assert_pending(dapp, review)
        accepted = test.finish(dapp, 'Connect this tab')
        assert accepted['ok'] and [x.lower() for x in accepted['result']] == [desktop.helper.ADDRESSES[1].lower()]
        test.report['checks']['evmApprovalReturnedSelectedPublicAddress'] = True

        test.stage('approve_solana_connection')
        review = test.review(dapp, 'pdaoTest.solana.features["standard:connect"].connect().then(x => x.accounts.map(a => a.address))')
        assert site in test.text()
        test.assert_pending(dapp, review)
        assert test.finish(dapp, 'Connect this tab') == {'ok': True, 'result': [desktop.helper.ADDRESSES[0]]}
        test.report['checks']['solanaApprovalReturnedSelectedPublicAddress'] = True

        message = 'PDAO Firefox Android: review these exact public bytes.'
        sign = ('pdaoTest.solana.features["solana:signMessage"].signMessage({account:pdaoTest.solana.accounts[0],'
                'message:new TextEncoder().encode(' + json.dumps(message) + ')})'
                '.then(async ([x]) => {'
                'const key=await crypto.subtle.importKey("raw",pdaoTest.solana.accounts[0].publicKey,"Ed25519",false,["verify"]);'
                'return {message:new TextDecoder().decode(x.signedMessage),'
                'valid:await crypto.subtle.verify("Ed25519",key,x.signature,x.signedMessage),'
                'changedMessageValid:await crypto.subtle.verify("Ed25519",key,x.signature,new TextEncoder().encode("Different public bytes"))};})')
        test.stage('reject_reviewed_solana_message')
        review = test.review(dapp, sign)
        assert message in test.text() and site in test.text()
        test.assert_pending(dapp, review)
        rejected = test.finish(dapp, 'Reject')
        assert rejected['ok'] is False and rejected['code'] == 4001
        test.report['checks']['solanaMessageRejectionReturnedToDapp'] = True

        test.stage('sign_reviewed_public_message')
        review = test.review(dapp, sign)
        assert message in test.text() and site in test.text()
        test.assert_pending(dapp, review)
        fields = test.driver.find_elements('css selector', 'input[type="password"]')
        assert len(fields) <= 1
        if fields: fields[0].send_keys(test.password)
        assert test.finish(dapp, 'Sign message') == {'ok': True, 'result': {
            'message': message, 'valid': True, 'changedMessageValid': False}}
        test.report['checks']['visibleApprovalRequiredBeforeMessageSignature'] = True
        test.report['checks']['reviewedMessageSignatureVerifiedByStandardApi'] = True
        test.report['checks']['signatureDoesNotVerifyDifferentMessage'] = True

        test.stage('navigation_clears_dapp_provider')
        test.driver.get(site + '/next-document')
        test.wait(lambda: 'Offline public-fixture dApp' in test.text())
        assert test.driver.execute_script('return !pdaoTest.evm && !pdaoTest.solana')
        test.report['checks']['navigationRequiresNewUserInjection'] = True
        test.activate(wallet)
        assert test.storage() == storage
        test.wallets(wallet_url)
        test.addresses()
        test.unlock()
        assert test.storage() == storage
        test.report['checks']['vaultPreservedAndUnlockedAfterMessageSigningAndReload'] = True
        test.report['storage'] = storage
        test.driver.save_screenshot(str(output / 'wallet-after.png'))
        test.report['status'] = 'passed'
        test.stage('finished_passed')
    except BaseException as error:
        test.report.update(status='failed', errorType=type(error).__name__, failedPhase=test.report.get('phase'))
        test.report['harnessFrames'] = [{'function': frame.name, 'line': frame.lineno}
            for frame in traceback.extract_tb(error.__traceback__) if Path(frame.filename).name == Path(__file__).name]
        # No owner account is used. Retain redacted labels, never entered
        # fixture/passphrase values or arbitrary browser logs/profile data.
        try:
            test.report['visibleText'] = test.redact(test.text())[-4000:]
            test.report['nativeLabels'] = [test.redact(node.get('text') or node.get('content-desc'))
                for node in test.native_nodes() if node.get('password') != 'true'
                and (node.get('text') or node.get('content-desc'))][:80]
        except Exception: pass
        try:
            test.report['nativeControls'] = [{key: test.redact(node.get(key, '')) for key in
                ['text', 'content-desc', 'resource-id', 'enabled', 'clickable', 'bounds']}
                for node in test.native_nodes() if node.get('password') != 'true'
                and (node.get('text') or node.get('content-desc'))][:80]
            if not test.fixture_started:
                screenshot = subprocess.check_output(['adb', '-s', 'emulator-5554', 'exec-out', 'screencap', '-p'], timeout=20)
                (output / 'android-failure.png').write_bytes(screenshot)
                logs = adb('logcat', '-d', '-v', 'brief')
                selected = [line for line in logs.splitlines() if re.search(
                    r'ExtensionError|open-wallet\.js|tabs\.create|openerTabId|GeckoViewWebExtension|GeckoViewExtension', line)]
                test.report['extensionDiagnostics'] = [test.redact(re.sub(r'https?://\S+', '<url>', line[:1000])) for line in selected[-40:]]
        except Exception: pass
        test.stage('finished_failed')
        raise SystemExit(1) from None
    finally:
        if test.driver:
            try: test.driver.quit()
            except Exception: pass
        for server in test.servers: server.shutdown()


if __name__ == '__main__': main()
