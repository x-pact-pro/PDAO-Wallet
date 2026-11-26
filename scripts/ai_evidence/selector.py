"""Offline passage relevance model. Fitting accepts only the frozen training documents."""
from functools import lru_cache
from hashlib import file_digest
from pathlib import Path
import json
import re
import unicodedata

import numpy as np

TRAIN_DOCUMENTS = {'CFTC', 'FED-JUL', 'BRIEF'}
TRAIN_HASH = 'e2626d5ba8b56b899a2875630d18dd65202aa1a038e6b47e6c7fbf0adb050505'
WEIGHTS_HASH = 'fdf756fa7fcbe7404d5c60e26bff1a0c8b8aa1f72ced49e7dd0210fe288fb7fe'
TOKENIZER_HASH = 'c0382117ea329cdf097041132f6d735924b697924d6f6fc3945713e96ce87539'
STOP = set('a an and are as at be by can did do does for from how i in is it its my of on or that the this to was were what which who with would هل في من ما هو هي عن على هذا هذه التي الذي الى ان او كيف عند كما قبل'.split())
ABSTAIN = {'en': 'The supplied evidence does not establish an answer.', 'ar': 'الأدلة المقدمة لا تكفي للإجابة عن هذا السؤال.'}
FEATURES = ('word_overlap', 'trigram_overlap', 'mean_cosine', 'query_maxsim', 'passage_maxsim')


def digest(path):
    with path.open('rb') as stream:
        return file_digest(stream, 'sha256').hexdigest()


def words(text):
    raw = unicodedata.normalize('NFKD', text.casefold())
    raw = ''.join(c for c in raw if not unicodedata.combining(c)).replace('ـ', '')
    return tuple(w for w in re.findall(r'[^\W_]+', raw) if w not in STOP)


def coverage(first, second):
    return len(first & second) / max(1, len(first))


class Encoder:
    """Read only token rows used by this experiment from the pinned Qwen embedding table."""
    def __init__(self, model_dir):
        from safetensors import safe_open
        from tokenizers import Tokenizer
        model, tok = model_dir/'model.safetensors', model_dir/'tokenizer.json'
        if digest(model) != WEIGHTS_HASH or digest(tok) != TOKENIZER_HASH:
            raise ValueError('Unexpected Qwen tokenizer or weights')
        self.tokenizer = Tokenizer.from_file(str(tok))
        self.table = safe_open(str(model), framework='pt', device='cpu').get_slice('model.embed_tokens.weight')

    @lru_cache(maxsize=4096)
    def word_vector(self, word):
        ids = self.tokenizer.encode(' ' + word, add_special_tokens=False).ids
        vector = np.stack([self.table[i:i+1].float().numpy()[0] for i in ids]).mean(axis=0)
        return vector / max(float(np.linalg.norm(vector)), 1e-8)

    @lru_cache(maxsize=1024)
    def encode(self, text):
        tokens = words(text)
        vectors = np.stack([self.word_vector(w) for w in tokens]) if tokens else np.zeros((1, 896), np.float32)
        grams = {w[i:i+3] for w in tokens for i in range(len(w)-2)}
        mean = vectors.mean(axis=0)
        return set(tokens), grams, vectors, mean / max(float(np.linalg.norm(mean)), 1e-8)

    def features(self, question, passage):
        qwords, qgrams, qvecs, qmean = self.encode(question)
        pwords, pgrams, pvecs, pmean = self.encode(passage)
        sim = qvecs @ pvecs.T
        return np.array([coverage(qwords, pwords), coverage(qgrams, pgrams), qmean @ pmean,
                         sim.max(axis=1).mean(), sim.max(axis=0).mean()], dtype=np.float64)


def training_pairs(encoder, path):
    if digest(path) != TRAIN_HASH:
        raise ValueError('Unexpected original training corpus')
    doc = json.loads(path.read_text())
    cases = [c for c in doc['cases'] if doc['sources'][c['source']]['split'] == 'train']
    if {c['source'] for c in cases} != TRAIN_DOCUMENTS:
        raise ValueError('Unexpected training sources')
    pairs = []
    for case in cases:
        for role, translations in case['qa'].items():
            for language, qa in translations.items():
                for card in cases:
                    pairs.append((encoder.features(qa['question'], card['evidence'][language]),
                                  int(card['id'] == case['id']), case['source'], card['source']))
    return pairs


def fit_head(pairs):
    x = np.stack([r[0] for r in pairs]); y = np.array([r[1] for r in pairs])
    mu, scale = x.mean(axis=0), np.maximum(x.std(axis=0), 0.001)
    x = (x - mu) / scale
    x = np.column_stack([x, np.ones(len(x))])
    weight = np.where(y == 1, 0.5 / y.sum(), 0.5 / (len(y) - y.sum()))
    coef = np.zeros(x.shape[1]); penalty = np.full(len(coef), 0.08); penalty[-1] = 0
    # Fixed Newton updates for class-balanced, L2-regularized logistic regression.
    for _ in range(12):
        p = 1 / (1 + np.exp(-np.clip(x @ coef, -40, 40)))
        grad = x.T @ (weight * (p - y)) + penalty * coef
        hessian = x.T @ ((weight * p * (1-p))[:, None] * x) + np.diag(penalty)
        coef -= np.linalg.solve(hessian, grad)
    return dict(mean=mu.tolist(), scale=scale.tolist(), coef=coef.tolist())


def score(head, features):
    v = (features - head['mean']) / head['scale']
    return float(v @ head['coef'][:-1] + head['coef'][-1])


def fit(encoder, path):
    pairs = training_pairs(encoder, path)
    # No question or card from the withheld document participates in its calibration fold.
    negatives = []
    for source in sorted(TRAIN_DOCUMENTS):
        fold = fit_head([p for p in pairs if source not in p[2:]])
        negatives.extend(score(fold, x) for x, y, query_doc, card_doc in pairs
                         if query_doc == card_doc == source and not y)
    return dict(features=FEATURES, pairs=len(pairs), positives=sum(r[1] for r in pairs),
                head=fit_head(pairs), threshold=float(np.quantile(negatives, 0.90)),
                calibration_negatives=len(negatives), training_sha256=TRAIN_HASH,
                model_sha256=WEIGHTS_HASH, tokenizer_sha256=TOKENIZER_HASH)


def predict(encoder, model, question, passages, language, arm):
    ranked = []
    for ref, passage in passages.items():
        f = encoder.features(question, passage)
        value = score(model['head'], f) if arm == 'fitted' else f[0]
        ranked.append((float(value), ref))
    ranked.sort(reverse=True)
    threshold = model['threshold'] if arm == 'fitted' else 0.0
    if not ranked or ranked[0][0] <= threshold or (len(ranked) > 1 and ranked[0][0] == ranked[1][0]):
        return dict(ref=None, text=ABSTAIN[language], ranking=ranked)
    ref = ranked[0][1]
    return dict(ref=ref, text=f'{passages[ref]} [{ref}]', ranking=ranked)
