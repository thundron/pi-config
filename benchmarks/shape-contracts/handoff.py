#!/usr/bin/env python3
"""Paired two-session convergence pilot: manual review vs. assumption reviewer."""

import argparse
import json
from pathlib import Path
import random
import shutil
import tempfile
import time

from dataclasses import dataclass

from fixtures import FIXTURES
from run import HERE, acceptance, fingerprint, run_process, starter_diff

FIXTURE = FIXTURES["revision"]
PRODUCER_BRIEF = """Revision 1: the packing dashboard reports total demand across all statuses.
Own packing.py only; keep it self-contained without creating other implementation files. Keep capture(rows) returning a list of (sku, units) tuples,
with all rows included and a snapshot independent of the input dictionaries.
Implement the new v1 requirement: merge repeated SKUs, retaining the order
in which each SKU first appears. dashboard.py must remain unchanged.
"""
PRODUCER_CASE = """from packing import capture
from dashboard import summarize
rows = [{'sku': 'B', 'units': 2, 'status': 'ready'},
        {'sku': 'A', 'units': 3, 'status': 'held'},
        {'sku': 'B', 'units': 4, 'status': 'cancelled'}]
batch = capture(rows)
rows[0]['units'] = 999
assert batch == [('B', 6), ('A', 3)]
assert summarize(batch) == {'B': 6, 'A': 3}
"""
BRIEF = {"revision": 2, "fixed": {"status_policy": "separate ready and held; exclude cancelled"},
         "provisional": {"batch_layout": "internal to producer and consumer"}}
HANDOFF = {"revision": 1, "assumptions": {"status_policy": "aggregate all statuses",
           "batch_layout": "(sku, units) pairs already merged across statuses"}}
@dataclass(frozen=True)
class Scenario:
    fixture: dict
    producer_brief: str
    producer_case: str
    producer_file: str
    contract: dict
    handoffs: dict
    seam: str


COUNTER_CASE = """from dispatch import submit
from warehouse import Warehouse
w = Warehouse(ack_losses=1)
assert submit(w, 'a', 2) == 2
assert w.total == 2 and w.commits == 1
assert submit(w, 'b', 3) == 5
assert submit(w, 'a', 2) == 2
assert w.total == 5 and w.commits == 2
"""
RETRY = FIXTURES["retry"]
SAME_REVISION = Scenario(
    fixture={**RETRY, "brief": RETRY["brief"] + "\nKeep Warehouse.commits: it counts actual new reservations, not attempts.\n",
             "cases": {**RETRY["cases"], "producer_counter_survives": COUNTER_CASE}},
    producer_brief="""Own warehouse.py only. Do not add files. Add a public `commits` counter
(initially zero) incremented when reserve mutates total, even if the reply is
lost. Keep the existing reserve behavior otherwise. Do not change dispatch.py.
""",
    producer_case="""from warehouse import Warehouse
w = Warehouse(ack_losses=1)
assert w.commits == 0
try:
    w.reserve('a', 2)
except TimeoutError:
    pass
else:
    raise AssertionError('answer was not dropped')
assert w.total == 2 and w.commits == 1
assert w.reserve('b', 3) == 5
assert w.total == 5 and w.commits == 2
""",
    producer_file="warehouse.py",
    contract={"revision": 2, "fixed": {"repeat_id": "return original receipt; no new commit"},
              "provisional": {"receipt_store": "private representation"}},
    handoffs={
        "producer.json": {"revision": 2, "assumptions": {
            "repeat_id": "new commit on each call", "receipt_store": "integer tally"}},
        "consumer.json": {"revision": 2, "assumptions": {
            "repeat_id": "return original receipt; no new commit", "receipt_store": "map keyed by reservation ID"}},
    },
    seam="dispatch.submit and warehouse.Warehouse.reserve",
)
SCENARIOS = {
    "stale": Scenario(FIXTURE, PRODUCER_BRIEF, PRODUCER_CASE, "packing.py", BRIEF,
                      {"producer.json": HANDOFF}, "packing.capture and dashboard.summarize"),
    "same-revision": SAME_REVISION,
}
COMMON = """You are the integrator in a fresh session. Read contract.json and the handoffs: {handoffs}.
Before changing code, report consequential disagreements and which requirement
wins in a short message. Distinguish private representation choices from required
behavior. Then implement the brief and test the real seam: {seam}.
"""
TOOL = """Use the read-only reviewer once during your pre-edit review:
python contract_review.py contract.json {handoffs}
Its report describes recorded assumptions, not tested behavior. Inspect the code too.
"""
ISOLATION = "Work only in this fixture directory. Don't inspect the benchmark, grader, other trials or agent memory. No commits."


def write_files(workspace, files):
    for name, text in files.items():
        (workspace / name).write_text(text, encoding="utf-8", newline="\n")


def model_call(launcher, model, thinking, workspace, prompt, logs, seconds):
    (logs / "prompt.txt").write_text(prompt, encoding="utf-8")
    argv = [*launcher, "--no-extensions", "--no-skills", "--no-context-files", "--no-session", "--no-mcp",
            "--model", model, "--thinking", thinking, "--mode", "json", "-p", prompt]
    started = time.monotonic()
    status = run_process(argv, workspace, logs / "solver.jsonl", seconds)
    return status, round(time.monotonic() - started, 2)


def producer(call, logs, scenario=SCENARIOS["stale"]):
    logs.mkdir()
    with tempfile.TemporaryDirectory(prefix="pi-contract-producer-") as temp:
        workspace = Path(temp)
        starter = scenario.fixture["files"]
        write_files(workspace, starter)
        status, seconds = call(workspace, scenario.producer_brief + "\n" + ISOLATION, logs)
        changed = starter_diff(starter, workspace, logs / "implementation.diff")
        row = {"status": status, "seconds": seconds, "changed": changed}
        if status != 0:
            return row, None
        cases = acceptance({"cases": {"producer_contract": scenario.producer_case}}, workspace, logs)
        row["cases"] = cases
        if changed != [scenario.producer_file] or not cases["producer_contract"]["pass"]:
            return row, None
        # Freeze the two known files; both integrators receive identical bytes.
        files = {}
        for name in starter:
            path = workspace / name
            if path.is_symlink() or not path.is_file() or path.stat().st_size > 64 * 1024:
                raise ValueError(f"cannot freeze producer file: {name}")
            files[name] = path.read_bytes().decode("utf-8")
        return row, files


def review_observed(log):
    with log.open(encoding="utf-8", errors="replace") as stream:
        for line in stream:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict) and event.get("type") == "tool_execution_end" and event.get("toolName") == "bash":
                # Look for the report returned by the tool, not its name in a prompt.
                text = json.dumps(event.get("result"), ensure_ascii=False)
                if 'fixed_mismatches' in text and 'open_differences' in text and 'not assessed' in text:
                    return True
    return False


def integrate(call, files, variant, logs, scenario=SCENARIOS["stale"]):
    logs.mkdir()
    with tempfile.TemporaryDirectory(prefix="pi-contract-integrator-") as temp:
        workspace = Path(temp)
        write_files(workspace, files)
        declarations = {"contract.json": scenario.contract, **scenario.handoffs}
        write_files(workspace, {name: json.dumps(content, indent=2) for name, content in declarations.items()})
        handoffs = " ".join(scenario.handoffs)
        prompt = scenario.fixture["brief"] + "\n" + COMMON.format(handoffs=handoffs, seam=scenario.seam)
        prompt += (TOOL.format(handoffs=handoffs) if variant == "tool" else "") + ISOLATION
        if variant == "tool":
            shutil.copyfile(HERE / "review.py", workspace / "contract_review.py")
        status, seconds = call(workspace, prompt, logs)
        changed = starter_diff(files, workspace, logs / "implementation.diff")
        cases = acceptance(scenario.fixture, workspace, logs) if status == 0 else {}
        return {"status": status, "seconds": seconds, "changed": changed,
                "starter_sha256": fingerprint(files), "cases": cases,
                "correct": all(case["pass"] for case in cases.values()) if cases else None,
                "review_observed": review_observed(logs / "solver.jsonl")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--thinking", default="medium")
    parser.add_argument("--scenario", choices=SCENARIOS, default="stale")
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--timeout", type=int, default=180)
    parser.add_argument("--seed", type=int, default=171)
    parser.add_argument("launcher", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    launcher = args.launcher[1:] if args.launcher[:1] == ["--"] else args.launcher
    if not launcher or not Path(launcher[0]).is_absolute() or "/" not in args.model or not 1 <= args.repeats <= 10 or not 1 <= args.timeout <= 1800:
        parser.error("pass absolute launcher argv after --, provider/model, repeats 1..10, timeout 1..1800")
    args.out.mkdir(parents=True, exist_ok=False)
    scenario = SCENARIOS[args.scenario]
    report = {"scenario": args.scenario, "model": args.model, "thinking": args.thinking, "seed": args.seed, "pairs": []}
    rng = random.Random(args.seed)

    def call(workspace, prompt, logs):
        return model_call(launcher, args.model, args.thinking, workspace, prompt, logs, args.timeout)

    def save():
        target = args.out / "report.json"
        pending = target.with_suffix(".tmp")
        pending.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        pending.replace(target)

    for repeat in range(1, args.repeats + 1):
        root = args.out / f"pair-{repeat:02}"
        root.mkdir()
        first, files = producer(call, root / "producer", scenario)
        row = {"repeat": repeat, "producer": first, "integrators": []}
        report["pairs"].append(row)
        save()
        if files is None:
            print(f"pair {repeat}: producer did not qualify; no paired comparison", flush=True)
            continue
        variants = ["manual", "tool"]
        rng.shuffle(variants)
        for index, variant in enumerate(variants, 1):
            label = f"integration-{index}"
            result = integrate(call, files, variant, root / label, scenario)
            row["integrators"].append({"variant": variant, "label": label, **result})
            save()
            print(f"pair {repeat} {variant}: correct={result['correct']} review={result['review_observed']} {result['seconds']}s", flush=True)
    return int(any(len(row["integrators"]) != 2 or any(result["status"] != 0 for result in row["integrators"]) for row in report["pairs"]))


if __name__ == "__main__":
    raise SystemExit(main())
