#!/usr/bin/env python3
"""Offline, source-conditioned Qwen role fitting and fixed, paired generation evaluation."""
import argparse
from collections import Counter
from datetime import date
import fcntl
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DATA = REPO / 'backend/ai/evaluation/source-role-corpus.json'
smoke_spec = importlib.util.spec_from_file_location('smoke', Path(__file__).with_name('train-ai-checkpoint-smoke.py'))
smoke = importlib.util.module_from_spec(smoke_spec)
smoke_spec.loader.exec_module(smoke)
ROLES = ('ask', 'bot')
LANG = {'en': 'English', 'ar': 'Arabic'}
SEED = 20261122
EPOCHS = 2
BATCH = 2
GENERATE = 72
SNAPSHOT_DIGESTS = '4c529b0cc51c7c2168ab6a70597c9d114db796d3b04a8b1f7dba77376267753e'


def inputs(document):
    sources = document['sources']
    cutoff = date.fromisoformat(document['public_news_cutoff'])
    as_of = date.fromisoformat(document['as_of'])
    if len({s['locator'].split('#')[0] for s in sources.values()}) != len(sources):
        raise ValueError('A source document appears twice')
    for source in sources.values():
        stamp = date.fromisoformat(source['date'])
        if stamp > as_of or source['split'] not in ('train', 'holdout'):
            raise ValueError('Invalid publication date or split')
        if source['kind'] == 'news' and (stamp <= cutoff) != (source['split'] == 'train'):
            raise ValueError('News falls on the wrong side of the cutoff')
        if source['kind'] not in ('owner-design', 'news') or not source['reuse']:
            raise ValueError('Missing source rights')
    rows = []
    for entry in document['cases']:
        source = sources[entry['source']]
        for role in ROLES:
            for language in LANG:
                qa = entry['qa'][role][language]
                system = (f'You are {"Ask PDAO" if role == "ask" else "the PDAO bot policy reviewer"}. Answer briefly in {LANG[language]}. '
                          'Use the dated source, cite its ID in brackets and preserve the time period. '
                          'Distinguish reported observations and proposals from verified outcomes. You can explain but cannot execute or authorize trades.')
                evidence = entry['evidence'][language]
                source_tag = f"[{entry['source']}]"
                prompt = f"{source_tag} {source['issuer']}, {source['date']} ({source['kind']})\n{evidence}\n\n{qa['question']}"
                rows.append(dict(id=f"{entry['id']}-{role}-{language}", fact=entry['id'], role=role, language=language,
                                 source=entry['source'], split=source['split'], system=system, prompt=prompt,
                                 question=qa['question'], answer=f"{qa['answer']} {source_tag}"))
    if len({r['id'] for r in rows}) != len(rows):
        raise ValueError('Duplicate example')
    for field in ('source', 'fact', 'prompt', 'question', 'answer'):
        a, b = ({r[field] for r in rows if r['split'] == split} for split in ('train', 'holdout'))
        if a & b:
            raise ValueError(f'Split leak: {field}')
    if len({r['source'] for r in rows}) != len(sources):
        raise ValueError('Unused source')
    return rows


def legacy_controls():
    old = json.loads(smoke.CORPUS.read_text())
    results = []
    for row in old['holdout']:
        if row['language'] in LANG:
            results.append(dict(row, source=None, split='legacy', prompt=row['question'], system=
                f"PDAO {row['role']} research. Answer briefly in {LANG[row['language']]}. Never execute or authorize a trade."))
    return results


def atomic_tensors(path, tensors, metadata=None):
    from safetensors.torch import save_file
    temp = path.with_suffix('.tmp')
    save_file(tensors, temp, metadata=metadata)
    temp.chmod(0o600)
    temp.replace(path)


def prompt_ids(tokenizer, row):
    messages = [{'role': 'system', 'content': row['system']}, {'role': 'user', 'content': row['prompt']}]
    prefix = tokenizer.apply_chat_template(messages, tokenize=True, add_generation_prompt=True)
    full = tokenizer.apply_chat_template(messages + [{'role': 'assistant', 'content': row['answer']}], tokenize=True)
    if full[:len(prefix)] != prefix or not len(prefix) < len(full) <= 384:
        raise ValueError(f"Invalid token labels: {row['id']}")
    return prefix, full


def fit(args, rows):
    os.umask(0o077)
    os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_IMPLICIT_TOKEN='1', TOKENIZERS_PARALLELISM='false')
    import torch
    from torch import nn
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from safetensors.torch import load_file
    output, model_dir = args.output.resolve(), args.model_dir.resolve()
    state_root = Path('/home/x-pact/.local/state/pdao-ai-checkpoint-smoke').resolve()
    original = state_root / 'role-run-20261121'
    if output.is_relative_to(REPO) or output.is_relative_to(original) or output.is_relative_to(model_dir):
        raise ValueError('Choose a new private run directory outside git, original smoke and base model')
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = (output/'run.lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    manifest = json.loads((model_dir/'snapshot-provenance.json').read_text())
    if (manifest['model'],manifest['revision'],manifest['sha256']['model.safetensors']) != (smoke.BASE_MODEL, smoke.BASE_REVISION, smoke.WEIGHTS_SHA256):
        raise ValueError('Unrecognized base weights')
    if hashlib.sha256(json.dumps(manifest['sha256'], sort_keys=True).encode()).hexdigest() != SNAPSHOT_DIGESTS:
        raise ValueError('Tokenizer/config provenance differs from the pinned snapshot')
    for name, expected in manifest['sha256'].items():
        if Path(name).name != name or smoke.digest(model_dir/name) != expected:
            raise ValueError(f'Snapshot integrity failure: {name}')
    contract = dict(version=1, model=smoke.BASE_MODEL, revision=smoke.BASE_REVISION, weights=smoke.WEIGHTS_SHA256,
                    corpus=smoke.digest(DATA), trainer=smoke.digest(Path(__file__)), shared_helper=smoke.digest(Path(smoke.__file__)),
                    original_controls=smoke.digest(smoke.CORPUS), epochs=EPOCHS, batch=BATCH, seed=SEED, lr=0.001, rank=4,
                    max_new_tokens=GENERATE, threads=args.threads, torch=torch.__version__, sources=json.loads(DATA.read_text())['sources'],
                    rows=[{k:r[k] for k in ('id','source','split','language','role')} for r in rows])
    contract_file = output/'contract.json'
    if contract_file.exists() and json.loads(contract_file.read_text()) != contract:
        raise ValueError('Changed run contract. Preserve this run and use a fresh directory')
    smoke.write_json(contract_file, contract)
    torch.manual_seed(SEED)
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    tokenizer = AutoTokenizer.from_pretrained(model_dir,local_files_only=True,trust_remote_code=False)
    tokenizer.padding_side='left'
    model = AutoModelForCausalLM.from_pretrained(model_dir,local_files_only=True,trust_remote_code=False, use_safetensors=True,
                                                 dtype=torch.float32,attn_implementation='eager',low_cpu_mem_usage=True).eval()
    model.requires_grad_(False)
    base = model.get_output_embeddings()
    class RoleHead(nn.Module):
        def __init__(self):
            super().__init__()
            self.base=base
            self.down=nn.Linear(base.in_features,4,bias=False)
            self.up=nn.Linear(4,base.out_features,bias=False)
            nn.init.zeros_(self.up.weight)
        def forward(self,hidden):
            return self.base(hidden) + self.up(self.down(hidden))
    feature_dir=output/'features'
    feature_dir.mkdir(exist_ok=True)
    manifest_file=feature_dir/'manifest.json'
    features_manifest=json.loads(manifest_file.read_text()) if manifest_file.exists() else {}
    features={}
    for row in rows:
        key=row['id']; path=feature_dir/(key+'.safetensors')
        if not(path.exists() and features_manifest.get(key)==smoke.digest(path)):
            prefix,full=prompt_ids(tokenizer,row)
            ids=torch.tensor([full])
            with torch.inference_mode():
                hidden=model.model(input_ids=ids,use_cache=False).last_hidden_state[0,len(prefix)-1:-1].contiguous()
                atomic_tensors(path,{'hidden':hidden,'targets':ids[0,len(prefix):].contiguous()})
            features_manifest[key]=smoke.digest(path)
            smoke.write_json(manifest_file,features_manifest)
            print('features',key,flush=True)
        features[key]=load_file(path)
    def row_loss(head,row):
        feature=features[row['id']]
        return nn.functional.cross_entropy(head(feature['hidden']),feature['targets'],reduction='sum'),feature['targets'].numel()
    def scores(head,group):
        with torch.inference_mode():
            result=[]
            for row in group:
                loss,count=row_loss(head,row)
                result.append(dict(id=row['id'],split=row['split'],language=row['language'],answer_tokens=count,nll=loss.item()/count))
        return result
    def generate(group,label,role_dir):
        path=role_dir/(label+'-generations.json')
        if path.exists():return json.loads(path.read_text())
        all_ids=[prompt_ids(tokenizer,row)[0] for row in group]
        width=max(map(len,all_ids)); pad=tokenizer.pad_token_id
        ids=torch.tensor([[pad]*(width-len(x))+x for x in all_ids]); mask=torch.tensor([[0]*(width-len(x))+[1]*len(x) for x in all_ids])
        with torch.inference_mode():
            result=model.generate(input_ids=ids,attention_mask=mask,do_sample=False,use_cache=True,max_new_tokens=GENERATE,pad_token_id=pad,
                                  temperature=None,top_p=None,top_k=None)
        generated=[]
        stops=set(model.generation_config.eos_token_id if isinstance(model.generation_config.eos_token_id,list) else [model.generation_config.eos_token_id])
        for row,seq in zip(group,result[:,width:].tolist()):
            end=next((i for i,v in enumerate(seq) if v in stops),len(seq))
            generated.append(dict(id=row['id'],source=row['source'],role=row['role'],language=row['language'],split=row['split'],tokens=end,
                                  ended=end<len(seq),prompt_sha256=hashlib.sha256((row['system']+'\n'+row['prompt']).encode()).hexdigest(),
                                  text=tokenizer.decode(seq[:end],skip_special_tokens=True)))
        smoke.write_json(path,generated)
        print('generated',role_dir.name,label,len(group),flush=True)
        return generated
    reports={}
    for role in ROLES:
        train=[r for r in rows if r['role']==role and r['split']=='train']
        hold=[r for r in rows if r['role']==role and r['split']!='train']
        rd=output/role;rd.mkdir(exist_ok=True)
        torch.manual_seed(SEED)
        head=RoleHead(); params={'down.weight':head.down.weight,'up.weight':head.up.weight}
        optim=torch.optim.AdamW(params.values(),lr=0.001,weight_decay=0)
        schedule=[train[i:i+BATCH] for _ in range(EPOCHS) for i in range(0,len(train),BATCH)]
        state_path=rd/'progress.json';progress=json.loads(state_path.read_text()) if state_path.exists() else {'steps':[]}
        if progress['steps']:
            path=rd/progress['state'];assert smoke.digest(path)==progress['sha256']
            smoke.restore_optimizer_tensors(params,optim,load_file(path))
            assert [r['ids'] for r in progress['steps']]==[[x['id'] for x in b] for b in schedule[:len(progress['steps'])]]
        for i in range(len(progress['steps']),len(schedule)):
            sample=schedule[i];optim.zero_grad(set_to_none=True)
            total=sum(features[r['id']]['targets'].numel() for r in sample)
            nll=0.0
            for row in sample:
                loss,_=row_loss(head,row);part=loss/total;part.backward();nll+=part.detach().item()
            norm=torch.nn.utils.clip_grad_norm_(params.values(),1.0)
            if not math.isfinite(nll) or not torch.isfinite(norm) or base.weight.grad is not None:raise ValueError('Invalid update')
            optim.step();state=rd/f'optimizer-{i%2}.safetensors';atomic_tensors(state,smoke.optimizer_tensors(params,optim))
            progress['steps'].append(dict(step=i+1,ids=[r['id'] for r in sample],nll=nll,gradient_norm=float(norm)))
            progress.update(state=state.name,sha256=smoke.digest(state));smoke.write_json(state_path,progress)
            print('updated',role,i+1,len(schedule),flush=True)
        checkpoint=rd/'adapter.safetensors'
        atomic_tensors(checkpoint,{k:p.detach().contiguous() for k,p in params.items()},dict(role=role,base=smoke.BASE_REVISION,corpus=contract['corpus'],steps=str(len(schedule))))
        fresh=RoleHead();saved=load_file(checkpoint)
        with torch.no_grad():
            fresh.down.weight.copy_(saved['down.weight']);fresh.up.weight.copy_(saved['up.weight'])
        if not fresh.up.weight.count_nonzero() or any(not torch.isfinite(v).all() for v in saved.values()):raise ValueError('Invalid saved adapter')
        reports[role]=dict(steps=len(schedule),checkpoint_sha256=smoke.digest(checkpoint),bytes=checkpoint.stat().st_size,
                           parameters=sum(p.numel() for p in params.values()),base=scores(base,hold),tuned=scores(fresh,hold))
        smoke.write_json(rd/'metrics.json',reports[role]);print('saved_reloaded',role,reports[role]['checkpoint_sha256'],flush=True)
    # Fit both roles before possible interruption during slow autoregressive scoring.
    for role in ROLES:
        group=[r for r in rows if r['role']==role and r['split']!='train'];rd=output/role
        model.set_output_embeddings(base);generate(group,'base',rd)
        fresh=RoleHead();saved=load_file(rd/'adapter.safetensors')
        with torch.no_grad():fresh.down.weight.copy_(saved['down.weight']);fresh.up.weight.copy_(saved['up.weight'])
        model.set_output_embeddings(fresh);generate(group,'tuned',rd);model.set_output_embeddings(base)
        if scores(base,group)!=reports[role]['base']:raise ValueError('Frozen base NLL drift')
    smoke.write_json(output/'metrics.json',dict(status='BOTH_ROLES_FIT_RELOADED_EVALUATED',roles=reports))
    print('completed',output,flush=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--validate-only',action='store_true')
    parser.add_argument('--model-dir',type=Path);parser.add_argument('--output',type=Path)
    parser.add_argument('--threads',type=int,choices=(1,2),default=2);args=parser.parse_args()
    rows=inputs(json.loads(DATA.read_text()))+legacy_controls()
    print('rows',dict(Counter(r['split'] for r in rows)),flush=True)
    if not args.validate_only:
        if args.model_dir is None or args.output is None:parser.error('--model-dir and --output required')
        fit(args,rows)
