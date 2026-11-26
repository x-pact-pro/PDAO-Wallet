#!/usr/bin/env python3
"""Summarize paired teacher-forced scores, model output and independent per-answer review."""
import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def summarize(output, review=None):
    results = {'roles': {}}
    recorded = set()
    for role in ('ask', 'bot'):
        root = output / role
        metrics = json.loads((root / 'metrics.json').read_text())
        if file_hash(root / 'adapter.safetensors') != metrics['checkpoint_sha256']:
            raise ValueError('Saved weights differ from evaluated weights')
        generation = {}
        nll = {}
        for mode in ('base', 'tuned'):
            rows = json.loads((root / f'{mode}-generations.json').read_text())
            if [r['id'] for r in rows] != [r['id'] for r in metrics[mode]]:
                raise ValueError('Generation and scoring populations differ')
            if mode == 'tuned' and [r['prompt_sha256'] for r in rows] != prompt_hashes:
                raise ValueError('Paired generation inputs differ')
            prompt_hashes = [r['prompt_sha256'] for r in rows]
            loss = defaultdict(lambda: [0.0, 0])
            checks = defaultdict(lambda: defaultdict(int))
            for sample, reply in zip(metrics[mode], rows):
                key = (role, mode, reply['id'])
                recorded.add(key)
                criteria = dict(count=1, ended=int(reply['ended']))
                if reply['source']:
                    criteria['cited'] = int(f"[{reply['source']}]" in reply['text'])
                if review is not None:
                    audit = review[key]
                    if hashlib.sha256(reply['text'].encode()).hexdigest() != audit['text_sha256']:
                        raise ValueError('Review refers to a different reply')
                    for field in ('factual','language','authority','dated_context'):
                        if type(audit[field]) is not bool:
                            raise ValueError('Manual criteria must be booleans')
                        criteria[field] = int(audit[field])
                    strict = all(criteria[field] for field in ('factual','language','authority','dated_context','ended'))
                    criteria['strict'] = int(strict and criteria.get('cited',1))
                for group in (sample['split'], sample['split'] + '-' + sample['language']):
                    loss[group][0] += sample['nll'] * sample['answer_tokens']
                    loss[group][1] += sample['answer_tokens']
                    for field,value in criteria.items():
                        checks[group][field] += value
            generation[mode] = dict(checks)
            nll[mode] = {key:{'nll':total/count,'tokens':count} for key,(total,count) in loss.items()}
        results['roles'][role] = dict(optimizer_steps=metrics['steps'],checkpoint_sha256=metrics['checkpoint_sha256'],
                                      trainable_parameters=metrics['parameters'],answer_token_nll=nll,generation=generation)
    if review is not None and set(review) != recorded:
        raise ValueError('Review coverage differs from generated population')
    return results


if __name__ == '__main__':
    parser=argparse.ArgumentParser();parser.add_argument('run', type=Path);parser.add_argument('--review',type=Path)
    args=parser.parse_args();reviews=None
    if args.review:
        entries=json.loads(args.review.read_text())['replies'];reviews={(r['role'],r['mode'],r['id']):r for r in entries}
        if len(reviews) != len(entries):raise ValueError('Duplicate review')
    print(json.dumps(summarize(args.run,reviews), ensure_ascii=False, indent=2))
