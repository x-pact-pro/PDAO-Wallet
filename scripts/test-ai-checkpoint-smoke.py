#!/usr/bin/env python3
"""Offline corpus/download tests; optimizer continuity test uses the ML venv."""
import copy
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

spec = importlib.util.spec_from_file_location(
    "trainer", Path(__file__).with_name("train-ai-checkpoint-smoke.py"))
trainer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trainer)


class CorpusTests(unittest.TestCase):
    def setUp(self):
        self.corpus = json.loads(trainer.CORPUS.read_text())

    def test_roles_have_disjoint_optimizer_samples_and_never_holdout(self):
        train, holdout = trainer.validate_corpus(self.corpus)
        holdout_ids = {r["id"] for r in holdout}
        role_ids = []
        for role in trainer.ROLES:
            schedule = trainer.role_schedule(train, role)
            self.assertEqual(len(schedule), 16)
            self.assertTrue(all(row["role"] == role for row in schedule))
            self.assertFalse({r["id"] for r in schedule} & holdout_ids)
            self.assertEqual(schedule[:8], schedule[8:])
            role_ids.append({r["id"] for r in schedule})
        self.assertFalse(role_ids[0] & role_ids[1])

    def test_rejects_exact_holdout_leakage(self):
        for field in ("question", "answer"):
            corpus = copy.deepcopy(self.corpus)
            corpus["holdout"][0][field] = corpus["train"][0][field]
            with self.assertRaisesRegex(ValueError, "leaks"):
                trainer.validate_corpus(corpus)

    def test_rejects_duplicate_ids_and_language_imbalance(self):
        corpus = copy.deepcopy(self.corpus)
        corpus["train"][0]["id"] = corpus["train"][1]["id"]
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            trainer.validate_corpus(corpus)
        corpus = copy.deepcopy(self.corpus)
        corpus["holdout"][0]["language"] = "ar"
        with self.assertRaisesRegex(ValueError, "one holdout"):
            trainer.validate_corpus(corpus)


class Response(io.BytesIO):
    def __init__(self, payload, status=206, content_range="bytes 4-11/12"):
        super().__init__(payload)
        self.status = status
        self.headers = {"Content-Range": content_range, "Content-Length": str(len(payload))}


class DownloadTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.weights = b"0123456789ab"
        self.partial = self.root / "model.safetensors.partial"
        self.partial.write_bytes(self.weights[:4])
        for name in ("LICENSE", "README.md", "config.json", "generation_config.json",
                     "tokenizer.json", "tokenizer_config.json", "vocab.json", "merges.txt"):
            (self.root / name).write_text("fixture")
        self.patches = [
            patch.object(trainer, "WEIGHTS_BYTES", len(self.weights)),
            patch.object(trainer, "WEIGHTS_SHA256", hashlib.sha256(self.weights).hexdigest()),
            patch("builtins.print"),
        ]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)

    def test_resumes_range_and_verifies_hash(self):
        with patch.object(trainer.urllib.request, "urlopen", return_value=Response(self.weights[4:])) as call:
            trainer.prepare_model(self.root)
        self.assertEqual(call.call_args.args[0].get_header("Range"), "bytes=4-")
        self.assertEqual((self.root / "model.safetensors").read_bytes(), self.weights)
        manifest = json.loads((self.root / "snapshot-provenance.json").read_text())
        self.assertEqual(manifest["download_bytes"], 8)
        self.assertEqual(manifest["sha256"]["model.safetensors"], hashlib.sha256(self.weights).hexdigest())

    def test_does_not_append_unhonored_range(self):
        for response in (Response(self.weights, status=200), Response(self.weights[4:], content_range="bytes 0-7/12")):
            with patch.object(trainer.urllib.request, "urlopen", return_value=response):
                with self.assertRaisesRegex(ValueError, "Range"):
                    trainer.prepare_model(self.root)
            self.assertEqual(self.partial.read_bytes(), self.weights[:4])
            self.assertFalse((self.root / "model.safetensors").exists())

    def test_retries_transient_transport_without_losing_partial(self):
        with patch.object(trainer.urllib.request, "urlopen", side_effect=[
            urllib.error.URLError("synthetic timeout"), Response(self.weights[4:])
        ]) as call, patch.object(trainer.time, "sleep"):
            trainer.prepare_model(self.root)
        self.assertEqual(call.call_count, 2)
        self.assertTrue(all(args.args[0].get_header("Range") == "bytes=4-" for args in call.call_args_list))
        self.assertEqual((self.root / "model.safetensors").read_bytes(), self.weights)

    def test_rejects_changed_official_digest_before_promoting_partial(self):
        with patch.object(trainer.urllib.request, "urlopen", return_value=Response(b"xxxxxxxx")):
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                trainer.prepare_model(self.root)
        self.assertFalse((self.root / "model.safetensors").exists())


class OptimizerResumeTests(unittest.TestCase):
    def test_saved_adam_state_reproduces_uninterrupted_next_step(self):
        try:
            import torch
            from safetensors.torch import load_file, save_file
        except ImportError:
            self.skipTest("Run in the documented ML venv for the optimizer test")
        torch.set_num_threads(1)
        original = torch.nn.Parameter(torch.tensor([[0.2, -0.1]]))
        optimizer = torch.optim.AdamW([original], lr=0.001, weight_decay=0)

        def step(parameter, optim):
            optim.zero_grad(set_to_none=True)
            (parameter.square().sum() + parameter.sum()).backward()
            optim.step()

        step(original, optimizer)
        with tempfile.TemporaryDirectory() as directory:
            checkpoint = Path(directory) / "state.safetensors"
            save_file(trainer.optimizer_tensors({"weight": original}, optimizer), checkpoint)
            restored = torch.nn.Parameter(torch.zeros_like(original))
            resumed = torch.optim.AdamW([restored], lr=0.001, weight_decay=0)
            trainer.restore_optimizer_tensors({"weight": restored}, resumed, load_file(checkpoint))
            step(original, optimizer)
            step(restored, resumed)
            self.assertTrue(torch.equal(original, restored))
            for key in ("step", "exp_avg", "exp_avg_sq"):
                self.assertTrue(torch.equal(optimizer.state[original][key], resumed.state[restored][key]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
