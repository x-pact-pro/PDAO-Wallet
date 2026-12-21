"""Exercise an actual signed APK upgrade on a disposable, offline emulator.

Only the public BIP39 test vector below is imported. Never use an owner wallet.
No debug flag, WebView inspector, storage injection, or APK re-signing is used.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PACKAGE = 'com.pdaowallet'
PHRASE = ' '.join(['abandon'] * 11 + ['about'])  # Public test vector; never fund.
ADDRESSES = {'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk',
             '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'}
EXPECTED = {
    'old': ('100000887', 'dc58a5071a315d9b478686a4a350324df39a063ce12e6875a259e348be871883'),
    'new': ('100000913', '92a660bf6477e46e207566656583e53c38498a95499fc7647f4badccb082c45a'),
}
CERT = '6b54fe00d26e79b41384d650f98e52c2abbaeb65f2212ec9a801f998ad41366a'


class CommandFailed(RuntimeError):
    def __init__(self, operation, returncode):
        self.returncode = returncode
        super().__init__(f'{operation} failed with exit {returncode}')


def command(args, timeout=30):
    # Never include argv/output in errors: adb input arguments contain the
    # disposable vault passphrase, which must stay out of CI logs as well.
    operation = Path(str(args[0])).name
    if operation == 'adb': operation += ' ' + ' '.join(args[3:5])
    try:
        r = subprocess.run([str(x) for x in args], capture_output=True, text=True,
                           stdin=subprocess.DEVNULL, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise RuntimeError(operation + ' timed out') from None
    if r.returncode:
        raise CommandFailed(operation, r.returncode)
    return r.stdout.strip()


def rectangle(node):
    m = re.fullmatch(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node.get('bounds', ''))
    if not m: return None
    left, top, right, bottom = map(int, m.groups())
    return (left, top, right, bottom) if left < right and top < bottom else None


def label(node):
    return node.get('text') or node.get('content-desc') or ''


class Device:
    def __init__(self):
        self.serial = os.environ['ANDROID_SERIAL']
        assert re.fullmatch(r'emulator-\d+', self.serial), 'Only disposable emulators are supported'
        self.passphrase = secrets.token_hex(16)
        self.stage = 'preflight'
        self.last = None
        self.pid = None
        self.probe = None
        self.focus = []

    def adb(self, *args, timeout=30):
        return command(['adb', '-s', self.serial, *args], timeout)

    def require_original_process(self):
        assert self.pid and self.adb('shell', 'pidof', PACKAGE) == self.pid, 'Wallet process changed during UI interaction'

    def focused(self):
        display = self.adb('shell', 'dumpsys', 'window', 'displays')
        matches = re.findall(r'^\s*mCurrentFocus=(.+?)\s*$', display, re.M)
        self.focus = matches
        return len(matches) == 1 and bool(re.fullmatch(
            r'Window\{[\da-f]+ u\d+ ' + re.escape(PACKAGE) + r'/(?:com\.pdaowallet)?\.MainActivity\}', matches[0]))

    def tree(self, timeout=60):
        # Use the shell-owned directory and bounded idle/root retry used by the
        # existing Android candidate smoke test. A dump may return exit zero
        # without writing any XML while accessibility is still starting.
        path = '/data/local/tmp/pdao-upgrade-ui.xml'
        deadline = time.monotonic() + timeout
        previous = None
        interrupted_reads = 0
        while time.monotonic() < deadline:
            self.require_original_process()
            self.probe = 'wallet-not-focused'
            if self.focused():
                self.adb('shell', 'rm', '-f', path)
                try:
                    result = self.adb('shell', 'uiautomator', 'dump', path)
                except CommandFailed as error:
                    # A startup dump exited 137 on the CI emulator. Retry only
                    # this read, at most twice, within the existing deadline.
                    # The next iteration must still find the original app PID.
                    if error.returncode != 137 or interrupted_reads >= 2:
                        raise
                    interrupted_reads += 1
                    self.probe = 'uiautomator-read-interrupted'
                    print('Accessibility: ' + self.probe, flush=True)
                    time.sleep(2)
                    continue
                if 'null root node' in result.lower():
                    self.probe = 'null-accessibility-root'
                elif 'could not get idle state' in result.lower():
                    self.probe = 'accessibility-not-idle'
                elif not result.endswith('dumped to: ' + path):
                    self.probe = 'no-hierarchy-file'
                else:
                    data = self.adb('exec-out', 'cat', path)
                    self.adb('shell', 'rm', '-f', path)
                    self.require_original_process()
                    if self.focused():
                        self.last = ET.fromstring(data)
                        self.probe = 'ready'
                        return self.last
                    self.probe = 'wallet-focus-changed'
            if self.probe != previous:
                print('Accessibility: ' + self.probe, flush=True)
                previous = self.probe
            time.sleep(1)
        raise RuntimeError('Accessibility unavailable: ' + self.probe)

    def nodes(self, tree):
        return [n for n in tree.iter('node') if n.get('package') == PACKAGE and rectangle(n)
                and n.get('visible-to-user') != 'false']

    def text(self, tree):
        return {label(n) for n in self.nodes(tree)}

    def wait(self, name, predicate, timeout=60):
        self.stage = name
        print('Checking ' + name, flush=True)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            tree = self.tree()
            result = predicate(tree)
            if result: return result
            time.sleep(1)
        raise RuntimeError('Timed out: ' + name)

    def tap(self, node):
        self.require_original_process()
        assert self.focused(), 'Wallet lost focus before UI input'
        left, top, right, bottom = rectangle(node)
        self.adb('shell', 'input', 'tap', str((left + right)//2), str((top + bottom)//2))
        time.sleep(.5)

    def swipe(self, tree, upward=True):
        views = [n for n in self.nodes(tree) if n.get('class') == 'android.webkit.WebView']
        # Accessibility exposes both the native WebView container and its
        # document root. Target the observed PDAO document, not their count.
        documents = [n for n in views if label(n) == 'PDAO Wallet | Self-custody for Solana and Ethereum']
        assert len(documents) == 1, 'Expected one named PDAO wallet document'
        left, top, right, bottom = rectangle(documents[0])
        x = (left + right)//2
        ys = [top + (bottom-top)*3//4, top + (bottom-top)//4]
        if not upward: ys.reverse()
        self.adb('shell', 'input', 'swipe', str(x), str(ys[0]), str(x), str(ys[1]), '450')
        time.sleep(.5)

    def click(self, wanted, scroll=True):
        self.stage = 'tap ' + wanted
        for _ in range(10 if scroll else 1):
            tree = self.tree()
            matches = [n for n in self.nodes(tree) if label(n) == wanted and
                       n.get('enabled') == 'true' and n.get('clickable') == 'true']
            if len(matches) == 1:
                self.tap(matches[0]); return
            assert len(matches) < 2, 'Ambiguous UI target: ' + wanted
            if not scroll: break
            self.swipe(tree)
        raise RuntimeError('UI target missing: ' + wanted)

    def fields(self, tree):
        # The Wallets page also has an ordinary dApp URL field. Only the
        # masked inputs belong to the restore/unlock dialog under test.
        return sorted([n for n in self.nodes(tree) if n.get('class') == 'android.widget.EditText'
                       and n.get('password') == 'true'],
                      key=lambda n: rectangle(n)[1])

    def fill(self, index, value, field_count, clear=False):
        fields = self.fields(self.tree())
        assert len(fields) == field_count, 'Unexpected form field count'
        assert fields[index].get('password') == 'true', 'Expected masked secret input'
        self.tap(fields[index])
        self.wait('masked input focused', lambda t: len(self.fields(t)) == field_count and
                  self.fields(t)[index].get('focused') == 'true')
        if clear:
            self.adb('shell', 'input', 'keyevent', 'KEYCODE_MOVE_END')
            self.adb('shell', 'input', 'keyevent', *(['KEYCODE_DEL'] * 64))
        # Burst key events can outrun the controlled WebView input. Type at a
        # human pace and assert the masked length without logging its value.
        for character in value:
            self.adb('shell', 'input', 'text', '%s' if character == ' ' else character)
            time.sleep(.04)
        self.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
        time.sleep(.5)
        fields = self.fields(self.tree())
        assert len(fields) == field_count and len(fields[index].get('text', '')) == len(value), 'Masked input length does not match the test input'

    def launch(self):
        self.adb('shell', 'am', 'force-stop', PACKAGE)
        self.adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
        self.adb('shell', 'wm', 'dismiss-keyguard')
        result = self.adb('shell', 'am', 'start', '-W', '-n', PACKAGE+'/com.pdaowallet.MainActivity')
        assert 'Status: ok' in result
        self.pid = self.adb('shell', 'pidof', PACKAGE)
        assert re.fullmatch(r'\d+', self.pid), 'Wallet did not start exactly one application process'
        self.wait('wallet activity', lambda t: any(n.get('class') == 'android.webkit.WebView' for n in self.nodes(t)))

    def wallets(self):
        tree = self.tree()
        if 'Continue without signing in' in self.text(tree):
            self.click('Continue without signing in')
            self.wait('guest workspace', lambda t: 'Open navigation' in self.text(t))
        # A saved route may already be the Wallets screen.
        if 'Set up a wallet' not in self.text(self.tree()):
            self.click('Open navigation', scroll=False)
            self.click('Wallets')
            self.top()
        self.wait('wallet tools', lambda t: 'Set up a wallet' in self.text(t))

    def addresses(self):
        self.stage = 'saved public addresses'
        print('Checking saved Solana and EVM addresses', flush=True)
        found = set()
        for _ in range(12):
            tree = self.tree()
            found |= ADDRESSES & self.text(tree)
            if found == ADDRESSES: return found
            self.swipe(tree)
        raise RuntimeError('Saved wallet public addresses were not preserved')

    def top(self):
        for _ in range(10):
            tree = self.tree()
            if 'Set up a wallet' in self.text(tree): return
            self.swipe(tree, upward=False)
        raise RuntimeError('Wallet page could not return to the top')

    def unlock(self, check_wrong=False):
        self.top(); self.click('Unlock wallet')
        self.wait('unlock dialog', lambda t: len(self.fields(t)) == 1)
        if check_wrong:
            self.fill(0, 'invalid-test-passphrase', 1)
            self.click('Unlock wallet')
            self.wait('incorrect passphrase rejected', lambda t: len(self.fields(t)) == 1 and
                      'The passphrase did not unlock this wallet.' in self.text(t) and
                      any(label(n) == 'Unlock wallet' and n.get('clickable') == 'true' and
                          n.get('enabled') == 'true' for n in self.nodes(t)))
            assert 'Wallet unlocked locally' not in self.text(self.tree())
        self.fill(0, self.passphrase, 1, clear=check_wrong)
        self.click('Unlock wallet')
        self.wait('unlock dialog closed', lambda t: not self.fields(t))
        for _ in range(12):
            tree = self.tree()
            if 'Wallet unlocked locally' in self.text(tree): return
            self.swipe(tree)
        raise RuntimeError('Unlocked wallet status was not shown')

    def package(self):
        self.stage = 'installed package identity'
        value = self.adb('shell', 'dumpsys', 'package', PACKAGE)
        result = {}
        # Use Package Manager's UID query; newer dumpsys output uses appId
        # rather than the older userId field for the package record.
        identity = self.adb('shell', 'pm', 'list', 'packages', '-U', '--user', '0', PACKAGE)
        uid = re.fullmatch(r'package:' + re.escape(PACKAGE) + r' uid:(\d+)', identity)
        assert uid, 'Package Manager did not return exactly one package UID'
        result['uid'] = uid.group(1)
        for key, pattern in [('versionCode', r'\bversionCode=(\d+)'),
                             ('firstInstallTime', r'\bfirstInstallTime=([^\r\n]+)')]:
            m = re.search(pattern, value); assert m, 'Package metadata missing: '+key
            result[key] = m.group(1).strip()
        assert 'DEBUGGABLE' not in value, 'Only the unchanged release build is accepted'
        return result

    def diagnostic(self):
        if self.last is None: return {'stage': self.stage, 'accessibility': self.probe, 'focus': self.focus}
        labels = [label(n) for n in self.nodes(self.last) if n.get('password') != 'true'
                  and n.get('class') != 'android.widget.EditText']
        labels = [x.replace(PHRASE, '[test phrase]').replace(self.passphrase, '[test password]')[:160]
                  for x in labels if x]
        geometry = [{'class': n.get('class'), 'bounds': n.get('bounds'),
                     'label': label(n)[:160]} for n in self.nodes(self.last)
                    if n.get('class') == 'android.webkit.WebView' or n.get('scrollable') == 'true']
        return {'stage': self.stage, 'accessibility': self.probe, 'focus': self.focus,
                'visibleLabels': labels[-35:], 'scrollGeometry': geometry}


def main():
    old, new, output = map(Path, sys.argv[1:])
    output.mkdir(parents=True, exist_ok=True)
    build = Path(os.environ['ANDROID_HOME'])/'build-tools/35.0.0'
    packages = {}
    for name, path in [('old', old), ('new', new)]:
        code, expected = EXPECTED[name]
        assert hashlib.sha256(path.read_bytes()).hexdigest() == expected, 'APK digest mismatch'
        cert = command([build/'apksigner', 'verify', '--print-certs', path])
        assert re.findall(r'Signer #\d+ certificate SHA-256 digest: (\w+)', cert) == [CERT]
        manifest = command([build/'aapt2', 'dump', 'badging', path])
        assert "name='com.pdaowallet'" in manifest and f"versionCode='{code}'" in manifest
        packages[name] = {'sha256': expected, 'versionCode': code, 'certificateSha256': CERT}
    device = Device()
    try:
        assert device.adb('shell', 'getprop', 'ro.kernel.qemu') == '1'
        assert not command(['ip', 'route', 'show', 'default']) and not command(['ip', '-6', 'route', 'show', 'default'])
        assert not device.adb('shell', 'pm', 'list', 'packages', PACKAGE), 'Disposable AVD must start empty'
        assert 'Success' in device.adb('install', str(old), timeout=90)
        device.launch()
        device.wait('welcome import entry', lambda t: 'Import wallet' in device.text(t))
        device.click('Import wallet')
        device.wait('restore form', lambda t: len(device.fields(t)) == 3)
        device.fill(0, PHRASE, 3)
        device.wait('public recovery fixture accepted', lambda t: any(
            '12 words' in x and 'BIP39 phrase verified' in x for x in device.text(t)))
        device.fill(2, device.passphrase, 3)
        device.click('Restore & encrypt')
        device.wait('restore completed', lambda t: not device.fields(t), timeout=90)
        device.addresses()
        device.launch(); device.wallets(); device.addresses(); device.unlock()
        before = device.package(); assert before['versionCode'] == EXPECTED['old'][0]
        device.adb('shell', 'am', 'force-stop', PACKAGE)
        assert 'Success' in device.adb('install', '-r', str(new), timeout=90)
        after = device.package(); assert after['versionCode'] == EXPECTED['new'][0]
        assert before['uid'] == after['uid'] and before['firstInstallTime'] == after['firstInstallTime']
        device.launch(); device.wallets(); device.addresses(); device.unlock(check_wrong=True)
        device.launch(); device.wallets(); device.addresses(); device.unlock()
        report = {'status':'passed', 'channel':'AppGallery', 'artifacts':packages, 'before':before, 'after':after,
            'testWallet':'public BIP39 fixture; offline; no funds', 'unmodifiedReleaseApks':True,
            'sameAppUidAndFirstInstallTime':True, 'solanaAndEvmAddressesPreserved':True,
            'encryptedVaultUnlockedAfterUpgradeAndColdRestart':True, 'wrongPassphraseRejected':True,
            'androidApi':device.adb('shell','getprop','ro.build.version.sdk'),
            'notCovered':['physical handset', 'store-delivered installation', 'Auth0 login', 'funded transactions']}
        (output/'report.json').write_text(json.dumps(report,indent=2)+'\n')
        print(json.dumps(report),flush=True)
    except Exception as error:
        report={'status':'failed', 'errorType':type(error).__name__, 'message':str(error)[:200], **device.diagnostic()}
        (output/'report.json').write_text(json.dumps(report,indent=2)+'\n')
        print(json.dumps(report),flush=True)
        raise SystemExit(1) from None


if __name__ == '__main__':
    assert len(sys.argv) == 4, 'Usage: android-upgrade-smoke.py OLD_APK NEW_APK EVIDENCE_DIR'
    main()
