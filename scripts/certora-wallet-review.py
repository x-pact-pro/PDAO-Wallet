#!/usr/bin/env python3
"""Read Certora access and estimate the frozen wallet scope; never launch a run."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import urllib.error
import urllib.request

BASE = 'https://app.certora.com'
CLIENT = 'PDAO-Wallet-Certora-Review/1.0 (+https://pdaowallet.com)'
ROOT = Path(__file__).resolve().parents[1]
KEY_PATH = Path('/home/x-pact/.config/pdao-wallet-secrets/certora-runs-api-key')
OUTPUT_ROOT = Path('/home/x-pact/.local/state/pdao-wallet/certora-wallet-core')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--estimate', action='store_true')
    args = parser.parse_args()
    packet = ROOT / 'docs/certora-wallet-core'
    request_bytes = (packet / 'request.json').read_bytes()
    lock = json.loads((packet / 'scope-lock.json').read_text())
    if hashlib.sha256(request_bytes).hexdigest() != lock['requestSha256']:
        raise SystemExit('Review request differs from its recorded scope; stop and review it.')
    request = json.loads(request_bytes)
    if request['source']['commit_sha'] != lock['sourceCommit']:
        raise SystemExit('Source commit mismatch.')
    key_path = KEY_PATH
    info = key_path.stat()
    if key_path.is_symlink() or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SystemExit('The Runs key must be an owner-only regular file.')
    key = key_path.read_text().strip()
    if not key or any(c.isspace() for c in key):
        raise SystemExit('Missing or malformed locally stored Runs key.')
    output = OUTPUT_ROOT / lock['sourceCommit']
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(output, 0o700)
    opener = urllib.request.build_opener(NoRedirect())

    def save(name, value):
        path = output / name
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(value, stream, indent=2)
            stream.write('\n')

    def call(path, body=None):
        # Only documented, non-billable access and estimate operations exist
        # in this client. No create, quote-launch or cancellation route.
        if path not in ['/v2/access', '/v2/ai-auditor-full-runs/estimate']:
            raise ValueError('Operation not permitted by this preflight client.')
        req = urllib.request.Request(BASE + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={'Authorization': 'Bearer ' + key, 'User-Agent': CLIENT,
                     'Accept': 'application/json', 'Content-Type': 'application/json'})
        try:
            with opener.open(req, timeout=45) as response:
                return json.loads(response.read(1_000_000))
        except urllib.error.HTTPError as error:
            raw = error.read(100_000)
            try:
                data = json.loads(raw)
                safe = {field: data.get(field) for field in ['code', 'title', 'retryable', 'request_id']}
            except ValueError:
                safe = {'nonJsonResponse': True}
            safe['httpStatus'] = error.code
            save('last-error.json', safe)
            print(json.dumps(safe))
            raise SystemExit('Certora rejected the request; no run was launched.') from None
        except (urllib.error.URLError, TimeoutError, ValueError):
            raise SystemExit('Certora access/estimate did not complete; no run was launched.') from None

    access = call('/v2/access')
    safe_access = {field: access.get(field) for field in ['organization', 'billing', 'capabilities', 'request_id']}
    safe_access['key'] = {field: access.get('key', {}).get(field) for field in ['name', 'scopes', 'spend_policy']}
    save('access.json', safe_access)
    print(json.dumps({'scopes': safe_access['key']['scopes'], 'billing': access.get('billing'), 'output': str(output)}))
    if not args.estimate:
        return
    required = {'runs:create', 'runs:read'}
    if not required.issubset(set(access.get('key', {}).get('scopes', []))):
        raise SystemExit('Missing runs:create/runs:read. Existing Prover access does not authorize an engine estimate.')
    if 'ai_auditor_full' not in access.get('capabilities', {}).get('run_types', []):
        raise SystemExit('AI Auditor is not enabled for this account.')
    estimate = call('/v2/ai-auditor-full-runs/estimate', request)
    save('estimate.json', estimate)
    print(json.dumps({'sourceCommit': lock['sourceCommit'], 'estimate': estimate.get('estimate'),
        'quoteId': estimate.get('quote', {}).get('id'), 'launched': False}))


if __name__ == '__main__':
    main()
