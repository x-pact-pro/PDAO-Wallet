# Source-attributed Ask PDAO and bot adapter experiment

This local experiment fits two independent research adapters on the pinned `Qwen/Qwen2.5-0.5B-Instruct` base. Each role learns to answer a question with a dated evidence card in view. The Ask examples explain a figure, offer or receipt. The bot examples apply the same source to a claim about performance, an allowance or a proposed execution. The caller supplies the evidence at inference. The experiment measures reading and interpreting supplied evidence.

The source was frozen on 2026-11-22. Training uses the CFTC January 2024 crypto bot fraud advisory, the Federal Reserve Board’s July 2024 decision and the founder’s November 2026 package clarification. Evaluation reserves the Board’s September 2024 decision, the FTC’s September 2024 Bitcoin ATM fraud analysis and separate founder whiteprint sections on payment and treasury reconciliation. The corpus records each document, date, issuer, usage basis and digest when available. The private source evidence also records the SHA-256 and checked numeric passages of the FTC’s official PDF. Only original English and Arabic summaries and answers enter the model. The founder authorized local use of the project material. The news subset measures interpretation of historical releases. Price histories, portfolio returns and order execution are outside the data.

Thirty-two training examples cover eight fact groups from three documents. The twelve new holdouts cover three other fact groups from three other documents. A group contains closely related Ask and bot questions in English and Arabic. Individual language rows therefore contribute paired observations rather than independent news events. The latest training news release is 2024-07-31 and each held-out news release is later. Founder documents use a document split with nonoverlapping topics from the same November snapshot. Training excludes all holdouts and excludes the four original English/Arabic smoke controls, which run using their original prompts. News chronology covers the adapter data only. The underlying pretrained model’s exposure to these public facts is unknown.

The trainer freezes the 494,032,768-parameter base, checks the pinned weights and configuration file digests and caches the hidden states for assistant-token labels. For each role it fits a fresh rank-4 additive output head with 611,328 trainable parameters. Two fixed epochs use two examples per update, giving 16 AdamW updates per role. Only answer tokens, including the source ID and chat terminator, contribute to loss. The learning rate is 0.001, gradient clipping is 1 and the seed is 20261122. No holdout result determines model selection or the stopping point. The private run directory keeps alternating optimizer state files and a digest-linked progress record to support resuming the same schedule.

The trainer reloads each adapter from safetensors, computes teacher-forced negative log likelihood for the pinned base and the reloaded adapter, and runs paired greedy decoding with up to 72 new tokens and identical source cards. It restores the base output head and checks that the base losses match. The grading rubric records the expected fact, period and authority boundary in advance. Outputs are reviewed one at a time for factuality, language, temporal context and execution claims. Exact bracketed source attribution and reaching EOS are scored separately. The review records the SHA-256 of the exact answer. A strict pass requires each applicable criterion. Small paired counts describe these examples only.

Use the documented Python 3.12 CPU environment with PyTorch 2.9.1+cpu, Transformers 4.57.3 and safetensors 0.7.0. Base revision `7ae557604adf67be50417f59c2c2f167def9a775` and the previously downloaded snapshot are required. Use a new private directory outside the repository for an independent run. Reuse the same output directory to resume an interrupted run with matching inputs. A changed corpus, snapshot, script or schedule requires a new directory. These tools perform local training and evaluation. Production inference routing stays under its existing owner.

```sh
cd /home/x-pact/PDAO-Live/Wallet-Core
cache=/home/x-pact/.local/state/pdao-ai-checkpoint-smoke
run=$cache/source-roles-20261122
python3 -B scripts/test-ai-source-roles.py
python3 -B scripts/train-ai-source-roles.py --validate-only
"$cache/venv/bin/python" -u -B scripts/train-ai-source-roles.py \
  --model-dir "$cache/qwen-0.5b-pinned" --output "$run" --threads 2
python3 -B scripts/train-ai-source-role-report.py "$run" \
  --review /home/x-pact/Desktop/PDAO-EXECUTION-TEAM-2026-11-21/evidence/ai-source-role-training-20261122/answer-review.json
```

Corpus and rubric live under `backend/ai/evaluation/source-role-*.json`. The two checkpoints, optimizer states, feature caches, run contract and generations live outside git in the private run directory. Checkpoint and corpus hashes allow the report to be connected to the actual artifacts. The original smoke corpus, weights and results remain in their own directory. No cloud compute or customer data is required.

## Ask one question with a trained checkpoint

From the Core checkout, pass a dated source card and question as JSON on standard input or use `--input path/to/question.json`. Choose `--role ask` for the explanatory model or `--role bot` for the policy reviewer. Both accept English (`en`) and Arabic (`ar`). The example reads the founder’s local CPU checkpoint cache and runs on one thread.

```bash
python="$HOME/.local/state/pdao-ai-checkpoint-smoke/venv/bin/python"
"$python" -B scripts/ai_evidence/infer_source_role.py --role ask --input - <<'JSON'
{
  "language": "ar",
  "source": {
    "id": "EXAMPLE",
    "issuer": "فريق الاختبار",
    "date": "2026-11-24",
    "kind": "test",
    "evidence": "بلغ عدد طلبات الخدمة التي استعادها الاختبار ثلاثة."
  },
  "question": "كم طلب خدمة استعاد الاختبار؟"
}
JSON
```

The result records the generated `text`, token count, whether generation reached an end token, and the base, adapter and prompt digests. Compare the response to the evidence card for the exact number, time period and source citation. A reproducible generation can still make a factual error. The deployed Ask and trading services select their models separately in `backend/ai/handler.cjs`.
