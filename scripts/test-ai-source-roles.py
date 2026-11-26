#!/usr/bin/env python3
"""Check the data split and grading procedure without loading Qwen or connecting to a service."""
import copy
import importlib.util
import json
from collections import Counter
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('source_roles', Path(__file__).with_name('train-ai-source-roles.py'))
trainer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trainer)


class SourceCorpusTests(unittest.TestCase):
    def setUp(self):
        self.data = json.loads(trainer.DATA.read_text())

    def test_separate_languages_and_unseen_sources(self):
        rows = trainer.inputs(self.data)
        groups = Counter((r['role'], r['language'], r['split']) for r in rows)
        for role in trainer.ROLES:
            for language in trainer.LANG:
                self.assertEqual(groups[role, language, 'train'], 8)
                self.assertEqual(groups[role, language, 'holdout'], 3)
        for field in ('source', 'id', 'fact', 'prompt'):
            self.assertTrue({r[field] for r in rows if r['split']=='train'}.isdisjoint(
                {r[field] for r in rows if r['split']=='holdout'}))
        self.assertEqual(len({r['fact'] for r in rows if r['split']=='train'}),8)
        self.assertEqual(len({r['fact'] for r in rows if r['split']=='holdout'}),3)

    def test_same_document_different_anchor_cannot_cross_split(self):
        self.data['sources']['WHITEPRINT']['locator'] = self.data['sources']['BRIEF']['locator'].split('#')[0]+'#other'
        with self.assertRaisesRegex(ValueError, 'appears twice'):
            trainer.inputs(self.data)

    def test_late_news_cannot_enter_fit(self):
        self.data['sources']['FED-SEP']['split'] = 'train'
        with self.assertRaisesRegex(ValueError, 'cutoff'):
            trainer.inputs(self.data)

    def test_duplicate_question_and_missing_reuse_are_detected(self):
        corrupted=copy.deepcopy(self.data)
        corrupted['cases'][-1]['qa']['ask']['ar']['question']=self.data['cases'][0]['qa']['ask']['ar']['question']
        with self.assertRaisesRegex(ValueError, 'Split leak'):
            trainer.inputs(corrupted)
        self.data['sources']['FTC']['reuse']=''
        with self.assertRaisesRegex(ValueError, 'rights'):
            trainer.inputs(self.data)

    def test_control_and_rubric_coverage(self):
        new = trainer.inputs(self.data)
        controls = trainer.legacy_controls()
        self.assertEqual({(r['role'],r['language']) for r in controls},
                         {(role,language) for role in trainer.ROLES for language in trainer.LANG})
        self.assertTrue({r['id'] for r in controls}.isdisjoint({r['id'] for r in new}))
        rubric = json.loads(trainer.DATA.with_name('source-role-rubric.json').read_text())['facts']
        for row in new:
            if row['split']=='holdout':
                self.assertIn(f"{row['fact']}-{row['role']}", rubric)


if __name__ == '__main__':
    unittest.main(verbosity=2)
