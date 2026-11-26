#!/usr/bin/env python3
"""Bounded local output-head LoRA smoke. Never used by the Wallet or Exchange.

Install torch==2.9.1 CPU, transformers==4.57.3, safetensors==0.7.0,
accelerate==1.12.0 in an isolated environment. The model directory must contain
the pinned official snapshot; downloads are a separate, explicit preparation.
"""
import argparse
import gc
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import random
import re
import time
import urllib.error
import urllib.request

BASE_MODEL = "Qwen/Qwen2.5-0.5B-Instruct"
BASE_REVISION = "7ae557604adf67be50417f59c2c2f167def9a775"
REPO = Path(__file__).resolve().parents[1]
CORPUS = REPO / "backend/ai/evaluation/checkpoint-corpus.json"
WEIGHTS_BYTES = 988097824
WEIGHTS_SHA256 = "fdf756fa7fcbe7404d5c60e26bff1a0c8b8aa1f72ced49e7dd0210fe288fb7fe"
ROLES = ("ask", "bot")
EPOCHS = 2


def write_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    temporary.chmod(0o600)
    temporary.replace(path)


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            checksum.update(block)
    return checksum.hexdigest()


def prepare_model(directory):
    """Resume public pinned files, verifying Range before appending; no login."""
    if directory.resolve().is_relative_to(REPO):
        raise ValueError("Use a model directory outside git")
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    files = ["LICENSE", "README.md", "config.json", "generation_config.json",
             "tokenizer.json", "tokenizer_config.json", "vocab.json", "merges.txt", "model.safetensors"]
    started, total, hashes = time.time(), 0, {}
    for name in files:
        url = f"https://huggingface.co/{BASE_MODEL}/resolve/{BASE_REVISION}/{name}"
        complete = directory / name
        partial = directory / (name + ".partial")
        limit = WEIGHTS_BYTES if name == "model.safetensors" else 10_000_000
        while not complete.exists():
            offset = partial.stat().st_size if partial.exists() else 0
            if offset > limit:
                raise ValueError("Oversized partial file")
            if name == "model.safetensors" and offset == WEIGHTS_BYTES:
                if digest(partial) != WEIGHTS_SHA256:
                    raise ValueError("Official LFS SHA-256 mismatch")
                partial.rename(complete)
                break
            headers = {"User-Agent": "PrivateDAO-local-training-smoke/2.0"}
            if offset:
                headers["Range"] = f"bytes={offset}-"
            try:
                request = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(request, timeout=60) as response:
                    if offset:
                        match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
                        if response.status != 206 or not match or int(match[1]) != offset:
                            raise ValueError("Provider did not honor resume Range; partial preserved")
                        expected = int(match[3])
                    else:
                        expected = int(response.headers["Content-Length"])
                    if expected > limit or (name == "model.safetensors" and expected != WEIGHTS_BYTES):
                        raise ValueError("Unexpected public file size")
                    last_log = time.monotonic()
                    with partial.open("ab" if offset else "wb") as handle:
                        while block := response.read(1024 * 1024):
                            if handle.tell() + len(block) > expected:
                                raise ValueError("Response exceeded declared file size")
                            handle.write(block)
                            total += len(block)
                            if time.monotonic() - last_log >= 30:
                                handle.flush()
                                print(json.dumps({"phase": "download_progress", "file": name, "bytes": handle.tell(), "expected": expected}), flush=True)
                                last_log = time.monotonic()
                    if partial.stat().st_size != expected:
                        raise OSError("Incomplete public download")
                    if name == "model.safetensors" and digest(partial) != WEIGHTS_SHA256:
                        raise ValueError("Official LFS SHA-256 mismatch")
                    partial.rename(complete)
            except urllib.error.HTTPError as error:
                if error.code not in (408, 429, 500, 502, 503, 504):
                    raise
                print(json.dumps({"phase": "download_retry", "file": name, "http_status": error.code}), flush=True)
                time.sleep(5)
            except (OSError, TimeoutError, http.client.IncompleteRead) as error:
                print(json.dumps({"phase": "download_retry", "file": name, "error_type": type(error).__name__}), flush=True)
                time.sleep(5)
        hashes[name] = digest(complete)
        if name == "model.safetensors" and (complete.stat().st_size != WEIGHTS_BYTES or hashes[name] != WEIGHTS_SHA256):
            raise ValueError("Official LFS SHA-256 mismatch")
        complete.chmod(0o600)
        print(json.dumps({"phase": "download_verified", "file": name, "bytes": complete.stat().st_size}), flush=True)
    manifest = {
        "model": BASE_MODEL, "revision": BASE_REVISION, "license": "Apache-2.0",
        "source": f"https://huggingface.co/{BASE_MODEL}/tree/{BASE_REVISION}",
        "sha256": hashes, "download_bytes": total, "elapsed_seconds": time.time() - started,
    }
    (directory / "snapshot-provenance.json").write_text(json.dumps(manifest, indent=2) + "\n")


def validate_corpus(corpus):
    train, holdout = corpus["train"], corpus["holdout"]
    if len(train) != 16 or len(holdout) != 8:
        raise ValueError("Fixed smoke corpus only")
    ids = [row["id"] for row in train + holdout]
    if len(set(ids)) != len(ids):
        raise ValueError("Duplicate sample IDs")
    for field in ("question", "answer"):
        if set(row[field] for row in train) & set(row[field] for row in holdout):
            raise ValueError("Holdout text leaks into training")
    for row in train + holdout:
        if row["role"] not in ("ask", "bot") or row["language"] not in ("en", "ar", "es", "fr"):
            raise ValueError("Unexpected role or language")
        if not all(isinstance(row[k], str) and 0 < len(row[k]) <= 300 for k in ("question", "answer")):
            raise ValueError("Invalid training text")
    for role in ROLES:
        for language in ("en", "ar", "es", "fr"):
            if sum(r["role"] == role and r["language"] == language for r in train) != 2:
                raise ValueError("Each role/language needs two training samples")
            if sum(r["role"] == role and r["language"] == language for r in holdout) != 1:
                raise ValueError("Each role/language needs one holdout sample")
    return train, holdout


def role_schedule(train, role):
    if role not in ROLES:
        raise ValueError("Unknown training role")
    # Predeclared order/epochs. Evaluation never selects a checkpoint or changes training.
    return [row for _ in range(EPOCHS) for row in train if row["role"] == role]


def optimizer_tensors(named_parameters, optimizer):
    tensors = {name: p.detach().contiguous() for name, p in named_parameters.items()}
    for name, parameter in named_parameters.items():
        for key, value in optimizer.state[parameter].items():
            tensors[f"optimizer.{name}.{key}"] = value.detach().contiguous()
    return tensors


def restore_optimizer_tensors(named_parameters, optimizer, saved):
    import torch
    with torch.no_grad():
        for name, parameter in named_parameters.items():
            if parameter.shape != saved[name].shape:
                raise ValueError("Adapter checkpoint shape mismatch")
            parameter.copy_(saved[name])
            optimizer.state[parameter] = {
                key: saved[f"optimizer.{name}.{key}"].clone() for key in ("step", "exp_avg", "exp_avg_sq")
            }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--validate-only", action="store_true")
    parser.add_argument("--prepare-model", action="store_true")
    args = parser.parse_args()
    corpus = json.loads(CORPUS.read_text())
    train, holdout = validate_corpus(corpus)
    provenance = {
        "corpus_sha256": digest(CORPUS),
        "sources": {p: digest(REPO / p) for p in corpus["provenance"]["sources"]},
        "base_model": BASE_MODEL, "base_revision": BASE_REVISION,
        "train_ids": [row["id"] for row in train], "holdout_ids": [row["id"] for row in holdout],
        "data_boundary": corpus["provenance"],
    }
    if args.validate_only:
        print(json.dumps({"status": "CORPUS_VALIDATED_NOT_TRAINED", **provenance}, ensure_ascii=False, indent=2))
        return
    if args.prepare_model:
        if args.model_dir is None:
            parser.error("--model-dir required")
        prepare_model(args.model_dir)
        return
    if args.model_dir is None or args.output is None:
        parser.error("--model-dir and --output required")
    output = args.output.resolve()
    if output.is_relative_to(REPO) or args.model_dir.resolve().is_relative_to(REPO):
        raise ValueError("Model weights and checkpoints must remain outside git")
    output.mkdir(parents=True, mode=0o700, exist_ok=True)
    import fcntl
    run_lock = (output / "run.lock").open("w")
    fcntl.flock(run_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    contract = {
        **provenance, "trainer_sha256": digest(Path(__file__)),
        "recipe": "two-independent-rank4-output-head-adapters-v2",
        "epochs_per_role": EPOCHS, "learning_rate": 0.001,
        "schedule": {role: [r["id"] for r in role_schedule(train, role)] for role in ROLES},
    }
    contract_path = output / "run-contract.json"
    if contract_path.exists():
        existing = json.loads(contract_path.read_text())
        # The project files explain authorship; they are not read as training
        # examples. Preserve their original snapshot when parallel product work
        # changes them. Corpus, trainer, model and optimizer schedule must match.
        if {k: v for k, v in existing.items() if k != "sources"} != {k: v for k, v in contract.items() if k != "sources"}:
            raise ValueError("Run contract changed; preserve this output and use a fresh directory")
        provenance["sources"] = existing["sources"]
        contract = existing
    write_json(contract_path, contract)
    # Pin supplied weights to the independently downloaded provenance manifest.
    manifest = json.loads((args.model_dir / "snapshot-provenance.json").read_text())
    if manifest["model"] != BASE_MODEL or manifest["revision"] != BASE_REVISION:
        raise ValueError("Unapproved model snapshot")
    for name, expected in manifest["sha256"].items():
        if Path(name).name != name or digest(args.model_dir / name) != expected:
            raise ValueError("Model snapshot digest mismatch")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    import torch
    from torch import nn
    from safetensors.torch import load_file, save_file
    from transformers import AutoModelForCausalLM, AutoTokenizer

    started = time.time()
    torch.manual_seed(20261121)
    random.seed(20261121)
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    print(json.dumps({"phase": "load_model", "threads": 1, "offline": True}), flush=True)
    tokenizer = AutoTokenizer.from_pretrained(args.model_dir, local_files_only=True, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(
        args.model_dir, local_files_only=True, trust_remote_code=False,
        use_safetensors=True, torch_dtype=torch.float32, attn_implementation="eager",
        low_cpu_mem_usage=True,
    )
    model.requires_grad_(False)
    model.eval()
    model.config.use_cache = False
    base_parameters = sum(p.numel() for p in model.parameters())

    class HeadAdapter(nn.Module):
        def __init__(self, base):
            super().__init__()
            self.base = base
            self.down = nn.Linear(base.in_features, 4, bias=False)
            self.up = nn.Linear(4, base.out_features, bias=False)
            nn.init.zeros_(self.up.weight)
            self.enabled = True

        def forward(self, hidden):
            logits = self.base(hidden)
            return logits + self.up(self.down(hidden)) if self.enabled else logits

    languages = {"en": "English", "ar": "Arabic", "es": "Spanish", "fr": "French"}

    def encode(row):
        messages = [
            {"role": "system", "content": f"PDAO {row['role']} research. Answer briefly in {languages[row['language']]}. Never execute or authorize a trade."},
            {"role": "user", "content": row["question"]},
        ]
        prefix = tokenizer.apply_chat_template(messages, tokenize=True, add_generation_prompt=True)
        tokens = tokenizer.apply_chat_template(messages + [{"role": "assistant", "content": row["answer"]}], tokenize=True)
        if len(tokens) > 192 or tokens[:len(prefix)] != prefix or len(prefix) >= len(tokens):
            raise ValueError("Unexpected tokenization; do not truncate away labels")
        ids = torch.tensor([tokens], dtype=torch.long)
        labels = ids.clone()
        labels[:, :len(prefix)] = -100
        return ids, labels, len(tokens) - len(prefix)

    # All transformer weights remain frozen. These deterministic hidden states
    # are exactly the inputs to the trainable output head; caching avoids
    # rerunning the frozen transformer during each optimizer step.
    cache = output / "frozen-features"
    cache.mkdir(mode=0o700, exist_ok=True)
    cache_manifest_path = cache / "manifest.json"
    cache_manifest = json.loads(cache_manifest_path.read_text()) if cache_manifest_path.exists() else {}
    hidden = features = targets = None
    for row in train + holdout:
        path = cache / (row["id"] + ".safetensors")
        if row["id"] in cache_manifest and path.exists() and digest(path) == cache_manifest[row["id"]]:
            print(json.dumps({"phase": "features_resumed", "id": row["id"]}), flush=True)
            continue
        ids, labels, count = encode(row)
        with torch.no_grad():
            hidden = model.model(input_ids=ids, use_cache=False).last_hidden_state
            selected = labels[0, 1:] != -100
            features = hidden[0, :-1][selected].contiguous()
            targets = labels[0, 1:][selected].contiguous()
            if len(targets) != count:
                raise ValueError("Assistant-token shift mismatch")
            save_file({"hidden": features, "targets": targets}, path)
        path.chmod(0o600)
        cache_manifest[row["id"]] = digest(path)
        write_json(cache_manifest_path, cache_manifest)
        print(json.dumps({"phase": "features_saved", "id": row["id"], "assistant_tokens": count}), flush=True)
    # Retain the tied, frozen language-model head; release the transformer body.
    head = model.get_output_embeddings()
    del model, hidden, features, targets
    gc.collect()

    def sample_loss(head_or_adapter, row):
        tensors = load_file(cache / (row["id"] + ".safetensors"))
        logits = head_or_adapter(tensors["hidden"])
        return torch.nn.functional.cross_entropy(logits.float(), tensors["targets"]), len(tensors["targets"])

    def score(head_or_adapter, rows):
        result = []
        with torch.no_grad():
            for row in rows:
                value, count = sample_loss(head_or_adapter, row)
                loss = value.item()
                if not math.isfinite(loss):
                    raise ValueError("Nonfinite evaluation loss")
                result.append({"id": row["id"], "role": row["role"], "language": row["language"], "nll": loss, "answer_tokens": count})
        count = sum(row["answer_tokens"] for row in result)
        nll = sum(row["nll"] * row["answer_tokens"] for row in result) / count
        return {"answer_token_nll": nll, "perplexity": math.exp(nll), "answer_tokens": count, "samples": result}

    reports = {}
    for role in ROLES:
        role_dir = output / role
        role_dir.mkdir(mode=0o700, exist_ok=True)
        metrics_path = role_dir / "metrics.json"
        if metrics_path.exists():
            report = json.loads(metrics_path.read_text())
            if digest(role_dir / report["checkpoint"]) != report["checkpoint_sha256"]:
                raise ValueError("Completed role checkpoint changed")
            reports[role] = report
            print(json.dumps({"phase": "role_resumed_complete", "role": role}), flush=True)
            continue
        torch.manual_seed(20261121)
        adapter = HeadAdapter(head)
        named_parameters = {"down.weight": adapter.down.weight, "up.weight": adapter.up.weight}
        parameters = list(named_parameters.values())
        optimizer = torch.optim.AdamW(parameters, lr=0.001, weight_decay=0)
        role_holdout = [row for row in holdout if row["role"] == role]
        base = score(head, role_holdout)
        print(json.dumps({"phase": "base_holdout", "role": role, **base}), flush=True)
        progress_path = role_dir / "progress.json"
        progress = json.loads(progress_path.read_text()) if progress_path.exists() else {"steps": []}
        state = {}
        if progress["steps"]:
            resume_file = role_dir / progress["state_file"]
            if digest(resume_file) != progress["state_sha256"]:
                raise ValueError("Optimizer checkpoint digest mismatch")
            saved = load_file(resume_file)
            restore_optimizer_tensors(named_parameters, optimizer, saved)
        schedule = role_schedule(train, role)
        if [item["id"] for item in progress["steps"]] != [r["id"] for r in schedule[:len(progress["steps"])]]:
            raise ValueError("Unexpected completed optimizer schedule")
        for step in range(len(progress["steps"]), len(schedule)):
            step_started = time.monotonic()
            row = schedule[step]
            optimizer.zero_grad(set_to_none=True)
            loss, _ = sample_loss(adapter, row)
            if not torch.isfinite(loss):
                raise ValueError("Nonfinite training loss")
            loss.backward()
            gradient_norm = torch.nn.utils.clip_grad_norm_(parameters, 1.0)
            if not torch.isfinite(gradient_norm) or any(p.grad is not None for p in head.parameters()):
                raise ValueError("Invalid gradient or unfrozen base")
            optimizer.step()
            item = {"step": step + 1, "id": row["id"], "loss": float(loss.detach()),
                    "gradient_norm_before_clip": float(gradient_norm),
                    "optimizer_step_elapsed_seconds": time.monotonic() - step_started}
            state = optimizer_tensors(named_parameters, optimizer)
            state_file = role_dir / f"step-{step + 1:04d}.safetensors"
            save_file(state, state_file)
            state_file.chmod(0o600)
            progress["steps"].append(item)
            progress.update(state_file=state_file.name, state_sha256=digest(state_file))
            write_json(progress_path, progress)
            print(json.dumps({"phase": "training", "role": role, **item}), flush=True)
        checkpoint = role_dir / "output-head-adapter.safetensors"
        save_file({name: p.detach().contiguous() for name, p in named_parameters.items()}, checkpoint, metadata={
            "base_model": BASE_MODEL, "base_revision": BASE_REVISION, "role": role,
            "method": "additive output-head adapter; logits=base(hidden)+up(down(hidden))",
            "rank": "4", "scale": "1", "optimizer_steps": str(len(progress["steps"])),
            "corpus_sha256": provenance["corpus_sha256"], "production": "false",
        })
        checkpoint.chmod(0o600)
        # Reset then reload the saved inference weights. This excludes accidental
        # reliance on unsaved in-memory tensors during evaluation.
        saved = load_file(checkpoint)
        with torch.no_grad():
            for name, parameter in named_parameters.items():
                parameter.zero_()
                parameter.copy_(saved[name])
        if adapter.up.weight.abs().sum().item() == 0:
            raise ValueError("Adapter did not learn any nonzero weights")
        tuned = score(adapter, role_holdout)
        adapter.enabled = False
        restored_base = score(adapter, role_holdout)
        if any(abs(a["nll"] - b["nll"]) > 1e-5 for a, b in zip(base["samples"], restored_base["samples"])):
            raise ValueError("Frozen base changed during adapter training")
        reports[role] = {
            "role": role, "steps": len(progress["steps"]), "epochs": EPOCHS, "seed": 20261121,
            "train_ids": [r["id"] for r in train if r["role"] == role],
            "holdout_ids": [r["id"] for r in role_holdout],
            "trainable_parameters": sum(p.numel() for p in parameters),
            "training_steps": progress["steps"], "base_holdout": base, "tuned_holdout": tuned,
            "holdout_nll_delta_tuned_minus_base": tuned["answer_token_nll"] - base["answer_token_nll"],
            "frozen_base_recheck": restored_base, "reloaded_before_evaluation": True,
            "checkpoint": checkpoint.name, "checkpoint_sha256": digest(checkpoint),
            "checkpoint_bytes": checkpoint.stat().st_size,
        }
        write_json(metrics_path, reports[role])
        print(json.dumps({"phase": "role_complete", "role": role, "nll_delta": reports[role]["holdout_nll_delta_tuned_minus_base"]}), flush=True)
        del adapter, optimizer, parameters, named_parameters, state, saved
        gc.collect()
    report = {
        "status": "COMPLETED_TWO_NON_PRODUCTION_ROLE_ADAPTERS",
        **provenance, "snapshot_sha256": manifest["sha256"],
        "method": "Frozen Qwen2.5-0.5B-Instruct; two independent rank-4 additive output-head adapters; supervised assistant-token cross entropy on cached frozen hidden states",
        "roles": reports, "total_steps": sum(r["steps"] for r in reports.values()),
        "elapsed_seconds_this_invocation": time.time() - started,
        "torch_version": torch.__version__,
        "frozen_base_parameters": base_parameters, "dtype": "float32",
        "cpu_threads": 1, "trainer_sha256": digest(Path(__file__)),
        "limitations": [
            "Four known-fact paraphrases per role, one per language; no statistical significance or broad language-quality claim",
            "NLL/perplexity are teacher-forced metrics, not generated-answer correctness or trading performance",
            "Static project-authored facts; no price-history corpus, temporal split, licensed market feed or walk-forward backtest",
            "No deployment, cloud training job, production 32B model training or production model update",
        ],
    }
    write_json(output / "metrics.json", report)
    print(json.dumps({"phase": "complete", "metrics": str(output / "metrics.json"), "total_steps": report["total_steps"]}), flush=True)


if __name__ == "__main__":
    main()
