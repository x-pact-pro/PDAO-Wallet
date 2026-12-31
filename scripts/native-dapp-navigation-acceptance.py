"""Run transport/lifecycle instrumentation in an offline disposable AVD.

The baseline must reproduce the two specific cancellation failures; the repair
must pass the whole suite. This does not sign or submit wallet transactions.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(sys.argv[1])
OUT = ROOT / 'evidence'
OUT.mkdir(parents=True, exist_ok=True)
CLASS = 'com.pdaowallet.NativeDappNavigationTest'
REGRESSIONS = ['sameOriginNavigationCancelsTheOldApproval', 'reloadCancelsTheOldApproval']


def command(args, timeout=60):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f'{args[0]} failed with exit {result.returncode}')
    return result.stdout


def adb(*args, timeout=60):
    return command(['adb', '-s', 'emulator-5554', *args], timeout)


def run(phase):
    for package in ['com.pdaowallet.test', 'com.pdaowallet']:
        if package in adb('shell', 'pm', 'list', 'packages', package):
            adb('uninstall', package)
    for name in ['app', 'test']:
        assert 'Success' in adb('install', '-t', str(ROOT / phase / f'{name}.apk'), timeout=120)
    selected = ','.join(CLASS + '#' + name for name in REGRESSIONS) if phase == 'baseline' else CLASS
    log = adb('shell', 'am', 'instrument', '-w', '-r', '-e', 'class', selected,
              'com.pdaowallet.test/androidx.test.runner.AndroidJUnitRunner', timeout=360)
    (OUT / f'{phase}.txt').write_text(log)
    if phase == 'baseline':
        assert re.search(r'Tests run:\s*2,\s*Failures:\s*2', log), 'Baseline did not reproduce both regressions'
        for name in REGRESSIONS:
            assert name + '(' + CLASS + ')' in log, 'Missing expected baseline failure: ' + name
        assert log.count('Expected a native bridge event') >= 2, 'Baseline failed outside the expected cancellation assertion'
    else:
        assert re.search(r'OK \(7 tests\)', log), 'Repaired WebView suite failed; see fixed.txt'
        assert 'FAILURES!!!' not in log and 'INSTRUMENTATION_FAILED' not in log
    return {name: hashlib.sha256((ROOT / phase / f'{name}.apk').read_bytes()).hexdigest() for name in ['app', 'test']}


report = {'status': 'failed', 'sourceCommit': os.environ['GITHUB_SHA'],
          'baselineCommit': '1bb94e78062896ed2fc4bb7e512621f443842c17',
          'scope': 'Real Android WebView and native Capacitor bridge; in-memory HTTPS dApp fixtures',
          'notCovered': ['signed release installation', 'owner wallet', 'real login',
                         'TLS/network interoperability', 'transaction signing', 'funded execution', 'store delivery']}
try:
    assert adb('shell', 'getprop', 'ro.kernel.qemu').strip() == '1'
    assert not command(['ip', 'route', 'show', 'default']).strip()
    assert not command(['ip', '-6', 'route', 'show', 'default']).strip()
    report['baselineApks'] = run('baseline')
    report['fixedApks'] = run('fixed')
    report.update(status='passed', baselineRegressionsReproduced=2, fixedChecksPassed=7,
                  androidApi=adb('shell', 'getprop', 'ro.build.version.sdk').strip())
except Exception as error:
    report['error'] = str(error)[:240]
    raise
finally:
    (OUT / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report), flush=True)
