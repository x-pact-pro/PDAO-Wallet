"""Test unchanged Firefox candidates in a disposable, offline browser profile.

Mozilla temporary installation is a developer acceptance path. This does not
establish AMO signing, store delivery, real authentication or browser-restart
persistence of a signed add-on. The only wallet is a public, unfunded fixture.
"""
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.parse import urlsplit
import zipfile

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import WebDriverWait

ADDON_ID = 'pdaowallet-firefox-v2@pdaowallet.com'
PHRASE = ' '.join(['abandon'] * 11 + ['about'])
ADDRESSES = ['HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk',
             '0x9858EfFD232B4033E47d90003D41EC34EcaEda94']
PACKAGES = {
    'old': ('1.0.887', '12f91c50d7e9bbe4221d4d54b1125b29ad0a66e3b41f7a4314117ee3a4a35e7e'),
    'new': ('1.0.913', '235dca77127e3275222826f906d498e433dd63ad21ece65aa55ae9e9f4fa1d0d'),
}


class Acceptance:
    def __init__(self, output):
        self.output = output
        self.driver = None
        self.password = secrets.token_hex(16)
        self.report = {'status': 'running', 'harness': os.environ.get('GITHUB_SHA'),
            'channel': 'Firefox temporary developer installation', 'checks': {},
            'applicationSource': '143c5b537762f92cf48ec86b7568e19941018778',
            'testWallet': 'public BIP39 fixture; offline; never funded',
            'notCovered': ['AMO signing/publication', 'store-delivered upgrade',
                'signed add-on browser-restart persistence', 'Firefox Android',
                'toolbar-button interaction', 'real Auth0 sign-in', 'funded transactions']}
        self.stage('preflight')

    def stage(self, phase):
        self.report['phase'] = phase
        (self.output / 'report.json').write_text(json.dumps(self.report, indent=2) + '\n')
        print('Firefox acceptance: ' + phase, flush=True)

    def wait(self, predicate, timeout=60):
        return WebDriverWait(self.driver, timeout).until(lambda _: predicate())

    def text(self):
        return self.driver.find_element(By.TAG_NAME, 'body').text

    def button(self, name):
        def find():
            matches = [e for e in self.driver.find_elements(By.XPATH,
                f"//button[normalize-space(.)={json.dumps(name)}]") if e.is_displayed() and e.is_enabled()]
            return matches[0] if len(matches) == 1 else False
        target = self.wait(find)
        target.click()

    def fields(self, count):
        return self.wait(lambda: (f if len(f := self.driver.find_elements(
            By.CSS_SELECTOR, 'dialog[open] input[type="password"]')) == count else False))

    def submit(self):
        button = self.wait(lambda: self.driver.find_element(By.CSS_SELECTOR,
            'dialog[open] button[type="submit"]'))
        self.wait(button.is_enabled)
        button.click()

    def page_url(self):
        self.driver.get('about:debugging#/runtime/this-firefox')
        def discover():
            identities = self.driver.find_elements(By.XPATH,
                f'//*[not(*) and normalize-space(.)={json.dumps(ADDON_ID)}]')
            if len(identities) != 1:
                return False
            # The built-in theme also has a moz-extension manifest. Read the
            # nearest developer-UI card for our exact add-on ID, not every card.
            links = self.driver.execute_script('''
                let node = arguments[0].parentElement;
                while (node) {
                  const links = Array.from(node.querySelectorAll('a[href^="moz-extension://"]'))
                    .map(a => a.href).filter(href => new URL(href).pathname === '/manifest.json');
                  if (links.length) return links;
                  node = node.parentElement;
                }
                return [];
            ''', identities[0])
            origins = {urlsplit(x).netloc for x in links if urlsplit(x).path == '/manifest.json'}
            return next(iter(origins)) if len(origins) == 1 else False
        # Read Mozilla's developer UI rather than inject an origin or modify
        # extension UUID preferences/application storage.
        return 'moz-extension://' + self.wait(discover) + '/index.html'

    def wallets(self, url):
        self.driver.get(url)
        self.wait(lambda: any(e.is_displayed() for e in self.driver.find_elements(
            By.XPATH, "//button[normalize-space(.)='Wallets']"))
            or 'Continue without signing in' in self.text())
        if 'Continue without signing in' in self.text():
            self.button('Continue without signing in')
        self.button('Wallets')
        self.wait(lambda: 'Set up a wallet' in self.text())

    def addresses(self):
        self.wait(lambda: all(address in self.text() for address in ADDRESSES))

    def installed_version(self, expected):
        manifest = self.driver.execute_async_script('''
          const done = arguments[arguments.length - 1];
          fetch(new URL('manifest.json', location.href)).then(r => r.json()).then(
            m => done({version:m.version, id:m.browser_specific_settings.gecko.id}),
            () => done({error:true}));
        ''')
        assert manifest == {'version': expected, 'id': ADDON_ID}, 'Installed extension identity mismatch'

    def unlock(self, wrong=False):
        self.button('Unlock wallet')
        field = self.fields(1)[0]
        if wrong:
            field.send_keys('invalid-acceptance-passphrase')
            self.submit()
            self.wait(lambda: 'The passphrase did not unlock this wallet.' in self.text())
            assert 'Wallet unlocked locally' not in self.text()
            self.report['checks']['wrongPassphraseRejected'] = True
            field = self.fields(1)[0]
            field.clear()
        field.send_keys(self.password)
        self.submit()
        self.wait(lambda: not self.driver.find_elements(By.CSS_SELECTOR, 'dialog[open]'))
        self.wait(lambda: 'Wallet unlocked locally' in self.text())

    def storage(self):
        # Read the existing public metadata and encrypted record only. Return
        # booleans/digests, never ciphertext, plaintext, or a secret value.
        result = self.driver.execute_async_script('''
          const [phrase, password, done] = arguments;
          (async () => {
            const databases = await indexedDB.databases();
            if (!databases.some(d => d.name === 'pdao-wallet-vault-v1')) throw Error('missing database');
            const records = await new Promise((resolve, reject) => {
              const request = indexedDB.open('pdao-wallet-vault-v1');
              request.onerror = () => reject(Error('database unavailable'));
              request.onsuccess = () => {
                const db = request.result;
                const read = db.transaction('wallets').objectStore('wallets').getAll();
                read.onerror = () => { db.close(); reject(Error('read failed')); };
                read.onsuccess = () => { db.close(); resolve(read.result); };
              };
            });
            if (records.length !== 1) throw Error('unexpected record count');
            const r = records[0];
            const serialized = JSON.stringify(records) + JSON.stringify(Object.entries(localStorage));
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(r.ciphertext));
            return {recordCount: records.length, id: r.id, createdAt: r.createdAt,
              solanaAddress: r.solanaAddress, evmAddress: r.evmAddress,
              ciphertextSha256: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join(''),
              encryptedRecordPresent: typeof r.ciphertext === 'string' && r.ciphertext.length > 32 && !!r.iv && !!r.salt,
              noFixturePlaintext: !serialized.includes(phrase) && !serialized.includes(password),
              noPlaintextFields: !['phrase','privateKey','seed','mnemonicPassphrase','passphrase'].some(k => k in r)};
          })().then(done, () => done({error: 'stored wallet check failed'}));
        ''', PHRASE, self.password)
        assert not result.get('error')
        assert result['encryptedRecordPresent'] and result['noFixturePlaintext'] and result['noPlaintextFields']
        assert result['solanaAddress'] == ADDRESSES[0] and result['evmAddress'] == ADDRESSES[1]
        return result


def main():
    old, new, output = map(Path, sys.argv[1:])
    assert os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
    assert output.resolve().is_relative_to(Path(os.environ['RUNNER_TEMP']).resolve())
    output.mkdir(parents=True, exist_ok=True)
    test = Acceptance(output)
    try:
        for route in [['ip', 'route', 'show', 'default'], ['ip', '-6', 'route', 'show', 'default']]:
            assert not subprocess.check_output(route, text=True).strip(), 'Network namespace must be offline'
        for label, file in [('old', old), ('new', new)]:
            version, expected = PACKAGES[label]
            assert hashlib.sha256(file.read_bytes()).hexdigest() == expected, 'Candidate digest mismatch'
            with zipfile.ZipFile(file) as archive:
                manifest = json.loads(archive.read('manifest.json'))
            assert manifest['version'] == version and manifest['browser_specific_settings']['gecko']['id'] == ADDON_ID
        options = Options()
        options.binary_location = os.environ['PDAO_FIREFOX_BINARY']
        options.add_argument('-headless')
        options.set_preference('browser.shell.checkDefaultBrowser', False)
        test.stage('launch_disposable_firefox')
        test.driver = webdriver.Firefox(options=options, service=Service(
            executable_path=os.environ['PDAO_GECKODRIVER'],
            # Mozilla requires this opt-in for browser UI automation, including
            # about:debugging. This process is an offline, disposable CI profile.
            service_args=['--log', 'error', '--allow-system-access'],
            log_output=str(output.parent / 'firefox-driver-startup.log')))
        test.driver.set_window_size(1400, 1100)
        test.driver.set_page_load_timeout(60)
        test.driver.set_script_timeout(30)
        test.report['firefoxVersion'] = test.driver.capabilities['browserVersion']
        test.report['geckodriverVersion'] = test.driver.capabilities.get('moz:geckodriverVersion')
        assert int(test.report['firefoxVersion'].split('.')[0]) >= 154
        test.stage('install_original_candidate')
        assert test.driver.install_addon(str(old.resolve()), temporary=True) == ADDON_ID
        original_url = test.page_url()
        test.driver.get(original_url)
        test.installed_version(PACKAGES['old'][0])
        test.button('Import wallet')
        test.stage('restore_public_fixture_through_ui')
        fields = test.fields(3)
        fields[0].send_keys(PHRASE)
        test.wait(lambda: 'BIP39 phrase verified' in test.text())
        fields[2].send_keys(test.password)
        test.submit()
        test.wait(lambda: not test.driver.find_elements(By.CSS_SELECTOR, 'dialog[open]'))
        test.addresses()
        before = test.storage()
        test.report['checks']['originalCandidateRestoredFixture'] = True
        test.stage('original_candidate_reload')
        test.wallets(original_url)
        test.addresses()
        test.unlock()
        assert test.storage() == before
        test.report['checks']['originalReloadPreservedVault'] = True
        test.stage('install_current_candidate_as_temporary_update')
        test.driver.get('about:blank')
        assert test.driver.install_addon(str(new.resolve()), temporary=True) == ADDON_ID
        current_url = test.page_url()
        assert current_url == original_url, 'Extension origin changed during update'
        test.wallets(current_url)
        test.installed_version(PACKAGES['new'][0])
        test.addresses()
        test.unlock(wrong=True)
        after = test.storage()
        assert after == before, 'Stored wallet record changed during update'
        test.report['checks']['temporaryUpdatePreservedOriginAndVault'] = True
        test.stage('current_candidate_reload')
        test.wallets(current_url)
        test.addresses()
        test.unlock()
        assert test.storage() == before
        test.report['checks']['currentReloadPreservedVault'] = True
        test.report['checks']['noFixturePlaintextInStoredWalletOrLocalStorage'] = True
        test.report['artifacts'] = {k: {'version': v[0], 'sha256': v[1]} for k,v in PACKAGES.items()}
        test.report['storage'] = before
        test.driver.save_screenshot(str(output / 'wallets-after.png'))
        test.report['status'] = 'passed'
    except Exception as error:
        test.report.update(status='failed', errorType=type(error).__name__)
        if test.report['phase'] in ('launch_disposable_firefox', 'install_original_candidate'):
            # No wallet has been imported yet. Retain installation diagnostics
            # as well as browser startup failures; later errors remain redacted.
            test.report['startupError'] = str(error)[:1500]
            log = output.parent / 'firefox-driver-startup.log'
            if log.exists(): test.report['startupLog'] = log.read_text(errors='replace')[-3000:]
        # Exception/driver messages can contain entered values. Retain only
        # sanitized visible labels and the stage, not raw browser logs/profile.
        if test.driver:
            try:
                text = test.text().replace(PHRASE, '[public fixture]').replace(test.password, '[test password]')
                test.report['visibleText'] = text[-3500:]
            except Exception: pass
    finally:
        if test.driver:
            try: test.driver.quit()
            except Exception: test.report['driverCleanupFailed'] = True
        (output / 'report.json').write_text(json.dumps(test.report, indent=2) + '\n')
        print(json.dumps(test.report), flush=True)
    return 0 if test.report['status'] == 'passed' and not test.report.get('driverCleanupFailed') else 1


if __name__ == '__main__':
    assert len(sys.argv) == 4, 'Usage: firefox-upgrade-smoke.py OLD_XPI NEW_XPI OUTPUT'
    raise SystemExit(main())
