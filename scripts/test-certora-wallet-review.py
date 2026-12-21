"""Non-network checks for the non-billable Certora preflight client."""
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

spec = importlib.util.spec_from_file_location('certora_preflight', Path(__file__).with_name('certora-wallet-review.py'))
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


class Preflight(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        packet = root / 'docs/certora-wallet-core'
        packet.mkdir(parents=True)
        self.body = {'source': {'commit_sha': 'a' * 40}, 'scope': ['src/wallet.ts']}
        raw = json.dumps(self.body).encode()
        self.request = packet / 'request.json'
        self.request.write_bytes(raw)
        (packet / 'scope-lock.json').write_text(json.dumps({'requestSha256': hashlib.sha256(raw).hexdigest(), 'sourceCommit': 'a' * 40}))
        key = root / 'key'
        key.write_text('test-fixture-not-a-real-key')
        key.chmod(0o600)
        self.patches = [patch.object(client, 'ROOT', root), patch.object(client, 'KEY_PATH', key),
            patch.object(client, 'OUTPUT_ROOT', root / 'results'), patch('sys.argv', ['preflight', '--estimate'])]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)
        self.calls = []

    def run_client(self, replies):
        def opened(request, timeout):
            self.calls.append(request)
            reply = replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return contextlib.closing(io.BytesIO(json.dumps(reply).encode()))
        with patch.object(client.urllib.request, 'build_opener') as build:
            build.return_value.open.side_effect = opened
            with contextlib.redirect_stdout(io.StringIO()) as output:
                try:
                    client.main()
                finally:
                    self.assertNotIn('test-fixture-not-a-real-key', output.getvalue())

    def test_prover_only_cannot_estimate_or_launch(self):
        with self.assertRaisesRegex(SystemExit, 'Missing runs:create'):
            self.run_client([{'key': {'scopes': ['prover:access']}}])
        self.assertEqual([(r.get_method(), r.full_url) for r in self.calls], [('GET', client.BASE + '/v2/access')])

    def test_estimate_sends_frozen_scope_and_never_launches(self):
        self.run_client([{'key': {'scopes': ['runs:create', 'runs:read']},
            'capabilities': {'run_types': ['ai_auditor_full']}},
            {'estimate': {'estimated_cost_usd': '50.0000', 'can_launch': True}, 'quote': {'id': 'example'}}])
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[1].full_url, client.BASE + '/v2/ai-auditor-full-runs/estimate')
        self.assertEqual(json.loads(self.calls[1].data), self.body)
        self.assertTrue(all(r.get_header('User-agent').startswith('PDAO-Wallet-Certora-Review/') for r in self.calls))

    def test_nonretryable_error_stops_without_retry(self):
        error = urllib.error.HTTPError(client.BASE + '/v2/access', 403, 'Forbidden', {},
            io.BytesIO(json.dumps({'code': 'insufficient_scope', 'retryable': False}).encode()))
        with self.assertRaisesRegex(SystemExit, 'no run was launched'):
            self.run_client([error])
        self.assertEqual(len(self.calls), 1)

    def test_changed_request_stops_before_network(self):
        self.request.write_text('{}')
        with self.assertRaisesRegex(SystemExit, 'differs from its recorded scope'):
            self.run_client([])
        self.assertEqual(self.calls, [])

    def test_redirect_is_not_followed_with_credentials(self):
        result = client.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://other.invalid/')
        self.assertIsNone(result)


if __name__ == '__main__':
    unittest.main()
