"""Local contract, split and metric tests; no network or pretrained checkpoint needed."""
from copy import deepcopy
from contextlib import ExitStack
import hashlib
import json
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

import qwen_choices
import run
from run import GOLD, INPUT, PROTOCOL, TRAIN, checked_answer, checked_choice, checked_ranking, checked_rows, evaluate, examples, save
from qwen_choices import choice_prompt, forward_layers
from selector import ABSTAIN, TRAIN_DOCUMENTS, digest, fit_head, predict, score, training_pairs, words
import numpy as np


class TinyEncoder:
    def features(self, question, passage):
        a, b = set(words(question)), set(words(passage))
        return np.array([len(a & b)/max(1,len(a)), len(a & b)/max(1,len(b)), 0., 0., 0.])


class FixtureTokenizer:
    def apply_chat_template(self, messages, **kwargs):
        return '\n'.join(m['content'] for m in messages) + '\nassistant\n'

    def encode(self, text, **kwargs):
        options = {'A':1, 'B':2, 'C':3, 'X':4}
        return [options.get(t, 5 + hashlib.sha256(t.encode()).digest()[0] % 59) for t in re.findall(r'\w+|[^\w\s]', text)]


class ProductionBindingTests(unittest.TestCase):
    """Exercise the grading entry with isolated synthetic scores. No checkpoint or inference."""
    def setUp(self):
        stack = self.enterContext(ExitStack())
        self.directory = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.data = json.loads(INPUT.read_text())
        self.data['questions'] = self.data['questions'][:1]
        gold = {'a01': json.loads(GOLD.read_text())['a01']}
        self.hashes = {}
        for path, obj in [(INPUT, self.data), (GOLD, gold)]:
            local = self.directory/path.name
            self.hashes[path.name] = save(local, obj)
            stack.enter_context(patch.object(run, 'INPUT' if path == INPUT else 'GOLD', local))
        self.hashes['head.json'] = save(self.directory/'head.json', dict(threshold=0, training_sha256=digest(TRAIN)))
        selections, self.choices = [], []
        tokenizer = FixtureTokenizer()
        for item in examples(self.data):
            key, role, lang, _, cards = item
            ranked = sorted([[0, ref] for ref in cards], reverse=True)
            abstention = dict(ref=None, text=ABSTAIN[lang])
            selector = dict(abstention, ranking=ranked)
            selections.append(dict(id=key, role=role, language=lang, fitted=selector, lexical=selector))
            _, row = qwen_choices.prepared_prompt(tokenizer, *item)
            output = dict(abstention, logits=dict(A=0., B=0., C=0., X=1.))
            self.choices.append(dict(row, qwen_base=output, qwen_role=output))
        self.hashes['predictions.json'] = save(self.directory/'predictions.json', dict(
            inputs_sha256=self.hashes['inputs.json'], model_sha256=self.hashes['head.json'], rows=selections))
        protocol = dict(json.loads(PROTOCOL.read_text()), first_fit_sha256=self.hashes['head.json'],
                        rubric_sha256=self.hashes['rubric.json'], inputs_sha256=self.hashes['inputs.json'])
        self.hashes['protocol.json'] = save(self.directory/'protocol.json', protocol)
        stack.enter_context(patch.object(run, 'PROTOCOL', self.directory/'protocol.json'))
        stack.enter_context(patch.object(run, 'PROTOCOL_SHA256', self.hashes['protocol.json']))
        stack.enter_context(patch.object(run, 'SELECTOR_PREDICTIONS_SHA256', self.hashes['predictions.json']))
        stack.enter_context(patch.object(qwen_choices, 'pinned_tokenizer', return_value=tokenizer))
        self.launch = dict(run_id=str(uuid4()), contract=qwen_choices.production_contract(self.hashes))
        self.output = dict(inputs_sha256=self.hashes['inputs.json'], base_revision=qwen_choices.REVISION,
                           adapter_sha256=qwen_choices.ADAPTERS, reference_max_abs_difference=0.,
                           reference_max_tolerance_ratio=0., rows=self.choices)

    def publish_fixture(self, launch=None, output=None):
        for name in ('qwen-launch.json', 'qwen.json', 'qwen-complete.json'):
            (self.directory/name).unlink(missing_ok=True)
        launch_sha = save(self.directory/'qwen-launch.json', self.launch if launch is None else launch)
        output_sha = save(self.directory/'qwen.json', dict(self.output if output is None else output, launch_sha256=launch_sha))
        save(self.directory/'qwen-complete.json', dict(launch_sha256=launch_sha, qwen_sha256=output_sha))

    def grade(self):
        run.grade(self.directory, model_dir=self.directory)

    def test_five_arm_report_binds_verified_inputs_launch_and_completion(self):
        self.publish_fixture()
        self.grade()
        result = json.loads((self.directory/'scores.json').read_text())
        self.assertEqual(result['qwen_production'], self.launch)
        self.assertEqual(len(result['evaluated_arms']), 5)
        for name in ('qwen.json', 'qwen-launch.json', 'qwen-complete.json', 'predictions.json', 'head.json'):
            self.assertEqual(result['sha256'][name], digest(self.directory/name))

    def test_actual_producer_and_grader_with_disposable_two_layer_weights(self):
        import torch
        from safetensors.torch import save_file
        from transformers import Qwen2Config, Qwen2ForCausalLM
        configuration = Qwen2Config(vocab_size=64, hidden_size=16, intermediate_size=24, num_attention_heads=2,
                                    num_key_value_heads=1, num_hidden_layers=2, tie_word_embeddings=True)
        configuration._attn_implementation = 'eager'
        with ExitStack() as stack, torch.random.fork_rng(devices=[]), torch.inference_mode():
            torch.manual_seed(42)
            model = Qwen2ForCausalLM(configuration).eval()
            model_dir = self.directory/'tiny-model'
            model.save_pretrained(model_dir)
            for role in qwen_choices.ADAPTERS:
                role_dir = self.directory/role
                role_dir.mkdir()
                save_file({'up.weight':torch.zeros(64, 1), 'down.weight':torch.zeros(1, 16)},
                          str(role_dir/'adapter.safetensors'))
            ref_ids = [7,8,6]
            reference = model.model(input_ids=torch.tensor([ref_ids]), use_cache=False).last_hidden_state[0, -1]
            for name in ('INPUT','PROTOCOL','PROTOCOL_SHA256','SELECTOR_PREDICTIONS_SHA256'):
                stack.enter_context(patch.object(qwen_choices, name, getattr(run, name)))
            stack.enter_context(patch.object(qwen_choices, 'verify'))
            stack.enter_context(patch.object(qwen_choices, 'reference_prompt', return_value=(ref_ids, -1, reference)))
            stack.enter_context(patch.object(torch, 'set_num_interop_threads'))
            stack.enter_context(patch.object(torch, 'set_num_threads'))
            qwen_choices.run(SimpleNamespace(run=self.directory, model_dir=model_dir, roles_dir=self.directory))
            self.grade()
        result = json.loads((self.directory/'scores.json').read_text())
        output = json.loads((self.directory/'qwen.json').read_text())
        self.assertEqual(len(result['evaluated_arms']), 5)
        self.assertEqual(output['launch_sha256'], result['sha256']['qwen-launch.json'])
        self.assertLessEqual(output['reference_max_tolerance_ratio'], 1)

    def test_wrong_prompt_tokenization_and_control_are_rejected_even_when_output_digest_matches(self):
        for field, value in [('prompt_sha256','0'*64), ('input_ids_sha256','0'*64), ('tokens',1),
                             ('tokens',float(self.choices[0]['tokens'])),
                             ('option_tokens',list(reversed(self.choices[0]['option_tokens']))),
                             ('option_tokens',[True,2,3,4]), ('choices',dict(A=None,B='C',C='B',X='A'))]:
            changed = deepcopy(self.output)
            changed['rows'][0][field] = value
            self.publish_fixture(output=changed)
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'prompt'):
                self.grade()
        for ratio in (None, True, 1.01):
            self.publish_fixture(output=dict(self.output, reference_max_tolerance_ratio=ratio))
            with self.subTest(ratio=ratio), self.assertRaisesRegex(ValueError, 'numerical'):
                self.grade()

    def test_stale_source_mixed_runs_and_modified_selector_scores_fail(self):
        changed = deepcopy(self.launch)
        changed['contract']['source_sha256']['qwen_choices.py'] = '0'*64
        self.publish_fixture(launch=changed)
        with self.assertRaisesRegex(ValueError, 'producer'):
            self.grade()
        self.publish_fixture()
        completion = self.directory/'qwen-complete.json'
        first = completion.read_bytes()
        self.publish_fixture(launch=dict(self.launch, run_id=str(uuid4())))
        completion.write_bytes(first)
        with self.assertRaisesRegex(ValueError, 'completion'):
            self.grade()
        self.publish_fixture()
        with (self.directory/'qwen.json').open('ab') as stream:
            stream.write(b' ')
        with self.assertRaisesRegex(ValueError, 'completion'):
            self.grade()
        self.publish_fixture()
        with (self.directory/'predictions.json').open('ab') as stream:
            stream.write(b' ')
        with self.assertRaisesRegex(ValueError, 'selector weights or predictions'):
            self.grade()

    def test_legacy_output_cannot_be_relabelled_or_overwritten(self):
        legacy = self.directory/'qwen.json'
        original = save(legacy, dict(rows=self.choices))
        with self.assertRaisesRegex(ValueError, 'Legacy outputs'):
            self.grade()
        with self.assertRaisesRegex(ValueError, 'fresh experiment'):
            qwen_choices.run(SimpleNamespace(run=self.directory))
        self.assertEqual(digest(legacy), original)
        self.assertFalse((self.directory/'qwen-launch.json').exists())
        self.assertFalse((self.directory/'scores.json').exists())


class ProtocolTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(INPUT.read_text())
        cls.gold = json.loads(GOLD.read_text())

    def test_document_splits_and_fit_rows(self):
        old = json.loads(TRAIN.read_text())
        self.assertFalse(set(old['sources']) & set(self.data['sources']))
        old_digests = {s['snapshot_sha256'] for s in old['sources'].values() if s.get('snapshot_sha256')}
        self.assertFalse(old_digests & {s['sha256'] for s in self.data['sources'].values()})
        pairs = training_pairs(TinyEncoder(), TRAIN)
        self.assertEqual((len(pairs), sum(p[1] for p in pairs)), (256, 32))
        self.assertEqual({s for p in pairs for s in p[2:]}, TRAIN_DOCUMENTS)
        for held in TRAIN_DOCUMENTS:
            train = [p for p in pairs if held not in p[2:]]
            self.assertTrue(train and all(p[2] != held and p[3] != held for p in train))
            self.assertGreater(sum(p[1] for p in train), 0)

    def test_sealed_rubric_and_unlabeled_inference(self):
        protocol = json.loads(PROTOCOL.read_text())
        self.assertEqual((digest(INPUT),digest(GOLD)), (protocol['inputs_sha256'], protocol['rubric_sha256']))
        self.assertEqual(len(list(examples(self.data))), 32)
        for q in self.data['questions']:
            self.assertEqual(set(q), {'id','role','en','ar','cards'})
            self.assertTrue(q['en'] and q['ar'])
        for source in self.data['sources'].values():
            self.assertTrue(source['rights'])
            self.assertRegex(source['sha256'],r'^[0-9a-f]{64}$')

    def test_counterfactual_controls(self):
        cases = {q['id']:q for q in self.data['questions']}
        for positive,changed in [('a01','a02'),('a02','a03'),('a06','a07'),('b03','b04')]:
            with self.subTest(pair=(positive,changed)):
                self.assertEqual([cases[positive][l] for l in ('en','ar')], [cases[changed][l] for l in ('en','ar')])
                self.assertNotIn(self.gold[positive]['ref'], cases[changed]['cards'])
                self.assertNotEqual(self.gold[positive]['ref'], self.gold[changed]['ref'])

    def test_reject_duplicate_or_untraceable_cases(self):
        for edit in ('case','card','locator','source'):
            data = deepcopy(self.data)
            if edit == 'case': data['questions'].append(data['questions'][0])
            elif edit == 'card': data['questions'][0]['cards'][1] = data['questions'][0]['cards'][0]
            elif edit == 'locator': next(iter(data['cards'].values()))['locator'] = ''
            else: next(iter(data['cards'].values()))['source'] = 'unknown'
            with self.subTest(edit=edit), self.assertRaises(ValueError): list(examples(data))

    def test_independent_choice_order(self):
        q = self.data['questions'][0]
        cards = {r:self.data['cards'][r]['en'] for r in q['cards']}
        messages, choices = choice_prompt(q['id'],'ask','en',q['en'],cards)
        _, reversed_choices = choice_prompt(q['id'],'ask','ar',q['ar'],dict(reversed(list(cards.items()))))
        self.assertEqual(choices,reversed_choices)
        self.assertIsNone(choices['X'])
        self.assertTrue(all(p in messages[1]['content'] for p in cards.values()))
        self.assertFalse(any(ref in messages[1]['content'] for ref in cards))

    def test_logistic_update_and_lexical_ties(self):
        negatives = [np.full(5,float(i)) for i in (0,1)]
        positives = [np.full(5,float(i)) for i in (2,3)]
        pairs = [(v,0) for v in negatives]+[(v,1) for v in positives]
        head = fit_head(pairs)
        self.assertEqual(head,fit_head(pairs))
        self.assertGreater(score(head,positives[0]),score(head,negatives[-1]))
        for lang,term in [('en','rent'),('ar','الإيجار')]:
            row = predict(TinyEncoder(),{},term,{'A':term,'B':term},lang,'lexical')
            self.assertEqual((row['ref'],row['text']), (None,ABSTAIN[lang]))

    def test_grading_requires_bound_text_and_role(self):
        with self.assertRaises(ValueError): checked_answer({'ref':'A','text':'A fabricated conclusion [A]'}, {'A':'Fact'},'en')
        with self.assertRaises(ValueError): checked_answer({'ref':'Z','text':'Fact [Z]'}, {'A':'Fact'},'en')
        with self.assertRaises(ValueError): checked_answer({'ref':None,'text':ABSTAIN['ar']}, {},'en')
        with self.assertRaises(ValueError): checked_rows({'rows':[dict(id='x',role='bot',language='ar')]}, {'x':('ask','ar',{})})
        with self.assertRaises(ValueError): checked_rows({'rows':[]}, {'x':('ask','ar',{})})

    def test_grading_refusals_and_consensus(self):
        data = dict(self.data, questions=self.data['questions'][:1]+self.data['questions'][2:3])
        gold = {q['id']:self.gold[q['id']] for q in data['questions']}
        selectors, transformer = [], []
        for key, role, lang, _, cards in examples(data):
            meta = dict(id=key,role=role,language=lang)
            ref = next(iter(cards)); quoted = dict(ref=ref,text=f'{cards[ref]} [{ref}]')
            none = dict(ref=None,text=ABSTAIN[lang]); selectors.append(dict(meta,lexical=quoted,fitted=quoted))
            transformer.append(dict(meta,qwen_base=none,qwen_role=quoted if key.startswith('a01') else none))
        result = evaluate(data,gold,{'rows':selectors},{'rows':transformer})
        self.assertEqual(result['groups']['agreement/all'],dict(total=4,correct=4,answered=2,wrong_answer=0))
        self.assertEqual(result['groups']['fitted/missing']['wrong_answer'],2)
        self.assertEqual(result['paired']['agreement/lexical'],dict(gain=2,same=2))

    def test_partial_readback_only_scores_observed_arms(self):
        data = dict(self.data, questions=self.data['questions'][2:3])
        gold = {'a03': self.gold['a03']}
        selectors = []
        for key, role, lang, _, cards in examples(data):
            ref = next(iter(cards))
            selectors.append(dict(id=key, role=role, language=lang,
                                  lexical=dict(ref=None, text=ABSTAIN[lang]),
                                  fitted=dict(ref=ref, text=f'{cards[ref]} [{ref}]')))
        partial = evaluate(data, gold, {'rows': selectors})
        self.assertEqual({k.split('/')[0] for k in partial['groups']}, {'lexical','fitted'})
        self.assertEqual(partial['paired'], {'fitted/lexical': {'loss':2}})
        self.assertTrue(all(set(r['decisions']) == {'lexical','fitted'} for r in partial['audit']))

    def test_readback_uses_recorded_choice_scores(self):
        choices = dict(A='source', X=None)
        checked_choice(dict(ref=None, logits=dict(A=0, X=1)), choices)
        for logits in (dict(A=1, X=0), dict(A=0, X=float('nan')), dict(X=1)):
            with self.assertRaises(ValueError):
                checked_choice(dict(ref=None, logits=logits), choices)

    def test_streamed_transformer_matches_small_full_model(self):
        import torch
        from safetensors.torch import save_file
        from transformers import Qwen2Config, Qwen2ForCausalLM
        from transformers.models.qwen2 import modeling_qwen2
        config = Qwen2Config(vocab_size=64, hidden_size=32, intermediate_size=48, num_attention_heads=4,
                             num_key_value_heads=2, num_hidden_layers=2, max_position_embeddings=32,
                             tie_word_embeddings=True)
        config._attn_implementation = 'eager'
        prompts = [[3,6,29], [6,33,7,11,9,15]]
        with tempfile.TemporaryDirectory() as temp, torch.random.fork_rng(devices=[]), torch.inference_mode():
            torch.manual_seed(20261123)
            model = Qwen2ForCausalLM(config).eval()
            weights = {key:value for key,value in model.state_dict().items() if key != 'lm_head.weight'}
            save_file(weights, str(Path(temp)/'model.safetensors'))
            streamed = forward_layers(Path(temp), prompts, config, modeling_qwen2)
            for prompt, actual in zip(prompts, streamed, strict=True):
                expected = model.model(input_ids=torch.tensor([prompt]), use_cache=False).last_hidden_state[0]
                torch.testing.assert_close(actual, expected, rtol=1e-5, atol=1e-6)

    def test_readback_rejects_invented_rank_coverage_and_broken_tie(self):
        cards = dict(A='one', B='two', C='three')
        ranked = [[1,'B'], [1,'A'], [0,'C']]
        checked_ranking(dict(ref=None, ranking=ranked), cards, 0)
        with self.assertRaises(ValueError):
            checked_ranking(dict(ref='B', ranking=ranked), cards, 0)
        with self.assertRaises(ValueError):
            checked_ranking(dict(ref=None, ranking=ranked[:-1]), cards, 0)

    def test_artifacts_are_write_once(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/'test.json'
            save(path,{'v':1})
            with self.assertRaises(FileExistsError): save(path,{'v':2})
            self.assertEqual(json.loads(path.read_text()),{'v':1})


if __name__ == '__main__':
    unittest.main()
