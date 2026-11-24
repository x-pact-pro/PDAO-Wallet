"""Synthetic mechanics only. No sealed examples or labels used by these tests."""

import json
import unittest
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

import paired as v3


def entry(number=1, family="statcan", role="ask"):
    return {
        "id": f"{family}-{role}-{number:02d}",
        "family": family,
        "role": role,
        "question": {"en": f"toy {number}", "ar": f"سؤال {number}"},
        "passages": {
            k: {"en": k, "ar": "مثال " + k, "locator": "page"} for k in v3.SLOTS
        },
    }


class PairedTest(unittest.TestCase):
    def test_only_replaced_evidence_changes_and_gold_is_balanced(self):
        references = Counter()
        for n in range(1, 7):
            for lang in v3.s.LANGUAGES:
                (a, idx), (b, absent) = [
                    (r, y)
                    for r, y in v3.render_cluster(entry(n))
                    if r["language"] == lang
                ]
                self.assertEqual(a["input"]["question"], b["input"]["question"])
                a_cards = v3.s.passages(a)
                b_cards = v3.s.passages(b)
                self.assertEqual(
                    [r for r in a_cards if a_cards[r] != b_cards[r]], [v3.s.REFS[idx]]
                )
                self.assertEqual(absent, -1)
                self.assertTrue(a["group_id"].endswith("/supported"))
                self.assertTrue(b["group_id"].endswith("/absent"))
                references[lang, idx] += 1
        self.assertEqual(sorted(references.values()), [2] * 6)

    def test_wrong_manifest_and_locator_fail(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            a = entry()
            file = root / "clusters.jsonl"
            file.write_text(json.dumps(a) + "\n")
            loc = root / "locators.json"
            loc.write_text(json.dumps({"wrong": "test"}))
            sums = root / "SHA256SUMS"
            sums.write_text(
                "".join(f"{v3.s.digest(p)}  {p.name}\n" for p in [file, loc])
            )
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                v3.load_release(root, "0" * 64)
            checks = v3.load_release(root, v3.s.digest(sums))
            plan = {"strata": {"statcan/ask": [a["id"]]}}
            with self.assertRaisesRegex(ValueError, "locator"):
                v3.clusters(root, checks, plan)
            file.write_text("[]")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                v3.load_release(root, v3.s.digest(sums))

    def test_primary_pair_score_differs_from_marginals(self):
        results = []
        for lang in v3.s.LANGUAGES:
            for state in ("absent", "supported"):
                gold = "R1" if state == "supported" else None
                base = gold if lang == "en" else ("R1" if gold is None else None)
                candidate = gold if state == "supported" else None
                choices = {
                    "always_abstain": None,
                    "frozen_v2": base,
                    "v2_train_only": base,
                    "v3_augmented": candidate,
                }
                results.append(
                    {
                        "cluster": "a",
                        "family": "one",
                        "state": state,
                        "language": lang,
                        "gold": gold,
                        "choices": choices,
                    }
                )
        overall = v3.report(results)
        self.assertTrue(overall["registered_gate"])
        self.assertEqual(overall["overall"]["v3_augmented"]["exact_pairs"], 2)
        self.assertEqual(overall["overall"]["v2_train_only"]["exact_pairs"], 1)
        self.assertEqual(overall["overall"]["v3_augmented"]["all_four_correct"], 1)
        self.assertEqual(
            overall["paired_cluster_comparisons"]["v2_train_only"]["wins"], 1
        )
        with self.assertRaisesRegex(ValueError, "Unpaired"):
            v3.report(results[:-1])

    def test_gates_require_all_three_criteria(self):
        rows = []
        for n in range(2):
            for lang in v3.s.LANGUAGES:
                for state in ("absent", "supported"):
                    gold = "R1" if state == "supported" else None
                    base = "R1" if state == "supported" else "R2"
                    new = "R1" if state == "supported" and n == 0 else None
                    rows.append(
                        {
                            "cluster": str(n),
                            "family": "one",
                            "language": lang,
                            "state": state,
                            "gold": gold,
                            "choices": {
                                "always_abstain": None,
                                "frozen_v2": base,
                                "v2_train_only": base,
                                "v3_augmented": new,
                            },
                        }
                    )
        result = v3.report(rows)
        self.assertFalse(result["registered_gate"])
        self.assertEqual(result["overall"]["v3_augmented"]["false_accept"], 0)
        self.assertEqual(result["overall"]["v3_augmented"]["exact_pairs"], 2)

    def test_blind_input_rejects_answer_keys_before_encoding(self):
        row, _ = next(v3.render_cluster(entry()))
        row["gold"] = "R1"
        with self.assertRaisesRegex(ValueError, "blind"):
            v3.predict_one(None, {}, row)

    def test_matched_outer_fits_remove_the_same_original_distractor_families(self):
        import numpy as np

        x = np.array(
            [[0.9, 0.8, 0.7, 0.4], [0.3, 0.4, 0.3, 0.0], [0.1, 0.1, 0.2, -0.4]]
        )
        old, new, baseline = [], [], {}
        for role in v3.s.ROLES:
            for family in ("bitcoin", "statcan", "cftc", "fdic"):
                exposures = {family, "bitcoin"} if family == "cftc" else {family}
                for state, gold in (("supported", 0), ("absent", -1)):
                    for lang in v3.s.LANGUAGES:
                        old.append(
                            v3.s.Case(
                                f"old-{family}-{state}",
                                role,
                                lang,
                                family,
                                frozenset(exposures),
                                gold,
                                x,
                            )
                        )
                        if family in ("bitcoin", "statcan"):
                            new.append(
                                v3.s.Case(
                                    f"{family}-{role}-01/{state}",
                                    role,
                                    lang,
                                    family,
                                    frozenset([family]),
                                    gold,
                                    x,
                                )
                            )
            baseline[role] = v3.s.fit_head([c for c in old if c.role == role]), 0
        heads, reports, decisions = v3.experiment(old, new, baseline)
        self.assertEqual(set(heads), set(v3.s.ROLES))
        self.assertEqual(len(decisions), 16)
        for report in reports.values():
            audit = report["outer"]["bitcoin"]
            cleaned = audit["v2_train_only"]["fit_groups"]
            augmented = audit["v3_augmented"]["fit_groups"]
            self.assertEqual(cleaned, [g for g in augmented if g.startswith("old-")])
            self.assertFalse(any("cftc" in g or "bitcoin" in g for g in augmented))
            self.assertTrue(
                all(
                    g.startswith("bitcoin-")
                    for g in audit["v3_augmented"]["held_groups"]
                )
            )


if __name__ == "__main__":
    unittest.main()
