import copy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import experiment as exp
import selector as s
import numpy as np


def pair(name, family, supported, distractors=(), role='ask'):
    x = np.array([[.8,.6,.4,.2],[.4,.2,.2,-.2],[0,.1,.2,-.3]])
    return [s.Case(name, role, lang, family, frozenset([family,*distractors]), i if supported else -1,
                   np.roll(x,i,axis=0)) for i,lang in enumerate(s.LANGUAGES)]


class ToyEncoder(s.v1.Encoder):
    def __init__(self):
        self.table = {}

    def word_vector(self, word):
        if word not in self.table:
            v = np.zeros(896,dtype=np.float32); v[len(self.table)] = 1
            self.table[word] = v
        return self.table[word]


class ExperimentTest(unittest.TestCase):
    def test_train_digest_fails_before_parser_or_encoder(self):
        with TemporaryDirectory() as d:
            file = Path(d)/'train'; file.write_text('changed')
            with self.assertRaisesRegex(ValueError,'SHA-256'):
                s.train_cases(file,None)

    def test_fold_purges_both_translations_and_foreign_distractor(self):
        cases = pair('1','a',True,('b',)) + pair('2','c',False,('b',)) + pair('3','d',True) + pair('4','d',False)
        _, excluded, fit, valid = next(s.folds(cases))
        self.assertEqual(excluded, {'a','b'})
        self.assertEqual({c.group for c in fit}, {'3','4'})
        self.assertEqual({c.lang for c in valid}, {'en','ar'})
        self.assertFalse(set.union(*(set(c.families) for c in valid)) & set.union(*(set(c.families) for c in fit)))

    def test_weight_mass_and_disjoint_roles(self):
        cases = pair('1','a',True) + pair('2','b',False) + pair('3','c',False)
        _, y, w = s.fit_arrays(cases)
        self.assertAlmostEqual(w[:6].sum(),.5); self.assertAlmostEqual(w[6:].sum(),.5)
        self.assertAlmostEqual(w[y == 1].sum(),.25)
        self.assertAlmostEqual(w[:3].sum(),w[3:6].sum())
        self.assertEqual(s.fit_head(cases),s.fit_head(cases))
        with self.assertRaisesRegex(ValueError,'one role'):
            s.fit_head(cases + pair('4','d',True,role='bot'))

    def test_cutoff_ties_equality_and_three_way_ranking(self):
        strong=np.array([.5,-.5,-.7]); weak=np.array([.25,-.5,-.7]); tied=np.array([1.,1.,0.])
        self.assertEqual(s.choose(strong,.5),-1); self.assertEqual(s.choose(tied,-1),-1)
        a = pair('1','a',True); b = pair('2','b',False)
        scores = [(a[0],strong),(a[1],np.roll(strong,1)),(b[0],weak),(b[1],weak)]
        self.assertEqual(s.select_threshold(scores),.375)
        self.assertIsNone(s.select_threshold(scores[:2]))
        # Equal balanced accuracy: prefer zero false acceptances, then stricter boundary.
        self.assertEqual(s.select_threshold([(a[0],strong),(a[1],np.roll(strong,1)),(b[0],strong),(b[1],strong)]),1e6)

    def test_weighted_metric_denominators_and_bilingual_units(self):
        a,b = pair('a','a',True),pair('b','b',False)
        one = s.metrics([(a[0],0),(a[1],-1),(b[0],-1),(b[1],-1)])
        self.assertEqual(one['balanced_accuracy'],.75)
        self.assertEqual(one['supported']['both_languages_right'],0)
        self.assertEqual(one['absent']['both_languages_right'],1)
        with self.assertRaisesRegex(ValueError,'Incomplete'):
            s.metrics([(a[0],0)])

    def test_nested_cold_folds_skip_instead_of_using_validation_labels(self):
        cases = sum((pair(f'{f}+',f,True)+pair(f'{f}-',f,False) for f in ('a','b')),[])
        _,_,audit = s.train_role(cases)
        self.assertEqual(audit['calibration']['supported']['groups'],2)
        self.assertIsNone(audit['nested']['balanced_accuracy'])
        self.assertTrue(all(f['inner_threshold'] is None for f in audit['folds'].values()))
        self.assertIn('skipped',audit['folds']['a']['inner']['b'])

    def test_blind_renderer_ref_relabel_and_empty_control(self):
        encoder=ToyEncoder(); row=dict(id='synthetic',role='ask',language='en',input={'question':'violet leaf',
              'passages':[{'ref':'R3','text':'violet leaf'},{'ref':'R1','text':'green'},{'ref':'R2','text':'yellow'}]})
        def head(d):
            return dict(mean=[0]*d,scale=[1]*d,coef=[1]+[0]*d)
        legacy = dict(head=head(5), threshold=.1)
        models = dict(ask=(head(4),.1),bot=(head(4),1.1))
        pred = exp.predict_one(row,encoder,legacy,models)
        self.assertEqual(pred['arms']['v2_role'], {'ref':'R3','text':'violet leaf [R3]'})
        self.assertEqual(pred['arms']['v1_fitted'],pred['arms']['v2_role'])
        self.assertTrue(all(v == exp.render({},None,'en') for v in pred['empty_evidence'].values()))
        row.update(role='bot',language='ar')
        self.assertEqual(exp.predict_one(row,encoder,legacy,models)['arms']['v2_role'], exp.render({},None,'ar'))
        for key in ('expected_ref','provenance'):
            with self.assertRaisesRegex(ValueError,'Blind input'):
                exp.predict_one(row | {key:'forbidden'},encoder,legacy,models)
        wrong=copy.deepcopy(row); wrong['input']['passages'][0]['ref']='R2'
        with self.assertRaisesRegex(ValueError,'distinct'):
            exp.predict_one(wrong,encoder,legacy,models)

    def test_anchor_loading_rejects_mismatched_artifact_and_code(self):
        with TemporaryDirectory() as d:
            directory=Path(d); artifact=directory/'ask.weights.json'; artifact.write_text('first')
            frozen=dict(schema='pdao-grounded-role-selection.v2.1',code={'sha256':exp.code_hashes()},
                        environment=exp.env(),input={'sha256':s.TRAIN_SHA}, v1_control={'head_sha256':s.V1_HEAD_SHA},
                        artifacts={artifact.name:s.digest(artifact)})
            file=directory/'freeze.json'; file.write_bytes(exp.encoded(frozen)); h=s.digest(file)
            artifact.write_text('changed')
            with self.assertRaisesRegex(ValueError,'SHA-256'):
                exp.load_bundle(directory,h)
            with patch.object(exp,'code_hashes',return_value={}):
                with self.assertRaisesRegex(ValueError,'producer'):
                    exp.load_bundle(directory,h)
            with self.assertRaisesRegex(ValueError,'SHA-256'):
                exp.load_bundle(directory,'0'*64)


if __name__ == '__main__':
    unittest.main()
