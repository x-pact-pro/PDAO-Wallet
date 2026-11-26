# Local Ask and Bot evidence selection, 2026-11-23

## Why change the task

The November 22 review graded 32 saved replies. I checked every saved reply against its recorded text digest. On the twelve new source-backed prompts the base and adapted Ask each answered 2/6 factually and Bot answered 0/6. Neither cited the supplied source on any of the twelve prompts. In both languages the adapted models treated a payment receipt as evidence of separate completed work. Bot also interpreted a saved stop-loss setting as an active sell order on the legacy controls. The old evidence and checkpoints are under `ai-source-role-training-20261122` and `source-roles-20261122` respectively. [Original experiment](ai-source-role-training.md)

This experiment separates choosing evidence from writing a response. For each question the model can select one of three supplied passages or decline. Each selection renders the complete passage in the requested language and cites its ID. That ID resolves to a specific page or code location. The primary score requires the **correct** passage, or abstention if none supports the answer. A well-formed citation to an irrelevant passage fails.

## Results

| Correct decision on unseen data | Word-overlap control | Fitted selector |
|---|---:|---:|
| All rows | 19/32 | 21/32 |
| Correct passage for a figure or dated revision | 8/12 | 9/12 |
| Correct passage for what a record or permission establishes | 8/10 | 10/10 |
| Abstained when the evidence was missing | 3/10 | 2/10 |
| Ask, English / Arabic | 3/8 · 4/8 | 4/8 · 3/8 |
| Bot, English / Arabic | 6/8 · 6/8 | 7/8 · 7/8 |

Three decisions improved, one regressed and 28 were unchanged. The fitted selector recovered the English November real-GDP figure, the Arabic read-only Coinbase permission boundary and the English balance-snapshot requirement. It regressed on the Arabic version of the real-GDP question after removing the relevant passage, citing a nominal GDP figure. Both selectors also cited a receipt field description when asked for a specific transaction signature. For the California item, each selected the nationwide passage. The frozen rubric required abstention because the passage supplies no state figure. The question asks whether the text specifies one, so a free-form reader could reasonably answer “no.” [Per-row decisions, digests and paired counts](ai-evidence-selection-results.json)

The fitted selector found the correct source on 19/22 answerable rows, compared with 16/22 for word overlap. Its greater willingness to answer also produced 11 incorrect cited answers across the full set, compared with nine for the control. Eight of its eleven incorrect answers came from missing evidence. Bot gained two correct decisions overall. Ask and Arabic each had the same total as their control. A citation binds the text to a real passage, but users also need the passage to establish the requested fact.

The bottleneck is deciding when similarity falls short of evidence. For a subsequent fit, collect new training-only examples with near matches that differ in period, entity, unit or required permission, and complete questions whose entire candidate set is insufficient. Test the next change on fresh documents. Reusing the 32 released labels to tune the threshold would invalidate a repeat claim on this set.

Two completed CPU runs produced the same Qwen decisions and raw logits for all 32 prompts. The recorded run bound the producer, frozen weights, adapters and inputs before inference. Its numerical reference matched the saved full-model activation. Regrading with the pinned tokenizer verified the prompt hashes, token IDs and option tokens. Two earlier attempts ended with SIGTERM before producing scores. [Five-arm results and inference provenance](ai-evidence-controls-results.json)

| Correct decisions | Word overlap | Fitted selector | Base Qwen | Qwen with role head | Agreement |
|---|---:|---:|---:|---:|---:|
| All 32 questions | 19 | 21 | 16 | 16 | 15 |
| Ask / Bot, 16 each | 7 / 12 | 7 / 14 | 8 / 8 | 9 / 7 | 7 / 8 |
| Figures or dated revisions, 12 | 8 | 9 | 3 | 4 | 2 |
| What the evidence establishes, 10 | 8 | 10 | 6 | 6 | 6 |
| Abstentions on missing evidence, 10 | 3 | 2 | 7 | 6 | 7 |
| English / Arabic, 16 each | 9 / 10 | 11 / 10 | 7 / 9 | 7 / 9 | 7 / 8 |

The role heads changed two Arabic decisions. Ask gained one correct answer and Bot lost one. Requiring agreement reduced incorrect cited answers to three out of eleven returned answers. It also reduced correct selections on the 22 answerable rows to eight. The answer key placed eight answers at A, ten at B, four at C and ten at X. Always selecting B or always abstaining would each score 10/32. These measurements cover citation choice on the supplied passages. Assessing open-ended responses in the wallet requires a separate test.

## Fit and controls

- The new trainable component is a shared six-parameter passage selector. Its inputs are word overlap, character-trigram overlap, mean-vector cosine similarity and token-vector similarities in both directions. It reads frozen input embeddings from Apache-2.0 Qwen2.5-0.5B-Instruct, revision `7ae557604adf67be50417f59c2c2f167def9a775`. A class-balanced L2 logistic fit used 32 positive and 224 negative pairs from eight fact groups in the November 22 **training** split. Source provenance there covers original paraphrases of the CFTC advisory, the July Federal Reserve statement and the owner-authorized founder brief.
- Calibration held out each training document in turn, excluding both its questions and its passages from that fold’s fit. The 90th percentile of 64 wrong same-document pairs gave a logit threshold of `-0.23543449954991397`. Those pairs comprise 48 founder-brief, eight CFTC and eight Federal Reserve examples. At evaluation the final fit ranks three passages and applies the threshold to their maximum. The observed abstention rate is reported separately. All weights and the threshold were frozen before authoring the new questions. Only grading reads the answer key.
- The lexical control chooses the highest fraction of question words found in a passage. A zero score or first-place tie yields abstention. The fitted selector has the same candidate set, tie rule and renderer.
- The protocol also defines two controls using the frozen causal transformer and the earlier Ask or Bot rank-4 output head. The highest next-token logit among `A`, `B`, `C` and `X` selects the passage or abstention. The prompt names the role, contains the localized passages and never shows the gold reference. A deterministic permutation is shared across translations. A fifth arm requires agreement between the fitted selector and the adapted transformer before returning a passage.
- The new evaluation has 16 conditions, each asked in English and Arabic. Twelve rows test figures and revisions, ten test authority boundaries and ten require abstention. Four new documents supply eleven localized passages. The two BEA releases revise the same quarter. The two wallet files are pinned to revision `646bdb07f3cb6e996fcc0760c0bde64a90865154`. All summaries are original. The source manifest records PDF hashes and page numbers, Git blob-content hashes and line numbers, and reuse terms for each document.

The earlier run measured free generation. This run measures selection from a small, supplied evidence set. It does not establish open-ended answer quality, discovery of sources, knowledge of current conditions, or permission to act. Translations and repeated questions share facts, and the revisions are related. The effective sample size is smaller than 32. A single engineering reviewer authored and scored the fixed reference rubric. Public pretraining exposure is unknown.

## Reproduce locally

The recorded environment uses Python 3.12.3, PyTorch 2.9.1+cpu, Transformers 4.57.3, NumPy 2.5.5, Tokenizers 0.22.2 and Safetensors 0.7.0. The first two arms require only the verified local base snapshot. A fresh directory yielded byte-identical weights and ranked predictions, with identical decisions and scores. On replay, fitting took 42.66 seconds and prediction took 42.59 seconds. Peak resident memory across those processes was 289,000 KiB.

```bash
cache="$HOME/.local/state/pdao-ai-checkpoint-smoke"
py="$cache/venv/bin/python"
base="$cache/qwen-0.5b-pinned"
roles="$cache/source-roles-20261122"
experiment="$(mktemp -d)"
run="$experiment/run"
"$py" -B scripts/ai_evidence/test_experiment.py -v
"$py" -B scripts/ai_evidence/run.py fit "$run" --model-dir "$base"
"$py" -B scripts/ai_evidence/run.py predict "$run" --model-dir "$base"
"$py" -B scripts/ai_evidence/run.py grade-selectors "$run"
jq -S '{groups, paired, audit}' "$run/selector-scores.json" > "$experiment/replayed.json"
jq -S '{groups, paired, audit}' docs/ai-evidence-selection-results.json > "$experiment/archived.json"
cmp "$experiment/replayed.json" "$experiment/archived.json"
```

The optional comparison requires both original adapters. The decoder streams individual layers with at most two CPU threads. It retains hidden states for 32 prompts of at most 512 tokens plus a pinned numerical control. It verifies that control against an activation from the original full-model trainer before writing any comparison.

```bash
"$py" -B scripts/ai_evidence/qwen_choices.py "$run" --model-dir "$base" --roles-dir "$roles"
"$py" -B scripts/ai_evidence/run.py grade "$run" --model-dir "$base"
```

`head.json` contains the fitted parameters and `predictions.json` contains both selectors’ ranked passages and rendered answers. The transformer run records `qwen-launch.json` before inference and writes `qwen.json` and `qwen-complete.json` after the numerical check. The final grader produces `scores.json` with all five arms and their provenance. The locally retained inference and independently checked grades are in `~/.local/state/pdao-ai-checkpoint-smoke/evidence-selection-controls-20261123-92gymfjc/`. The portable per-row records are in [the two-selector report](ai-evidence-selection-results.json) and [the five-arm report](ai-evidence-controls-results.json).

[Inputs and source provenance](../scripts/ai_evidence/inputs.json) · [Frozen protocol](../scripts/ai_evidence/protocol.json) · [Reference rubric](../scripts/ai_evidence/rubric.json)
