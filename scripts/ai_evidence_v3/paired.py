"""Offline paired-evidence ablation; reuse the byte-pinned v2 estimator and renderer."""

import argparse
import json
import re
import sys
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
V2 = HERE.parent / "ai_evidence_v2"
BASE_SHA = "85aaa8337324230d38d78cd583db3caafb073f1bb085a87654993e0914f388b5"
PLAN_SHA = "7ef2c57c9fe98e91319e26cac54f9e84592198ceeeb81885edd8f54dd2370941"
sys.dont_write_bytecode = True
sys.path.insert(0, str(V2))
import experiment as prior
import selector as s

TEAM = prior.TEAM
ROOT = TEAM / "grounded-models-v3"
ARMS = ("always_abstain", "frozen_v2", "v2_train_only", "v3_augmented")
SLOTS = ("gold", "foil", "d1", "d2")
CODE = ("paired.py", "test_paired.py")


def load_release(directory, sums_sha):
    checks = s.checked_bytes(directory / "SHA256SUMS", sums_sha).decode().splitlines()
    files = {}
    for line in checks:
        match = re.fullmatch(r"([0-9a-f]{64})  ([^\r\n]+)", line)
        if not match:
            raise ValueError("Invalid SHA256SUMS line")
        digest, name = match.groups()
        path = (directory / name).resolve()
        if (
            name in files
            or not path.is_relative_to(directory.resolve())
            or Path(name).is_absolute()
        ):
            raise ValueError("Invalid or duplicated release path")
        s.checked_bytes(path, digest)
        files[name] = digest
    if not {"clusters.jsonl", "locators.json"} <= files.keys():
        raise ValueError("Both paired source data and locators must be pinned")
    return files


def clusters(directory, checks, plan):
    locators = json.loads(
        s.checked_bytes(directory / "locators.json", checks["locators.json"])
    )
    reserved = {
        i: (family, role)
        for key, ids in plan["strata"].items()
        for family, role in [key.split("/")]
        for i in ids
    }
    result, seen, questions = [], set(), set()
    for line in s.checked_bytes(
        directory / "clusters.jsonl", checks["clusters.jsonl"]
    ).splitlines():
        entry = json.loads(line)
        key = entry["id"]
        family = entry["family"]
        role = entry["role"]
        ps = entry["passages"]
        if key in seen or reserved.get(key) != (family, role) or set(ps) != set(SLOTS):
            raise ValueError(
                "Unexpected cluster, source/role assignment or passage slots"
            )
        seen.add(key)
        for lang in s.LANGUAGES:
            question = entry["question"][lang]
            if (
                not isinstance(question, str)
                or not question.strip()
                or (lang, question.strip()) in questions
            ):
                raise ValueError("Empty or repeated cluster question")
            questions.add((lang, question.strip()))
            texts = [p[lang] for p in ps.values()]
            if (
                not all(isinstance(t, str) and t.strip() for t in texts)
                or len(set(texts)) != 4
            ):
                raise ValueError("Four distinct localized source passages required")
        if any(
            not isinstance(p["locator"], str) or p["locator"] not in locators
            for p in ps.values()
        ):
            raise ValueError("Unbound source locator")
        result.append(entry)
    if seen != set(reserved):
        raise ValueError("Incomplete registered source/role strata")
    return sorted(result, key=lambda entry: entry["id"])


def render_cluster(entry):
    seq = int(entry["id"].split("-")[-1]) - 1
    for lang_index, lang in enumerate(s.LANGUAGES):
        # Exactly two golds per opaque ref in each 6-cluster publisher/role/language stratum.
        offset = (
            seq
            + lang_index
            + s.ROLES.index(entry["role"])
            + int(entry["family"] == "bitcoin")
        ) % 3
        order = ["gold", "d1", "d2"] if seq % 2 == 0 else ["gold", "d2", "d1"]
        order = order[-offset:] + order[:-offset] if offset else order
        for state in ("supported", "absent"):
            slots = ["foil" if t == "gold" and state == "absent" else t for t in order]
            cards = [
                {"ref": ref, "text": entry["passages"][slot][lang]}
                for ref, slot in zip(s.REFS, slots, strict=True)
            ]
            group = f"{entry['id']}/{state}"
            yield (
                {
                    "id": f"{group}.{lang}",
                    "group_id": group,
                    "role": entry["role"],
                    "language": lang,
                    "input": {"question": entry["question"][lang], "passages": cards},
                },
                slots.index("gold") if "gold" in slots else -1,
            )


def new_cases(entries, encoder):
    cases = []
    for entry in entries:
        for row, gold in render_cluster(entry):
            cards = s.passages(row)
            family = entry["family"]
            cases.append(
                s.Case(
                    row["group_id"],
                    row["role"],
                    row["language"],
                    family,
                    frozenset([family]),
                    gold,
                    s.features(
                        encoder, row["input"]["question"], [cards[r] for r in s.REFS]
                    ),
                )
            )
    return cases


def fit(cases):
    scores, folds = s.out_of_fold(cases)
    cutoff = s.select_threshold(scores)
    if cutoff is None:
        raise ValueError("Insufficient source-disjoint support for cutoff")
    return (s.fit_head(cases), cutoff), {
        "folds": folds,
        "calibration_rows": len(scores),
        "rows": len(cases),
        "cutoff": cutoff,
    }


def selected(model, case):
    return s.choose(s.logits(model[0], case.x), model[1])


def pairs(rows, arm):
    paired = defaultdict(dict)
    for row in rows:
        gold = row["gold"]
        if (row["state"] == "supported" and gold not in s.REFS) or (
            row["state"] == "absent" and gold is not None
        ):
            raise ValueError("Mismatched evidence condition and gold")
        answers = paired[row["cluster"], row["language"]]
        if row["state"] in answers:
            raise ValueError("Duplicate evidence condition")
        answers[row["state"]] = (row["gold"], row["choices"][arm])
    if any(set(p) != {"supported", "absent"} for p in paired.values()):
        raise ValueError("Unpaired evidence conditions")
    return paired


def summarize(rows, arm):
    decisions = pairs(rows, arm)
    per_cluster = defaultdict(list)
    false_accept = 0
    right = 0
    wrong = 0
    for (cluster, _), pair in decisions.items():
        ref, choice = pair["supported"]
        abstained = pair["absent"][1] is None
        right += int(ref == choice)
        wrong += int(choice is not None and ref != choice)
        false_accept += int(not abstained)
        per_cluster[cluster].append(ref == choice and abstained)
    return {
        "localized_pairs": len(decisions),
        "exact_pairs": sum(sum(v) for v in per_cluster.values()),
        "supported_correct": right,
        "supported_wrong_ref": wrong,
        "false_accept": false_accept,
        "all_four_correct": sum(len(v) == 2 and all(v) for v in per_cluster.values()),
        "four_row_clusters": sum(len(v) == 2 for v in per_cluster.values()),
    }


def report(rows):
    totals = {arm: summarize(rows, arm) for arm in ARMS}
    baseline = totals["v2_train_only"]
    candidate = totals["v3_augmented"]
    wins = {arm: {"wins": 0, "losses": 0, "ties": 0} for arm in ARMS[:-1]}
    for cid in sorted({r["cluster"] for r in rows}):
        group = [r for r in rows if r["cluster"] == cid]
        a = summarize(group, "v3_augmented")["exact_pairs"]
        for arm, out in wins.items():
            b = summarize(group, arm)["exact_pairs"]
            out["wins" if a > b else "losses" if a < b else "ties"] += 1
    by = {
        field: {
            value: {
                arm: summarize([r for r in rows if r[field] == value], arm)
                for arm in ARMS
            }
            for value in sorted({r[field] for r in rows})
        }
        for field in ("language", "family")
    }
    gate = (
        candidate["exact_pairs"] > baseline["exact_pairs"]
        and candidate["false_accept"] < baseline["false_accept"]
        and candidate["supported_correct"] >= baseline["supported_correct"]
    )
    return {
        "overall": totals,
        "strata": by,
        "paired_cluster_comparisons": wins,
        "registered_gate": gate,
    }


def experiment(old, new, baseline):
    results = {}
    role_heads = {}
    ledger = []
    for role in s.ROLES:
        original = [c for c in old if c.role == role]
        added = [c for c in new if c.role == role]
        audit = {}
        for family in ("bitcoin", "statcan"):
            clean = [c for c in original if family not in c.families]
            extra = [c for c in added if family not in c.families]
            held = [c for c in added if c.primary == family]
            if {c.group for c in clean + extra} & {c.group for c in held}:
                raise ValueError("Outer cluster overlap")
            models = {"frozen_v2": baseline[role]}
            audit[family] = {}
            for arm, fit_rows in [
                ("v2_train_only", clean),
                ("v3_augmented", clean + extra),
            ]:
                models[arm], details = fit(fit_rows)
                audit[family][arm] = details | {
                    "fit_groups": sorted({c.group for c in fit_rows}),
                    "held_groups": sorted({c.group for c in held}),
                }
            for c in held:
                cid, state = c.group.split("/")
                choices = {
                    arm: s.safe_ref(selected(model, c)) for arm, model in models.items()
                }
                ledger.append(
                    {
                        "cluster": cid,
                        "state": state,
                        "role": role,
                        "language": c.lang,
                        "family": family,
                        "gold": s.safe_ref(c.y),
                        "choices": {"always_abstain": None, **choices},
                    }
                )
        role_heads[role], final = fit(original + added)
        results[role] = report([r for r in ledger if r["role"] == role]) | {
            "outer": audit,
            "final_calibration": final,
        }
    return role_heads, results, ledger


def code_hashes():
    return {n: s.digest(HERE / n) for n in CODE}


def train(args):
    if args.output.exists():
        raise ValueError("Training requires a fresh destination")
    plan = json.loads(s.checked_bytes(args.plan, PLAN_SHA))
    baseline = prior.load_bundle(args.v2_bundle, BASE_SHA)
    checks = load_release(args.release, args.release_sha256)
    entries = clusters(args.release, checks, plan)
    encoder = s.Encoder(args.model_dir)
    original, _ = s.train_cases(args.v2_train, encoder)
    added = new_cases(entries, encoder)
    heads, results, ledger = experiment(original, added, baseline)
    rendered = [
        row | {"expected_ref": s.safe_ref(answer)}
        for entry in entries
        for row, answer in render_cluster(entry)
    ]
    artifacts = {
        "training-scores.json": prior.encoded(results),
        "training-decisions.json": prior.encoded(ledger),
        "new-training-rows.json": prior.encoded(rendered),
    }
    for role, (head, cutoff) in heads.items():
        name = role + ".weights.json"
        artifacts[name] = prior.encoded(
            {"role": role, "features": s.FEATURES, "head": head}
        )
        artifacts[role + ".threshold.json"] = prior.encoded(
            {
                "role": role,
                "weights_sha256": sha256(artifacts[name]).hexdigest(),
                "logit_threshold": cutoff,
            }
        )
    freeze = {
        "schema": "grounded-paired-v3.1",
        "plan_sha256": PLAN_SHA,
        "release_sha256": args.release_sha256,
        "rows_by_role": {
            role: {
                "original": sum(c.role == role for c in original),
                "paired": sum(c.role == role for c in added),
            }
            for role in s.ROLES
        },
        "data": checks,
        "original_train_sha256": s.TRAIN_SHA,
        "frozen_v2": BASE_SHA,
        "features": s.FEATURES,
        "model_sha256": s.v1.WEIGHTS_HASH,
        "tokenizer_sha256": s.v1.TOKENIZER_HASH,
        "environment": prior.env(),
        "code": code_hashes(),
        "v2_code": prior.code_hashes(),
        "artifacts": {n: sha256(b).hexdigest() for n, b in artifacts.items()},
        "train_arms": ARMS,
        "blind_arms": ["always_abstain", "frozen_v2", "v3_role"],
        "rubric": plan["metrics"],
        "method": "Role-routed fixed v2 features/head/cutoff fit and verbatim renderer. Both state rows and translations stay in their publisher fold.",
        "blind_input": prior.COMPARISON["blind_jsonl"],
        "blind_audits": ["two cyclic ref/order rotations", "empty evidence abstention"],
        "cli": "python -B scripts/ai_evidence_v3/paired.py predict --bundle DIR --freeze-sha256 SHA --inputs BLIND.jsonl --output NEW.json",
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output.parent) as temp:
        ready = Path(temp) / "bundle"
        ready.mkdir()
        for n, b in artifacts.items():
            (ready / n).write_bytes(b)
        (ready / "freeze.json").write_bytes(prior.encoded(freeze))
        ready.rename(args.output)
    print(s.digest(args.output / "freeze.json"), args.output / "freeze.json")


def load_models(directory, anchor):
    freeze = json.loads(s.checked_bytes(directory / "freeze.json", anchor))
    if (
        freeze["schema"] != "grounded-paired-v3.1"
        or freeze["plan_sha256"] != PLAN_SHA
        or freeze["frozen_v2"] != BASE_SHA
        or freeze["code"] != code_hashes()
        or freeze["v2_code"] != prior.code_hashes()
        or freeze["environment"] != prior.env()
    ):
        raise ValueError("Frozen v3 producer mismatch")
    contents = {
        n: json.loads(s.checked_bytes(directory / n, h))
        for n, h in freeze["artifacts"].items()
    }
    models = {}
    for role in s.ROLES:
        n = role + ".weights.json"
        w = contents[n]
        t = contents[role + ".threshold.json"]
        if (
            t["weights_sha256"] != freeze["artifacts"][n]
            or (w["role"], t["role"]) != (role, role)
            or w["features"] != list(s.FEATURES)
        ):
            raise ValueError("Mismatched role weights and cutoff")
        models[role] = (w["head"], t["logit_threshold"])
    return models


def predict_one(encoder, models, row):
    if (
        set(row) - {"id", "role", "language", "input", "group_id"}
        or set(row["input"]) - {"question", "passages", "instruction"}
        or row["role"] not in s.ROLES
        or row["language"] not in s.LANGUAGES
        or not isinstance(row["id"], str)
        or not row["id"]
        or any(set(p) != {"ref", "text"} for p in row["input"]["passages"])
    ):
        raise ValueError("Expected blind input only")
    cards = s.passages(row)
    lang = row["language"]

    def evaluate(cards):
        values = (
            s.features(encoder, row["input"]["question"], [cards[r] for r in s.REFS])
            if cards
            else None
        )
        result = {"always_abstain": prior.render(cards, None, lang)}
        for arm, roles in models.items():
            head, cutoff = roles[row["role"]]
            ref = (
                s.safe_ref(s.choose(s.logits(head, values), cutoff)) if cards else None
            )
            result[arm] = prior.render(cards, ref, lang)
        return result

    result = evaluate(cards)
    for offset in (1, 2):
        change = {r: s.REFS[(i + offset) % 3] for i, r in enumerate(s.REFS)}
        order = list(cards)[offset:] + list(cards)[:offset]
        rotated = {change[r]: cards[r] for r in order}
        if evaluate(rotated) != {
            arm: prior.render(rotated, change.get(answer["ref"]), lang)
            for arm, answer in result.items()
        }:
            raise ValueError("Decision changed under reference rotation")
    empty = evaluate({})
    if any(answer != prior.render({}, None, lang) for answer in empty.values()):
        raise ValueError("Failed empty-evidence control")
    return {k: row[k] for k in ("id", "group_id", "role", "language") if k in row} | {
        "arms": result,
        "empty_evidence": empty,
    }


def predict(args):
    if args.output.exists():
        raise ValueError("Prediction requires a fresh output")
    models = {
        "frozen_v2": prior.load_bundle(args.v2_bundle, BASE_SHA),
        "v3_role": load_models(args.bundle, args.freeze_sha256),
    }
    encoder = s.Encoder(args.model_dir)
    raw = args.inputs.read_bytes()
    rows = [json.loads(l) for l in raw.splitlines()]
    if not rows or len({r["id"] for r in rows}) != len(rows):
        raise ValueError("Empty or duplicated inputs")
    output = prior.encoded(
        {
            "freeze_sha256": args.freeze_sha256,
            "v2_sha256": BASE_SHA,
            "inputs_sha256": sha256(raw).hexdigest(),
            "arms": ["always_abstain", *models],
            "rows": [predict_one(encoder, models, r) for r in rows],
        }
    )
    with args.output.open("xb") as stream:
        stream.write(output)
    print(sha256(output).hexdigest(), args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    fit_cli = subs.add_parser("train")
    fit_cli.add_argument("--release", type=Path, default=TEAM / "grounded-training-v3")
    fit_cli.add_argument("--release-sha256", required=True)
    fit_cli.add_argument("--plan", type=Path, default=ROOT / "preregistration.json")
    fit_cli.add_argument("--v2-train", type=Path, default=prior.TRAIN)
    fit_cli.add_argument("--output", type=Path, default=ROOT / "bundle")
    predict_cli = subs.add_parser("predict")
    predict_cli.add_argument("--bundle", type=Path, default=ROOT / "bundle")
    predict_cli.add_argument("--freeze-sha256", required=True)
    predict_cli.add_argument("--inputs", type=Path, required=True)
    predict_cli.add_argument("--output", type=Path, required=True)
    for cli in [fit_cli, predict_cli]:
        cli.add_argument("--model-dir", type=Path, default=prior.MODEL)
        cli.add_argument("--v2-bundle", type=Path, default=prior.BUNDLE)
    args = parser.parse_args()
    (train if args.command == "train" else predict)(args)


if __name__ == "__main__":
    main()
