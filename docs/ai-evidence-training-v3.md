# Training Ask and Bot to abstain when a supporting passage is removed

Each new fact cluster supplies one English question and one Arabic translation. Each question appears twice. The supported presentation contains one answering passage and two distractors. The absent presentation replaces only the answering passage with a true, insufficient passage from the same publisher. Its two distractors retain their texts and positions. Every six-cluster source/role/language stratum places the correct answer twice at each reference position.

The two registered training publishers are Statistics Canada (October 2026 CPI Daily and tables 1 and 3) and Bitcoin Core (31.0 release notes, read-only RPC). Each provides six clusters for Ask and six for Bot. The 24 clusters generate 96 new localized three-passage rows. Each role head also trains on its corresponding original v2 rows. Both versions use identical tokenization, Qwen embedding rows, four numerical features, regularized logistic fitting, cutoff grid and answer renderer. Each role learns its own weights and cutoff.

## Comparison

The training-only comparison withholds each new source publisher in turn. Original v2 groups whose question or any distractor belongs to that publisher are removed from both fitted arms. One arm uses the remaining v2 rows, the other adds the other publisher’s new paired rows. Both fit and select the cutoff without the outer publisher. Two additional comparisons use the original frozen v2 weights and an always-abstain rule. Frozen v2 had access to older training sources from the same publishers.

A localized pair succeeds only when its supported question selects the exact reference and its absent presentation abstains. Per role the registered gate requires at least one additional successful pair, at least one fewer false acceptance, and no reduction in correct supported answers relative to the matched v2-only refit. The denominator is 24 localized pairs in 12 bilingual clusters per role. The trainer also records whether all four rows of each cluster succeed, per-language and per-publisher counts, and paired wins, ties and losses. Two publishers and 12 clusters per role limit generalization. The independent evaluator controls the fresh blind assessment.

## Local founder invocation

Run from the wallet repository with Python 3.12.3, NumPy 2.5.5 and tokenizers 0.22.2 on little-endian x86_64. The external `Qwen/Qwen2.5-0.5B-Instruct` snapshot at revision `7ae557604adf67be50417f59c2c2f167def9a775` supplies the tokenizer and input embeddings. Both commands require a fresh output destination.

```bash
py=/home/x-pact/.local/state/pdao-ai-checkpoint-smoke/venv/bin/python
team=/home/x-pact/Desktop/PDAO-EXECUTION-TEAM-2026-11-21/evidence
model_dir=/home/x-pact/.local/state/pdao-ai-checkpoint-smoke/qwen-0.5b-pinned
release_sha256=46ced06aa2f113d019c48eb588feae16c85caf4c022375a52ae8a863577e7acf
freeze_sha256=94c932b9748921ef9d0ca6e60c5822fe5cd7bc0e76020607d09e2743e31ad167
work=$(mktemp -d)
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 TOKENIZERS_PARALLELISM=false
"$py" -B -m unittest discover -s scripts/ai_evidence_v3 -v
```

The training-only refit verifies the author’s release manifest, the fixed preregistration and the original v2 bundle and data. Its output goes into the temporary directory.

```bash
"$py" -B scripts/ai_evidence_v3/paired.py train \
  --release "$team/grounded-training-v3" --release-sha256 "$release_sha256" \
  --plan "$team/grounded-models-v3/preregistration.json" \
  --v2-train "$team/grounded-training-v2/train.jsonl" \
  --v2-bundle "$team/grounded-models-v2" --model-dir "$model_dir" \
  --output "$work/refit"
```

Reproduce the founder’s 96-row **training-only** prediction smoke test against the original v3 freeze. Each input row contains `id`, optional `group_id`, `role`, `language`, and `input` with `question` and three `{ref,text}` passages bearing distinct `R1`, `R2`, `R3` references. The CLI rejects labels and provenance fields, checks two cyclic relabelings and empty-evidence abstention, then records the three arms’ answers and citations together with input and producer digests.

```bash
smoke="$team/grounded-models-v3/founder-verification"
"$py" -B scripts/ai_evidence_v3/paired.py predict \
  --bundle "$team/grounded-models-v3/bundle" --freeze-sha256 "$freeze_sha256" \
  --v2-bundle "$team/grounded-models-v2" --model-dir "$model_dir" \
  --inputs "$smoke/TRAINING-ONLY-inputs.jsonl" --output "$work/predictions.json"
cmp "$work/predictions.json" "$smoke/v3.json"
```

## Data and model anchors

The preregistration SHA-256 is `7ef2c57c9fe98e91319e26cac54f9e84592198ceeeb81885edd8f54dd2370941`. The pretraining code manifest is `288e8029dfd8ccb02012a5c979ea484e2f2b3fc8f5cd4ef9fe28fbaa3c53a126`. The author’s `clusters.jsonl` digest is `1dd0a8cb507d71a6e9ddd24afee1e825c330262632e7b94e82dcc659b1335dd3`. The 19-file author release includes four captured primary pages, rights information, 80 span locators, and author-reviewed sufficiency and absence rationales. The original v2 freeze is `85aaa8337324230d38d78cd583db3caafb073f1bb085a87654993e0914f388b5`. The final v3 fit used 100 localized Ask rows and 98 Bot rows. On the team machine the registered training process used 31.36 seconds of user CPU, 4.39 seconds of system CPU, 63.04 seconds elapsed and 166,796 KiB peak RSS.

| Source or artifact | SHA-256 |
|---|---|
| `scripts/ai_evidence_v3/paired.py` | `1ff0fa067ac8ab8e3f4dddb23289b9c81422c2145dddc88936f8e229056a0759` |
| `scripts/ai_evidence_v3/test_paired.py` | `ee0c2f11a7e5d2289a008c359b903447a714b41524f135b51b81a902975bd7df` |
| Qwen `model.safetensors` | `fdf756fa7fcbe7404d5c60e26bff1a0c8b8aa1f72ced49e7dd0210fe288fb7fe` |
| Qwen `tokenizer.json` | `c0382117ea329cdf097041132f6d735924b697924d6f6fc3945713e96ce87539` |
| Founder smoke input | `76fb4a1459934423e1a1f8e9c4fdf7c9f2b3fdeef55145bf4df94c18e869b651` |
| Founder smoke output | `97dc601959be4268466968d6d0ce87e588f6c3a605efe8aa24523cb6ff14deab` |

| Role | Final logit cutoff | Weight file SHA-256 | Cutoff file SHA-256 |
|---|---:|---|---|
| Ask | −0.75 | `51edd108d7901721ac5ecc32e3fe29c33a86dbbb156f5d890b80ee8a104d0025` | `c26ef548a6c648f0803abfdad27547c8bb74b8d7a4c839df2dfac94e0ed6304b` |
| Bot | 0.0 | `0a5b0f1f8ca414ea70bd4dab39f825f53b01086daa9f930794d51572c81c73d4` | `d1c7a5d54a344d09ec8af6769fe8047cc1ed7491ac43f66ef20015914157f1b0` |

## Registered training-only comparison

| Role | Arm | Exact two-state pairs /24 | Supported correct /24 | False accepts /24 | Both languages, both states correct /12 |
|---|---|---:|---:|---:|---:|
| Ask | Always abstain | 0 | 0 | 0 | 0 |
| Ask | Original frozen v2 | 8 | 13 | 7 | 3 |
| Ask | Matched v2-only refit | 5 | 12 | 10 | 2 |
| Ask | Matched v3 augmented refit | 4 | 12 | 11 | 2 |
| Bot | Always abstain | 0 | 0 | 0 | 0 |
| Bot | Original frozen v2 | 8 | 16 | 11 | 3 |
| Bot | Matched v2-only refit | 8 | 11 | 4 | 1 |
| Bot | Matched v3 augmented refit | 5 | 11 | 7 | 1 |

Neither role passed the preregistered improvement criteria. In matched fits, Ask lost one English pair and tied on Arabic. Bot lost one English and two Arabic pairs. On the held Statistics Canada source both Ask fits completed zero of twelve localized pairs. Bot moved from three to one. On held Bitcoin Core both roles moved from five to four. The same four input features can assign high similarity to a true passage about the wrong series, condition or version. The present result establishes the regression under these two publisher folds. It cannot isolate its cause. V2 remains the reference model for this comparison.

The final weights use every registered training example. Their training-set demo scores have no role in the comparison above. Grounded evidence selection does not test free-form response quality, factual freshness on unseen sources, or action authority.

## Independent blind evaluation

The independent evaluation closed on 2026-11-24. The bilingual reviewer assessed 48 English/Arabic pairs before the author-key comparison. The evaluator sealed 96 rows in 24 scenarios from 12 source families. A single producer run committed all predictions before the scorer opened the key. A second count from the committed predictions reproduced all five measures for each role and arm.

| Role and arm | Both evidence states /24 | Supported correct /24 | False answers on absent /24 | Both languages and states /12 | Exact rows /48 |
|---|---:|---:|---:|---:|---:|
| Ask, frozen v2 | 10 | 13 | 4 | 3 | 33 |
| Ask, v3 | 12 | 16 | 4 | 4 | 36 |
| Bot, frozen v2 | 14 | 14 | 1 | 6 | 37 |
| Bot, v3 | 4 | 4 | 0 | 0 | 28 |

Always abstaining scored 24/48 exact rows and zero complete pairs for each role. V3 Ask gained two localized pairs while retaining four false answers on absent evidence. V3 Bot lost ten localized pairs. Keep the v2 comparison weights available. This benchmark measures evidence selection and abstention in two languages. A generative response and a trading decision each require their own evaluation.

The private workspace at `$team/grounded-evaluation-v3` holds `coordinator-status.complete.json`, `aggregate-digests.json` and `aggregate-report.md`. The report SHA-256 is `2d371799a96a1b08d46f7a2065797a9dd408b48b0695cffe7e494c2187f39be3` and the pre-score predictions SHA-256 is `76ded810cc0e1583a01f8fd051acacfcec65ecbf49bd62f38d81ef02f7bd6744`. The team shared a Unix account and recorded custody through its individual assignments and commitments. Use this scored set for regression checks. Reserve new source families before an independent evaluation of a subsequent candidate.

The unified branch can carry this guide and the two pinned Python files under `scripts/ai_evidence_v3/`. Keep the external checkpoint, corpora, publisher captures, provenance, prediction files, labels and evaluator workspace in team evidence. This experiment runs offline and is independent of the wallet’s deployed Ask and Bots runtime.
