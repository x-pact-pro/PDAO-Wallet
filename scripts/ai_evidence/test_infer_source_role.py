"""Regression checks against the frozen trainer, without loading the base model."""
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import infer_source_role as cli
import qwen_choices


class SourceRoleInferenceTests(unittest.TestCase):
    def test_prompts_match_every_source_role_row(self):
        scripts = Path(qwen_choices.__file__).resolve().parents[1]
        trainer = runpy.run_path(str(scripts / 'train-ai-source-roles.py'))
        corpus = json.loads(trainer['DATA'].read_text())
        cases = {case['id']: case for case in corpus['cases']}
        rows = trainer['inputs'](corpus)
        self.assertEqual(len(rows), 44)
        for row in rows:
            case = cases[row['fact']]
            source = corpus['sources'][row['source']]
            lang = row['language']
            request = dict(question=row['question'], language=lang, source=dict(
                id=row['source'], issuer=source['issuer'], date=source['date'],
                kind=source['kind'], evidence=case['evidence'][lang]))
            with self.subTest(row=row['id']):
                self.assertEqual(cli.render(row['role'], request), [
                    {'role': 'system', 'content': row['system']}, {'role': 'user', 'content': row['prompt']}])

    def test_rejects_ambiguous_source(self):
        card = dict(id='S', issuer='Issuer', date='2024-01-01', kind='news', evidence='Evidence')
        for change in (dict(id='[S]'), dict(date='unknown'), dict(issuer='first\nsecond'), dict(evidence=' ')):
            with self.subTest(change=change), self.assertRaises(ValueError):
                cli.render('ask', dict(language='en', question='Question?', source={**card, **change}))

    def test_rejects_wrong_shape_and_nonfinite_weights(self):
        import torch
        base = torch.nn.Linear(896, 151936, device='meta', bias=False)
        up = torch.ones(151936, 4)
        for down in (torch.ones(3, 896), torch.full((4, 896), float('nan')), torch.zeros(4, 896)):
            with self.assertRaisesRegex(ValueError, 'down.weight'):
                cli.trained_head(base, {'down.weight': down, 'up.weight': up})

    def test_unverified_role_head_fails_before_model_loading(self):
        request = dict(question='Question?', language='en', source=dict(
            id='S', issuer='Issuer', date='2024-01-01', kind='news', evidence='Evidence'))
        with TemporaryDirectory() as tmp, patch.object(qwen_choices, 'pinned_manifest', return_value={}):
            root = Path(tmp)
            (root / 'ask').mkdir()
            (root / 'ask/adapter.safetensors').write_bytes(b'other weights')
            args = SimpleNamespace(role='ask', roles_dir=root, model_dir=root)
            with self.assertRaisesRegex(ValueError, 'Unverified ask adapter'):
                cli.infer(args, request)


if __name__ == '__main__':
    unittest.main()
