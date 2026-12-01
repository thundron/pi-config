# Shape-contract convergence pilot

This opt-in experiment does not install a skill, change Pi defaults, or gate a merge. It asks whether shape-contract guidance helps an ordinary coding agent integrate interacting parts correctly. Start here before deciding what to promote into general engineering guidance.

## Matched trials

| Variant | Treatment |
| --- | --- |
| `ordinary` | Ordinary plan, implement, verify instruction. |
| `shape` | Concise guidance: fixed behavior, provisional representation, seam, and real integration evidence. |
| `review` | Identical `shape` wording plus access to an optional, read-only assumption comparison. |
| `template` | Optional wording experiment; compare to `shape` separately, without the review tool. |

Each trial starts from the same fixture bytes for its task, with a fresh workspace and a new Pi session. The tasks cover a cheap representation mismatch, an at-most-once side-effect requirement, and a stale handoff superseded by a new requirement. Multiple parts move, but the first stage intentionally uses one ordinary agent per trial. A later two-session experiment would measure coordination overhead separately.

Use a new artifact directory outside the repo. For example, on managed Windows with defaults adjusted for your installation:

```powershell
$node = (Get-Command node).Source
$pi = Join-Path $HOME '.pi/agent/bin/pi-launcher.js'
$out = Join-Path $env:TEMP ('shape-pilot-' + [guid]::NewGuid())
python -B benchmarks/shape-contracts/run.py --fixture representation --out $out --model openai-codex/gpt-6.2-sol -- $node $pi
```

On POSIX, pass an absolute path to the **real** Pi executable after `--`. Avoid a prompt-injecting wrapper. Omit `--fixture` to run all three tasks; choose `--repeats 3` or more once the smoke run works. `--seed` controls trial order, not the model's sampling. Pi calls can consume account quota. The fixture isolation is for reproducibility, **not an OS sandbox**: both the agent and the tested implementation can run local code. Use only a trusted launcher/model, ideally under a restricted account for repeat experiments. A timeout ends the launched process; the runner does not supervise or guarantee cleanup of arbitrary descendants.

Offline verification: `python -B benchmarks/shape-contracts/test_pilot.py`.

## Scoring and interpretation

- **Correctness first.** Independent acceptance cases invoke the code after the solver exits. They are not placed in the solver workspace. Every case must pass for a correct result, and a failed solver launch or timeout is unscored, not a correctness pass or fail. These are development fixtures, not a secure held-out benchmark: don't show the source cases to competing sessions. When tuning wording iteratively, rotate in new tasks before drawing conclusions.
- **Compare like with like.** Pair by task and repeat; compare correctness first, then time and rework. The report records time, seed, model, starter fingerprints, per-case results and changed starter files. Review `implementation.diff` and case logs by opaque trial ID before looking at `report.json` or the prompts. The diff covers starter files only; consult traces if new modules matter.
- **Review early drift from the trace, not from claims.** For a manual pass on `solver.jsonl`, record the first action backed by evidence that recognized a consequential mismatch; classify it as before edit, after edit but before integration, after integration, or not observed. Record needless alerts separately. Reviewer uptake and artifact overhead are diagnostic, not bonus points. Timing varies with API load. A few trials are directional, not a ranking.
- **Don't conflate evidence.** The current Python fixtures score observable integration behavior; they do not measure MC/DC. For a subsequent safety-logic slice, assess final-decision independence witnesses and all feasible short-circuit vectors separately. Neither can replace running the two real parts together.

The review tool is intentionally literal. It compares declared values on stable keys, ignores stale revisions when comparing current assumptions, and distinguishes fixed mismatches from open choices. It does not interpret prose, infer missing facts, verify code, or require agents to use it:

```text
brief.json:   {"revision": 3, "fixed": {"retry": "at-most-once"}, "provisional": {"address_key": "open"}}
ui.json:      {"revision": 3, "assumptions": {"retry": "at-most-once", "address_key": "postalCode"}}
api.json:     {"revision": 3, "assumptions": {"retry": "at-most-once", "address_key": "zip"}}
```

`python review.py brief.json ui.json api.json` reports the address choice as open and verification as not assessed. A clean comparison is not proof of convergence.
