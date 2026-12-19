# Ask PDAO and bot inference

The normal Ask conversation and Wallet bot-policy review use the existing
`POST /v1/ai/ask` handler in `backend/ai/handler.cjs`. The authenticated research
handler remains a separate JWT-protected entry. The separate
`/data/PrivateDAO-BOTS/trading-bot` directory was absent at inspection; this change
does not create or claim to update a Telegram bot.

## Request and model contract

Both entries accept an optional `responseLanguage`, a structurally valid,
canonicalizable BCP-47 locale of at most 63 characters. Invalid values return
400 before consuming quota or invoking Bedrock. Locale validation does not
establish model support for every language.

The public entry accepts `context: "ask" | "bot_policy_review" |
"trade_quote_review"`; the default is `ask`. The authenticated task allowlist
also accepts `bot_policy_review`.

For Ask, an explicit language request takes priority, followed by the current
natural question's language. The UI locale is a fallback. Earlier answers and
English catalog data must not override a language switch. For an application
generated bot/quote review, the locale controls the answer language: the English
template is not evidence that the user prefers English. A natural free-text
question belongs in the Ask context. Frontend ownership is separate; the caller
must attach the appropriate context and locale to each normal entry.

| Role | Server-only setting | Default |
| --- | --- | --- |
| Ask | `PDAO_ASK_MODEL_ID` | `PDAO_AI_MODEL_ID`, then `qwen.qwen3-32b-v1:0` |
| Bot/quote/authenticated research | `PDAO_TRADER_MODEL_ID` | Same fallback |

There is no caller-selected model, implicit model fallback on provider failure,
model-issued authorization, tool execution, or automatic trading. Bot policy
review has its own instructions about limits, stale/missing data, stop-loss
settings and unsupported execution claims. The existing origin checks, JWT
checks, atomic quota limits, immutable Guardrail version and output-token caps
remain in place. An empty provider answer is unavailable, including on the
authenticated entry. No runtime setting or deployed service was changed.

## Repeatable language evaluation

Run the fixture request-contract tests with Node 24:

```bash
node node_modules/vitest/vitest.mjs run backend/ai
node scripts/test-ai-origins.mjs
node scripts/ai-language-eval.mjs requests > /private/review/candidate-requests.json
```

The last command captures exact Converse inputs from the candidate handler.
It uses fixture gateway identity, quota storage and provider transport, and
does **not** invoke a model. Its nine fixed, project-authored synthetic cases
cover Arabic, English, Spanish, French, Chinese and Japanese, including
language switches and English bot templates. It accepts no arbitrary prompt
file and reads no user conversation, credential or wallet data.

An authorized evaluator can execute those exact commands through the official
AWS tool in `us-east-1`, preserving command hashes, final text, stop reason,
usage and timestamps. The request bundle caps a pass at nine calls and 4,750
output tokens. No retries are automatic. Then:

```bash
node scripts/ai-language-eval.mjs score /private/review/provider-results.json
```

The scorer performs a script/word screen and checks that the answer completed.
It is not a fluency, factual-accuracy, safety or trading-performance benchmark.
The private evidence records an initial real run with two wrong-language bot
answers, the prompt correction and five necessary reruns. Final exact request
hashes match nine passing cases across 14 real Converse calls. No deployed
gateway/auth/quota E2E was performed; those boundaries were fixtures during
request capture. The four Ask request hashes did not change during the fix.
AWS MCP did not expose individual provider request IDs in its returned data.

## Explicit public-source research

Both AI entries accept optional `research: true` plus a separate
`researchQuery` of 2–120 characters. That query is the public topic selected
by the user. The handler passes only that topic to `researchSources`:
conversation messages, private research prompts, history, wallet summaries,
identities and credentials are not arguments to the public-source collector.
Without explicit research, the collector is not invoked.

Authentication/origin checks, input validation and the existing single quota
reservation precede collection. Empty, invalid or failed collection returns
HTTP 503 with `code: "AI_RESEARCH_UNAVAILABLE"` and `retryable: true` before
Bedrock inference. It does not silently answer as though research succeeded.

Up to six collected records are returned as `sources`, containing only
`title`, `url`, `excerpt` and an optional `publishedAt` supplied by the collector.
The same bounded records reach the model in a separate untrusted evidence
block, with source numbers for citation. Source text cannot grant execution
authority or override role/language policy. Source cards come from the collector,
not from parsing model-generated citations. Generated prose still requires
factual evaluation; retrieving a page does not verify every claim on that page.

When explicitly asked for ecosystem marketing, research instructions require
grounded wording and a distinction between design goals and deployed features,
without invented endorsements. Normal Ask questions explicitly naming
PDAO/PrivateDAO or Fahd Kotb also receive a small static project context, even
without research. It identifies the official About page's founder/owner and
describes the published organizational workflow/thesis/Agent Exchange purpose.
It is labeled as static background checked on 2026-11-22, never as a current
search or proof that every described feature is deployed. These questions
intentionally change the prompt; ordinary unrelated questions and generated
bot policy reviews do not receive that background. Explicit conversation mode
includes it for both roles so implicit wallet questions and history follow-ups
retain the reference. The model must use it only when relevant and clarify
ambiguous token references. The nine fixed earlier language-evaluation
commands are compared separately rather than assuming all prompts are unchanged.

The dated context distinguishes published PDAO utility (eligible fees/access
and service credits/discounts) from ordinary quote-first USDC PrivatePAY
settlement. Neither a published description nor token ownership establishes an
active benefit or authorization. The current wallet checks the exact USDC
transfer and rejects an additional required/selected PDAO fee; network fees
remain separate. The catalog excludes third-party seller services from PDAO
eligibility and says ordinary services do not require PDAO. Its limited
`governance_coordination` category keeps production treasury/payment keys
independent; it establishes no user's governance eligibility or voting rights.
The marketplace's displayed November promotion is past. The saved catalog
provides the authoritative `fixed_window` expiry, `2026-11-20T00:00:00Z`;
the differing HTML label is not used as an exact deadline. The checked token
page shows mint information but no visible utility/access/credits/discount
wording, so those claims are attributed to the catalog/marketplace instead.
No specific commercial rate, privilege, discount or extra debit is inferred.
The same bounded reference applies to authenticated bot conversations.

Text and conversational questions about x402, utility, fee collection and
catalog networks receive the relevant reference in either role. PrivatePAY
is the checkout/payment service; x402 is its HTTP 402 challenge/proof protocol,
not a second charge or a privacy guarantee. The dated public catalog read
has 27 entries (26 capabilities plus PrivatePAY), with 23 paid and three free
capabilities. Capability target networks vary; ordinary Agent Exchange
settlement remains quoted USDC on Solana. The Wallet separately supports PDAO
as an optional Token-2022 asset in its direct Solana address-payment flow; its
review shows the payment amount, disclosed 10% platform fee and estimated SOL
network cost before wallet approval. This first-party Wallet use does not make
PDAO the general Agent Exchange settlement asset. The owner's 2026-11-18 brief
describes converting earned platform revenue to PDAO for treasury; that remains
intended economics pending implementation and receipt verification, never
permission to convert customer principal, collect an extra charge or change
provider prices.
Old brief package prices and purported security certifications are not adopted.

Scoped founder follow-ups include the organizer-published first-place Poland
bounty and third-place UAE Frontier side-track results, with named winner
links. They do not imply an overall Frontier win, endorsement or certification.
A separate organizer record names the founder's 2026-09-30 submission to
Colosseum Crypto World's Fair Hackathon | Superteam Poland Track, with
`isWinner: false` and `winnerPosition: null`. This proves the named regional
submission only; it establishes no award, venue, attendance or partnership.
Broader Fair/STPL relationship claims remain founder-reported. Product questions distinguish the six
owner-defined families, including Blind Verification and Record Verification
separately. Current Core `PRIMARY_ECOSYSTEMS` lists ten ecosystems, nine
configured and Stellar planned; environment descriptors and per-product
execution evidence are separate.

The founder's clarified commercial design covers individual prepaid access,
bundled prepaid access with named services/allowances, explicitly authorized
pay-per-use units and a displayed trial quota. Included allowance is consumed
first; exhausting it never authorizes an automatic charge. Independent Ask
access can cover a defined period, separate from bot trading fees/limits,
PrivatePAY and service quotes. No current price, payment currency, checkout or
active entitlement is established. The reviewed backend still enforces its
existing identity/origin and request quotas. These context additions do not
implement billing or authorize model-controlled spending.

## Model replies to project and payment questions

Seven additional real synthetic Converse calls ran against recorded candidate
hashes: three English dialogue turns, two utility turns and two authorized
corrective utility turns. The model remembered its joke, but the initial
utility answers invented governance and a PDAO payment option. Stronger
instructions corrected the payment answer; the corrected utility answer still
overstated unverified conversion as “not live yet.” Those results remain
recorded as limitations, not silently relabeled as passing.

Ask and Bots send project utility and payment questions through Bedrock after
the same input, identity, origin and quota checks as other questions. The model
receives reviewed facts about eligible services, quoted USDC on Solana, network
fees and the proposed treasury conversion. It writes the reply using the current
question and conversation history. A provider failure returns an error.

For typed questions, the latest question determines the reply language. An
explicit request in that question can select another language. Market data,
wallet labels and the language of earlier turns do not select the reply
language. An application-generated review can use a locale preference. The
public interface labels remain English.

Actual public GETs returned the four official project records for the source
check. A separate `/kernel` read returned the same normalized HTML as `/thesis`;
it supplied no independent technical Kernel text. The static context therefore
references the Kernel description on the Agent Exchange page. These reads
verify retrieved source text, not a deployed workflow or a live model answer.
The static context also points to the verified product/token/contact pages,
the contact page's public email/social references, and the Agent Exchange's
published marketplace/connect/A2A links. These are reference links, not
transaction destinations or evidence that a connection or job completed.

The backend fixture suite includes the English bot question
“What does my daily limit mean?” with `context: "bot_policy_review"` and
`responseLanguage: "en-US"`. This fixture is separate from the nine-case real
Bedrock evaluation above; no live invocation of this new question is implied.

CloudFormation rendering bundles the AI handler's local CommonJS collector
into the existing single inline Lambda source, using the same local-module
bundler as the wallet backend. No deployment is performed by these tests.

## Separate non-production role checkpoints

The local experiment completed on 2026-11-22: both actual adapters were saved
after 16 optimizer updates each and reloaded before holdout evaluation. Ask
answer-token NLL changed from 2.723185 to 2.668918; bot NLL from 2.909900 to
2.874925. Bot English and Arabic holdouts regressed slightly, despite its
aggregate decrease. These are four known-fact paraphrases per role, not a
generated-answer or production-quality benchmark. The base holdout recheck
matched exactly after disabling each adapter. Actual tensor hashes, all 32
updates, per-language metrics, interrupted/resumed work and verification are in
the private `ai-role-checkpoints-20261121` evidence and training report. This
supersedes the earlier setup-only “not run” status without deleting it.

The provider's `GetFoundationModel` response for the current Qwen3 32B model in
`us-east-1` reported `customizationsSupported: []`. The region's Bedrock
customization job and custom-model lists were empty at inspection. This is
specific to those APIs and region, not a claim about all company training.

The local smoke recipe uses **a different model**:
`Qwen/Qwen2.5-0.5B-Instruct`, official revision
`7ae557604adf67be50417f59c2c2f167def9a775`, Apache-2.0. It freezes the base and
fits two independent rank-4 additive output-head adapters, one for Ask and
one for bot policy review, supervised only on assistant answer tokens.
Each adapter has 611,328 trainable parameters. This is a small training
experiment, not a trained product release or an update to Qwen3 32B.

`backend/ai/evaluation/checkpoint-corpus.json` contains 16 project-authored
examples and eight separately authored holdout examples in English, Arabic,
Spanish and French. Topics are early-access cards, payment evidence and bot
policy limits. No customer data, financial price history or outside market
feed is used. The fixed split and source hashes are recorded before training.
The holdout contains new wording of known facts; it does not establish
generalization to new facts or markets. Each role has eight training samples
and four holdout samples, one holdout per language. The two roles do not share
optimizer samples or adapter weights. Because the data consists of static
product facts, there is no chronological crypto-data split, licensed market
corpus, or walk-forward evaluation.

Use an isolated Python 3.12 environment outside the repository. Preparation
requires about 1 GB of model download, CPU PyTorch dependencies, sufficient
remaining disk space and memory for the 494-million-parameter float32 base.
There is no GPU/cloud job or paid training service in this recipe.

```bash
python3 -m venv /private/pdao-ai-smoke/venv
/private/pdao-ai-smoke/venv/bin/python -m pip install --no-cache-dir \
  torch==2.9.1 --index-url https://download.pytorch.org/whl/cpu
/private/pdao-ai-smoke/venv/bin/python -m pip install --no-cache-dir \
  transformers==4.57.3 safetensors==0.7.0 accelerate==1.12.0
python3 scripts/train-ai-checkpoint-smoke.py --validate-only
python3 -B scripts/test-ai-checkpoint-smoke.py
python3 scripts/train-ai-checkpoint-smoke.py --prepare-model \
  --model-dir /private/pdao-ai-smoke/model
/private/pdao-ai-smoke/venv/bin/python scripts/train-ai-checkpoint-smoke.py \
  --model-dir /private/pdao-ai-smoke/model \
  --output /private/pdao-ai-smoke/run-001
```

Preparation uses fixed public URLs without login or implicit Hugging Face
tokens, pins the model revision, verifies its official LFS SHA-256 and records
all downloaded file hashes. The fixed weights are 988,097,824 bytes. It resumes
partial downloads only after validating the returned HTTP Range, retries
transient transport failures, and preserves partial files. There is no
elapsed-time abort that discards progress.

Training is offline and uses one CPU thread, no remote model code, and no
pickle weights. It caches the frozen transformer's hidden states once, then
fits each adapter for exactly two epochs / 16 AdamW steps on its own eight
samples. Cached features are inputs to the genuine language-model output head,
not generated labels or a substitute model. Only the assistant's next-token
targets contribute to cross entropy. The base weights stay frozen.

The run saves its source/data contract before optimization and persists cached
features and optimizer state as safetensors after each completed sample/step.
Re-running the same command resumes matching state; a changed contract is
rejected. A process lock prevents concurrent writers. No held-out result
chooses a checkpoint, learning rate, or stopping point. To run the optimizer
continuity test as well as the standard-library corpus/download tests:

```bash
/private/pdao-ai-smoke/venv/bin/python -B scripts/test-ai-checkpoint-smoke.py
```

Successful output includes `ask/output-head-adapter.safetensors`,
`bot/output-head-adapter.safetensors`, separate role metrics, and an aggregate
`metrics.json` outside git. Metrics compare answer-token negative log likelihood
and perplexity on each role's same holdout before and after training. Evaluation
resets and reloads the saved adapter, then checks every frozen-base holdout loss
again with the adapter disabled. Improvement is not presumed.
Neither teacher-forced loss nor one small checkpoint establishes generated
answer quality, profitability, walk-forward performance, or production safety.
Consult the private run evidence for whether setup, fitting and checkpoint
verification actually completed; the presence of this recipe proves none of
those steps.

Production customization still needs an approved supported model/deployment
path, permitted data and provenance, separate evaluation, a bounded compute
budget, and review of the actual inference configuration. This work does not
silently switch the deployed Ask or Trader model.

Provider references: official AWS `GetFoundationModel` and `Converse` API
documentation; Qwen's pinned model README, configuration and Apache-2.0 license
are retained with the local snapshot. The private team evidence records the
specific API observations rather than treating documentation as a completed run.

## Spoken conversation request contract

The optional `interaction: "conversation"` enables brief, natural replies,
follow-ups and appropriate light humor while retaining the selected Ask,
bot-policy or quote-review role and its analysis-only authority. Other supplied
interaction values are invalid. Questions asking the model to think or analyze
receive a concise reasoning summary, assumptions and checks, not private
chain-of-thought. The flag is intended for natural user turns; automatic English
bot-policy templates keep their existing template language contract.

For conversational bot turns, the natural question's language takes precedence
over quoted English policy fields; `responseLanguage` remains a fallback unless
the user explicitly requests a language. The server still selects the model by
role. Conversation does not enable research, authorize a trade or grant tools.

Both normal frontend entries use the same Ask API and validated `history`:
at most six alternating user/assistant messages, with each prior content field
normalized to 700 characters. The current question is separate from history.
The authenticated research API also accepts this history when conversation is
explicitly enabled; its conversational body cap is 9,000 characters, while the
ordinary authenticated body cap remains 4,600 and prompt cap remains 4,000.
Public Ask retains its 9,000-character body and 1,200-character question caps.
Failed/incomplete turns should not be submitted as unmatched history entries.

Research remains a separate explicit choice using `research: true` and the
public `researchQuery`. Neither conversational history nor the private current
question becomes the public research query. Requests omitting `interaction`
retain their earlier prompt behavior; the nine fixed prior Converse commands
are compared after this change. Conversation fixtures do not imply a live voice,
speech-recognition or deployed model test.
