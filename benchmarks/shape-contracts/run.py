#!/usr/bin/env python3
"""Run an opt-in, single-agent convergence pilot with Pi in fresh directories."""

import argparse
import difflib
import hashlib
import json
from pathlib import Path
import random
import shutil
import subprocess
import sys
import tempfile
import time

from fixtures import FIXTURES

HERE = Path(__file__).resolve().parent
GUIDANCE = {
    "ordinary": "Make a plan, implement the change, and verify it.",
    "shape": (
        "Agree on observable behavior first. Separate fixed invariants from provisional "
        "representation choices. Keep provisional assumptions at the smallest existing seam. "
        "Align costly contradictions before building on them. Test the real producer and "
        "consumer together, including failure behavior; stand-ins are not integration evidence."
    ),
    "template": (
        "Start with a brief: Intent; Fixed behavior; Provisional assumptions; Owner; Proof. "
        "Keep provisional assumptions at the smallest existing seam. Align costly contradictions "
        "before building on them. Test the real producer and consumer together, including "
        "failure behavior; stand-ins are not integration evidence."
    ),
}
REVIEW_GUIDANCE = (
    "\nAn optional read-only tool is available: python contract_review.py BRIEF HANDOFF [...]. "
    "The brief is JSON with revision (positive integer), fixed and provisional (objects "
    "mapping stable keys to short strings). Each handoff has revision and assumptions (the "
    "same keys, with the values that side actually assumes). Compare sides before alignment "
    "if useful. Text values are compared literally, not semantically. Review is not verification."
)


def prompt_for(brief, variant):
    guidance = GUIDANCE["shape" if variant == "review" else variant]
    if variant == "review":
        guidance += REVIEW_GUIDANCE
    return (
        f"{brief}\n\nWork only in this fixture directory. Don't inspect the benchmark runner, "
        "acceptance tests, other trials or agent memory. Change the implementation files "
        "rather than only suggesting changes. No commits.\n\n" + guidance
    )


def run_process(argv, cwd, out, seconds):
    with out.open("wb") as stream:
        try:
            result = subprocess.run(argv, cwd=cwd, stdout=stream, stderr=subprocess.STDOUT, timeout=seconds)
            return result.returncode
        except subprocess.TimeoutExpired:
            return "timeout"
        except OSError as exc:
            stream.write(str(exc).encode("utf-8"))
            return "launch-error"


def acceptance(fixture, workspace, logs):
    results = {}
    for i, (name, source) in enumerate(fixture["cases"].items(), 1):
        status = run_process([sys.executable, "-E", "-B", "-c", source], workspace, logs / f"case-{i}.log", 15)
        results[name] = {"pass": status == 0, "status": status, "log": f"case-{i}.log"}
    return results


def fingerprint(files):
    digest = hashlib.sha256()
    for name, content in sorted(files.items()):
        digest.update(json.dumps([name, content], ensure_ascii=True).encode("ascii"))
    return digest.hexdigest()


def starter_diff(files, workspace, out):
    changed = []
    with out.open("w", encoding="utf-8") as stream:
        for name, old in sorted(files.items()):
            path = workspace / name
            if path.is_symlink():
                new = "[replaced with symlink]\n"
            elif not path.is_file():
                new = ""
            else:
                with path.open("rb") as source:
                    data = source.read(64 * 1024 + 1)
                new = data.decode("utf-8", errors="replace") if len(data) <= 64 * 1024 else "[file exceeds diff limit]\n"
            if old == new:
                continue
            changed.append(name)
            stream.writelines(difflib.unified_diff(old.splitlines(keepends=True), new.splitlines(keepends=True), f"before/{name}", f"after/{name}"))
    return changed


def trial(fixture, variant, label, logs, launcher, model, thinking, seconds):
    logs.mkdir()
    with tempfile.TemporaryDirectory(prefix="pi-contract-fixture-") as temp:
        workspace = Path(temp)
        for name, content in fixture["files"].items():
            path = workspace / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="\n")
        if variant == "review":
            shutil.copyfile(HERE / "review.py", workspace / "contract_review.py")
        prompt = prompt_for(fixture["brief"], variant)
        (logs / "prompt.txt").write_text(prompt, encoding="utf-8")
        command = [*launcher, "--no-extensions", "--no-skills", "--no-context-files", "--no-session", "--no-mcp",
                   "--model", model, "--thinking", thinking, "--mode", "json", "-p", prompt]
        start = time.monotonic()
        status = run_process(command, workspace, logs / "solver.jsonl", seconds)
        duration = round(time.monotonic() - start, 2)
        changed = starter_diff(fixture["files"], workspace, logs / "implementation.diff")
        cases = acceptance(fixture, workspace, logs) if status == 0 else {}
        return {
            "trial": label, "solver_status": status, "seconds": duration,
            "starter_sha256": fingerprint(fixture["files"]), "cases": cases,
            "correct": all(case["pass"] for case in cases.values()) if cases else None,
            "changed_starter_files": changed,
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", action="append", choices=sorted(FIXTURES))
    parser.add_argument("--variant", action="append", choices=[*GUIDANCE, "review"])
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--seed", type=int, default=171)
    parser.add_argument("--timeout", type=int, default=180, help="solver seconds per trial")
    parser.add_argument("--out", type=Path, required=True, help="new directory for artifacts")
    parser.add_argument("--model", required=True, help="provider/model ID")
    parser.add_argument("--thinking", default="medium")
    parser.add_argument("launcher", nargs=argparse.REMAINDER, help="absolute launcher argv after -- (Node + JS entrypoint on Windows)")
    args = parser.parse_args()
    launcher = args.launcher[1:] if args.launcher[:1] == ["--"] else args.launcher
    if not launcher or not Path(launcher[0]).is_absolute() or not 1 <= args.repeats <= 10 or not 1 <= args.timeout <= 1800:
        parser.error("pass an absolute launcher after --, repeats 1..10, and timeout 1..1800")
    if "/" not in args.model:
        parser.error("pass a provider-qualified model")
    plan = [(fixture, variant, repeat) for fixture in (args.fixture or list(FIXTURES))
            for variant in (args.variant or ["ordinary", "shape", "review"])
            for repeat in range(1, args.repeats + 1)]
    if len(plan) > 90 or len(set(plan)) != len(plan):
        parser.error("choose distinct fixture/variant options with at most 90 trials")
    random.Random(args.seed).shuffle(plan)
    args.out.mkdir(parents=True, exist_ok=False)
    metadata = {"seed": args.seed, "model": args.model, "thinking": args.thinking, "timeout": args.timeout, "trials": []}
    for number, (fixture, variant, repeat) in enumerate(plan, 1):
        label = f"trial-{number:03}"
        row = trial(FIXTURES[fixture], variant, label, args.out / label, launcher, args.model, args.thinking, args.timeout)
        row.update(fixture=fixture, variant=variant, repeat=repeat)
        metadata["trials"].append(row)
        (args.out / "report.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
        print(f"{label}: {fixture}/{variant} status={row['solver_status']!r} correct={row['correct']} {row['seconds']}s", flush=True)
    return int(any(row["solver_status"] != 0 for row in metadata["trials"]))


if __name__ == "__main__":
    raise SystemExit(main())
