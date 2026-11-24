# Bilingual evidence selectors for Ask and Bot

Two separately fitted logistic heads select a supplied passage or abstain. The router selects the Ask or Bot weights and cutoff. Each head works in English and Arabic. On selection the renderer returns the exact supplied passage followed by its row-local citation. On abstention it returns the fixed sentence for that language. An evaluator can inspect every answer without invoking a decoder.

## Training population and provenance

The entire supervised input is Fermat’s `grounded-training-v2/train.jsonl`, SHA-256 `68935690124b6cb1d884644760c452afcc393540af0708bf6d706b81bce06157`. The two translations of each question have the same three candidate concepts and underlying label. Local references can change across translations. Metadata and labels are used for training and splits only. At inference, the question and candidate texts supply the features, the role selects the head and the language selects the abstention text.

| Role | Bilingual groups | Supported groups | Absent groups | Localized questions | Labeled question–passage pairs |
|---|---:|---:|---:|---:|---:|
| Ask | 26 | 17 | 9 | 52 | 156 |
| Bot | 25 | 16 | 9 | 50 | 150 |

The training release contains original bilingual paraphrases. Its `sources.json` gives each document’s publisher, revision, locator, digest and reuse terms. These include Statistics Canada Open Licence attribution, US agency facts, Bitcoin Core and Stripe MIT sources, an ERC with a CC0 declaration, and mathematical conversions from Geth. The two PrivateDAO documents contain project-owned facts for internal training. The embedding checkpoint is Apache-2.0 `Qwen/Qwen2.5-0.5B-Instruct` at `7ae557604adf67be50417f59c2c2f167def9a775`. The manifest pins the tokenizer and full weights by hash. The process memory-maps the BF16 input table and reads the token rows needed for these texts.

## Fit and cutoff selection

Each passage gets four features. The first two measure coverage of normalized question words and word trigrams. The third averages the weakest half of the question tokens’ best cosine matches in the passage, rounding the number of tokens up. The fourth subtracts the strongest competing passage’s query-to-passage mean MaxSim from this passage’s value. The pinned v1 tokenizer preprocessing removes its fixed stop list and normalizes Arabic diacritics. Role names, reference positions, source names, gold labels and question IDs supply zero numerical features.

Each evidence condition contributes half the loss. Within a condition each bilingual pair contributes equally and splits its weight equally between languages. A supported row assigns half its weight to the correct passage and one quarter to each distractor. An absent row assigns one third to each distractor. Each fit learns its own weighted feature means, scales, four coefficients and intercept. The recipe uses twelve deterministic Newton updates, L2 penalty 0.08 and an unpenalized intercept.

The 12 declared document families collapse to eight broader validation families. Bitcoin groups its RPC and genesis documentation. Ethereum groups ERC-2612, account-state RPC and Geth denomination documentation. PrivateDAO groups its wire and decision modules. Statistics Canada, SEC, CFTC, FDIC and Stripe each keep one family. The gold passage anchors a supported question. The frozen training-group prefix map anchors an absent question. For each role, the outer validation partition contains every translation and question anchored to the held family. Its full candidate lists determine the families purged from fitting, including foreign distractors. Consequently all validation documents and their source families are absent from that fit. A different source family can still discuss a related subject.

The frozen cutoff for each role is chosen on the pooled training-only out-of-fold logits. Its criterion is the mean of exact supported-reference accuracy and correct abstention on absent rows. Ties favor fewer false acceptances, then a higher cutoff. The grid runs from −4 through 4 in increments of 0.125, with two extreme sentinels. Inference requires a unique score strictly above the cutoff. The final role weights use all training rows for that role.

For a separate nested diagnostic, each outer fold repeats the split and cutoff selection using only its remaining fit groups. An inner fit missing either evidence condition is skipped. Each outer validation example can be scored in this diagnostic only when the remaining inner predictions cover both evidence conditions. The same eligible groups are used for all baseline comparisons. Full group IDs, source purges, skipped fits, logits, selected inner cutoffs and denominators are in `training-validation.json`.

## Reproduction and blind handoff

Run from `/home/x-pact/PDAO-Wallet-Unified` with the local pinned environment. Both the output bundle and prediction file require a fresh destination.

```bash
py=/home/x-pact/.local/state/pdao-ai-checkpoint-smoke/venv/bin/python
"$py" -B -m unittest discover -s scripts/ai_evidence_v2 -p 'test_*.py' -v
scratch=$(mktemp -d)
nice -n 10 "$py" -B scripts/ai_evidence_v2/experiment.py train --output "$scratch/replay"
```

The independent evaluator supplies a blind JSONL of `id`, optional `group_id`, `role`, `language` and `input`. The input contains `question` and three `passages` with distinct `R1`, `R2`, `R3` references and `text`. An optional instruction is accepted. Labels and provenance are rejected. The runner predicts with always-abstain, original lexical overlap, the frozen v1 fitted selector, and the new role-specific head. It reassigns references and rotates the list twice per question, checks mapped decisions and citations, and separately runs every arm with empty evidence. Only the original three-passage decision enters the primary score. Empty-evidence checks test rendering and availability behavior. Genuine absent questions with plausible distractors test abstention quality. The prediction file binds the raw input bytes and producer manifest by SHA-256. The evaluator owns the blind cases, labels and final independent report.

```bash
bundle=/home/x-pact/Desktop/PDAO-EXECUTION-TEAM-2026-11-21/evidence/grounded-models-v2
freeze=85aaa8337324230d38d78cd583db3caafb073f1bb085a87654993e0914f388b5
"$py" -B scripts/ai_evidence_v2/experiment.py predict \
  --bundle "$bundle" --freeze-sha256 "$freeze" --inputs BLIND.jsonl --output NEW.json
```

## Frozen artifacts and training-only results

| Role | Logit cutoff | Weight file SHA-256 | Cutoff file SHA-256 |
|---|---:|---|---|
| Ask | −0.125 | `d1195eaca65b5b1c721c804280243aaebb79461189f53266c3ef4d7881cab500` | `b385411b856fcdd7b79bccdcc0b6f83cd636ab50902d11dc261833d6542bc9f1` |
| Bot | −1.125 | `4e729f4de509dda7da909d0067169ec0e8c1a2a821a1082d779197b9d32d95da` | `3f722d12f4af6a5b0dfa15dd853bc337eb7359a9a8a6f84b42233621bf810eae` |

The first fit used Python 3.12.3, NumPy 2.5.5 and tokenizers 0.22.2 on x86-64. Measured usage was 34.03 seconds user CPU, 4.12 seconds system CPU, 230.29 seconds elapsed under concurrent machine load and 146,292 KiB peak RSS. The implementation sets BLAS, OpenMP and tokenizer thread limits before importing the numerical libraries. The Qwen decoder was never loaded by the trainer.

The calibration cutoffs achieved balanced accuracies of 78.6% for Ask and 79.0% for Bot on the out-of-fold rows used to select those cutoffs. The table below instead uses cutoffs selected inside each outer training partition. Each column gives exact correct reference on supported rows or correct abstention on absent rows. Every outer group qualified for this nested diagnostic.

| Arm | Ask supported | Ask absent | Ask balanced | Bot supported | Bot absent | Bot balanced |
|---|---:|---:|---:|---:|---:|---:|
| Always abstain | 0/34 | 18/18 | 50.0% | 0/32 | 18/18 | 50.0% |
| Lexical | 31/34 | 8/18 | 67.8% | 26/32 | 3/18 | 49.0% |
| Original fitted v1 | 32/34 | 1/18 | 49.8% | 32/32 | 0/18 | 50.0% |
| Independent role heads v2 | 27/34 | 13/18 | 75.8% | 23/32 | 14/18 | 74.8% |

Ask v2 had five false answers on absent evidence and seven abstentions on supported evidence. Bot had four and nine, respectively. All accepted v2 answers to supported rows selected the correct reference in this diagnostic. For Ask, English selected 14/17 correct supported passages and correctly abstained on 6/9 absent rows. Arabic achieved 13/17 and 7/9. Bot English achieved 12/16 and 7/9. Bot Arabic achieved 11/16 and 7/9. The comparison with v1 counts the two translations as one bilingual group when comparing wins. Ask v2 won seven groups, tied fourteen and lost five. Bot v2 won seven, tied twelve and lost six. The initially higher calibration scores describe cutoff selection on this training distribution.

### Fold sizes

The fit columns give supported/absent bilingual groups after all candidate-family purges. Inner folds count the distinct surviving primary families in that fit. All retained inner fits had both kinds of training groups. A particular validation family can contain only supported questions. Balanced metrics therefore pool across held families with the denominators shown above.

| Outer family | Ask fit | Ask inner folds | Bot fit | Bot inner folds |
|---|---:|---:|---:|---:|
| Bitcoin | 10/5 | 6 | 7/7 | 6 |
| CFTC | 14/8 | 5 | 14/8 | 6 |
| Ethereum | 10/5 | 6 | 4/2 | 4 |
| FDIC | 16/8 | 7 | 11/4 | 5 |
| PrivateDAO | 14/7 | 7 | 4/2 | 4 |
| SEC | 15/8 | 6 | 9/4 | 5 |
| Statistics Canada | 15/7 | 7 | 13/8 | 7 |
| Stripe | 10/6 | 6 | 12/5 | 7 |

The Bot Ethereum and PrivateDAO partitions each hold out candidates from Bitcoin, Ethereum, PrivateDAO and Stripe together. Those two outer fits therefore use the same six training groups. Ask Bitcoin and Ethereum likewise share a purged fit. Folds and translations are correlated, and each role has just nine absent groups. Future documents, independently authored labels, free-form factual accuracy, source freshness and authority to act require separate evidence. The evidence selector has no wallet capability or production route.

The historical v1 control also differs in corpus, features and cutoff recipe. This comparison measures each complete selector. Isolating the effect of role separation would require a pooled head trained with the same v2 recipe and scored on the same independent groups.
