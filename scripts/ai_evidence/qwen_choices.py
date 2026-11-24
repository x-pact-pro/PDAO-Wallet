"""Run the pinned local transformer and its original Ask/Bot heads on identical choices."""
import argparse
import hashlib
from importlib.metadata import version
import json
import math
import string
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID, uuid4

from run import (HERE, INPUT, PROTOCOL, PROTOCOL_SHA256, SELECTOR_PREDICTIONS_SHA256,
                 checked_choice, checked_rows, digest, examples, read_snapshot, save)
import selector
from selector import ABSTAIN

ADAPTERS = {
    'ask': '11fd54d5486d462002aea1ce86fc3e7dd088d9adb7eefa1cb4de1f56fd8c8f86',
    'bot': 'c98da80bd6348e479e016e0c4d648c25e0a9bd4f15b4d84613a8db90949ac1a4',
}
# Fingerprint used by the original role trainer for the entire local model manifest.
MANIFEST_SHA = '4c529b0cc51c7c2168ab6a70597c9d114db796d3b04a8b1f7dba77376267753e'
REVISION = '7ae557604adf67be50417f59c2c2f167def9a775'
REFERENCE_SHA = '786611e50e23006a1e787bade3b95835d4888a3a4d1edcc602497018d57c46e2'
RTOL, ATOL = 0.001, 0.003
FROZEN_FILES = ('protocol.json', 'inputs.json', 'head.json', 'predictions.json')
SOURCE_DIR = Path(__file__).resolve().parent
RUNTIME_FILES = {'qwen_choices.py': Path(__file__).resolve(), 'run.py': HERE/'run.py',
                 'selector.py': Path(selector.__file__),
                 'train-ai-source-roles.py': SOURCE_DIR.parent/'train-ai-source-roles.py',
                 'train-ai-checkpoint-smoke.py': SOURCE_DIR.parent/'train-ai-checkpoint-smoke.py'}
INSTRUCTION = {
    'en': 'Select the single passage that directly answers the question, or X if none does. Similar subject matter is insufficient. Respond with one letter only.',
    'ar': 'اختر الفقرة الوحيدة التي تجيب مباشرة عن السؤال، أو X إذا لم توجد إجابة. تشابه الموضوع وحده لا يكفي. أجب بحرف واحد فقط.',
}


def pinned_manifest(model_dir):
    manifest = json.loads((model_dir/'snapshot-provenance.json').read_text())
    hashes = manifest['sha256']
    if (manifest['model'] != 'Qwen/Qwen2.5-0.5B-Instruct' or
        manifest['revision'] != REVISION or
        hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest() != MANIFEST_SHA):
        raise ValueError('Unexpected base checkpoint')
    return manifest


def verify(model_dir, roles_dir):
    manifest = pinned_manifest(model_dir)
    for name, expected in manifest['sha256'].items():
        if Path(name).name != name or digest(model_dir/name) != expected:
            raise ValueError(f'Unverified model file {name}')
    for role, expected in ADAPTERS.items():
        if digest(roles_dir/role/'adapter.safetensors') != expected:
            raise ValueError(f'Unverified {role} checkpoint')
    return manifest


def pinned_tokenizer(model_dir):
    from transformers import AutoTokenizer
    hashes = pinned_manifest(model_dir)['sha256']
    # Only verified inputs are visible to HF, including the chat template in tokenizer_config.json.
    with TemporaryDirectory() as directory:
        for name in ('config.json', 'tokenizer_config.json', 'tokenizer.json', 'vocab.json', 'merges.txt'):
            raw = (model_dir/name).read_bytes()
            if hashlib.sha256(raw).hexdigest() != hashes[name]:
                raise ValueError(f'Changed tokenizer input {name}')
            (Path(directory)/name).write_bytes(raw)
        return AutoTokenizer.from_pretrained(directory, local_files_only=True, trust_remote_code=False)


def production_contract(hashes):
    return dict(schema=1, source_sha256={name: digest(path) for name, path in RUNTIME_FILES.items()},
                packages={p: version(p) for p in ('transformers', 'tokenizers', 'torch', 'safetensors')},
                base_revision=REVISION, model_manifest_sha256=MANIFEST_SHA, adapter_sha256=dict(ADAPTERS),
                reference_sha256=REFERENCE_SHA, rtol=RTOL, atol=ATOL,
                frozen_sha256={name: hashes[name] for name in FROZEN_FILES})


def choice_prompt(case, role, lang, question, cards):
    # Permutation is shared by both translations, independent of references' meaning and gold.
    order = sorted(cards, key=lambda ref: hashlib.sha256(f'{case}|{ref}'.encode()).digest())
    choices = dict(zip(string.ascii_uppercase, order))
    lines = [f'{letter}. {cards[ref]}' for letter, ref in choices.items()]
    lines.append('X. ' + ('Insufficient evidence.' if lang == 'en' else 'الأدلة غير كافية.'))
    messages = [dict(role='system', content=f'PrivateDAO {role.title()}. {INSTRUCTION[lang]}'),
                dict(role='user', content=question+'\n\n'+'\n'.join(lines))]
    return messages, {**choices, 'X': None}


def prompt_choices(tokenizer, messages, choices):
    prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    prefix = tokenizer.encode(prompt, add_special_tokens=False)
    if len(prefix) > 512:
        raise ValueError('Prompt exceeds declared context bound')
    token_ids = []
    for letter in choices:
        ids = tokenizer.encode(prompt+letter, add_special_tokens=False)
        if ids[:-1] != prefix or ids[-1] in token_ids:
            raise ValueError('A choice is not a distinct single-token continuation')
        token_ids.append(ids[-1])
    return prefix, token_ids, hashlib.sha256(prompt.encode()).hexdigest()


def prepared_prompt(tokenizer, key, role, lang, question, cards):
    messages, choices = choice_prompt(key.rsplit('-', 1)[0], role, lang, question, cards)
    ids, options, prompt_sha = prompt_choices(tokenizer, messages, choices)
    token_sha = hashlib.sha256(json.dumps(ids, separators=(',', ':')).encode()).hexdigest()
    return ids, dict(id=key, role=role, language=lang, choices=choices, tokens=len(ids),
                     prompt_sha256=prompt_sha, input_ids_sha256=token_sha, option_tokens=options)


def same_json(left, right):
    # Python equality accepts True as token ID 1 and a float as an integer token count.
    return json.dumps(left, sort_keys=True, allow_nan=False) == json.dumps(right, sort_keys=True, allow_nan=False)


def read_completed_choices(directory, model_dir, evidence, frozen_hashes):
    if not all((directory/name).is_file() for name in ('qwen-launch.json', 'qwen-complete.json')):
        raise ValueError('Missing Qwen producer launch or completion. Legacy outputs require a fresh run.')
    launch, launch_sha = read_snapshot(directory/'qwen-launch.json')
    qwen, output_sha = read_snapshot(directory/'qwen.json')
    complete, complete_sha = read_snapshot(directory/'qwen-complete.json')
    if (not same_json(launch.get('contract'), production_contract(frozen_hashes))
            or str(UUID(launch['run_id'], version=4)) != launch['run_id']):
        raise ValueError('Changed Qwen producer, environment or frozen run inputs')
    if (complete != dict(launch_sha256=launch_sha, qwen_sha256=output_sha)
            or qwen.get('launch_sha256') != launch_sha):
        raise ValueError('Qwen output does not match this launch and completion')
    if (qwen.get('inputs_sha256') != frozen_hashes[INPUT.name] or qwen.get('base_revision') != REVISION
            or qwen.get('adapter_sha256') != ADAPTERS):
        raise ValueError('Changed transformer inputs or checkpoint')
    delta, ratio = qwen.get('reference_max_abs_difference'), qwen.get('reference_max_tolerance_ratio')
    if (not all(type(v) in (float, int) and math.isfinite(v) and v >= 0 for v in (delta, ratio))
            or ratio > 1 or (delta == 0) != (ratio == 0)):
        raise ValueError('Invalid numerical reference comparison')
    tokenizer = pinned_tokenizer(model_dir)
    items = list(examples(evidence))
    rows = checked_rows(qwen, {key: (role, lang) for key, role, lang, _, _ in items})
    for item in items:
        _, expected = prepared_prompt(tokenizer, *item)
        row = rows[expected['id']]
        if not same_json({field: row.get(field) for field in expected}, expected):
            raise ValueError(f'Changed prompt, tokenization or choices for {item[0]}')
        for arm in ('qwen_base', 'qwen_role'):
            checked_choice(row[arm], expected['choices'])
    return qwen, launch, {'qwen_choices.py': launch['contract']['source_sha256']['qwen_choices.py'],
                          'qwen-launch.json': launch_sha, 'qwen.json': output_sha, 'qwen-complete.json': complete_sha}


def reference_prompt(tokenizer, roles_dir):
    # Independent numerical check using one archived *training* example from the full model.
    import runpy
    from safetensors.torch import load_file
    old = runpy.run_path(str(Path(__file__).resolve().parents[1]/'train-ai-source-roles.py'))
    key = 'guarantee-ask-en'
    row = next(r for r in old['inputs'](json.loads(old['DATA'].read_text())) if r['id'] == key and r['split'] == 'train')
    path = roles_dir/'features'/f'{key}.safetensors'
    if digest(path) != REFERENCE_SHA:
        raise ValueError('Unexpected reference activation')
    prefix, full = old['prompt_ids'](tokenizer, row)
    return full, len(prefix)-1, load_file(path)['hidden'][0]


def forward_layers(model_dir, prefixes, config, qwen):
    # Use the pinned library's actual Qwen2 decoder, RoPE, causal mask and RMSNorm.
    # Only one decoder block and the token rows used by these prompts occupy FP32 memory.
    import torch
    from safetensors import safe_open
    weights = model_dir/'model.safetensors'
    if set(config.layer_types) != {'full_attention'} or not config.tie_word_embeddings:
        raise ValueError('Unsupported checkpoint architecture')
    rotary = qwen.Qwen2RotaryEmbedding(config)
    with safe_open(weights, framework='pt', device='cpu') as file:
        table = file.get_tensor('model.embed_tokens.weight')
        states = [table[ids].float().unsqueeze(0) for ids in prefixes]
        del table
    kwargs = []
    for state in states:
        position = torch.arange(state.shape[1]); ids = position.unsqueeze(0)
        mask = qwen.create_causal_mask(config=config, input_embeds=state, attention_mask=None,
                                       cache_position=position, past_key_values=None, position_ids=ids)
        kwargs.append(dict(attention_mask=mask, position_ids=ids, cache_position=position,
                           position_embeddings=rotary(state, ids), use_cache=False))
    for layer_index in range(config.num_hidden_layers):
        with torch.device('meta'):
            layer = qwen.Qwen2DecoderLayer(config, layer_index)
        with safe_open(weights, framework='pt', device='cpu') as file:
            prefix = f'model.layers.{layer_index}.'
            values = {name:file.get_tensor(prefix+name).float() for name in layer.state_dict()}
            layer.load_state_dict(values, strict=True, assign=True)
        layer.eval()
        for i, state in enumerate(states):
            states[i] = layer(state, **kwargs[i])
        del layer, values
        if (layer_index+1) % 4 == 0:
            print('Forwarded layer', layer_index+1, 'of', config.num_hidden_layers, flush=True)
    norm = qwen.Qwen2RMSNorm(config.hidden_size, eps=config.rms_norm_eps)
    with safe_open(weights, framework='pt', device='cpu') as file:
        norm.load_state_dict(dict(weight=file.get_tensor('model.norm.weight').float()))
    return [norm(state[0]) for state in states]


def run(args):
    if any((args.run/name).exists() for name in ('qwen-launch.json', 'qwen.json', 'qwen-complete.json')):
        raise ValueError('Use a fresh experiment directory containing only the frozen selector artifacts')
    evidence, input_sha = read_snapshot(INPUT)
    protocol, protocol_sha = read_snapshot(PROTOCOL)
    hashes = {INPUT.name: input_sha, PROTOCOL.name: protocol_sha, 'head.json': digest(args.run/'head.json'),
              'predictions.json': digest(args.run/'predictions.json')}
    if (protocol_sha != PROTOCOL_SHA256 or input_sha != protocol['inputs_sha256']
            or hashes['head.json'] != protocol['first_fit_sha256']
            or hashes['predictions.json'] != SELECTOR_PREDICTIONS_SHA256):
        raise ValueError('Changed frozen experiment inputs or selector artifacts')
    contract = production_contract(hashes)
    launch_sha = save(args.run/'qwen-launch.json', dict(run_id=str(uuid4()), contract=contract))

    import torch
    from safetensors import safe_open
    from safetensors.torch import load_file
    from transformers import Qwen2Config
    from transformers.models.qwen2 import modeling_qwen2 as qwen

    verify(args.model_dir, args.roles_dir)
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    tokenizer = pinned_tokenizer(args.model_dir)
    config = Qwen2Config.from_pretrained(args.model_dir, local_files_only=True)
    config._attn_implementation = 'eager'
    heads = {role: load_file(args.roles_dir/role/'adapter.safetensors') for role in ADAPTERS}
    old_tokens, old_index, old_hidden = reference_prompt(tokenizer, args.roles_dir)
    prefixes = [old_tokens]
    records = []
    inputs = list(examples(evidence))
    for item in inputs:
        ids, record = prepared_prompt(tokenizer, *item)
        prefixes.append(ids)
        records.append(record)
    print('Verified weights and prepared', len(records), 'prompts plus the numerical control', flush=True)
    with torch.inference_mode():
        states = forward_layers(args.model_dir, prefixes, config, qwen)
        reference = states.pop(0)[old_index]
        difference = (reference-old_hidden).abs()
        delta = float(difference.max())
        ratio = float((difference/(ATOL + RTOL*old_hidden.abs())).max())
        if not math.isfinite(ratio) or ratio > 1 or not torch.allclose(reference, old_hidden, rtol=RTOL, atol=ATOL):
            raise ValueError(f'Streamed model disagrees with archived full-model activation ({delta})')
        with safe_open(args.model_dir/'model.safetensors', framework='pt', device='cpu') as file:
            table = file.get_tensor('model.embed_tokens.weight')
            for state, row, (_, role, lang, _, cards) in zip(states, records, inputs, strict=True):
                choices = row['choices']; tokens = row['option_tokens']; hidden = state[-1]
                base = table[tokens].float() @ hidden
                head = heads[role]; tuned = base + head['up.weight'][tokens] @ (head['down.weight'] @ hidden)
                for arm, values in (('qwen_base',base), ('qwen_role',tuned)):
                    if not torch.isfinite(values).all():
                        raise ValueError('Nonfinite choice score')
                    ref = list(choices.values())[values.argmax().item()]
                    row[arm] = dict(ref=ref, text=ABSTAIN[lang] if ref is None else f'{cards[ref]} [{ref}]',
                                    logits=dict(zip(choices,values.tolist())))
    if production_contract(hashes) != contract or digest(args.run/'qwen-launch.json') != launch_sha:
        raise ValueError('Producer or launch record changed during inference')
    output_sha = save(args.run/'qwen.json', dict(launch_sha256=launch_sha, inputs_sha256=input_sha,
        base_revision=REVISION, adapter_sha256=ADAPTERS, reference_max_abs_difference=delta,
        reference_max_tolerance_ratio=ratio, rows=records))
    save(args.run/'qwen-complete.json', dict(launch_sha256=launch_sha, qwen_sha256=output_sha))
    print('Saved', len(records), 'paired model scores. Reference max abs difference:', delta, flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('--model-dir', type=Path, required=True)
    parser.add_argument('--roles-dir', type=Path, required=True)
    run(parser.parse_args())
