"""Fit in one process; predict without loading answer keys; grade in a third process."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
import math
import os
from pathlib import Path

for var in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'RAYON_NUM_THREADS'):
    os.environ[var] = '1'
os.environ.update(TOKENIZERS_PARALLELISM='false', HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1')

from selector import ABSTAIN, Encoder, digest, fit, predict

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TRAIN = ROOT / 'backend/ai/evaluation/source-role-corpus.json'
INPUT = HERE / 'inputs.json'
GOLD = HERE / 'rubric.json'
PROTOCOL = HERE / 'protocol.json'
PROTOCOL_SHA256 = 'e5d9088ba5b5b3aee7b50acebd00dbd6da2176ec6e84e92b374953cbc40ac116'
# Byte-identical predictions from the two independent selector runs under the frozen protocol.
SELECTOR_PREDICTIONS_SHA256 = '939e01a3e2eddb39fa925a513768135ec4e4bcb89bb3d46a8f62703aad264db7'


def read_snapshot(path):
    raw = path.read_bytes()
    return json.loads(raw), hashlib.sha256(raw).hexdigest()


def save(path, data):
    raw = (json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + '\n').encode()
    with path.open('xb') as stream:
        stream.write(raw)
    return hashlib.sha256(raw).hexdigest()


def examples(data):
    cards = data['cards']
    if any(c['source'] not in data['sources'] or not c['locator'] for c in cards.values()):
        raise ValueError('Untraceable passage')
    seen = set()
    for case in data['questions']:
        if case['id'] in seen or case['role'] not in ('ask', 'bot'):
            raise ValueError('Duplicate case or unknown role')
        seen.add(case['id'])
        refs = case['cards']
        if len(refs) != 3 or len(set(refs)) != 3 or any(ref not in cards for ref in refs):
            raise ValueError('Each case requires three distinct known passages')
        for lang in ('en', 'ar'):
            candidates = {ref: cards[ref][lang] for ref in refs}
            yield f"{case['id']}-{lang}", case['role'], lang, case[lang], candidates


def answers(run, encoder):
    checkpoint = json.loads((run/'head.json').read_text())
    records = []
    for key, role, lang, question, candidates in examples(json.loads(INPUT.read_text())):
        rows = {arm: predict(encoder, checkpoint, question, candidates, lang, arm) for arm in ('lexical', 'fitted')}
        records.append(dict(id=key, role=role, language=lang, **rows))
    save(run/'predictions.json', dict(inputs_sha256=digest(INPUT), model_sha256=digest(run/'head.json'), rows=records))


def checked_rows(bundle, inputs):
    rows = {row['id']: row for row in bundle['rows']}
    if len(rows) != len(bundle['rows']) or rows.keys() != inputs.keys():
        raise ValueError('Duplicate or missing evaluation prediction')
    for key, row in rows.items():
        if (row['role'], row['language']) != inputs[key][:2]:
            raise ValueError('Mismatched role or language')
    return rows


def checked_answer(output, cards, lang):
    ref = output['ref']
    if ref is not None and ref not in cards:
        raise ValueError('Cited passage was not supplied')
    text = ABSTAIN[lang] if ref is None else f'{cards[ref]} [{ref}]'
    if text != output['text']:
        raise ValueError('Unbound answer text or citation')
    return ref, text


def evaluate(evidence, gold, predictions, transformer=None):
    inputs = {key: (role, lang, cards) for key, role, lang, _, cards in examples(evidence)}
    expected_ids = {key+'-'+lang for key in gold for lang in ('en', 'ar')}
    if expected_ids != inputs.keys():
        raise ValueError('Missing or extra rubric item')
    selected = checked_rows(predictions, inputs)
    choices = checked_rows(transformer, inputs) if transformer is not None else None
    groups = defaultdict(Counter)
    audit = []
    for key, (role, lang, cards) in inputs.items():
        rubric = gold[key.rsplit('-', 1)[0]]
        target, kind = rubric['ref'], rubric['kind']
        if (kind not in ('missing', 'fact', 'authority') or (target is None) != (kind == 'missing')
                or (target is not None and target not in cards)):
            raise ValueError('Unreachable gold evidence or invalid criterion')
        outputs = {arm: selected[key][arm] for arm in ('lexical', 'fitted')}
        if choices is not None:
            outputs.update({arm: choices[key][arm] for arm in ('qwen_base', 'qwen_role')})
            consensus = outputs['fitted']['ref'] == outputs['qwen_role']['ref']
            outputs['agreement'] = outputs['fitted'] if consensus else dict(ref=None, text=ABSTAIN[lang])
        decisions = {}
        for arm, output in outputs.items():
            ref, text = checked_answer(output, cards, lang)
            correct = ref == target
            for group in ('all', role, lang, role+'-'+lang, kind, kind+'-'+lang):
                groups[arm+'/'+group].update(total=1, correct=int(correct), answered=int(ref is not None),
                                            wrong_answer=int(not correct and ref is not None))
            decisions[arm] = dict(selected=ref, correct=correct, text_sha256=hashlib.sha256(text.encode()).hexdigest())
        audit.append(dict(id=key, role=role, language=lang, kind=kind, expected=target, decisions=decisions))
    pairs = {}
    for method in (('fitted', 'qwen_role', 'agreement') if choices is not None else ('fitted',)):
        for control in (('lexical', 'qwen_base', 'qwen_role') if choices is not None else ('lexical',)):
            if method != control:
                outcomes = Counter()
                for row in audit:
                    tested, baseline = [row['decisions'][arm]['correct'] for arm in (method, control)]
                    outcomes['gain' if tested and not baseline else 'loss' if baseline and not tested else 'same'] += 1
                pairs[method+'/'+control] = outcomes
    return dict(groups=groups, paired=pairs, audit=audit)


def grade(run, selectors_only=False, model_dir=None):
    from qwen_choices import read_completed_choices

    hashes = {}
    protocol, hashes[PROTOCOL.name] = read_snapshot(PROTOCOL)
    evidence, hashes[INPUT.name] = read_snapshot(INPUT)
    gold, hashes[GOLD.name] = read_snapshot(GOLD)
    predictions, hashes['predictions.json'] = read_snapshot(run/'predictions.json')
    head, hashes['head.json'] = read_snapshot(run/'head.json')
    hashes.update({p.name: digest(p) for p in (TRAIN, HERE/'selector.py', HERE/'run.py')})
    if not (hashes[PROTOCOL.name] == PROTOCOL_SHA256
            and protocol['inputs_sha256'] == hashes[INPUT.name] == predictions['inputs_sha256']
            and protocol['rubric_sha256'] == hashes[GOLD.name]
            and protocol['first_fit_sha256'] == predictions['model_sha256'] == hashes['head.json']
            and head['training_sha256'] == hashes[TRAIN.name]
            and hashes['predictions.json'] == SELECTOR_PREDICTIONS_SHA256):
        raise ValueError('Changed frozen protocol, inputs, rubric, selector weights or predictions')
    fitted_rows = {row['id']: row for row in predictions['rows']}
    qwen = None
    if not selectors_only:
        if model_dir is None:
            raise ValueError('Five-arm grading requires --model-dir for offline prompt verification')
        qwen, launch, bound_hashes = read_completed_choices(run, model_dir, evidence, hashes)
        hashes.update(bound_hashes)
    for key, _, _, _, cards in examples(evidence):
        checked_ranking(fitted_rows[key]['fitted'], cards, head['threshold'])
        checked_ranking(fitted_rows[key]['lexical'], cards, 0.0)
    scores = evaluate(evidence, gold, predictions, qwen)
    scores['sha256'] = hashes
    if qwen is not None:
        scores['qwen_production'] = launch
    scores['evaluated_arms'] = [arm for arm in protocol['arms'] if arm+'/all' in scores['groups']]
    scores['unevaluated_arms'] = [arm for arm in protocol['arms'] if arm not in scores['evaluated_arms']]
    save(run/('selector-scores.json' if selectors_only else 'scores.json'), scores)
    for arm in scores['evaluated_arms']:
        print(arm, json.dumps(scores['groups'][arm+'/all']))


def checked_choice(output, choices):
    logits = output['logits']
    if logits.keys() != choices.keys() or not all(type(v) in (int, float) and math.isfinite(v) for v in logits.values()):
        raise ValueError('Missing or invalid choice scores')
    if output['ref'] != choices[max(choices, key=logits.__getitem__)]:
        raise ValueError('Selected reference disagrees with saved choice scores')


def checked_ranking(output, cards, threshold):
    ranked = output['ranking']
    if (len(ranked) != len(cards) or {ref for _, ref in ranked} != cards.keys()
            or not all(math.isfinite(score) for score, _ in ranked)
            or ranked != sorted(ranked, reverse=True)):
        raise ValueError('Incomplete or invalid passage ranking')
    best, ref = ranked[0]
    expected = ref if best > threshold and best > ranked[1][0] else None
    if output['ref'] != expected:
        raise ValueError('Selected reference disagrees with ranked passages or abstention threshold')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=['fit', 'predict', 'grade-selectors', 'grade'])
    parser.add_argument('run', type=Path)
    parser.add_argument('--model-dir', type=Path)
    args = parser.parse_args(); run = args.run.resolve()
    if run.is_relative_to(ROOT):
        parser.error('Use a new experiment directory outside the repository')
    if args.phase == 'fit':
        if not args.model_dir:
            parser.error('--model-dir required for fitting')
        run.mkdir(mode=0o700, parents=True, exist_ok=False)
        weights = fit(Encoder(args.model_dir), TRAIN)
        save(run/'head.json', weights)
        print('Fitted', weights['pairs'], 'pairs. Checkpoint SHA-256', digest(run/'head.json'))
    elif args.phase == 'predict':
        if not args.model_dir:
            parser.error('--model-dir required for prediction')
        answers(run, Encoder(args.model_dir))
    else:
        grade(run, selectors_only=args.phase == 'grade-selectors', model_dir=args.model_dir)


if __name__ == '__main__':
    main()
