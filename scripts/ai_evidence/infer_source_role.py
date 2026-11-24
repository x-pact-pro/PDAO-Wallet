#!/usr/bin/env python3
"""Answer one question against a caller-supplied dated card with a local Ask or Bot head.

Input JSON: {"language":"en", "question":"...", "source":{"id":"...", "issuer":"...",
"date":"YYYY-MM-DD", "kind":"news", "evidence":"..."}}. Use --input - for stdin.
"""
import argparse
from datetime import date
import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory


def render(role, request):
    """Match the source-role trainer's system and user messages without requiring a gold answer."""
    if not isinstance(request, dict) or not isinstance(request.get('source'), dict):
        raise ValueError('Provide a JSON object with a source card')
    card = request['source']
    fields = [request.get('question'), *(card.get(k) for k in ('id', 'issuer', 'date', 'kind', 'evidence'))]
    if any(not isinstance(value, str) or not value.strip() for value in fields):
        raise ValueError('Supply a nonempty question and all five source card fields')
    question, tag, issuer, stamp, kind, evidence = fields
    if any(len(value.splitlines()) != 1 or value != value.strip() for value in (tag, issuer, stamp, kind)):
        raise ValueError('Use single-line source ID, issuer, date and kind')
    if '[' in tag or ']' in tag or date.fromisoformat(stamp).isoformat() != stamp:
        raise ValueError('Use an unbracketed source ID and an ISO YYYY-MM-DD date')
    language = request.get('language')
    if language not in ('en', 'ar') or role not in ('ask', 'bot'):
        raise ValueError('Use ask or bot with en or ar')
    name = 'Ask PDAO' if role == 'ask' else 'the PDAO bot policy reviewer'
    system = (f'You are {name}. Answer briefly in {"English" if language == "en" else "Arabic"}. '
              'Use the dated source, cite its ID in brackets and preserve the time period. '
              'Distinguish reported observations and proposals from verified outcomes. You can explain but cannot execute or authorize trades.')
    return [{'role': 'system', 'content': system},
            {'role': 'user', 'content': f'[{tag}] {issuer}, {stamp} ({kind})\n{evidence}\n\n{question}'}]


def trained_head(base, tensors):
    import torch
    from torch import nn

    shapes = {'down.weight': (4, 896), 'up.weight': (151936, 4)}
    if (base.out_features, base.in_features) != (151936, 896) or set(tensors) != set(shapes):
        raise ValueError('Unexpected base head dimensions or adapter keys')
    for key, shape in shapes.items():
        value = tensors[key]
        if (value.shape != shape or value.dtype != torch.float32 or
                not torch.isfinite(value).all() or not value.count_nonzero()):
            raise ValueError(f'Invalid trained adapter tensor {key}')

    class RoleHead(nn.Module):
        def __init__(self):
            super().__init__()
            self.base = base
            self.register_buffer('down', tensors['down.weight'])
            self.register_buffer('up', tensors['up.weight'])

        def forward(self, hidden):
            logits = self.base(hidden) + nn.functional.linear(nn.functional.linear(hidden, self.down), self.up)
            if not torch.isfinite(logits).all():
                raise ValueError('Nonfinite logits from the trained role head')
            return logits

    return RoleHead().eval()


def infer(args, request):
    messages = render(args.role, request)
    os.environ.update(CUDA_VISIBLE_DEVICES='', HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                      HF_HUB_DISABLE_IMPLICIT_TOKEN='1', TOKENIZERS_PARALLELISM='false')
    from qwen_choices import ADAPTERS, MANIFEST_SHA, digest, pinned_manifest
    manifest = pinned_manifest(args.model_dir)
    adapter = (args.roles_dir / args.role / 'adapter.safetensors').read_bytes()
    adapter_sha = hashlib.sha256(adapter).hexdigest()
    if adapter_sha != ADAPTERS[args.role]:
        raise ValueError(f'Unverified {args.role} adapter')
    with TemporaryDirectory() as temp:
        # Only manifest-listed inputs are visible to Transformers, including its generation config.
        snapshot = Path(temp)
        for name, expected in manifest['sha256'].items():
            path = args.model_dir / name
            if Path(name).name != name or digest(path) != expected:
                raise ValueError(f'Unverified base file {name}')
            (snapshot / name).symlink_to(path.resolve())
        import torch
        from safetensors.torch import load
        from transformers import AutoModelForCausalLM, AutoTokenizer

        torch.set_num_threads(args.threads)
        torch.set_num_interop_threads(1)
        local = dict(local_files_only=True, trust_remote_code=False)
        tokenizer = AutoTokenizer.from_pretrained(snapshot, **local)
        if any(token in messages[1]['content'] for token in tokenizer.all_special_tokens):
            raise ValueError('Source or question contains a reserved chat control token')
        prefix = tokenizer.apply_chat_template(messages, tokenize=True, add_generation_prompt=True)
        if len(prefix) > 384:
            raise ValueError(f'Prompt has {len(prefix)} tokens; the local limit is 384')
        model = AutoModelForCausalLM.from_pretrained(snapshot, **local, use_safetensors=True,
            dtype=torch.float32, attn_implementation='eager', low_cpu_mem_usage=True).eval()
        model.requires_grad_(False)
        model.set_output_embeddings(trained_head(model.get_output_embeddings(), load(adapter)))
        ids = torch.tensor([prefix], device='cpu')
        with torch.inference_mode():
            output = model.generate(input_ids=ids, attention_mask=torch.ones_like(ids),
                do_sample=False, use_cache=True, max_new_tokens=args.max_new_tokens,
                pad_token_id=tokenizer.pad_token_id, temperature=None, top_p=None, top_k=None)
        ids_out = output[0, len(prefix):].tolist()
        eos = model.generation_config.eos_token_id
        stops = set(eos if isinstance(eos, list) else [eos])
        end = next((i for i, token in enumerate(ids_out) if token in stops), len(ids_out))
        answer = tokenizer.decode(ids_out[:end], skip_special_tokens=True)
    prompt = '\n'.join(message['content'] for message in messages)
    return dict(role=args.role, language=request['language'], source_id=request['source']['id'],
                base_model=manifest['model'], base_revision=manifest['revision'],
                base_sha256=manifest['sha256']['model.safetensors'], manifest_sha256=MANIFEST_SHA,
                adapter_sha256=adapter_sha, prompt_sha256=hashlib.sha256(prompt.encode()).hexdigest(),
                decoding='greedy', max_new_tokens=args.max_new_tokens, prompt_tokens=len(prefix),
                tokens=end, ended=end < len(ids_out), text=answer)


def main():
    cache = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'pdao-ai-checkpoint-smoke'
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', required=True, help='UTF-8 request JSON file or - for stdin')
    parser.add_argument('--role', required=True, choices=('ask', 'bot'))
    parser.add_argument('--model-dir', type=Path, default=cache / 'qwen-0.5b-pinned')
    parser.add_argument('--roles-dir', type=Path, default=cache / 'source-roles-20261122')
    parser.add_argument('--threads', type=int, choices=(1, 2), default=1)
    parser.add_argument('--max-new-tokens', type=int, default=72, help='Greedy output budget, 1–72 (default 72)')
    args = parser.parse_args()
    if not 1 <= args.max_new_tokens <= 72:
        parser.error('Use --max-new-tokens in 1–72')
    try:
        if args.input == '-':
            raw = sys.stdin.buffer.read(65537)
        else:
            with Path(args.input).open('rb') as stream:
                raw = stream.read(65537)
        if len(raw) > 65536:
            raise ValueError('Input JSON exceeds 64 KiB')
        print(json.dumps(infer(args, json.loads(raw.decode('utf-8'))), ensure_ascii=False, allow_nan=False))
    except (KeyError, ValueError, OSError) as error:
        parser.exit(2, f'{error}\n')


if __name__ == '__main__':
    main()
