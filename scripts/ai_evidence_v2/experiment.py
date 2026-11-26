"""Fit the fixed training release, or predict from its frozen bundle without labels."""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import platform
import sys
from tempfile import TemporaryDirectory
from importlib.metadata import version

import selector as s

DEFAULT_STATE = Path.home() / '.local/state/pdao-ai-checkpoint-smoke'
MODEL = DEFAULT_STATE / 'qwen-0.5b-pinned'
V1_HEAD = DEFAULT_STATE / 'evidence-selection-20261123/head.json'
TEAM = Path.home() / 'Desktop/PDAO-EXECUTION-TEAM-2026-11-21/evidence'
TRAIN = TEAM / 'grounded-training-v2/train.jsonl'
BUNDLE = TEAM / 'grounded-models-v2'
ARMS = ('always_abstain', 'lexical', 'v1_fitted', 'v2_role')
CODE = ('selector.py', 'experiment.py', 'test_experiment.py')


def encoded(obj):
    return (json.dumps(obj, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + '\n').encode()


def env():
    return dict(python=platform.python_version(), numpy=version('numpy'), tokenizers=version('tokenizers'),
                machine=platform.machine(), byteorder=sys.byteorder, blas_threads=1, tokenizer_parallelism=False)


def code_hashes():
    return {name: s.digest(s.HERE / name) for name in CODE}


COMPARISON = dict(
    arms=list(ARMS), role_routing='exact role, both languages use the same role head',
    always_abstain='always null reference; same localized abstention as other arms',
    lexical='pinned v1.predict(..., arm="lexical"); unique positive query word coverage or abstain',
    v1_fitted='pinned unmodified v1.predict(..., arm="fitted") with original shared head and threshold',
    v2_role='unique maximum of four-feature linear role logits strictly above its frozen role threshold; otherwise abstain',
    decoding='deterministic, zero generated tokens, no retrieval, no tool or decoder calls',
    renderer={'selected':'verbatim supplied localized passage + ASCII space + [Rk]', 'absent':s.v1.ABSTAIN},
    blind_jsonl={'row_fields':['id', 'role', 'language', 'input'], 'optional':['group_id'],
                 'input':{'question':'nonempty text', 'passages':'three {ref,text} objects; distinct R1/R2/R3',
                          'instruction':'optional; not a model feature'}, 'languages':list(s.LANGUAGES)},
    order_audit='Each full candidate set is rescored for two cyclic reference relabelings and list rotations. Map back to original refs; require identical refs and renderer. Score original once.',
    empty_evidence_control='Independently run the empty-candidate path for every arm and every question. Require null + localized abstention. Exclude this structural control from quality denominators.',
    rubric={'unit':'one original question per role/language; bilingual group is the paired unit',
            'gold':'exact local R1/R2/R3 for supported; null for absent (including plausible distractors)',
            'correct':'selected ref equals gold AND exact renderer matches. Wrong ref or abstention on supported = incorrect; any answer on absent = false acceptance.',
            'primary':'per role: (supported correct/supported total + absent correct/absent total)/2; null when a denominator is zero',
            'secondary':['counts by role/language/evidence condition', 'answer coverage', 'false answers on absent',
                         'both translations correct per group', 'paired wins/losses/ties versus each control: compare counts correct within each bilingual group'],
            'authority':'exact support selection only. No independent semantic-veracity, free-form drafting, currentness or production-authority claim.'})


def training_controls(encoder, legacy, cases, rows, audit):
    indexed = {(c.group,c.lang):c for c in cases}
    for role, report in audit.items():
        decisions = {name:[] for name in ARMS}
        comparisons = {name:defaultdict(int) for name in ARMS[:-1]}
        for record in report['training_oof']:
            key = record['group'], record['language']
            case, row = indexed[key], rows[key]
            inner = record['inner_threshold']
            if inner is None:
                continue
            selected = s.choose(s.np.array(record['logits_R1_R2_R3']), inner)
            decisions['v2_role'].append((case, selected))
            cards = s.passages(row)
            for arm in ARMS[:-1]:
                choice = -1
                if arm != 'always_abstain':
                    mode = 'fitted' if arm == 'v1_fitted' else 'lexical'
                    ref = s.v1.predict(encoder, legacy, row['input']['question'], cards, case.lang, mode)['ref']
                    choice = s.REFS.index(ref) if ref else -1
                decisions[arm].append((case, choice))
                comparisons[arm][case.group] += int(case.y == selected) - int(case.y == choice)
        report['nested_same_groups'] = {arm:s.metrics(values) for arm,values in decisions.items()}
        report['nested_paired_groups'] = {arm:dict(wins=sum(v > 0 for v in delta.values()),
             ties=sum(v == 0 for v in delta.values()), losses=sum(v < 0 for v in delta.values()))
             for arm,delta in comparisons.items()}


def train(args):
    if args.output.exists():
        raise ValueError('Use a fresh output directory')
    raw = s.checked_bytes(args.train, s.TRAIN_SHA)
    legacy = json.loads(s.checked_bytes(args.v1_head, s.V1_HEAD_SHA))
    encoder = s.Encoder(args.model_dir)
    cases, docs = s.train_cases(args.train, encoder)
    artifacts, audit = {}, {}
    for role in s.ROLES:
        role_cases = [c for c in cases if c.role == role]
        head, threshold, audit[role] = s.train_role(role_cases)
        name = f'{role}.weights.json'
        artifacts[name] = encoded(dict(role=role, features=s.FEATURES, head=head))
        artifacts[f'{role}.threshold.json'] = encoded(dict(role=role, logit_threshold=threshold,
             weights_sha256=sha256(artifacts[name]).hexdigest()))
    rows = [json.loads(line) for line in raw.splitlines()]
    training_controls(encoder, legacy, cases, {(r['group_id'],r['language']):r for r in rows}, audit)
    artifacts['training-validation.json'] = encoded(audit)
    family_map = {doc: {'declared':family, 'validation':family.split('.')[0]} for doc,family in docs.items()}
    freeze = dict(schema='pdao-grounded-role-selection.v2.1',
        input=dict(name='grounded-training-v2/train.jsonl', sha256=s.TRAIN_SHA, rows=len(cases),
                   groups=len({c.group for c in cases}), role_rows=dict(Counter(c.role for c in cases)),
                   consumed='only train.jsonl supplies all supervised questions, candidates, labels and fold provenance',
                   provenance='Team original bilingual paraphrases and targets; source/version/rights notes in adjacent training release sources.json and README.md'),
        embedding=dict(model='Qwen/Qwen2.5-0.5B-Instruct', revision='7ae557604adf67be50417f59c2c2f167def9a775',
              license='Apache-2.0', model_sha256=s.v1.WEIGHTS_HASH, tokenizer_sha256=s.v1.TOKENIZER_HASH,
              table='model.embed_tokens.weight BF16 [151936,896]; indexed token rows only',
              tokenizer='tokenizer.json; canonical v1 words, leading space, no special tokens'),
        fit=dict(features=s.FEATURES, normalization='weighted training mean/std, std floor .001; fold-local',
                 objective='binary logistic per passage, unpenalized intercept', l2=s.L2, newton_steps=s.STEPS,
                 weighting='1/2 each supported/absent, equal groups then equal translations; supported 1/2 gold and 1/4 per other, absent 1/3 per candidate',
                 routing='two independent training populations and optimizations; no shared fitted parameters',
                 threshold_grid_logits=s.THRESHOLDS,
                 threshold_selection='maximize pooled balanced accuracy on family-out-of-fold rows, then correctly abstained rows, then larger threshold',
                 calibration='all groups out-of-fold. Nested diagnostic selects cutoff only in the outer training partition; omit an outer validation set if inner usable rows lack either class. All counts/exclusions in training-validation.json.',
                 family_map=family_map, absent_group_prefix_to_family=s.ABSENT_FAMILY,
                 folds='Primary family of gold for supported; training-only group prefix for absent. Purge from fit every bilingual group with any candidate family in the union of all validation candidates. Apply again inside each outer training partition.'),
        environment=env(), code={'directory':'scripts/ai_evidence_v2', 'sha256':code_hashes()},
        v1_control={'selector':'scripts/ai_evidence/selector.py','selector_sha256':s.V1_SHA,
                    'head_path':str(V1_HEAD), 'head_sha256':s.V1_HEAD_SHA},
        artifacts={name:sha256(data).hexdigest() for name,data in artifacts.items()},
        comparison=COMPARISON,
        invocation=dict(root=str(s.HERE.parent.parent), interpreter=str(DEFAULT_STATE/'venv/bin/python'),
                        predict='-B scripts/ai_evidence_v2/experiment.py predict --bundle BUNDLE --freeze-sha256 SHA256 --inputs BLIND.jsonl --output NEW.json'))
    # Publish the whole nonempty directory together. A concurrent successful rename cannot be replaced.
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output.parent) as temp:
        ready = Path(temp)/'bundle'; ready.mkdir()
        for name,data in artifacts.items():
            (ready/name).write_bytes(data)
        (ready/'freeze.json').write_bytes(encoded(freeze))
        ready.rename(args.output)
    print(s.digest(args.output/'freeze.json'), args.output/'freeze.json')


def load_bundle(directory, freeze_hash):
    frozen = json.loads(s.checked_bytes(directory/'freeze.json', freeze_hash))
    if (frozen['schema'] != 'pdao-grounded-role-selection.v2.1' or frozen['code']['sha256'] != code_hashes()
            or frozen['environment'] != env() or frozen['input']['sha256'] != s.TRAIN_SHA
            or frozen['v1_control']['head_sha256'] != s.V1_HEAD_SHA):
        raise ValueError('Frozen producer, input or environment mismatch')
    artifacts = {name:json.loads(s.checked_bytes(directory/name,h)) for name,h in frozen['artifacts'].items()}
    models = {}
    for role in s.ROLES:
        name = f'{role}.weights.json'; weights = artifacts[name]; cutoff = artifacts[f'{role}.threshold.json']
        if (cutoff['role'] != role or weights['role'] != role or weights['features'] != list(s.FEATURES)
                or cutoff['weights_sha256'] != frozen['artifacts'][name]):
            raise ValueError('Mismatched role model or threshold')
        models[role] = weights['head'], cutoff['logit_threshold']
    return models


def render(cards, ref, lang):
    return {'ref':ref, 'text':f'{cards[ref]} [{ref}]' if ref is not None else s.v1.ABSTAIN[lang]}


def decisions(encoder, legacy, model, question, cards, lang):
    outputs = {'always_abstain':render(cards, None, lang)}
    for method, arm in [('lexical','lexical'),('fitted','v1_fitted')]:
        choice = s.v1.predict(encoder, legacy, question, cards, lang, method)
        outputs[arm] = {'ref':choice['ref'], 'text':choice['text']}
    ref = None
    if cards:
        matrix = s.features(encoder, question, [cards[r] for r in s.REFS])
        chosen = s.choose(s.logits(model[0], matrix), model[1])
        ref = s.REFS[chosen] if chosen >= 0 else None
    outputs['v2_role'] = render(cards, ref, lang)
    return outputs


def predict_one(row, encoder, legacy, models):
    if set(row) - {'id','group_id','role','language','input'} or set(row['input']) - {'question','passages','instruction'}:
        raise ValueError('Blind input contains unexpected row fields')
    role, lang = row['role'], row['language']
    if role not in s.ROLES or lang not in s.LANGUAGES or not isinstance(row['id'], str) or not row['id']:
        raise ValueError('Invalid blind row identity, role or language')
    if any(set(c) != {'ref','text'} for c in row['input']['passages']):
        raise ValueError('Blind passage fields must be ref and text')
    cards = s.passages(row); q = row['input']['question']
    def run(candidate_set):
        return decisions(encoder, legacy, models[role], q, candidate_set, lang)
    original = run(cards)
    for shift in (1,2):
        mapping = {r:s.REFS[(i+shift)%3] for i,r in enumerate(s.REFS)}
        order = list(cards)[shift:] + list(cards)[:shift]
        moved = {mapping[r]:cards[r] for r in order}
        permuted = run(moved)
        for arm, choice in original.items():
            if permuted[arm] != render(moved, mapping.get(choice['ref']), lang):
                raise ValueError('Relabeling changed a decision or its citation')
    empty = run({})
    if any(result != render({}, None, lang) for result in empty.values()):
        raise ValueError('Empty evidence produced an answer')
    return {k:row[k] for k in ('id','group_id','role','language') if k in row} | dict(arms=original, empty_evidence=empty)


def predict(args):
    models = load_bundle(args.bundle, args.freeze_sha256)
    legacy = json.loads(s.checked_bytes(args.v1_head, s.V1_HEAD_SHA))
    raw = args.inputs.read_bytes(); rows = [json.loads(line) for line in raw.splitlines()]
    if not rows or len({r['id'] for r in rows}) != len(rows):
        raise ValueError('Empty or duplicate prediction input')
    encoder = s.Encoder(args.model_dir)
    outputs = [predict_one(r, encoder, legacy, models) for r in rows]
    data = encoded(dict(freeze_sha256=args.freeze_sha256, inputs_sha256=sha256(raw).hexdigest(),
                        arms=ARMS, relabelings_verified=2, rows=outputs))
    with args.output.open('xb') as stream:
        stream.write(data)
    print(sha256(data).hexdigest(), args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    fit = sub.add_parser('train'); fit.add_argument('--train', type=Path, default=TRAIN)
    fit.add_argument('--output', type=Path, default=BUNDLE)
    pred = sub.add_parser('predict'); pred.add_argument('--bundle', type=Path, default=BUNDLE)
    pred.add_argument('--freeze-sha256', required=True); pred.add_argument('--inputs', required=True, type=Path)
    pred.add_argument('--output', type=Path, required=True)
    for command in (fit,pred):
        command.add_argument('--model-dir', type=Path, default=MODEL)
        command.add_argument('--v1-head', type=Path, default=V1_HEAD)
    args = parser.parse_args()
    (train if args.action == 'train' else predict)(args)


if __name__ == '__main__':
    main()
