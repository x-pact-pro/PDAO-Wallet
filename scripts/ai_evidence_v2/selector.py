"""Offline role-specific passage heads. Provenance is used only for training splits."""
from collections import Counter, defaultdict
from dataclasses import dataclass
from functools import lru_cache
from hashlib import sha256
import json
import os
from pathlib import Path
import struct
import sys
from types import ModuleType

for variable in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'RAYON_NUM_THREADS', 'NUMEXPR_NUM_THREADS'):
    os.environ[variable] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'
sys.dont_write_bytecode = True
import numpy as np
from tokenizers import Tokenizer

HERE = Path(__file__).resolve().parent
V1_PATH = HERE.parent / 'ai_evidence/selector.py'
V1_SHA = '2aa8dc3fd242302b68815189655ebebfe02f4af4b37e8d08692782bfd9cc4aac'
V1_HEAD_SHA = 'ebe4cce9936e5ee3ffa8fcd3a00a712565af92074c310e87a2d01399220eb259'
TRAIN_SHA = '68935690124b6cb1d884644760c452afcc393540af0708bf6d706b81bce06157'
FEATURES = ('word_coverage', 'trigram_coverage', 'weakest_half_query_maxsim', 'query_maxsim_minus_best_rival')
ROLES = ('ask', 'bot')
LANGUAGES = ('en', 'ar')
REFS = ('R1', 'R2', 'R3')
# Only absent questions need a primary family assigned. Every candidate still participates in the purge.
ABSENT_FAMILY = dict(permit='ethereum', eth='ethereum', btc='bitcoin', decision='privatedao',
                     wire='privatedao', ca='statcan', fdic='fdic', sec='sec', registry='cftc', refund='stripe')
THRESHOLDS = (-1e6, *(i / 8 for i in range(-32, 33)), 1e6)
L2 = 0.08
STEPS = 12


def digest(path):
    with path.open('rb') as stream:
        from hashlib import file_digest
        return file_digest(stream, 'sha256').hexdigest()


def checked_bytes(path, expected):
    data = path.read_bytes()
    if sha256(data).hexdigest() != expected:
        raise ValueError(f'Unexpected SHA-256 for {path.name}')
    return data


v1 = ModuleType('frozen_evidence_v1')
exec(compile(checked_bytes(V1_PATH, V1_SHA), str(V1_PATH), 'exec'), v1.__dict__)


class Encoder(v1.Encoder):
    """Reuse v1 text normalization/features, read the exact BF16 token rows without a decoder."""
    def __init__(self, directory):
        weights = directory / 'model.safetensors'
        tokenizer = directory / 'tokenizer.json'
        if digest(weights) != v1.WEIGHTS_HASH or digest(tokenizer) != v1.TOKENIZER_HASH:
            raise ValueError('Unexpected Qwen weights/tokenizer')
        with weights.open('rb') as stream:
            size, = struct.unpack('<Q', stream.read(8))
            entry = json.loads(stream.read(size))['model.embed_tokens.weight']
        shape = (151936, 896)
        start, end = entry['data_offsets']
        if entry['dtype'] != 'BF16' or tuple(entry['shape']) != shape or end - start != 2 * shape[0] * shape[1]:
            raise ValueError('Unexpected Qwen embedding table')
        self.table = np.memmap(weights, dtype='<u2', mode='r', offset=8 + size + start, shape=shape)
        self.tokenizer = Tokenizer.from_file(str(tokenizer))

    @lru_cache(maxsize=4096)
    def word_vector(self, word):
        ids = self.tokenizer.encode(' ' + word, add_special_tokens=False).ids
        bits = self.table[ids].astype('<u4') << 16
        vector = bits.view('<f4').mean(axis=0)
        return vector / max(float(np.linalg.norm(vector)), 1e-8)


def features(encoder, question, texts):
    qw, qg, qv, _ = encoder.encode(question)
    rows, means = [], []
    for text in texts:
        pw, pg, pv, _ = encoder.encode(text)
        matches = (qv @ pv.T).max(axis=1)
        weaker = np.sort(matches)[:(len(matches) + 1) // 2]
        rows.append([v1.coverage(qw, pw), v1.coverage(qg, pg), float(weaker.mean())])
        means.append(float(matches.mean()))
    for i, row in enumerate(rows):
        row.append(means[i] - max(means[:i] + means[i+1:]))
    return np.asarray(rows, dtype=np.float64)


def passages(row):
    cards = row['input']['passages']
    if len(cards) != 3 or {c['ref'] for c in cards} != set(REFS):
        raise ValueError('Expected three distinct local references R1/R2/R3')
    if not all(isinstance(c['text'], str) and c['text'].strip() for c in cards):
        raise ValueError('Expected nonempty passage text')
    if not isinstance(row['input']['question'], str) or not row['input']['question'].strip():
        raise ValueError('Expected nonempty question')
    return {c['ref']: c['text'] for c in cards}


@dataclass
class Case:
    group: str
    role: str
    lang: str
    primary: str
    families: frozenset
    y: int  # Index in REFS, -1 for absence
    x: np.ndarray


def train_cases(path, encoder):
    raw = checked_bytes(path, TRAIN_SHA)
    rows = [json.loads(line) for line in raw.splitlines()]
    cases, documents, seen, concepts = [], {}, set(), {}
    for row in rows:
        role, lang, group = row['role'], row['language'], row['group_id']
        if row['split'] != 'train' or role not in ROLES or lang not in LANGUAGES or (group, lang) in seen:
            raise ValueError('Unexpected split, role, language or repeated translation')
        seen.add((group, lang))
        cards = passages(row)
        provenance, gold = row['provenance'], row['expected_ref']
        if set(provenance) != set(REFS) or (gold is not None and gold not in REFS) or row['target'] != (gold or 'ABSTAIN'):
            raise ValueError('Invalid local reference/provenance')
        for source in provenance.values():
            doc, family = source['source_id'], source['family']
            if documents.setdefault(doc, family) != family:
                raise ValueError('Ambiguous document family')
        families = frozenset(v['family'].split('.')[0] for v in provenance.values())
        concept = (frozenset(v['passage_id'] for v in provenance.values()), provenance[gold]['passage_id'] if gold else None)
        if concepts.setdefault(group, concept) != concept:
            raise ValueError('Translations must present the same passages and underlying target')
        primary = (provenance[gold]['family'].split('.')[0] if gold else ABSENT_FAMILY[group.split('-')[0]])
        if primary not in families:
            raise ValueError('Question family absent from provenance')
        cases.append(Case(group, role, lang, primary, families, REFS.index(gold) if gold else -1,
                          features(encoder, row['input']['question'], [cards[r] for r in REFS])))
    for group in {c.group for c in cases}:
        pair = [c for c in cases if c.group == group]
        if {c.lang for c in pair} != set(LANGUAGES) or len({(c.role,c.primary,c.families,c.y >= 0) for c in pair}) != 1:
            raise ValueError('Inconsistent bilingual training pair')
    return cases, documents


def counts(cases):
    return {name: len({c.group for c in cases if (c.y >= 0) == value})
            for name, value in [('supported', True), ('absent', False)]}


def folds(cases):
    for family in sorted({c.primary for c in cases}):
        valid = [c for c in cases if c.primary == family]
        excluded = set().union(*(c.families for c in valid))
        fit = [c for c in cases if c.families.isdisjoint(excluded)]
        yield family, excluded, fit, valid


def fit_arrays(cases):
    if len({c.role for c in cases}) != 1 or 0 in counts(cases).values():
        raise ValueError('Need one role and both evidence conditions')
    totals = Counter(c.y >= 0 for c in cases)
    xs, ys, weights = [], [], []
    for c in cases:
        # Both translations present once. Half the total mass per evidence condition.
        mass = 0.5 / totals[c.y >= 0]
        for i, x in enumerate(c.x):
            fraction = 1/3 if c.y < 0 else (1/2 if i == c.y else 1/4)
            xs.append(x); ys.append(int(i == c.y)); weights.append(mass * fraction)
    return np.stack(xs), np.array(ys), np.array(weights)


def fit_head(cases):
    x, y, weight = fit_arrays(cases)
    mu = weight @ x
    scale = np.maximum(np.sqrt(weight @ ((x - mu) ** 2)), 0.001)
    design = np.column_stack([(x - mu) / scale, np.ones(len(y))])
    coef = np.zeros(design.shape[1]); penalty = np.full(len(coef), L2); penalty[-1] = 0
    for _ in range(STEPS):
        p = 1 / (1 + np.exp(-np.clip(design @ coef, -40, 40)))
        grad = design.T @ (weight * (p - y)) + penalty * coef
        hessian = design.T @ ((weight * p * (1-p))[:, None] * design) + np.diag(penalty)
        coef -= np.linalg.solve(hessian, grad)
    return dict(mean=mu.tolist(), scale=scale.tolist(), coef=coef.tolist())


def logits(head, matrix):
    return (matrix - head['mean']) / head['scale'] @ head['coef'][:-1] + head['coef'][-1]


def choose(scores, threshold):
    best = int(np.argmax(scores))
    return best if scores[best] > threshold and np.sum(scores == scores[best]) == 1 else -1


def metrics(decisions):
    # Group translations together. Each group is represented by both of its rows.
    groups = defaultdict(list)
    for c, chosen in decisions:
        groups[c.y >= 0, c.group].append(chosen == c.y)
    if any(len(pair) != 2 for pair in groups.values()):
        raise ValueError('Incomplete bilingual scoring group')
    result = {}
    rates = []
    for supported, key in [(True,'supported'), (False,'absent')]:
        pairs = [v for (kind, _), v in groups.items() if kind == supported]
        n = 2 * len(pairs); right = sum(sum(pair) for pair in pairs)
        result[key] = dict(groups=len(pairs), rows=n, right=right, both_languages_right=sum(all(p) for p in pairs))
        if n:
            rates.append(right / n)
    result['balanced_accuracy'] = sum(rates)/2 if len(rates) == 2 else None
    return result


def out_of_fold(cases):
    scores, audit = [], {}
    for family, excluded, fit, valid in folds(cases):
        log = dict(excluded_families=sorted(excluded), fit=counts(fit), validate=counts(valid),
                   fit_groups=sorted({c.group for c in fit}), validation_groups=sorted({c.group for c in valid}))
        audit[family] = log
        if 0 in log['fit'].values():
            log['skipped'] = 'fit lacks one or both evidence conditions'
            continue
        head = fit_head(fit)
        scores.extend((c, logits(head, c.x)) for c in valid)
    return scores, audit


def select_threshold(scores):
    if not scores or 0 in counts([c for c, _ in scores]).values():
        return None
    def objective(threshold):
        result = metrics((c, choose(s, threshold)) for c, s in scores)
        supported, absent = result['supported'], result['absent']
        return supported['right']*absent['rows'] + absent['right']*supported['rows'], absent['right'], threshold
    return max(THRESHOLDS, key=objective)


def train_role(cases):
    scores, audit = out_of_fold(cases)
    threshold = select_threshold(scores)
    if threshold is None or len(scores) != len(cases):
        raise ValueError('Full role lacks complete family-separated calibration')
    nested = []
    for family, _, fit, _ in folds(cases):
        inner, inner_audit = out_of_fold(fit)
        inner_threshold = select_threshold(inner)
        audit[family]['inner'] = inner_audit
        audit[family]['inner_threshold'] = inner_threshold
        if inner_threshold is not None:
            outer_scores = [(c, s) for c, s in scores if c.primary == family]
            nested.extend((c, choose(s, inner_threshold)) for c, s in outer_scores)
    decisions = [(c, choose(s, threshold)) for c, s in scores]
    records = [dict(group=c.group, language=c.lang, family=c.primary, gold=safe_ref(c.y),
                    logits_R1_R2_R3=s.tolist(), inner_threshold=audit[c.primary]['inner_threshold'])
               for c, s in scores]
    return fit_head(cases), threshold, dict(groups=counts(cases), folds=audit,
         calibration=metrics(decisions), nested=metrics(nested), training_oof=records)


def safe_ref(index):
    return REFS[index] if index >= 0 else None
